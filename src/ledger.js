// Writing transactions: checks, currency, category lines, payees, goals, bills and rules.
// Every write of a transaction goes through here, so balances and monthly totals (kept by
// triggers in db.js) always agree with the rows.
import { runRules } from '../public/assets/rules.js';
import { isDate } from '../public/assets/dates.js';
import { baseAmount, loadFx } from './fx.js';

export const KINDS = ['expense', 'income', 'transfer'];
const MAX_CENTS = 1e13; // a hundred billion dollars is plenty
const TEXT_MAX = 500;
const NOTES_MAX = 5000;

export class Bad extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

export function newId(prefix = '') {
  const b = crypto.getRandomValues(new Uint8Array(10));
  return prefix + [...b].map((x) => (x % 36).toString(36)).join('');
}

const str = (v, max = TEXT_MAX) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const cents = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0 || n > MAX_CENTS) return null;
  return n;
};

function cleanTags(tags) {
  const list = Array.isArray(tags) ? tags : typeof tags === 'string' ? tags.split(',') : [];
  const out = [];
  for (const t of list) {
    const s = str(t, 40).replace(/^#/, '');
    if (s && !out.some((x) => x.toLowerCase() === s.toLowerCase())) out.push(s);
  }
  return out.slice(0, 20);
}

// Everything a write needs to know, read once per request (small tables only).
export async function loadContext(env, { rules = true } = {}) {
  const db = env.DB;
  const [acc, cats, bills, goals, rl, fx] = await Promise.all([
    db.prepare('SELECT id, name, currency, archived FROM accounts').all(),
    db.prepare('SELECT id, name, kind FROM categories').all(),
    db.prepare('SELECT id, name, amount_min, amount_max, match, category_id, active FROM bills WHERE active = 1').all(),
    db.prepare('SELECT id, account_id FROM goals').all(),
    rules ? db.prepare('SELECT id, active, match_all, conditions, actions, stop FROM rules WHERE active = 1 ORDER BY pos, created_at').all() : { results: [] },
    loadFx(env),
  ]);
  return {
    accounts: new Map(acc.results.map((a) => [a.id, a])),
    categories: new Map(cats.results.map((c) => [c.id, c])),
    bills: bills.results,
    goals: new Map(goals.results.map((g) => [g.id, g])),
    rules: rl.results.map((r) => ({ ...r, conditions: JSON.parse(r.conditions || '[]'), actions: JSON.parse(r.actions || '[]') })),
    fx,
  };
}

// Turns API input into a checked transaction object (not yet a row). `base` is the existing
// transaction for an edit (input then only holds the fields that change).
export function normalize(input, ctx, base = null) {
  const t = base ? { ...base, tags: [...(base.tags || [])], splits: base.splits } : {};
  const has = (k) => Object.prototype.hasOwnProperty.call(input, k);
  for (const k of ['date', 'kind', 'account_id', 'to_account_id', 'category_id', 'bill_id', 'goal_id', 'recurring_id', 'external_id', 'import_hash', 'source']) {
    if (has(k)) t[k] = input[k] === '' ? null : input[k];
  }
  if (has('amount')) t.amount = cents(input.amount);
  if (has('to_amount')) t.to_amount = input.to_amount == null || input.to_amount === '' ? null : cents(input.to_amount);
  if (has('payee')) t.payee = str(input.payee);
  if (has('description')) t.description = str(input.description);
  if (has('notes')) t.notes = String(input.notes || '').slice(0, NOTES_MAX);
  if (has('tags')) t.tags = cleanTags(input.tags);
  if (has('pending')) t.pending = input.pending ? 1 : 0;
  if (has('reconciled')) t.reconciled = input.reconciled ? 1 : 0;
  if (has('splits')) t.splits = Array.isArray(input.splits) && input.splits.length > 1 ? input.splits : null;
  t.payee = t.payee || ''; t.description = t.description || ''; t.notes = t.notes || ''; t.tags = t.tags || [];
  t.pending = t.pending ? 1 : 0; t.reconciled = t.reconciled ? 1 : 0;

  if (!isDate(t.date)) throw new Bad('bad_date', 'Give a date as YYYY-MM-DD');
  if (!KINDS.includes(t.kind)) throw new Bad('bad_kind', 'Type must be expense, income or transfer');
  if (t.amount == null) throw new Bad('bad_amount', 'Give the amount in cents (a positive whole number)');
  const acct = ctx.accounts.get(t.account_id);
  if (!acct) throw new Bad('bad_account', 'Pick an account');
  if (t.kind === 'transfer') {
    const to = ctx.accounts.get(t.to_account_id);
    if (!to) throw new Bad('bad_to_account', 'Pick the account the money goes to');
    if (to.id === acct.id) throw new Bad('same_account', 'A transfer needs two different accounts');
    if (t.to_amount == null) {
      if (to.currency !== acct.currency) throw new Bad('to_amount', `Give the amount received in ${to.currency}`);
      t.to_amount = t.amount;
    }
    t.category_id = null; t.splits = null;
  } else {
    t.to_account_id = null; t.to_amount = null;
  }
  if (t.category_id && !ctx.categories.has(t.category_id)) t.category_id = null;
  if (t.bill_id && !ctx.bills.some((b) => b.id === t.bill_id) && !(base && base.bill_id === t.bill_id)) t.bill_id = null;
  if (t.goal_id && !ctx.goals.has(t.goal_id)) t.goal_id = null;
  if (t.splits) {
    const parts = t.splits.map((s) => ({ category_id: s.category_id && ctx.categories.has(s.category_id) ? s.category_id : null, amount: cents(s.amount), note: str(s.note, 200) }));
    if (parts.some((p) => p.amount == null)) throw new Bad('bad_split', 'Each split needs an amount in cents');
    if (parts.length > 50) throw new Bad('bad_split', 'At most 50 splits');
    const sum = parts.reduce((a, p) => a + p.amount, 0);
    if (sum !== t.amount) throw new Bad('split_sum', 'The splits must add up to the amount');
    t.splits = parts; t.category_id = null;
  }
  t.currency = acct.currency;
  t.base_amount = baseAmount(t.amount, acct.currency, ctx.fx);
  return t;
}

// Rules, then bills, then the payee's usual category. Only for new transactions (and the
// "run rules" button), never silently on an edit.
export function autoFill(t, ctx, payeeCats = new Map()) {
  let out = t;
  const hits = [];
  if (ctx.rules.length) {
    const r = runRules(ctx.rules, out);
    out = r.txn; hits.push(...r.hits);
  }
  if (!out.bill_id && out.kind === 'expense') {
    const text = `${out.payee} ${out.description}`.toLowerCase();
    const bill = ctx.bills.find((b) => b.match && text.includes(b.match.toLowerCase())
      && out.amount >= Math.floor(b.amount_min * 0.95) && out.amount <= Math.ceil(b.amount_max * 1.05));
    if (bill) { out = { ...out, bill_id: bill.id }; if (!out.category_id && !out.splits && bill.category_id) out.category_id = bill.category_id; }
  }
  if (!out.category_id && !out.splits && out.kind !== 'transfer' && out.payee) {
    const c = payeeCats.get(out.payee.toLowerCase());
    if (c && ctx.categories.has(c) && ctx.categories.get(c).kind === out.kind) out = { ...out, category_id: c };
  }
  return { txn: out, hits };
}

export async function payeeCategories(env, names) {
  const uniq = [...new Set(names.filter(Boolean).map((n) => n.toLowerCase()))].slice(0, 400);
  const map = new Map();
  for (let i = 0; i < uniq.length; i += 90) {
    const chunk = uniq.slice(i, i + 90);
    const { results } = await env.DB.prepare(`SELECT name, category_id FROM payees WHERE name IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).all();
    for (const r of results) if (r.category_id) map.set(r.name.toLowerCase(), r.category_id);
  }
  return map;
}

// The statements that write one transaction (insert, or replace for an edit).
function lineStmts(db, t) {
  const out = [db.prepare('DELETE FROM lines WHERE txn_id = ?').bind(t.id)];
  if (t.kind === 'transfer') return out;
  const month = t.date.slice(0, 7);
  const parts = t.splits || [{ category_id: t.category_id, amount: t.amount, note: '' }];
  // Spread the base-currency amount over the parts so they add up exactly.
  let left = t.base_amount;
  parts.forEach((p, n) => {
    const share = n === parts.length - 1 ? left : Math.round(t.base_amount * (p.amount / (t.amount || 1)));
    left -= share;
    out.push(db.prepare('INSERT INTO lines (txn_id, n, month, kind, category_id, amount, note) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(t.id, n, month, t.kind, p.category_id || null, share, p.note || ''));
  });
  return out;
}

function goalStmts(db, t, ctx) {
  const out = [db.prepare('DELETE FROM goal_events WHERE txn_id = ?').bind(t.id)];
  if (!t.goal_id) return out;
  const g = ctx.goals.get(t.goal_id);
  const outOf = t.kind === 'expense' || (t.kind === 'transfer' && g && g.account_id && t.account_id === g.account_id);
  const amt = t.kind === 'transfer' && !outOf ? t.to_amount : t.amount;
  out.push(db.prepare('INSERT INTO goal_events (goal_id, date, amount, note, txn_id) VALUES (?, ?, ?, ?, ?)')
    .bind(t.goal_id, t.date, outOf ? -amt : amt, t.payee || t.description || '', t.id));
  return out;
}

function payeeStmt(db, t) {
  if (!t.payee) return [];
  return [db.prepare(`INSERT INTO payees (name, category_id, uses, last_date) VALUES (?, ?, 1, ?)
    ON CONFLICT(name) DO UPDATE SET uses = uses + 1, category_id = coalesce(excluded.category_id, category_id),
    last_date = max(coalesce(last_date, ''), excluded.last_date)`).bind(t.payee, t.kind === 'transfer' ? null : t.category_id || null, t.date)];
}

export function insertStmts(db, t, ctx, now = Date.now()) {
  return [
    db.prepare(`INSERT INTO transactions (id, date, kind, account_id, to_account_id, amount, to_amount, base_amount,
      payee, description, notes, tags, category_id, split, bill_id, goal_id, recurring_id, import_hash, external_id, source,
      pending, reconciled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(t.id, t.date, t.kind, t.account_id, t.to_account_id || null, t.amount, t.to_amount ?? null, t.base_amount,
        t.payee, t.description, t.notes, JSON.stringify(t.tags), t.category_id || null, t.splits ? 1 : 0,
        t.bill_id || null, t.goal_id || null, t.recurring_id || null, t.import_hash || null, t.external_id || null, t.source || null,
        t.pending, t.reconciled, now, now),
    ...lineStmts(db, t),
    ...goalStmts(db, t, ctx),
    ...payeeStmt(db, t),
  ];
}

export function updateStmts(db, t, ctx, now = Date.now()) {
  return [
    db.prepare(`UPDATE transactions SET date = ?, kind = ?, account_id = ?, to_account_id = ?, amount = ?, to_amount = ?, base_amount = ?,
      payee = ?, description = ?, notes = ?, tags = ?, category_id = ?, split = ?, bill_id = ?, goal_id = ?,
      pending = ?, reconciled = ?, updated_at = ? WHERE id = ?`)
      .bind(t.date, t.kind, t.account_id, t.to_account_id || null, t.amount, t.to_amount ?? null, t.base_amount,
        t.payee, t.description, t.notes, JSON.stringify(t.tags), t.category_id || null, t.splits ? 1 : 0,
        t.bill_id || null, t.goal_id || null, t.pending, t.reconciled, now, t.id),
    ...lineStmts(db, t),
    ...goalStmts(db, t, ctx),
    ...payeeStmt(db, t),
  ];
}

export function deleteStmts(db, id) {
  return [
    db.prepare('DELETE FROM lines WHERE txn_id = ?').bind(id),
    db.prepare('DELETE FROM goal_events WHERE txn_id = ?').bind(id),
    db.prepare('DELETE FROM transactions WHERE id = ?').bind(id),
  ];
}

// Batches of statements, a few transactions at a time (D1 runs each batch as one
// transaction; keep them modest).
export async function runBatches(db, groups, per = 40) {
  for (let i = 0; i < groups.length; i += per) {
    await db.batch(groups.slice(i, i + per).flat());
  }
}

// Reads transactions back in API shape (tags parsed, splits attached).
export async function withSplits(db, rows) {
  const out = rows.map((r) => ({ ...r, tags: JSON.parse(r.tags || '[]'), splits: null }));
  const split = out.filter((r) => r.split);
  for (let i = 0; i < split.length; i += 90) {
    const chunk = split.slice(i, i + 90);
    const { results } = await db.prepare(`SELECT txn_id, n, category_id, amount, note FROM lines WHERE txn_id IN (${chunk.map(() => '?').join(',')}) ORDER BY txn_id, n`)
      .bind(...chunk.map((r) => r.id)).all();
    const by = new Map(chunk.map((r) => [r.id, r]));
    for (const l of results) {
      const t = by.get(l.txn_id);
      (t.splits = t.splits || []).push({ category_id: l.category_id, amount: l.amount, note: l.note, base: true });
    }
  }
  // Split lines hold base-currency amounts; for same-currency accounts they equal the
  // transaction's own. For others, scale back to the account currency for editing.
  for (const t of split) {
    if (!t.splits) continue;
    const baseSum = t.splits.reduce((a, s) => a + s.amount, 0) || 1;
    let left = t.amount;
    t.splits = t.splits.map((s, i, arr) => {
      const amt = i === arr.length - 1 ? left : Math.round(t.amount * (s.amount / baseSum));
      left -= amt;
      return { category_id: s.category_id, amount: amt, note: s.note };
    });
  }
  return out;
}
