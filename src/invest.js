// Investments API (/api/v1/invest/*): securities and their prices, portfolios, trades,
// classifications. The page does the maths (public/assets/perf.js); the Worker stores
// things, fetches prices and keeps the cash side in step: a buy or sell is a transfer between
// the cash account and the portfolio's own account, a dividend is income, a fee is spending.
import { json } from './lib/http.js';
import { Bad, newId, loadContext, normalize, insertStmts, deleteStmts } from './ledger.js';
import { isDate, addDays, today as todayIn, DEFAULT_TZ } from '../public/assets/dates.js';
import { TRADE_TYPES, TRADE_LABEL, cashEffect } from '../public/assets/perf.js';
import { FEEDS, fetchPrices, searchSecurities, storePrices, readPrices } from './prices.js';

const KINDS = ['share', 'etf', 'fund', 'crypto', 'bond', 'index', 'fx', 'other'];
const str = (v, max = 120) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, max);
const ccy = (v) => (/^[A-Z]{3}$/.test(String(v || '').toUpperCase()) ? String(v).toUpperCase() : null);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const num = (v) => (v === '' || v == null ? null : Number.isFinite(Number(v)) ? Number(v) : undefined);
const cents = (v, { neg = false } = {}) => {
  if (v === '' || v == null) return 0;
  const n = Number(v);
  return Number.isInteger(n) && Math.abs(n) <= 1e13 && (neg || n >= 0) ? n : undefined;
};
const REFRESH_PER_CALL = 25; // Workers Free allows 50 outside requests per request
const STALE_MS = 30 * 60e3;

async function meta(db, keys) {
  const rows = (await db.prepare(`SELECT key, value FROM meta WHERE key IN (${keys.map(() => '?').join(',')})`).bind(...keys).all()).results;
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}
const setMeta = (db, key, value) => db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').bind(key, value);
async function baseInfo(db) {
  const m = await meta(db, ['base_currency', 'tz']);
  return { base: m.base_currency || 'AUD', tz: m.tz || DEFAULT_TZ };
}

// ---------- Securities ----------
function checkSecurity(input, old) {
  const s = {};
  if (has(input, 'name') || !old) { s.name = str(input.name, 120); if (!s.name) throw new Bad('missing_name', 'Give the security a name'); }
  if (has(input, 'kind')) { if (!KINDS.includes(input.kind)) throw new Bad('bad_kind', 'Unknown kind'); s.kind = input.kind; }
  if (has(input, 'ticker')) s.ticker = str(input.ticker, 30) || null;
  if (has(input, 'isin')) s.isin = str(input.isin, 12).toUpperCase() || null;
  if (has(input, 'currency') || !old) { s.currency = ccy(input.currency || 'AUD'); if (!s.currency) throw new Bad('bad_currency', 'Use a three-letter currency code'); }
  if (has(input, 'exchange')) s.exchange = str(input.exchange, 60) || null;
  if (has(input, 'feed')) { if (!FEEDS.includes(input.feed)) throw new Bad('bad_feed', 'Unknown price feed'); s.feed = input.feed; }
  if (has(input, 'feed_ticker')) s.feed_ticker = str(input.feed_ticker, 60) || null;
  if (has(input, 'split_adjusted')) s.split_adjusted = input.split_adjusted ? 1 : 0;
  if (has(input, 'watch')) s.watch = input.watch ? 1 : 0;
  if (has(input, 'archived')) s.archived = input.archived ? 1 : 0;
  if (has(input, 'notes')) s.notes = String(input.notes || '').slice(0, 2000);
  if (!old && !s.feed) s.feed = 'yahoo';
  if (s.feed === 'manual' || s.feed === 'coingecko' || s.feed === 'frankfurter') s.split_adjusted = 0;
  if (has(input, 'feed') || has(input, 'feed_ticker') || has(input, 'ticker')) { s.checked_at = null; s.feed_error = null; }
  return s;
}

async function createSecurity(db, input) {
  const s = checkSecurity(input, null);
  const id = newId('s');
  const now = Date.now();
  const cols = Object.keys(s);
  await db.prepare(`INSERT INTO securities (id, ${cols.join(', ')}, created_at, updated_at) VALUES (?, ${cols.map(() => '?').join(', ')}, ?, ?)`)
    .bind(id, ...cols.map((c) => s[c]), now, now).run();
  return db.prepare('SELECT * FROM securities WHERE id = ?').bind(id).first();
}

// The hidden exchange-rate "security" for a currency (price = base currency per 1 unit).
async function fxSecurity(db, currency, base) {
  if (currency === base) return null;
  const found = await db.prepare(`SELECT * FROM securities WHERE kind = 'fx' AND ticker = ?`).bind(currency).first();
  if (found) return found;
  return createSecurity(db, { name: `${currency} in ${base}`, kind: 'fx', ticker: currency, currency: base, feed: 'frankfurter', feed_ticker: currency });
}

// ---------- Prices ----------
// Fetches what's missing for stale securities: the whole history for a new one (from a week
// before its first trade, or 10 years), else from a few days before the last close.
async function refresh(env, input) {
  const db = env.DB;
  const { base, tz } = await baseInfo(db);
  const today = todayIn(tz);
  const now = Date.now();
  const ids = Array.isArray(input.ids) ? input.ids.map(String).slice(0, 200) : null;
  const all = (await db.prepare(`SELECT * FROM securities WHERE archived = 0 AND feed != 'manual'`).all()).results;
  // Only what's held, watched, used as a benchmark, or an exchange rate in use.
  const m = await meta(db, ['invest_benchmark']);
  const used = new Set((await db.prepare('SELECT DISTINCT security_id FROM trades WHERE security_id IS NOT NULL').all()).results.map((r) => r.security_id));
  const foreign = new Set(all.filter((s) => s.kind !== 'fx' && (used.has(s.id) || s.watch) && s.currency !== base).map((s) => s.currency));
  const wanted = all.filter((s) => (ids ? ids.includes(s.id) : used.has(s.id) || s.watch || s.id === m.invest_benchmark || (s.kind === 'fx' && foreign.has(s.ticker))));
  const stale = wanted.filter((s) => input.force || !s.checked_at || now - s.checked_at > STALE_MS)
    .sort((a, b) => (a.checked_at || 0) - (b.checked_at || 0));
  const batch = stale.slice(0, REFRESH_PER_CALL);
  const firstTrade = new Map((await db.prepare('SELECT security_id, min(date) AS d FROM trades WHERE security_id IS NOT NULL GROUP BY security_id').all()).results.map((r) => [r.security_id, r.d]));
  const results = await Promise.all(batch.map(async (s) => {
    const from = s.price_date ? addDays(s.price_date, -5) : addDays(firstTrade.get(s.id) || addDays(today, -3650), -7);
    try {
      const r = await fetchPrices(s, from, today, env, base);
      return { s, r };
    } catch (err) {
      return { s, err: String(err.message || err).slice(0, 300) };
    }
  }));
  const stmts = [];
  let updated = 0;
  const errors = [];
  for (const { s, r, err } of results) {
    if (err) {
      errors.push({ id: s.id, name: s.name, error: err });
      stmts.push(db.prepare('UPDATE securities SET checked_at = ?, feed_error = ? WHERE id = ?').bind(now, err, s.id));
      continue;
    }
    const rows = r.rows;
    stmts.push(...await storePrices(db, s.id, rows));
    const last = rows[rows.length - 1];
    const prev = rows.length > 1 ? rows[rows.length - 2] : null;
    const patch = { checked_at: now, feed_error: null };
    if (last && (!s.price_date || last[0] >= s.price_date)) { patch.price = last[1]; patch.price_date = last[0]; patch.prev_price = prev ? prev[1] : s.prev_price; }
    if (r.currency && !s.price_date && r.currency !== s.currency) patch.currency = r.currency; // first fetch: trust the exchange
    if (r.exchange && !s.exchange) patch.exchange = r.exchange;
    if (r.splits || r.dividends) {
      const ev = { ...(s.events ? JSON.parse(s.events) : {}) };
      const merge = (key, list) => {
        const byDate = new Map((ev[key] || []).map((e) => [e.date, e]));
        for (const e of list || []) byDate.set(e.date, e);
        ev[key] = [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : 1)).slice(-80);
      };
      merge('splits', r.splits); merge('dividends', r.dividends);
      patch.events = JSON.stringify(ev);
    }
    const cols = Object.keys(patch);
    stmts.push(db.prepare(`UPDATE securities SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).bind(...cols.map((c) => patch[c]), s.id));
    if (rows.length) updated++;
  }
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
  return { checked: batch.length, updated, left: stale.length - batch.length, errors };
}

// ---------- Portfolios ----------
async function createPortfolio(env, input) {
  const db = env.DB;
  const name = str(input.name, 120);
  if (!name) throw new Bad('missing_name', 'Give the portfolio a name');
  const { base } = await baseInfo(db);
  let currency = ccy(input.currency) || base;
  let cash = null;
  if (input.cash_account_id) {
    cash = await db.prepare('SELECT id, currency FROM accounts WHERE id = ?').bind(String(input.cash_account_id)).first();
    if (!cash) throw new Bad('bad_cash_account', 'Pick the account trades are paid from');
    currency = cash.currency;
  }
  const now = Date.now();
  const id = newId('p'), accountId = newId('a');
  const pos = ((await db.prepare('SELECT max(pos) AS p FROM accounts').first())?.p ?? -1) + 1;
  await db.batch([
    db.prepare(`INSERT INTO accounts (id, name, kind, currency, opening_balance, balance, institution, notes, net_worth, archived, pos, created_at, updated_at)
      VALUES (?, ?, 'investment', ?, 0, 0, ?, 'Portfolio: shown at market value.', 1, 0, ?, ?, ?)`).bind(accountId, name, currency, str(input.institution, 80) || null, pos, now, now),
    db.prepare(`INSERT INTO portfolios (id, name, account_id, cash_account_id, currency, notes, pos, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(id, name, accountId, cash ? cash.id : null, currency, String(input.notes || '').slice(0, 2000), pos, now, now),
  ]);
  return db.prepare('SELECT * FROM portfolios WHERE id = ?').bind(id).first();
}

async function updatePortfolio(env, id, input) {
  const db = env.DB;
  const p = await db.prepare('SELECT * FROM portfolios WHERE id = ?').bind(id).first();
  if (!p) return null;
  const stmts = [];
  if (has(input, 'name')) {
    const name = str(input.name, 120);
    if (!name) throw new Bad('missing_name', 'Give the portfolio a name');
    stmts.push(db.prepare('UPDATE portfolios SET name = ? WHERE id = ?').bind(name, id), db.prepare('UPDATE accounts SET name = ? WHERE id = ?').bind(name, p.account_id));
  }
  if (has(input, 'cash_account_id')) {
    const cid = input.cash_account_id ? String(input.cash_account_id) : null;
    if (cid) {
      const cash = await db.prepare('SELECT currency FROM accounts WHERE id = ?').bind(cid).first();
      if (!cash) throw new Bad('bad_cash_account', 'Pick the account trades are paid from');
      if (cash.currency !== p.currency) throw new Bad('currency_mismatch', `Pick an account in ${p.currency}`);
    }
    // Later trades use the new account; earlier cash entries stay where they are.
    stmts.push(db.prepare('UPDATE portfolios SET cash_account_id = ? WHERE id = ?').bind(cid, id));
  }
  if (has(input, 'archived')) stmts.push(db.prepare('UPDATE portfolios SET archived = ? WHERE id = ?').bind(input.archived ? 1 : 0, id), db.prepare('UPDATE accounts SET archived = ? WHERE id = ?').bind(input.archived ? 1 : 0, p.account_id));
  if (has(input, 'notes')) stmts.push(db.prepare('UPDATE portfolios SET notes = ? WHERE id = ?').bind(String(input.notes || '').slice(0, 2000), id));
  if (stmts.length) await db.batch([...stmts, db.prepare('UPDATE portfolios SET updated_at = ? WHERE id = ?').bind(Date.now(), id)]);
  return db.prepare('SELECT * FROM portfolios WHERE id = ?').bind(id).first();
}

async function deletePortfolio(env, id) {
  const db = env.DB;
  const p = await db.prepare('SELECT * FROM portfolios WHERE id = ?').bind(id).first();
  if (!p) return false;
  const moved = await db.prepare('SELECT 1 FROM trades WHERE to_portfolio_id = ? LIMIT 1').bind(id).first();
  if (moved) throw new Bad('has_moves', 'Shares were moved into this portfolio from another one. Delete those moves first.');
  const trades = (await db.prepare('SELECT id, txn_id FROM trades WHERE portfolio_id = ?').bind(id).all()).results;
  const stmts = [];
  for (const t of trades) if (t.txn_id) stmts.push(...deleteStmts(db, t.txn_id));
  stmts.push(db.prepare('DELETE FROM trades WHERE portfolio_id = ?').bind(id));
  // Anything else in the portfolio's own account (hand-made transfers) goes too.
  const rest = (await db.prepare('SELECT id FROM transactions WHERE account_id = ? OR to_account_id = ?').bind(p.account_id, p.account_id).all()).results;
  for (const r of rest) stmts.push(...deleteStmts(db, r.id));
  stmts.push(db.prepare('DELETE FROM account_months WHERE account_id = ?').bind(p.account_id));
  stmts.push(db.prepare('DELETE FROM tax_assign WHERE item_id = ?').bind(p.account_id));
  stmts.push(db.prepare('DELETE FROM accounts WHERE id = ?').bind(p.account_id));
  stmts.push(db.prepare('DELETE FROM portfolios WHERE id = ?').bind(id));
  for (let i = 0; i < stmts.length; i += 90) await db.batch(stmts.slice(i, i + 90));
  return true;
}

// ---------- Trades ----------
function checkTrade(input, old, ports, secs) {
  const t = old ? { ...old } : { shares: 0, amount: 0, fees: 0, taxes: 0, franking: 0, fx: 1, ratio: null, note: '', to_portfolio_id: null, security_id: null };
  for (const k of ['portfolio_id', 'security_id', 'date', 'type', 'to_portfolio_id', 'import_hash', 'source']) if (has(input, k)) t[k] = input[k] === '' ? null : input[k];
  for (const k of ['amount', 'fees', 'taxes', 'franking']) if (has(input, k)) {
    const v = cents(input[k]);
    if (v === undefined) throw new Bad('bad_' + k, `Give the ${k} in cents (a whole number, not negative)`);
    t[k] = v;
  }
  for (const k of ['shares', 'fx', 'ratio']) if (has(input, k)) {
    const v = num(input[k]);
    if (v === undefined || (v != null && v < 0)) throw new Bad('bad_' + k, `Check the ${k}`);
    t[k] = v;
  }
  if (has(input, 'note')) t.note = String(input.note || '').slice(0, 1000);
  if (!TRADE_TYPES.includes(t.type)) throw new Bad('bad_type', 'Unknown trade type');
  if (!isDate(t.date)) throw new Bad('bad_date', 'Give a date as YYYY-MM-DD');
  if (!ports.has(t.portfolio_id)) throw new Bad('bad_portfolio', 'Pick a portfolio');
  const needsSec = t.type !== 'fee';
  if (t.security_id && !secs.has(t.security_id)) throw new Bad('bad_security', 'Pick a security');
  if (needsSec && !t.security_id) throw new Bad('missing_security', 'Pick a security');
  t.shares = Math.round((t.shares || 0) * 1e8) / 1e8;
  if (['buy', 'sell', 'deliver_in', 'deliver_out', 'move'].includes(t.type) && !(t.shares > 0)) throw new Bad('bad_shares', 'Give the number of shares');
  if (t.type === 'split' && !(t.ratio > 0)) throw new Bad('bad_ratio', 'Give the split ratio (2 for 2-for-1)');
  if (t.type === 'move') {
    if (!ports.has(t.to_portfolio_id) || t.to_portfolio_id === t.portfolio_id) throw new Bad('bad_to_portfolio', 'Pick the portfolio the shares move to');
  } else t.to_portfolio_id = null;
  if (!(t.fx > 0)) t.fx = 1;
  if (t.type !== 'split') t.ratio = null;
  if (t.type === 'split' || t.type === 'move') { t.amount = 0; t.fees = 0; t.taxes = 0; }
  if (t.type !== 'dividend') t.franking = 0;
  return t;
}

// The Stash transaction for a trade's cash side, or null.
function cashTxn(t, p, sec, ctx, cats) {
  if (!p.cash_account_id || !ctx.accounts.has(p.cash_account_id)) return null;
  const money = cashEffect(t);
  if (!money) return null;
  const label = sec ? sec.ticker || sec.name : '';
  const qty = t.shares ? `${+t.shares.toFixed(8)} × ${label}` : label;
  const base = { date: t.date, notes: t.note || '', source: 'invest', tags: [] };
  let input;
  if (t.type === 'buy' || t.type === 'sell') {
    const out = t.type === 'buy';
    input = { ...base, kind: 'transfer', account_id: out ? p.cash_account_id : p.account_id, to_account_id: out ? p.account_id : p.cash_account_id, amount: Math.abs(money), payee: `${TRADE_LABEL[t.type]} ${label}`, description: qty };
  } else if (t.type === 'dividend') {
    if (money > 0) return null; // taxes more than the dividend: nothing paid
    input = { ...base, kind: 'income', account_id: p.cash_account_id, amount: -money, payee: `Dividend ${label}`, description: t.franking ? `Franking credits ${(t.franking / 100).toFixed(2)}` : '', category_id: cats.dividends };
  } else if (t.type === 'fee') {
    input = { ...base, kind: 'expense', account_id: p.cash_account_id, amount: money, payee: `Fee ${label || p.name}`.trim(), description: '', category_id: cats.fees };
  } else return null;
  const n = normalize(input, ctx);
  n.id = newId('t');
  return n;
}

// The categories cash sides use, made when first needed.
async function investCategories(db) {
  const rows = (await db.prepare(`SELECT id, name, kind FROM categories WHERE (name = 'Dividends' AND kind = 'income') OR (name = 'Investment fees' AND kind = 'expense')`).all()).results;
  const find = (n) => rows.find((r) => r.name === n);
  const now = Date.now();
  const stmts = [];
  const out = {};
  for (const [key, name, kind] of [['dividends', 'Dividends', 'income'], ['fees', 'Investment fees', 'expense']]) {
    const f = find(name);
    if (f) out[key] = f.id;
    else {
      out[key] = newId('c');
      stmts.push(db.prepare(`INSERT INTO categories (id, name, kind, pos, created_at, updated_at) VALUES (?, ?, ?, 999, ?, ?)`).bind(out[key], name, kind, now, now));
    }
  }
  if (stmts.length) await db.batch(stmts);
  return out;
}

async function tradeContext(env) {
  const db = env.DB;
  const [ports, secs, ctx, cats] = await Promise.all([
    db.prepare('SELECT * FROM portfolios').all().then((r) => new Map(r.results.map((p) => [p.id, p]))),
    db.prepare('SELECT id, name, ticker, currency FROM securities').all().then((r) => new Map(r.results.map((s) => [s.id, s]))),
    loadContext(env, { rules: false }),
    investCategories(db),
  ]);
  ctx.categories = new Map([...ctx.categories, [cats.dividends, { id: cats.dividends, kind: 'income' }], [cats.fees, { id: cats.fees, kind: 'expense' }]]);
  return { ports, secs, ctx, cats };
}

function tradeStmts(db, t, tc, now, { cash = true } = {}) {
  const p = tc.ports.get(t.portfolio_id);
  const tx = cash ? cashTxn(t, p, tc.secs.get(t.security_id), tc.ctx, tc.cats) : null;
  t.txn_id = tx ? tx.id : null;
  return [
    db.prepare(`INSERT INTO trades (id, portfolio_id, security_id, date, type, shares, amount, fees, taxes, franking, fx, ratio, to_portfolio_id, txn_id, note, import_hash, source, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .bind(t.id, t.portfolio_id, t.security_id || null, t.date, t.type, t.shares, t.amount, t.fees, t.taxes, t.franking, t.fx, t.ratio ?? null,
        t.to_portfolio_id || null, t.txn_id, t.note || '', t.import_hash || null, t.source || null, t.created_at || now, now),
    ...(tx ? insertStmts(db, tx, tc.ctx, now) : []),
  ];
}

async function createTrades(env, input) {
  const db = env.DB;
  const list = Array.isArray(input.trades) ? input.trades : [input];
  if (list.length > 200) throw new Bad('too_many', 'At most 200 trades at a time');
  const tc = await tradeContext(env);
  const now = Date.now();
  const out = [];
  const groups = [];
  for (const raw of list) {
    const t = checkTrade(raw, null, tc.ports, tc.secs);
    t.id = newId('i');
    groups.push(tradeStmts(db, t, tc, now, { cash: raw.cash !== false }));
    out.push(t);
  }
  for (let i = 0; i < groups.length; i += 25) await db.batch(groups.slice(i, i + 25).flat());
  return out;
}

async function updateTrade(env, id, input) {
  const db = env.DB;
  const old = await db.prepare('SELECT * FROM trades WHERE id = ?').bind(id).first();
  if (!old) return null;
  const tc = await tradeContext(env);
  const t = checkTrade(input, old, tc.ports, tc.secs);
  const keepCash = has(input, 'cash') ? input.cash !== false : !!old.txn_id || !tc.ports.get(old.portfolio_id).cash_account_id;
  await db.batch([
    ...(old.txn_id ? deleteStmts(db, old.txn_id) : []),
    db.prepare('DELETE FROM trades WHERE id = ?').bind(id),
    ...tradeStmts(db, { ...t, id, created_at: old.created_at }, tc, Date.now(), { cash: keepCash }),
  ]);
  return db.prepare('SELECT * FROM trades WHERE id = ?').bind(id).first();
}

async function deleteTrades(env, ids) {
  const db = env.DB;
  const stmts = [];
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const rows = (await db.prepare(`SELECT id, txn_id FROM trades WHERE id IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).all()).results;
    for (const r of rows) { if (r.txn_id) stmts.push(...deleteStmts(db, r.txn_id)); stmts.push(db.prepare('DELETE FROM trades WHERE id = ?').bind(r.id)); }
  }
  for (let i = 0; i < stmts.length; i += 90) await db.batch(stmts.slice(i, i + 90));
  return stmts.length;
}

// ---------- Import ----------
// rows: [{ date, type, ticker, isin, name, shares, price, amount, fees, taxes, franking, currency, fx, ratio, note }]
// Securities are matched by ISIN, then ticker (with or without .AX), then name; unknown ones
// are made (Yahoo feed; a bare ticker in an AUD portfolio gets .AX). Rows already imported
// (same date, type, security, shares and amount) are skipped.
async function importTrades(env, input) {
  const db = env.DB;
  const pid = String(input.portfolio_id || '');
  const p = await db.prepare('SELECT * FROM portfolios WHERE id = ?').bind(pid).first();
  if (!p) throw new Bad('bad_portfolio', 'Pick a portfolio');
  const rows = Array.isArray(input.rows) ? input.rows.slice(0, 500) : [];
  const dry = !!input.dry_run;
  const secs = (await db.prepare(`SELECT * FROM securities WHERE kind != 'fx'`).all()).results;
  const norm = (s) => String(s || '').toUpperCase().replace(/\.(AX|ASX|AU)$/, '');
  const findSec = (r) => (r.isin && secs.find((s) => s.isin && s.isin === String(r.isin).toUpperCase()))
    || (r.ticker && secs.find((s) => s.ticker && norm(s.ticker) === norm(r.ticker)))
    || (r.name && secs.find((s) => s.name.toLowerCase() === String(r.name).toLowerCase()));
  const made = [];
  const prepared = [];
  const problems = [];
  for (const [i, r] of rows.entries()) {
    try {
      const type = String(r.type || '');
      if (!TRADE_TYPES.includes(type)) throw new Bad('bad_type', `Unknown type "${type}"`);
      let sec = type === 'fee' && !r.ticker && !r.isin && !r.name ? null : findSec(r);
      if (!sec && type !== 'fee') {
        const ticker = str(r.ticker, 30).toUpperCase();
        if (!ticker && !r.name) throw new Bad('missing_security', 'No ticker or name');
        const feedTicker = ticker && !ticker.includes('.') && /^[A-Z0-9]{2,6}$/.test(ticker) && p.currency === 'AUD' && (r.currency || 'AUD') === 'AUD' ? `${ticker}.AX` : ticker || null;
        const fresh = { id: `new:${made.length}`, name: str(r.name, 120) || ticker, ticker: ticker || null, isin: r.isin ? String(r.isin).toUpperCase() : null, currency: ccy(r.currency) || p.currency, feed: feedTicker ? 'yahoo' : 'manual', feed_ticker: feedTicker };
        made.push(fresh); secs.push(fresh); sec = fresh;
      }
      const shares = Number(r.shares) || 0;
      let amount = r.amount != null && r.amount !== '' ? Math.round(Math.abs(Number(r.amount))) : Math.round(Math.abs(shares * Number(r.price || 0) * 100 * (Number(r.fx) || 1)));
      if (!Number.isFinite(amount)) amount = 0;
      const t = {
        i, portfolio_id: pid, security_id: sec ? sec.id : null, date: r.date, type, shares: Math.abs(shares), amount,
        fees: Math.round(Math.abs(Number(r.fees) || 0)), taxes: Math.round(Math.abs(Number(r.taxes) || 0)), franking: Math.round(Math.abs(Number(r.franking) || 0)),
        fx: Number(r.fx) > 0 ? Number(r.fx) : 1, ratio: Number(r.ratio) > 0 ? Number(r.ratio) : null, note: str(r.note, 300), source: 'import',
      };
      if (!isDate(t.date)) throw new Bad('bad_date', 'Bad date');
      t.import_hash = `${t.date}|${t.type}|${sec ? norm(sec.ticker || sec.name) : ''}|${t.shares}|${t.amount}`;
      prepared.push(t);
    } catch (err) {
      problems.push({ i, error: err.message });
    }
  }
  // Already there?
  const hashes = prepared.map((t) => t.import_hash);
  const seen = new Set();
  for (let i = 0; i < hashes.length; i += 90) {
    const chunk = hashes.slice(i, i + 90);
    for (const r of (await db.prepare(`SELECT import_hash FROM trades WHERE portfolio_id = ? AND import_hash IN (${chunk.map(() => '?').join(',')})`).bind(pid, ...chunk).all()).results) seen.add(r.import_hash);
  }
  const fresh = [];
  const inFile = new Map();
  for (const t of prepared) {
    // The same row twice in one file is two real trades: number the repeats.
    const n = inFile.get(t.import_hash) || 0;
    inFile.set(t.import_hash, n + 1);
    if (n) t.import_hash += `#${n}`;
    t.duplicate = seen.has(t.import_hash);
    if (!t.duplicate) fresh.push(t);
  }
  if (dry) return { preview: prepared, new_securities: made, problems };
  const skip = new Set((input.skip || []).map(Number));
  const ids = new Map();
  for (const s of made) {
    if (!fresh.some((t) => t.security_id === s.id && !skip.has(t.i))) continue;
    const real = await createSecurity(db, { name: s.name, ticker: s.ticker, isin: s.isin, currency: s.currency, feed: s.feed, feed_ticker: s.feed_ticker });
    ids.set(s.id, real.id);
  }
  const list = fresh.filter((t) => !skip.has(t.i)).map((t) => ({ ...t, security_id: ids.get(t.security_id) || t.security_id, cash: input.cash !== false }));
  for (let i = 0; i < list.length; i += 200) await createTrades(env, { trades: list.slice(i, i + 200) });
  return { imported: list.length, duplicates: prepared.length - fresh.length, securities_made: ids.size, problems };
}

// ---------- Taxonomies ----------
async function saveTaxonomy(env, id, input) {
  const db = env.DB;
  const name = str(input.name, 80);
  if (!name) throw new Bad('missing_name', 'Name the classification');
  const now = Date.now();
  const classes = Array.isArray(input.classes) ? input.classes.slice(0, 300) : [];
  const assign = Array.isArray(input.assign) ? input.assign.slice(0, 2000) : [];
  const known = new Set(classes.map((c) => String(c.id)));
  const stmts = [];
  if (!id) {
    id = newId('x');
    stmts.push(db.prepare('INSERT INTO taxonomies (id, name, pos, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').bind(id, name, Number(input.pos) || 0, now, now));
  } else {
    const old = await db.prepare('SELECT id FROM taxonomies WHERE id = ?').bind(id).first();
    if (!old) return null;
    stmts.push(db.prepare('UPDATE taxonomies SET name = ?, updated_at = ? WHERE id = ?').bind(name, now, id));
  }
  stmts.push(db.prepare('DELETE FROM tax_classes WHERE taxonomy_id = ?').bind(id), db.prepare('DELETE FROM tax_assign WHERE taxonomy_id = ?').bind(id));
  classes.forEach((c, i) => {
    const t = c.target === '' || c.target == null ? null : Number(c.target);
    stmts.push(db.prepare('INSERT INTO tax_classes (id, taxonomy_id, parent_id, name, color, target, pos) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(String(c.id).slice(0, 40), id, c.parent_id && known.has(String(c.parent_id)) ? String(c.parent_id) : null, str(c.name, 80) || 'Class', str(c.color, 20) || null,
        t != null && Number.isFinite(t) ? Math.max(0, Math.min(1, t)) : null, i));
  });
  for (const a of assign) {
    if (!known.has(String(a.class_id))) continue;
    const w = Number(a.weight);
    stmts.push(db.prepare('INSERT OR REPLACE INTO tax_assign (taxonomy_id, class_id, item_id, weight) VALUES (?, ?, ?, ?)')
      .bind(id, String(a.class_id), String(a.item_id).slice(0, 40), Number.isFinite(w) ? Math.max(0, Math.min(1, w)) : 1));
  }
  for (let i = 0; i < stmts.length; i += 90) await db.batch(stmts.slice(i, i + 90));
  return { id };
}

// Ready-made classifications to start from.
const TEMPLATES = {
  asset_class: { name: 'Asset classes', classes: [['eq', 'Shares', 0.7], ['fi', 'Bonds', 0.2], ['cash', 'Cash', 0.1], ['prop', 'Property', 0], ['alt', 'Crypto and other', 0]] },
  region: { name: 'Regions', classes: [['au', 'Australia', 0.4], ['us', 'United States', 0.35], ['dev', 'Other developed', 0.15], ['em', 'Emerging markets', 0.1]] },
  sector: { name: 'Sectors (GICS)', classes: ['Energy', 'Materials', 'Industrials', 'Consumer discretionary', 'Consumer staples', 'Health care', 'Financials', 'Information technology', 'Communication services', 'Utilities', 'Real estate'].map((n, i) => [`g${i}`, n, null]) },
};

// ---------- Routes ----------
export function investRoutes({ ok, nf, wrap, body }) {
  return {
    'GET /api/v1/invest': wrap(async (req, env) => {
      const db = env.DB;
      const q = (sql) => db.prepare(sql).all().then((r) => r.results);
      const [securities, portfolios, trades, taxonomies, classes, assign, m] = await Promise.all([
        q('SELECT * FROM securities ORDER BY archived, name'),
        q('SELECT * FROM portfolios ORDER BY archived, pos, name'),
        q('SELECT * FROM trades ORDER BY date, created_at'),
        q('SELECT * FROM taxonomies ORDER BY pos, name'),
        q('SELECT * FROM tax_classes ORDER BY taxonomy_id, pos'),
        q('SELECT * FROM tax_assign'),
        meta(db, ['invest_benchmark']),
      ]);
      return ok({
        securities: securities.map((s) => ({ ...s, events: s.events ? JSON.parse(s.events) : null })), portfolios, trades, taxonomies, classes, assign,
        benchmark: m.invest_benchmark || null, keys: { eodhd: !!env.EODHD_KEY, alphavantage: !!env.ALPHAVANTAGE_KEY },
      });
    }),
    'GET /api/v1/invest/prices': wrap(async (req, env, ctx, params, url) => {
      const ids = (url.searchParams.get('ids') || '').split(',').filter(Boolean).slice(0, 200);
      const from = isDate(url.searchParams.get('from')) ? url.searchParams.get('from') : null;
      return ok(await readPrices(env.DB, ids, from));
    }),
    'POST /api/v1/invest/refresh': wrap(async (req, env) => ok(await refresh(env, await body(req)))),
    'GET /api/v1/invest/search': wrap(async (req, env, ctx, params, url) => {
      const q = str(url.searchParams.get('q'), 60);
      if (q.length < 1) return ok([]);
      return ok(await searchSecurities(q));
    }),
    'PUT /api/v1/invest/settings': wrap(async (req, env) => {
      const input = await body(req);
      const stmts = [];
      if (has(input, 'benchmark')) stmts.push(setMeta(env.DB, 'invest_benchmark', input.benchmark ? String(input.benchmark) : ''));
      // Market value of each portfolio (and its month ends), worked out by the page: used for
      // net worth on the overview, which doesn't load prices itself.
      if (has(input, 'values') && input.values && typeof input.values === 'object') {
        const clean = {};
        for (const [acct, v] of Object.entries(input.values).slice(0, 100)) {
          if (!v || !Number.isFinite(Number(v.now))) continue;
          const months = {};
          for (const [mo, c] of Object.entries(v.months || {}).slice(-240)) if (/^\d{4}-\d{2}$/.test(mo) && Number.isFinite(Number(c))) months[mo] = Math.round(Number(c));
          clean[String(acct).slice(0, 40)] = { now: Math.round(Number(v.now)), months };
        }
        stmts.push(setMeta(env.DB, 'invest_values', JSON.stringify({ at: Date.now(), values: clean })));
      }
      if (stmts.length) await env.DB.batch(stmts);
      return ok({ ok: true });
    }),

    'POST /api/v1/invest/securities': wrap(async (req, env) => {
      const input = await body(req);
      const db = env.DB;
      const s = await createSecurity(db, input);
      const { base } = await baseInfo(db);
      if (s.currency !== base) await fxSecurity(db, s.currency, base);
      return ok(s, 201);
    }),
    'PATCH /api/v1/invest/securities/:id': wrap(async (req, env, ctx, { id }) => {
      const db = env.DB;
      const old = await db.prepare('SELECT * FROM securities WHERE id = ?').bind(id).first();
      if (!old) return nf('security');
      const s = checkSecurity(await body(req), old);
      const cols = Object.keys(s);
      if (cols.length) await db.prepare(`UPDATE securities SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).bind(...cols.map((c) => s[c]), Date.now(), id).run();
      const { base } = await baseInfo(db);
      if (s.currency && s.currency !== base) await fxSecurity(db, s.currency, base);
      return ok(await db.prepare('SELECT * FROM securities WHERE id = ?').bind(id).first());
    }),
    'DELETE /api/v1/invest/securities/:id': wrap(async (req, env, ctx, { id }) => {
      const db = env.DB;
      const used = await db.prepare('SELECT 1 FROM trades WHERE security_id = ? LIMIT 1').bind(id).first();
      if (used) throw new Bad('has_trades', 'This security has trades. Delete them first, or archive the security.');
      await db.batch([
        db.prepare('DELETE FROM price_years WHERE security_id = ?').bind(id),
        db.prepare('DELETE FROM tax_assign WHERE item_id = ?').bind(id),
        db.prepare('DELETE FROM securities WHERE id = ?').bind(id),
      ]);
      return ok({ deleted: true });
    }),
    // Prices typed in or imported: rows [{ date, close }]; clear: true wipes the history first.
    'POST /api/v1/invest/securities/:id/prices': wrap(async (req, env, ctx, { id }) => {
      const db = env.DB;
      const sec = await db.prepare('SELECT * FROM securities WHERE id = ?').bind(id).first();
      if (!sec) return nf('security');
      const input = await body(req);
      const rows = (Array.isArray(input.rows) ? input.rows : []).slice(0, 20000)
        .map((r) => [r.date, Number(r.close)]).filter(([d, c]) => isDate(d) && Number.isFinite(c) && c > 0).sort((a, b) => (a[0] < b[0] ? -1 : 1));
      const stmts = [];
      if (input.clear) stmts.push(db.prepare('DELETE FROM price_years WHERE security_id = ?').bind(id));
      if (input.clear) await db.batch(stmts.splice(0));
      stmts.push(...await storePrices(db, id, rows));
      const last = rows[rows.length - 1];
      if (last && (!sec.price_date || last[0] >= sec.price_date || input.clear)) {
        const before = rows.length > 1 ? rows[rows.length - 2][1] : (sec.price_date && sec.price_date < last[0] && !input.clear ? sec.price : sec.prev_price);
        stmts.push(db.prepare('UPDATE securities SET price = ?, prev_price = ?, price_date = ? WHERE id = ?').bind(last[1], before ?? null, last[0], id));
      }
      for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
      return ok({ stored: rows.length });
    }),

    'POST /api/v1/invest/portfolios': wrap(async (req, env) => ok(await createPortfolio(env, await body(req)), 201)),
    'PATCH /api/v1/invest/portfolios/:id': wrap(async (req, env, ctx, { id }) => {
      const p = await updatePortfolio(env, id, await body(req));
      return p ? ok(p) : nf('portfolio');
    }),
    'DELETE /api/v1/invest/portfolios/:id': wrap(async (req, env, ctx, { id }) => ((await deletePortfolio(env, id)) ? ok({ deleted: true }) : nf('portfolio'))),

    'POST /api/v1/invest/trades': wrap(async (req, env) => ok(await createTrades(env, await body(req)), 201)),
    'PATCH /api/v1/invest/trades/:id': wrap(async (req, env, ctx, { id }) => {
      const t = await updateTrade(env, id, await body(req));
      return t ? ok(t) : nf('trade');
    }),
    'DELETE /api/v1/invest/trades/:id': wrap(async (req, env, ctx, { id }) => ok({ deleted: await deleteTrades(env, [id]) })),
    'POST /api/v1/invest/trades/delete': wrap(async (req, env) => {
      const ids = ((await body(req)).ids || []).map(String).slice(0, 1000);
      return ok({ deleted: await deleteTrades(env, ids) });
    }),
    'POST /api/v1/invest/import': wrap(async (req, env) => ok(await importTrades(env, await body(req)))),

    'POST /api/v1/invest/taxonomies': wrap(async (req, env) => {
      const input = await body(req);
      if (input.template) {
        const tpl = TEMPLATES[input.template];
        if (!tpl) throw new Bad('bad_template', 'Unknown template');
        const pre = newId('k');
        return ok(await saveTaxonomy(env, null, { name: tpl.name, classes: tpl.classes.map(([k, n, t]) => ({ id: `${pre}${k}`, name: n, target: t })) }), 201);
      }
      return ok(await saveTaxonomy(env, null, input), 201);
    }),
    'PUT /api/v1/invest/taxonomies/:id': wrap(async (req, env, ctx, { id }) => {
      const r = await saveTaxonomy(env, id, await body(req));
      return r ? ok(r) : nf('classification');
    }),
    'DELETE /api/v1/invest/taxonomies/:id': wrap(async (req, env, ctx, { id }) => {
      const db = env.DB;
      await db.batch([
        db.prepare('DELETE FROM tax_assign WHERE taxonomy_id = ?').bind(id),
        db.prepare('DELETE FROM tax_classes WHERE taxonomy_id = ?').bind(id),
        db.prepare('DELETE FROM taxonomies WHERE id = ?').bind(id),
      ]);
      return ok({ deleted: true });
    }),
  };
}

export { investCategories };
