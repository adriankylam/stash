// The private API (/api/v1/*), called only by the Stash page after Access has let the person
// in (src/worker.js checks that first). Amounts are cents, dates 'YYYY-MM-DD', months 'YYYY-MM'.
import { router, json, error } from './lib/http.js';
import { today as todayIn, isDate, isMonth, addMonth, addDays, nextAfter, DEFAULT_TZ } from '../public/assets/dates.js';
import { runRules, matches, applyActions } from '../public/assets/rules.js';
import {
  Bad, newId, loadContext, normalize, autoFill, payeeCategories, insertStmts, updateStmts, deleteStmts, runBatches, withSplits,
} from './ledger.js';
import { refreshFx, loadFx } from './fx.js';
import { budgetMonth, billsFor, checkSchedule, catchUpRecurring } from './plan.js';
import { cleanRemind } from '../public/assets/subs.js';
import { priceChanges } from './subs.js';
import { importRows, importLedger, exportAll, exportCsv, restoreRows, TABLES } from './imports.js';
import { upAccounts, upLink, upSync } from './up.js';
import { investRoutes } from './invest.js';

const ACCOUNT_KINDS = ['bank', 'savings', 'cash', 'credit', 'loan', 'investment'];
const LIST_MAX = 200;
const FILE_MAX = 10 * 1024 * 1024;

async function body(request) {
  const text = await request.text();
  if (text.length > 2_000_000) throw new Bad('too_big', 'That request is too big');
  if (!text) return {};
  try { return JSON.parse(text); } catch { throw new Bad('bad_json', 'Send JSON'); }
}

const str = (v, max = 120) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const centsOrNull = (v) => (v === null || v === '' || v === undefined ? null : Number.isInteger(Number(v)) && Math.abs(Number(v)) <= 1e13 ? Number(v) : undefined);
const flag = (v) => (v ? 1 : 0);
const ccy = (v) => (/^[A-Z]{3}$/.test(String(v || '')) ? String(v) : null);

async function settings(env) {
  const rows = (await env.DB.prepare(`SELECT key, value FROM meta WHERE key IN ('tz', 'base_currency', 'up_last_sync', 'daily', 'fx_manual')`).all()).results;
  const m = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return {
    tz: m.tz || DEFAULT_TZ,
    base_currency: m.base_currency || 'AUD',
    up_last_sync: m.up_last_sync ? JSON.parse(m.up_last_sync) : null,
    daily: m.daily || null,
    fx_manual: m.fx_manual ? JSON.parse(m.fx_manual) : {},
  };
}

async function setMeta(db, key, value) {
  await db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(key, value).run();
}

// The first request of the day makes due recurring transactions and fetches exchange rates.
async function daily(env, s, today) {
  if (s.daily === today) return null;
  await setMeta(env.DB, 'daily', today); // first, so two tabs don't both do it
  const made = await catchUpRecurring(env, today);
  await refreshFx(env, today);
  return { recurring_made: made };
}

function wrap(fn) {
  return async (...args) => {
    try { return await fn(...args); } catch (err) {
      if (err instanceof Bad || (err && err.code && /^[a-z_]+$/.test(err.code) && !(err instanceof TypeError))) return error(400, err.code, err.message);
      throw err;
    }
  };
}

async function getTxn(db, id) {
  const row = await db.prepare('SELECT * FROM transactions WHERE id = ?').bind(id).first();
  if (!row) return null;
  return (await withSplits(db, [row]))[0];
}

// Turn "coffee tim" into an FTS5 query of quoted prefix terms.
function ftsQuery(q) {
  const words = String(q).toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  return words.slice(0, 8).map((w) => `"${w}"*`).join(' ');
}

function crud({ table, fields, order = 'pos, name', check }) {
  return {
    list: async (env) => (await env.DB.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all()).results,
    async create(env, input) {
      const row = await check(input, null, env);
      const id = newId(table[0]);
      const now = Date.now();
      const cols = Object.keys(row);
      await env.DB.prepare(`INSERT INTO ${table} (id, ${cols.join(', ')}, created_at, updated_at) VALUES (?, ${cols.map(() => '?').join(', ')}, ?, ?)`)
        .bind(id, ...cols.map((c) => row[c]), now, now).run();
      return env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first();
    },
    async update(env, id, input) {
      const old = await env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first();
      if (!old) return null;
      const row = await check(input, old, env);
      const cols = Object.keys(row).filter((c) => fields.includes(c));
      if (cols.length) {
        await env.DB.prepare(`UPDATE ${table} SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`)
          .bind(...cols.map((c) => row[c]), Date.now(), id).run();
      }
      return env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first();
    },
  };
}

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
function pick(input, old, spec) {
  const out = {};
  for (const [k, fn] of Object.entries(spec)) {
    if (has(input, k)) {
      const v = fn(input[k]);
      if (v === undefined) throw new Bad('bad_' + k, `Check the ${k.replace(/_/g, ' ')}`);
      out[k] = v;
    } else if (!old && fn.required) throw new Bad('missing_' + k, `Give a ${k.replace(/_/g, ' ')}`);
  }
  return out;
}
const req = (fn) => Object.assign(fn, { required: true });
const name = (max) => (v) => (str(v, max) ? str(v, max) : undefined);
const optText = (max) => (v) => (v == null ? null : String(v).slice(0, max));
const optDate = (v) => (!v ? null : isDate(v) ? v : undefined);
const optId = (v) => (v ? String(v).slice(0, 40) : null);
const int = (v) => (Number.isInteger(Number(v)) ? Number(v) : undefined);

const accounts = crud({
  table: 'accounts',
  fields: ['name', 'kind', 'currency', 'opening_balance', 'opening_date', 'institution', 'number', 'notes', 'color', 'credit_limit', 'net_worth', 'archived', 'pos'],
  async check(input, old, env) {
    const row = pick(input, old, {
      name: req(name(120)), kind: (v) => (ACCOUNT_KINDS.includes(v) ? v : undefined), currency: (v) => ccy(v) || undefined,
      opening_balance: (v) => centsOrNull(v) ?? 0, opening_date: optDate, institution: optText(80), number: optText(40),
      notes: optText(2000), color: optText(20), credit_limit: centsOrNull, net_worth: flag, archived: flag, pos: int,
    });
    if (old && row.currency && row.currency !== old.currency) {
      const any = await env.DB.prepare('SELECT 1 FROM transactions WHERE account_id = ? OR to_account_id = ? LIMIT 1').bind(old.id, old.id).first();
      if (any) throw new Bad('currency_locked', "An account's currency can't change once it has transactions");
    }
    if (!old) {
      row.balance = row.opening_balance || 0; row.kind = row.kind || 'bank'; row.currency = row.currency || (await settings(env)).base_currency;
      if (row.pos === undefined) row.pos = ((await env.DB.prepare('SELECT max(pos) AS p FROM accounts').first())?.p ?? -1) + 1;
    }
    return row;
  },
});

const categories = crud({
  table: 'categories',
  fields: ['name', 'parent_id', 'kind', 'color', 'icon', 'budget', 'rollover', 'archived', 'pos'],
  async check(input, old, env) {
    const row = pick(input, old, {
      name: req(name(80)), parent_id: optId, kind: (v) => (['expense', 'income'].includes(v) ? v : undefined),
      color: optText(20), icon: optText(16), budget: centsOrNull, rollover: flag, archived: flag, pos: int,
    });
    if (row.parent_id) {
      const p = await env.DB.prepare('SELECT id, parent_id FROM categories WHERE id = ?').bind(row.parent_id).first();
      if (!p || p.parent_id || (old && p.id === old.id)) throw new Bad('bad_parent', 'A sub-category goes under a top-level category');
    }
    if (old && row.kind && row.kind !== old.kind) {
      const any = await env.DB.prepare('SELECT 1 FROM lines WHERE category_id = ? LIMIT 1').bind(old.id).first();
      if (any) throw new Bad('kind_locked', 'This category already has transactions, so it stays a ' + old.kind + ' category');
    }
    if (!old) row.kind = row.kind || 'expense';
    return row;
  },
});

const goals = crud({
  table: 'goals',
  fields: ['name', 'account_id', 'target', 'target_date', 'color', 'notes', 'archived', 'pos'],
  check: async (input, old) => pick(input, old, {
    name: req(name(80)), account_id: optId, target: req((v) => { const c = centsOrNull(v); return c == null || c < 0 ? undefined : c; }),
    target_date: optDate, color: optText(20), notes: optText(2000), archived: flag, pos: int,
  }),
});

const bills = crud({
  table: 'bills',
  fields: ['name', 'amount_min', 'amount_max', 'freq', 'every', 'anchor', 'end_date', 'account_id', 'category_id', 'match', 'active', 'notes',
    'kind', 'remind', 'cancel_days', 'trial_end', 'auto_renew', 'url', 'tag'],
  order: 'name',
  async check(input, old) {
    const row = pick(input, old, {
      name: req(name(80)), amount_min: req((v) => { const c = centsOrNull(v); return c == null || c < 0 ? undefined : c; }),
      amount_max: (v) => { const c = centsOrNull(v); return c == null || c < 0 ? undefined : c; },
      anchor: req((v) => (isDate(v) ? v : undefined)), account_id: optId, category_id: optId, match: (v) => str(v, 80),
      active: flag, notes: optText(2000),
      // Subscription details (src/subs.js, public/assets/subs.js).
      kind: (v) => (['bill', 'subscription'].includes(v) ? v : undefined), remind: cleanRemind,
      cancel_days: (v) => { const n = Number(v || 0); return Number.isInteger(n) && n >= 0 && n <= 365 ? n : undefined; },
      trial_end: optDate, auto_renew: flag,
      url: (v) => { const t = str(v, 300); return !t ? '' : /^https:\/\/[^\s<>"]+$/i.test(t) ? t : /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/[^\s<>"]*)?$/i.test(t) ? `https://${t}` : undefined; },
      tag: (v) => str(v, 30).toLowerCase(),
    });
    Object.assign(row, checkSchedule(input, { partial: !!old }));
    if (!old && row.amount_max == null) row.amount_max = row.amount_min;
    const min = row.amount_min ?? old?.amount_min, max = row.amount_max ?? old?.amount_max;
    if (max < min) { row.amount_min = max; row.amount_max = min; }
    if (!old && !row.match) row.match = row.name;
    return row;
  },
});

const recurring = crud({
  table: 'recurring',
  fields: ['name', 'template', 'freq', 'every', 'anchor', 'next_date', 'end_date', 'auto', 'active'],
  order: 'next_date, name',
  async check(input, old, env) {
    const row = pick(input, old, {
      name: req(name(80)), anchor: (v) => (isDate(v) ? v : undefined), next_date: (v) => (isDate(v) ? v : undefined), auto: flag, active: flag,
    });
    Object.assign(row, checkSchedule(input, { partial: !!old }));
    if (has(input, 'template') || !old) {
      const tpl = input.template || {};
      // Check it now (with any date), so a broken template is refused here, not at 2am.
      const ctx = await loadContext(env, { rules: false });
      const t = normalize({ ...tpl, date: row.anchor || old?.anchor || '2026-01-01' }, ctx);
      row.template = JSON.stringify({
        kind: t.kind, account_id: t.account_id, to_account_id: t.to_account_id, amount: t.amount, to_amount: t.to_amount,
        payee: t.payee, description: t.description, notes: t.notes, tags: t.tags, category_id: t.category_id, splits: t.splits,
        bill_id: t.bill_id, goal_id: t.goal_id,
      });
    }
    if (!old) {
      if (!row.anchor) throw new Bad('missing_anchor', 'Give the first date');
      row.next_date = row.next_date || row.anchor;
      if (!has(input, 'auto')) row.auto = 1;
      if (!has(input, 'active')) row.active = 1;
    } else if (row.anchor && !row.next_date) row.next_date = row.anchor;
    return row;
  },
});

const rules = crud({
  table: 'rules',
  fields: ['name', 'pos', 'active', 'match_all', 'conditions', 'actions', 'stop'],
  order: 'pos, created_at',
  check: async (input, old) => {
    const row = pick(input, old, { name: req(name(80)), pos: int, active: flag, match_all: flag, stop: flag });
    if (has(input, 'conditions')) {
      if (!Array.isArray(input.conditions) || !input.conditions.length || input.conditions.length > 20) throw new Bad('bad_conditions', 'Give 1 to 20 conditions');
      row.conditions = JSON.stringify(input.conditions.map((c) => ({ field: str(c.field, 20), op: str(c.op, 20), value: String(c.value ?? '').slice(0, 200) })));
    } else if (!old) throw new Bad('bad_conditions', 'Give at least one condition');
    if (has(input, 'actions')) {
      if (!Array.isArray(input.actions) || !input.actions.length || input.actions.length > 20) throw new Bad('bad_actions', 'Give 1 to 20 actions');
      row.actions = JSON.stringify(input.actions.map((a) => ({ type: str(a.type, 20), value: String(a.value ?? '').slice(0, 200) })));
    } else if (!old) throw new Bad('bad_actions', 'Give at least one action');
    if (!old && !has(input, 'active')) row.active = 1;
    if (!old && !has(input, 'match_all')) row.match_all = 1;
    return row;
  },
});
const parseRule = (r) => r && ({ ...r, conditions: JSON.parse(r.conditions), actions: JSON.parse(r.actions) });

async function boot(env, ctx) {
  const db = env.DB;
  let s = await settings(env);
  const today = todayIn(s.tz);
  const jobs = await daily(env, s, today);
  const fromMonth = addMonth(today.slice(0, 7), -12);
  const q = (sql, ...b) => db.prepare(sql).bind(...b).all().then((r) => r.results);
  const [acc, cats, gl, bl, rc, rl, pr, months, am, totals, fx, dueRec, ports] = await Promise.all([
    q('SELECT * FROM accounts ORDER BY archived, pos, name'),
    q('SELECT * FROM categories ORDER BY pos, name'),
    q('SELECT * FROM goals ORDER BY archived, pos, name'),
    q('SELECT * FROM bills ORDER BY name'),
    q('SELECT * FROM recurring ORDER BY next_date, name'),
    q('SELECT * FROM rules ORDER BY pos, created_at'),
    q('SELECT * FROM presets ORDER BY name'),
    q('SELECT month, category_id, kind, amount, count FROM month_totals WHERE month >= ? AND count != 0', fromMonth),
    q('SELECT account_id, month, delta FROM account_months'),
    db.prepare('SELECT * FROM totals WHERE id = 1').first(),
    loadFx(env),
    q('SELECT id FROM recurring WHERE active = 1 AND auto = 0 AND next_date <= ?', today),
    q(`SELECT p.id, p.name, p.account_id, p.cash_account_id, p.currency, p.archived, m.value AS iv FROM portfolios p LEFT JOIN meta m ON m.key = 'invest_values' ORDER BY p.pos`),
  ]);
  if (jobs) s = await settings(env);
  const bs = await billsFor(env, addDays(today, -40), addDays(today, 45), today);
  return json({
    today, settings: s, jobs, accounts: acc, categories: cats, goals: gl, bills: bl, bill_status: bs.status,
    recurring: rc.map((r) => ({ ...r, template: JSON.parse(r.template) })), recurring_due: dueRec.map((r) => r.id),
    rules: rl.map(parseRule), presets: pr.map((p) => ({ ...p, config: JSON.parse(p.config) })),
    month_totals: months, account_months: am, totals, fx,
    up: { configured: !!env.UP_TOKEN, last: s.up_last_sync },
    portfolios: ports.map(({ iv, ...p }) => p),
    invest_values: ports.length && ports[0].iv ? JSON.parse(ports[0].iv) : null,
    who: ctx.who,
  });
}

async function listTxns(env, url) {
  const db = env.DB;
  const p = url.searchParams;
  const where = [];
  const args = [];
  if (p.get('account')) { where.push('(account_id = ? OR to_account_id = ?)'); args.push(p.get('account'), p.get('account')); }
  if (p.get('category')) {
    const ids = p.get('category').split(',').slice(0, 30);
    const ph = ids.map(() => '?').join(',');
    where.push(`(category_id IN (${ph}) OR (split = 1 AND id IN (SELECT txn_id FROM lines WHERE category_id IN (${ph}))))`);
    args.push(...ids, ...ids);
  }
  if (p.get('uncategorised')) where.push(`kind != 'transfer' AND category_id IS NULL AND split = 0`);
  if (p.get('kind')) { where.push('kind = ?'); args.push(p.get('kind')); }
  if (p.get('bill')) { where.push('bill_id = ?'); args.push(p.get('bill')); }
  if (p.get('goal')) { where.push('goal_id = ?'); args.push(p.get('goal')); }
  if (p.get('recurring')) { where.push('recurring_id = ?'); args.push(p.get('recurring')); }
  if (p.get('pending')) where.push('pending = 1');
  if (p.get('payee')) { where.push('payee = ? COLLATE NOCASE'); args.push(p.get('payee')); }
  if (isDate(p.get('from'))) { where.push('date >= ?'); args.push(p.get('from')); }
  if (isDate(p.get('to'))) { where.push('date <= ?'); args.push(p.get('to')); }
  const text = [p.get('q') ? ftsQuery(p.get('q')) : '', p.get('tag') ? `tags:"${p.get('tag').replace(/"/g, '')}"` : ''].filter(Boolean).join(' ');
  if (text) { where.push('rowid IN (SELECT rowid FROM tx_fts WHERE tx_fts MATCH ?)'); args.push(text); }
  const amin = Number(p.get('min')), amax = Number(p.get('max'));
  if (p.get('min') && Number.isFinite(amin)) { where.push('amount >= ?'); args.push(Math.round(amin)); }
  if (p.get('max') && Number.isFinite(amax)) { where.push('amount <= ?'); args.push(Math.round(amax)); }
  const cursor = p.get('cursor');
  if (cursor) {
    const [d, c, id] = cursor.split('|');
    where.push('(date < ? OR (date = ? AND (created_at < ? OR (created_at = ? AND id < ?))))');
    args.push(d, d, Number(c), Number(c), id);
  }
  const limit = Math.min(LIST_MAX, Math.max(1, Number(p.get('limit')) || 100));
  const sql = `SELECT * FROM transactions ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY date DESC, created_at DESC, id DESC LIMIT ?`;
  const rows = (await db.prepare(sql).bind(...args, limit + 1).all()).results;
  const more = rows.length > limit;
  const page = await withSplits(db, rows.slice(0, limit));
  const last = page[page.length - 1];
  return json({ transactions: page, next: more && last ? `${last.date}|${last.created_at}|${last.id}` : null });
}

async function createTxns(env, input) {
  const list = Array.isArray(input.transactions) ? input.transactions : [input];
  if (list.length > 100) throw new Bad('too_many', 'At most 100 at a time');
  const ctx = await loadContext(env);
  const payeeCats = await payeeCategories(env, list.map((t) => t.payee));
  const out = [];
  for (const raw of list) {
    let t = normalize(raw, ctx);
    t.id = newId('t');
    if (raw.rules !== false) t = autoFill(t, { ...ctx, rules: raw.category_id || raw.splits ? [] : ctx.rules }, raw.category_id ? new Map() : payeeCats).txn;
    out.push(t);
  }
  await runBatches(env.DB, out.map((t) => insertStmts(env.DB, t, ctx)));
  const rows = await Promise.all(out.map((t) => getTxn(env.DB, t.id)));
  return json(Array.isArray(input.transactions) ? { transactions: rows } : rows[0], { status: 201 });
}

async function bulk(env, input) {
  const ids = Array.isArray(input.ids) ? [...new Set(input.ids.map(String))].slice(0, 500) : [];
  if (!ids.length) throw new Bad('no_ids', 'Pick some transactions');
  const db = env.DB;
  if (input.action === 'delete') {
    const files = [];
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      files.push(...(await db.prepare(`SELECT key FROM files WHERE txn_id IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).all()).results.map((r) => r.key));
    }
    // A trade's cash side can be deleted on its own; the trade stays, without it.
    await runBatches(db, ids.map((id) => [db.prepare('DELETE FROM files WHERE txn_id = ?').bind(id), db.prepare('UPDATE trades SET txn_id = NULL WHERE txn_id = ?').bind(id), ...deleteStmts(db, id)]));
    if (files.length && env.FILES) await env.FILES.delete(files.map((k) => `files/${k}`));
    return json({ deleted: ids.length });
  }
  const set = input.set || {};
  const ctx = await loadContext(env, { rules: input.action === 'rules' });
  const rows = [];
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    rows.push(...(await db.prepare(`SELECT * FROM transactions WHERE id IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).all()).results);
  }
  const full = await withSplits(db, rows);
  const groups = [];
  for (const old of full) {
    let patch = {};
    if (input.action === 'rules') {
      const r = runRules(ctx.rules, old);
      if (!r.hits.length) continue;
      patch = r.txn;
    } else {
      if (has(set, 'category_id') && old.kind !== 'transfer') { patch.category_id = set.category_id || null; patch.splits = null; }
      if (set.add_tag) patch.tags = [...old.tags, set.add_tag];
      if (set.remove_tag) patch.tags = old.tags.filter((t) => t.toLowerCase() !== String(set.remove_tag).toLowerCase());
      for (const k of ['reconciled', 'pending', 'bill_id', 'goal_id', 'payee', 'account_id', 'date']) if (has(set, k) && !(old.source === 'invest' && (k === 'account_id' || k === 'date'))) patch[k] = set[k];
    }
    const t = normalize(patch, ctx, old);
    groups.push(updateStmts(db, t, ctx));
  }
  await runBatches(db, groups);
  return json({ changed: groups.length });
}

// Run rules over past transactions in a date range (a page of up to 500 at a time).
async function applyRulesRange(env, input) {
  const db = env.DB;
  const from = isDate(input.from) ? input.from : '0000-01-01';
  const to = isDate(input.to) ? input.to : '9999-12-31';
  const ctx = await loadContext(env);
  let list = ctx.rules;
  if (input.rule_id) {
    const r = parseRule(await db.prepare('SELECT * FROM rules WHERE id = ?').bind(input.rule_id).first());
    if (!r) return error(404, 'not_found', 'No such rule');
    list = [{ ...r, active: 1 }];
  }
  const after = input.cursor ? String(input.cursor).split('|') : null;
  const rows = (await db.prepare(`SELECT * FROM transactions WHERE date BETWEEN ? AND ? ${after ? 'AND (date > ? OR (date = ? AND id > ?))' : ''} ORDER BY date, id LIMIT 501`)
    .bind(from, to, ...(after ? [after[0], after[0], after[1]] : [])).all()).results;
  const more = rows.length > 500;
  const page = await withSplits(db, rows.slice(0, 500));
  const groups = [];
  const hits = new Map();
  let preview = [];
  for (const old of page) {
    const r = runRules(list, old);
    if (!r.hits.length) continue;
    const t = normalize(r.txn, ctx, old);
    if (JSON.stringify([t.category_id, t.payee, t.description, t.notes, t.tags, t.bill_id, t.goal_id, t.kind, t.to_account_id])
      === JSON.stringify([old.category_id, old.payee, old.description, old.notes, old.tags, old.bill_id, old.goal_id, old.kind, old.to_account_id])) continue;
    for (const h of r.hits) hits.set(h, (hits.get(h) || 0) + 1);
    if (input.dry_run) { if (preview.length < 50) preview.push({ id: old.id, date: old.date, payee: old.payee, amount: old.amount, before: old.category_id, after: t.category_id }); continue; }
    groups.push(updateStmts(db, t, ctx));
  }
  if (!input.dry_run) {
    await runBatches(db, groups);
    const hs = [...hits].map(([id, n]) => db.prepare('UPDATE rules SET hits = hits + ? WHERE id = ?').bind(n, id));
    if (hs.length) await db.batch(hs);
  }
  const last = page[page.length - 1];
  return json({ changed: input.dry_run ? 0 : groups.length, matched: [...hits.values()].reduce((a, b) => a + b, 0), preview: input.dry_run ? preview : undefined, next: more && last ? `${last.date}|${last.id}` : null });
}

async function reconcile(env, id, input) {
  const db = env.DB;
  const acct = await db.prepare('SELECT * FROM accounts WHERE id = ?').bind(id).first();
  if (!acct) return error(404, 'not_found', 'No such account');
  const target = centsOrNull(input.balance);
  if (target == null) throw new Bad('bad_balance', 'Give the statement balance in cents');
  const s = await settings(env);
  const date = isDate(input.date) ? input.date : todayIn(s.tz);
  // Balance at the end of `date`: today's balance less anything dated after it.
  const later = (await db.prepare(`SELECT kind, account_id, amount, to_amount FROM transactions WHERE (account_id = ? OR to_account_id = ?) AND date > ?`).bind(id, id, date).all()).results;
  let atDate = acct.balance;
  for (const t of later) {
    if (t.account_id === id) atDate -= t.kind === 'income' ? t.amount : -t.amount;
    else atDate -= t.to_amount || 0;
  }
  const diff = target - atDate;
  let adjustment = null;
  if (diff !== 0 && input.adjust !== false) {
    const ctx = await loadContext(env, { rules: false });
    const t = normalize({ date, kind: diff > 0 ? 'income' : 'expense', account_id: id, amount: Math.abs(diff), payee: 'Balance adjustment', description: 'Reconciled to the statement', reconciled: true }, ctx);
    t.id = newId('t');
    await db.batch(insertStmts(db, t, ctx));
    adjustment = t.id;
  }
  if (diff === 0 || input.adjust !== false) {
    await db.prepare('UPDATE transactions SET reconciled = 1 WHERE (account_id = ? OR to_account_id = ?) AND date <= ? AND reconciled = 0').bind(id, id, date).run();
  }
  return json({ balance_at_date: atDate, difference: diff, adjustment });
}

async function deleteAccount(env, id, url) {
  const db = env.DB;
  if (await db.prepare('SELECT 1 FROM portfolios WHERE account_id = ?').bind(id).first()) throw new Bad('is_portfolio', 'This is a portfolio: delete it in Investments');
  const any = await db.prepare('SELECT 1 FROM transactions WHERE account_id = ? OR to_account_id = ? LIMIT 1').bind(id, id).first();
  if (any && url.searchParams.get('with_transactions') !== '1') return error(409, 'has_transactions', 'This account has transactions. Archive it, or delete it with its transactions.');
  // Up to 2,000 transactions per request; the page repeats until done.
  const ids = (await db.prepare('SELECT id FROM transactions WHERE account_id = ? OR to_account_id = ? LIMIT 2000').bind(id, id).all()).results.map((r) => r.id);
  if (ids.length) {
    const res = await bulk(env, { ids: ids.slice(0, 500), action: 'delete' });
    if (ids.length > 500) return json({ more: true });
    void res;
    const again = await db.prepare('SELECT 1 FROM transactions WHERE account_id = ? OR to_account_id = ? LIMIT 1').bind(id, id).first();
    if (again) return json({ more: true });
  }
  await db.batch([
    db.prepare('DELETE FROM account_months WHERE account_id = ?').bind(id),
    db.prepare('UPDATE goals SET account_id = NULL WHERE account_id = ?').bind(id),
    db.prepare('UPDATE bills SET account_id = NULL WHERE account_id = ?').bind(id),
    db.prepare('UPDATE recurring SET active = 0 WHERE template LIKE ?').bind(`%"${id}"%`),
    db.prepare('DELETE FROM accounts WHERE id = ?').bind(id),
  ]);
  return json({ deleted: true });
}

async function deleteCategory(env, id) {
  const db = env.DB;
  await db.batch([
    db.prepare('UPDATE transactions SET category_id = NULL WHERE category_id = ?').bind(id),
    db.prepare('UPDATE lines SET category_id = NULL WHERE category_id = ?').bind(id),
    db.prepare('UPDATE payees SET category_id = NULL WHERE category_id = ?').bind(id),
    db.prepare('UPDATE categories SET parent_id = NULL WHERE parent_id = ?').bind(id),
    db.prepare('UPDATE bills SET category_id = NULL WHERE category_id = ?').bind(id),
    db.prepare('DELETE FROM budget_months WHERE category_id = ?').bind(id),
    db.prepare('DELETE FROM categories WHERE id = ?').bind(id),
  ]);
  return json({ deleted: true });
}

async function reports(env, url) {
  const p = url.searchParams;
  const from = isMonth(p.get('from')) ? p.get('from') : null;
  const to = isMonth(p.get('to')) ? p.get('to') : null;
  if (!from || !to || from > to) throw new Bad('bad_range', 'Give from and to months as YYYY-MM');
  const db = env.DB;
  const [mt, am] = await Promise.all([
    db.prepare('SELECT month, category_id, kind, amount, count FROM month_totals WHERE month BETWEEN ? AND ? AND count != 0').bind(from, to).all(),
    db.prepare('SELECT account_id, month, delta FROM account_months').all(),
  ]);
  return json({ from, to, month_totals: mt.results, account_months: am.results });
}

// Payees and tags over a date range (at most about 13 months: these read the transactions).
async function reportDetail(env, url, what) {
  const p = url.searchParams;
  const from = p.get('from'), to = p.get('to');
  if (!isDate(from) || !isDate(to) || from > to) throw new Bad('bad_range', 'Give from and to as YYYY-MM-DD');
  if ((Date.parse(to) - Date.parse(from)) / 864e5 > 400) throw new Bad('too_long', 'Pick at most 13 months');
  const db = env.DB;
  if (what === 'payees') {
    const { results } = await db.prepare(`SELECT payee, kind, SUM(base_amount) AS amount, COUNT(*) AS count FROM transactions
      WHERE date BETWEEN ? AND ? AND kind != 'transfer' GROUP BY payee COLLATE NOCASE, kind ORDER BY amount DESC LIMIT 100`).bind(from, to).all();
    return json({ from, to, payees: results });
  }
  const { results } = await db.prepare(`SELECT kind, tags, base_amount FROM transactions WHERE date BETWEEN ? AND ? AND tags != '[]' AND kind != 'transfer'`).bind(from, to).all();
  const by = new Map();
  for (const r of results) for (const t of JSON.parse(r.tags)) {
    const k = `${t.toLowerCase()}|${r.kind}`;
    const cur = by.get(k) || { tag: t, kind: r.kind, amount: 0, count: 0 };
    cur.amount += r.base_amount; cur.count++;
    by.set(k, cur);
  }
  return json({ from, to, tags: [...by.values()].sort((a, b) => b.amount - a.amount).slice(0, 100) });
}

async function putFile(env, request, url) {
  if (!env.FILES) return error(503, 'no_storage', 'File storage (the FILES bucket) is not set up');
  const txn = url.searchParams.get('txn');
  if (!txn || !(await env.DB.prepare('SELECT 1 FROM transactions WHERE id = ?').bind(txn).first())) return error(404, 'not_found', 'No such transaction');
  const size = Number(request.headers.get('content-length') || 0);
  if (size > FILE_MAX) return error(413, 'too_big', 'Files can be up to 10 MB');
  const buf = await request.arrayBuffer();
  if (buf.byteLength > FILE_MAX) return error(413, 'too_big', 'Files can be up to 10 MB');
  if (!buf.byteLength) return error(400, 'empty', 'The file is empty');
  const type = (request.headers.get('content-type') || 'application/octet-stream').split(';')[0].slice(0, 100);
  const fname = str(decodeURIComponent(request.headers.get('x-filename') || 'file'), 120) || 'file';
  const key = newId('f') + newId();
  await env.FILES.put(`files/${key}`, buf, { httpMetadata: { contentType: type } });
  await env.DB.prepare('INSERT INTO files (key, txn_id, name, type, size, created_at) VALUES (?, ?, ?, ?, ?, ?)').bind(key, txn, fname, type, buf.byteLength, Date.now()).run();
  return json({ key, name: fname, type, size: buf.byteLength }, { status: 201 });
}

const SAFE_INLINE = /^(image\/(png|jpeg|gif|webp|avif)|application\/pdf|text\/plain)$/;
async function getFile(env, key) {
  const row = await env.DB.prepare('SELECT * FROM files WHERE key = ?').bind(key).first();
  if (!row || !env.FILES) return error(404, 'not_found', 'No such file');
  const obj = await env.FILES.get(`files/${key}`);
  if (!obj) return error(404, 'not_found', 'The file is missing from storage');
  const inline = SAFE_INLINE.test(row.type);
  return new Response(obj.body, {
    headers: {
      'content-type': inline ? row.type : 'application/octet-stream',
      'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(row.name)}`,
      'cache-control': 'private, max-age=3600',
      'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
      'x-content-type-options': 'nosniff',
    },
  });
}

async function resetAll(env, input) {
  if (input.confirm !== 'DELETE EVERYTHING') throw new Bad('confirm', 'Type DELETE EVERYTHING to confirm');
  const db = env.DB;
  if (env.FILES) {
    const keys = (await db.prepare('SELECT key FROM files').all()).results.map((r) => `files/${r.key}`);
    for (let i = 0; i < keys.length; i += 1000) await env.FILES.delete(keys.slice(i, i + 1000));
  }
  await db.batch([
    ...['files', 'lines', 'goal_events', 'transactions', 'month_totals', 'account_months', 'payees', 'budget_months', 'goals', 'bills', 'recurring', 'rules', 'presets', 'categories', 'accounts',
      'trades', 'portfolios', 'price_years', 'securities', 'tax_assign', 'tax_classes', 'taxonomies']
      .map((t) => db.prepare(`DELETE FROM ${t}`)),
    db.prepare(`INSERT INTO tx_fts(tx_fts) VALUES ('delete-all')`),
    db.prepare('UPDATE totals SET transactions = 0, files = 0, file_bytes = 0 WHERE id = 1'),
    db.prepare(`DELETE FROM meta WHERE key IN ('up_last_sync', 'fx', 'daily', 'invest_values', 'invest_benchmark')`),
  ]);
  return json({ reset: true });
}

// A starting set of categories (Australian household), made on request from the welcome screen.
export const STARTER = {
  expense: [
    ['Home', ['Rent or mortgage', 'Council rates', 'Repairs', 'Furniture']],
    ['Bills', ['Electricity', 'Gas', 'Water', 'Internet', 'Phone', 'Insurance']],
    ['Food', ['Groceries', 'Eating out', 'Coffee', 'Takeaway']],
    ['Transport', ['Fuel', 'Public transport', 'Car', 'Parking and tolls', 'Rideshare']],
    ['Health', ['Medical', 'Pharmacy', 'Dental', 'Fitness']],
    ['Shopping', ['Clothing', 'Electronics', 'Household']],
    ['Fun', ['Entertainment', 'Subscriptions', 'Hobbies', 'Holidays']],
    ['Family', ['Gifts', 'Pets', 'Education']],
    ['Money', ['Fees and interest', 'Tax', 'Donations']],
  ],
  income: [['Salary', []], ['Interest', []], ['Refunds', []], ['Other income', []]],
};

async function starter(env) {
  const db = env.DB;
  const any = await db.prepare('SELECT 1 FROM categories LIMIT 1').first();
  if (any) throw new Bad('not_empty', 'You already have categories');
  const now = Date.now();
  const stmts = [];
  let pos = 0;
  for (const kind of ['expense', 'income']) {
    for (const [top, subs] of STARTER[kind]) {
      const id = newId('c');
      stmts.push(db.prepare('INSERT INTO categories (id, name, kind, pos, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').bind(id, top, kind, pos++, now, now));
      for (const s of subs) stmts.push(db.prepare('INSERT INTO categories (id, name, parent_id, kind, pos, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').bind(newId('c'), s, id, kind, pos++, now, now));
    }
  }
  await db.batch(stmts);
  return json({ made: stmts.length }, { status: 201 });
}

export function makeApi() {
  const ok = (data, status = 200) => json(data, { status });
  const nf = (what) => error(404, 'not_found', `No such ${what}`);
  const simple = (c, what) => ({
    list: async (req, env) => ok(await c.list(env)),
    create: wrap(async (req, env) => ok(await c.create(env, await body(req)), 201)),
    update: wrap(async (req, env, ctx, { id }) => { const r = await c.update(env, id, await body(req)); return r ? ok(r) : nf(what); }),
  });
  const A = simple(accounts, 'account'), C = simple(categories, 'category'), G = simple(goals, 'goal'), B = simple(bills, 'bill'), R = simple(recurring, 'schedule'), RL = simple(rules, 'rule');

  return router({
    ...investRoutes({ ok, nf, wrap, body }),
    'GET /api/v1/health': async (req, env) => {
      const t = await env.DB.prepare('SELECT transactions, files, file_bytes FROM totals WHERE id = 1').first();
      return ok({ ok: true, app: 'stash', ...t });
    },
    'GET /api/v1/boot': wrap((req, env, ctx) => boot(env, ctx)),
    'PUT /api/v1/settings': wrap(async (req, env) => {
      const input = await body(req);
      const db = env.DB;
      if (has(input, 'tz')) {
        try { new Intl.DateTimeFormat('en', { timeZone: input.tz }); } catch { throw new Bad('bad_tz', 'Unknown time zone'); }
        await setMeta(db, 'tz', input.tz);
      }
      if (has(input, 'base_currency')) {
        const c = ccy(input.base_currency);
        if (!c) throw new Bad('bad_currency', 'Use a three-letter currency code');
        const any = await db.prepare('SELECT 1 FROM transactions LIMIT 1').first();
        const cur = (await settings(env)).base_currency;
        if (any && c !== cur) throw new Bad('base_locked', 'The main currency can only change before the first transaction');
        await setMeta(db, 'base_currency', c);
      }
      if (has(input, 'fx_manual')) {
        const m = {};
        for (const [k, v] of Object.entries(input.fx_manual || {})) if (ccy(k) && Number(v) > 0) m[k] = Number(v);
        await setMeta(db, 'fx_manual', JSON.stringify(m));
      }
      return ok(await settings(env));
    }),
    'POST /api/v1/starter': wrap((req, env) => starter(env)),

    'GET /api/v1/accounts': A.list,
    'POST /api/v1/accounts': A.create,
    'PATCH /api/v1/accounts/:id': A.update,
    'DELETE /api/v1/accounts/:id': wrap((req, env, ctx, { id }, url) => deleteAccount(env, id, url)),
    'POST /api/v1/accounts/:id/reconcile': wrap(async (req, env, ctx, { id }) => reconcile(env, id, await body(req))),
    'POST /api/v1/accounts/order': wrap(async (req, env) => {
      const ids = (await body(req)).ids || [];
      if (ids.length) await env.DB.batch(ids.slice(0, 300).map((id, i) => env.DB.prepare('UPDATE accounts SET pos = ? WHERE id = ?').bind(i, String(id))));
      return ok({ ok: true });
    }),

    'GET /api/v1/categories': C.list,
    'POST /api/v1/categories': C.create,
    'PATCH /api/v1/categories/:id': C.update,
    'DELETE /api/v1/categories/:id': wrap((req, env, ctx, { id }) => deleteCategory(env, id)),

    'GET /api/v1/budgets/:month': wrap(async (req, env, ctx, { month }) => {
      if (!isMonth(month)) throw new Bad('bad_month', 'Give the month as YYYY-MM');
      return ok(await budgetMonth(env, month));
    }),
    // This month only (amount = null goes back to the usual amount).
    'PUT /api/v1/budgets/:month/:category': wrap(async (req, env, ctx, { month, category }) => {
      if (!isMonth(month)) throw new Bad('bad_month', 'Give the month as YYYY-MM');
      const { amount } = await body(req);
      const v = centsOrNull(amount);
      if (v === undefined) throw new Bad('bad_amount', 'Give the amount in cents');
      if (v == null) await env.DB.prepare('DELETE FROM budget_months WHERE category_id = ? AND month = ?').bind(category, month).run();
      else await env.DB.prepare('INSERT INTO budget_months (category_id, month, amount) VALUES (?, ?, ?) ON CONFLICT(category_id, month) DO UPDATE SET amount = excluded.amount').bind(category, month, v).run();
      return ok({ ok: true });
    }),

    'GET /api/v1/transactions': wrap((req, env, ctx, params, url) => listTxns(env, url)),
    'POST /api/v1/transactions': wrap(async (req, env) => createTxns(env, await body(req))),
    'POST /api/v1/transactions/bulk': wrap(async (req, env) => bulk(env, await body(req))),
    'GET /api/v1/transactions/:id': wrap(async (req, env, ctx, { id }) => {
      const t = await getTxn(env.DB, id);
      if (!t) return nf('transaction');
      t.file_list = (await env.DB.prepare('SELECT key, name, type, size, created_at FROM files WHERE txn_id = ? ORDER BY created_at').bind(id).all()).results;
      return ok(t);
    }),
    'PATCH /api/v1/transactions/:id': wrap(async (req, env, ctx, { id }) => {
      const old = await getTxn(env.DB, id);
      if (!old) return nf('transaction');
      const input = await body(req);
      if (old.source === 'invest' && ['date', 'kind', 'account_id', 'to_account_id', 'amount', 'to_amount'].some((k) => has(input, k) && input[k] !== old[k])) {
        throw new Bad('from_trade', 'This comes from a trade: change the trade in Investments');
      }
      const c = await loadContext(env, { rules: false });
      const t = normalize(input, c, old);
      await env.DB.batch(updateStmts(env.DB, t, c));
      return ok(await getTxn(env.DB, id));
    }),
    'DELETE /api/v1/transactions/:id': wrap((req, env, ctx, { id }) => bulk(env, { ids: [id], action: 'delete' })),
    'GET /api/v1/payees': wrap(async (req, env, ctx, params, url) => {
      const q = str(url.searchParams.get('q'), 60);
      const { results } = await env.DB.prepare(`SELECT name, category_id, uses FROM payees WHERE name LIKE ? ESCAPE '\\' ORDER BY uses DESC LIMIT 12`)
        .bind(q.replace(/[\\%_]/g, (m) => '\\' + m) + '%').all();
      return ok(results);
    }),

    'GET /api/v1/goals': G.list,
    'POST /api/v1/goals': G.create,
    'PATCH /api/v1/goals/:id': G.update,
    'DELETE /api/v1/goals/:id': wrap(async (req, env, ctx, { id }) => {
      await env.DB.batch([
        env.DB.prepare('UPDATE transactions SET goal_id = NULL WHERE goal_id = ?').bind(id),
        env.DB.prepare('DELETE FROM goal_events WHERE goal_id = ?').bind(id),
        env.DB.prepare('DELETE FROM goals WHERE id = ?').bind(id),
      ]);
      return ok({ deleted: true });
    }),
    'GET /api/v1/goals/:id/events': wrap(async (req, env, ctx, { id }) => ok((await env.DB.prepare('SELECT * FROM goal_events WHERE goal_id = ? ORDER BY date DESC, id DESC LIMIT 500').bind(id).all()).results)),
    'POST /api/v1/goals/:id/events': wrap(async (req, env, ctx, { id }) => {
      const input = await body(req);
      const amt = centsOrNull(input.amount);
      if (!amt) throw new Bad('bad_amount', 'Give an amount in cents (negative to take money out)');
      if (!(await env.DB.prepare('SELECT 1 FROM goals WHERE id = ?').bind(id).first())) return nf('goal');
      const s = await settings(env);
      await env.DB.prepare('INSERT INTO goal_events (goal_id, date, amount, note) VALUES (?, ?, ?, ?)').bind(id, isDate(input.date) ? input.date : todayIn(s.tz), amt, str(input.note, 200)).run();
      return ok(await env.DB.prepare('SELECT * FROM goals WHERE id = ?').bind(id).first(), 201);
    }),
    'DELETE /api/v1/goals/:id/events/:event': wrap(async (req, env, ctx, { id, event }) => {
      const r = await env.DB.prepare('DELETE FROM goal_events WHERE id = ? AND goal_id = ? AND txn_id IS NULL').bind(Number(event), id).run();
      return r.meta.changes ? ok({ deleted: true }) : error(409, 'linked', 'This one comes from a transaction: change the transaction instead');
    }),

    'GET /api/v1/bills': wrap(async (req, env, ctx, params, url) => {
      const s = await settings(env);
      const today = todayIn(s.tz);
      const from = isDate(url.searchParams.get('from')) ? url.searchParams.get('from') : addDays(today, -40);
      const to = isDate(url.searchParams.get('to')) ? url.searchParams.get('to') : addDays(today, 45);
      const [res, prices] = await Promise.all([billsFor(env, from, to, today), priceChanges(env, today)]);
      return ok({ ...res, prices, today });
    }),
    'POST /api/v1/bills': B.create,
    'PATCH /api/v1/bills/:id': B.update,
    'DELETE /api/v1/bills/:id': wrap(async (req, env, ctx, { id }) => {
      await env.DB.batch([env.DB.prepare('UPDATE transactions SET bill_id = NULL WHERE bill_id = ?').bind(id), env.DB.prepare('DELETE FROM bills WHERE id = ?').bind(id)]);
      return ok({ deleted: true });
    }),

    'GET /api/v1/recurring': wrap(async (req, env) => ok((await recurring.list(env)).map((r) => ({ ...r, template: JSON.parse(r.template) })))),
    // Saving an automatic schedule makes any transactions already due.
    'POST /api/v1/recurring': wrap(async (req, env) => {
      let r = await recurring.create(env, await body(req));
      if (r.auto && r.active && (await catchUpRecurring(env, todayIn((await settings(env)).tz), { onlyId: r.id }))) r = await env.DB.prepare('SELECT * FROM recurring WHERE id = ?').bind(r.id).first();
      return ok({ ...r, template: JSON.parse(r.template) }, 201);
    }),
    'PATCH /api/v1/recurring/:id': wrap(async (req, env, ctx, { id }) => {
      let r = await recurring.update(env, id, await body(req));
      if (!r) return nf('schedule');
      if (r.auto && r.active && (await catchUpRecurring(env, todayIn((await settings(env)).tz), { onlyId: r.id }))) r = await env.DB.prepare('SELECT * FROM recurring WHERE id = ?').bind(r.id).first();
      return ok({ ...r, template: JSON.parse(r.template) });
    }),
    'DELETE /api/v1/recurring/:id': wrap(async (req, env, ctx, { id }) => { await env.DB.prepare('DELETE FROM recurring WHERE id = ?').bind(id).run(); return ok({ deleted: true }); }),
    // Make the next one now (for schedules that wait to be confirmed), or skip it.
    'POST /api/v1/recurring/:id/run': wrap(async (req, env, ctx, { id }) => {
      const s = await settings(env);
      const made = await catchUpRecurring(env, todayIn(s.tz), { onlyId: id, force: true });
      return ok({ made });
    }),
    'POST /api/v1/recurring/:id/skip': wrap(async (req, env, ctx, { id }) => {
      const r = await env.DB.prepare('SELECT * FROM recurring WHERE id = ?').bind(id).first();
      if (!r) return nf('schedule');
      const next = nextAfter(r.anchor, r.freq, r.every, r.next_date);
      await env.DB.prepare('UPDATE recurring SET next_date = ?, updated_at = ? WHERE id = ?').bind(next || r.next_date, Date.now(), id).run();
      return ok({ next_date: next });
    }),

    'GET /api/v1/rules': wrap(async (req, env) => ok((await rules.list(env)).map(parseRule))),
    'POST /api/v1/rules': wrap(async (req, env) => ok(parseRule(await rules.create(env, await body(req))), 201)),
    'PATCH /api/v1/rules/:id': wrap(async (req, env, ctx, { id }) => { const r = await rules.update(env, id, await body(req)); return r ? ok(parseRule(r)) : nf('rule'); }),
    'DELETE /api/v1/rules/:id': wrap(async (req, env, ctx, { id }) => { await env.DB.prepare('DELETE FROM rules WHERE id = ?').bind(id).run(); return ok({ deleted: true }); }),
    'POST /api/v1/rules/order': wrap(async (req, env) => {
      const ids = (await body(req)).ids || [];
      if (ids.length) await env.DB.batch(ids.slice(0, 500).map((id, i) => env.DB.prepare('UPDATE rules SET pos = ? WHERE id = ?').bind(i, String(id))));
      return ok({ ok: true });
    }),
    // Try a rule (saved or not) on the latest 500 transactions.
    'POST /api/v1/rules/test': wrap(async (req, env) => {
      const rule = (await body(req)).rule || {};
      const rows = await withSplits(env.DB, (await env.DB.prepare('SELECT * FROM transactions ORDER BY date DESC, created_at DESC LIMIT 500').all()).results);
      const hits = rows.filter((t) => matches(rule, t)).slice(0, 50).map((t) => ({ id: t.id, date: t.date, payee: t.payee, description: t.description, amount: t.amount, kind: t.kind, after: applyActions(rule, t).txn }));
      return ok({ checked: rows.length, matches: hits });
    }),
    'POST /api/v1/rules/apply': wrap(async (req, env) => applyRulesRange(env, await body(req))),

    'POST /api/v1/presets': wrap(async (req, env) => {
      const input = await body(req);
      const n = str(input.name, 60);
      if (!n) throw new Bad('missing_name', 'Name the layout');
      const id = newId('p');
      await env.DB.prepare('INSERT INTO presets (id, name, config, created_at) VALUES (?, ?, ?, ?)').bind(id, n, JSON.stringify(input.config || {}).slice(0, 4000), Date.now()).run();
      return ok({ id, name: n, config: input.config || {} }, 201);
    }),
    'DELETE /api/v1/presets/:id': wrap(async (req, env, ctx, { id }) => { await env.DB.prepare('DELETE FROM presets WHERE id = ?').bind(id).run(); return ok({ deleted: true }); }),

    'POST /api/v1/import': wrap(async (req, env) => ok(await importRows(env, await body(req)))),
    'POST /api/v1/import/ledger': wrap(async (req, env) => ok(await importLedger(env, await body(req)))),
    'POST /api/v1/restore': wrap(async (req, env) => {
      const input = await body(req);
      if (input.table === 'accounts') {
        const any = await env.DB.prepare('SELECT 1 FROM transactions LIMIT 1').first();
        if (any) throw new Bad('not_empty', 'Restore only works into an empty Stash (Settings, Delete everything first)');
      }
      if (input.settings) for (const [k, v] of Object.entries(input.settings)) if (['base_currency', 'tz', 'fx_manual'].includes(k)) await setMeta(env.DB, k, String(v));
      return ok(await restoreRows(env, input.table, input.rows || []));
    }),
    'GET /api/v1/export': wrap(async (req, env) => json(await exportAll(env), { headers: { 'content-disposition': `attachment; filename="stash-${new Date().toISOString().slice(0, 10)}.json"` } })),
    'GET /api/v1/export/transactions.csv': wrap(async (req, env) => new Response(await exportCsv(env), {
      headers: { 'content-type': 'text/csv; charset=utf-8', 'cache-control': 'no-store', 'content-disposition': `attachment; filename="stash-transactions-${new Date().toISOString().slice(0, 10)}.csv"` },
    })),
    'GET /api/v1/export/tables': async () => ok({ tables: TABLES }),
    'POST /api/v1/reset': wrap(async (req, env) => resetAll(env, await body(req))),

    'GET /api/v1/reports': wrap((req, env, ctx, params, url) => reports(env, url)),
    'GET /api/v1/reports/payees': wrap((req, env, ctx, params, url) => reportDetail(env, url, 'payees')),
    'GET /api/v1/reports/tags': wrap((req, env, ctx, params, url) => reportDetail(env, url, 'tags')),

    'GET /api/v1/up/accounts': wrap(async (req, env) => ok(await upAccounts(env))),
    'PUT /api/v1/up/link': wrap(async (req, env) => { const i = await body(req); return ok(await upLink(env, String(i.up_id || ''), i.account_id || null)); }),
    'POST /api/v1/up/sync': wrap(async (req, env) => { const i = await body(req); return ok(await upSync(env, { since: isDate(i.since) ? i.since : null })); }),

    'POST /api/v1/files': wrap((req, env, ctx, params, url) => putFile(env, req, url)),
    'GET /api/v1/files/:key': wrap((req, env, ctx, { key }) => getFile(env, key)),
    'DELETE /api/v1/files/:key': wrap(async (req, env, ctx, { key }) => {
      const r = await env.DB.prepare('DELETE FROM files WHERE key = ?').bind(key).run();
      if (r.meta.changes && env.FILES) await env.FILES.delete(`files/${key}`);
      return ok({ deleted: !!r.meta.changes });
    }),
  });
}
