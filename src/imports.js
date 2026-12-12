// Bringing transactions in (bank files parsed in the page, Firefly III exports) and taking
// everything out (JSON and CSV), plus restoring a Stash export into an empty Stash.
import { addDays, isDate } from '../public/assets/dates.js';
import { loadContext, normalize, autoFill, payeeCategories, insertStmts, newId, runBatches, Bad } from './ledger.js';

export const IMPORT_MAX = 500; // rows per request (the page sends bigger files in parts)

async function sha(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d).slice(0, 12)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const normText = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

// A fingerprint that is the same each time a bank exports the same transaction. Two
// identical transactions on one day (two coffees) get #1 and #2, so both come in once.
export async function hashRows(accountId, rows) {
  const seen = new Map();
  const out = [];
  for (const r of rows) {
    const key = `${accountId}|${r.date}|${r.amount}|${normText(r.description || r.payee)}`;
    const n = (seen.get(key) || 0) + 1;
    seen.set(key, n);
    out.push(await sha(`${key}#${n}`));
  }
  return out;
}

// rows: [{ date, amount (signed cents, negative = money out), payee, description, notes,
// external_id, pending, category (name, optional), tags }]
export async function importRows(env, body) {
  const db = env.DB;
  const ctx = await loadContext(env);
  const acct = ctx.accounts.get(body.account_id);
  if (!acct) throw new Bad('bad_account', 'Pick the account these transactions belong to');
  const rows = Array.isArray(body.rows) ? body.rows : [];
  if (!rows.length) throw new Bad('no_rows', 'No transactions in the file');
  if (rows.length > IMPORT_MAX) throw new Bad('too_many', `Send at most ${IMPORT_MAX} rows at a time`);
  const clean = [];
  const problems = [];
  rows.forEach((r, i) => {
    const amount = Math.round(Number(r.amount));
    if (!isDate(r.date) || !Number.isFinite(amount)) { problems.push({ row: i + 1, error: 'bad date or amount' }); return; }
    clean.push({ ...r, i, amount });
  });
  const hashes = await hashRows(acct.id, clean);
  clean.forEach((r, k) => { r.import_hash = r.external_id ? null : hashes[k]; });

  // Already here? Same fingerprint or bank id on this account.
  const existing = new Set();
  const look = async (col, vals) => {
    for (let i = 0; i < vals.length; i += 90) {
      const chunk = vals.slice(i, i + 90);
      if (!chunk.length) continue;
      const { results } = await db.prepare(`SELECT ${col} AS v FROM transactions WHERE account_id = ? AND ${col} IN (${chunk.map(() => '?').join(',')})`).bind(acct.id, ...chunk).all();
      for (const x of results) existing.add(`${col}:${x.v}`);
    }
  };
  await look('import_hash', clean.filter((r) => r.import_hash).map((r) => r.import_hash));
  await look('external_id', clean.filter((r) => r.external_id).map((r) => String(r.external_id)));

  // Entered by hand already? Same amount and direction within 3 days, not from an import.
  const dates = clean.map((r) => r.date).sort();
  const manual = dates.length ? (await db.prepare(`SELECT id, date, amount, kind, payee FROM transactions WHERE account_id = ? AND date BETWEEN ? AND ?
    AND import_hash IS NULL AND external_id IS NULL`).bind(acct.id, addDays(dates[0], -3), addDays(dates[dates.length - 1], 3)).all()).results : [];
  const usedManual = new Set();

  const catByName = new Map([...ctx.categories.values()].map((c) => [`${c.kind}|${c.name.toLowerCase()}`, c.id]));
  const payeeCats = await payeeCategories(env, clean.map((r) => r.payee));
  const out = [];
  for (const r of clean) {
    const dup = existing.has(`import_hash:${r.import_hash}`) || existing.has(`external_id:${r.external_id}`);
    const kind = r.amount < 0 ? 'expense' : 'income';
    let maybe = null;
    if (!dup) {
      const m = manual.find((x) => !usedManual.has(x.id) && x.amount === Math.abs(r.amount)
        && (x.kind === kind || (x.kind === 'transfer' && kind === 'expense'))
        && Math.abs(Date.parse(x.date) - Date.parse(r.date)) <= 3 * 864e5);
      if (m) { usedManual.add(m.id); maybe = m; }
    }
    let t;
    try {
      t = normalize({
        date: r.date, kind, account_id: acct.id, amount: Math.abs(r.amount),
        payee: r.payee || r.description || '', description: r.payee && r.description !== r.payee ? r.description || '' : '',
        notes: r.notes || '', tags: r.tags || [], pending: !!r.pending,
        category_id: r.category ? catByName.get(`${kind}|${String(r.category).toLowerCase()}`) || null : null,
        import_hash: r.import_hash, external_id: r.external_id ? String(r.external_id) : null, source: body.source || 'file',
      }, ctx);
    } catch (err) { problems.push({ row: r.i + 1, error: err.message }); continue; }
    t.id = newId('t');
    const filled = body.rules === false ? t : autoFill(t, ctx, payeeCats).txn;
    out.push({ txn: filled, duplicate: dup, maybe, i: r.i });
  }

  const skip = new Set(Array.isArray(body.skip) ? body.skip.map(Number) : []);
  const include = body.include_maybe === true;
  const toAdd = out.filter((o) => !o.duplicate && (!o.maybe || include) && !skip.has(o.i));
  if (!body.dry_run && toAdd.length) await runBatches(db, toAdd.map((o) => insertStmts(db, o.txn, ctx)));
  return {
    added: body.dry_run ? 0 : toAdd.length,
    would_add: toAdd.length,
    duplicates: out.filter((o) => o.duplicate).length,
    maybe: out.filter((o) => o.maybe && !o.duplicate).length,
    problems,
    preview: body.dry_run ? out.map((o) => ({
      i: o.i, date: o.txn.date, kind: o.txn.kind, amount: o.txn.amount, payee: o.txn.payee, description: o.txn.description,
      category_id: o.txn.category_id, to_account_id: o.txn.to_account_id || null, tags: o.txn.tags, bill_id: o.txn.bill_id || null,
      duplicate: o.duplicate, maybe: o.maybe ? { id: o.maybe.id, date: o.maybe.date, payee: o.maybe.payee } : null,
    })) : undefined,
  };
}

// ---------- Firefly III (or any other app) ----------
// body: { accounts: [{ name, kind, currency, opening_balance, opening_date }],
//         transactions: [{ date, kind, account, to_account, amount, to_amount, payee, description,
//                          category, tags, notes, external_id }] }
// Accounts and categories are matched by name (made if missing). external_id makes it safe
// to send the same file twice.
export async function importLedger(env, body) {
  const db = env.DB;
  const now = Date.now();
  const accounts = Array.isArray(body.accounts) ? body.accounts.slice(0, 500) : [];
  const txns = Array.isArray(body.transactions) ? body.transactions : [];
  if (txns.length > IMPORT_MAX) throw new Bad('too_many', `Send at most ${IMPORT_MAX} transactions at a time`);
  let ctx = await loadContext(env, { rules: body.rules !== false });
  const byName = () => new Map([...ctx.accounts.values()].map((a) => [a.name.toLowerCase(), a]));
  let names = byName();
  const made = { accounts: 0, categories: 0 };
  const newAccts = [];
  const wanted = new Map();
  for (const a of accounts) if (a && a.name) wanted.set(String(a.name).trim().toLowerCase(), a);
  for (const t of txns) for (const n of [t.account, t.to_account]) if (n && !wanted.has(String(n).trim().toLowerCase())) wanted.set(String(n).trim().toLowerCase(), { name: String(n).trim() });
  let pos = ctx.accounts.size;
  for (const [key, a] of wanted) {
    if (names.has(key)) continue;
    const kind = ['bank', 'savings', 'cash', 'credit', 'loan', 'investment'].includes(a.kind) ? a.kind : 'bank';
    const opening = Number.isInteger(a.opening_balance) ? a.opening_balance : 0;
    newAccts.push(db.prepare(`INSERT INTO accounts (id, name, kind, currency, opening_balance, opening_date, balance, pos, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).bind(newId('a'), String(a.name).trim().slice(0, 120), kind, /^[A-Z]{3}$/.test(a.currency || '') ? a.currency : 'AUD',
      opening, isDate(a.opening_date) ? a.opening_date : null, opening, pos++, now, now));
    made.accounts++;
  }
  const catKey = (kind, name) => `${kind}|${String(name).trim().toLowerCase()}`;
  const cats = new Map([...ctx.categories.values()].map((c) => [catKey(c.kind, c.name), c.id]));
  const newCats = [];
  for (const t of txns) {
    if (!t.category || t.kind === 'transfer') continue;
    const k = catKey(t.kind, t.category);
    if (cats.has(k)) continue;
    const id = newId('c');
    cats.set(k, id);
    newCats.push(db.prepare('INSERT INTO categories (id, name, kind, pos, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(id, String(t.category).trim().slice(0, 80), t.kind === 'income' ? 'income' : 'expense', cats.size, now, now));
    made.categories++;
  }
  if (newAccts.length || newCats.length) {
    await db.batch([...newAccts, ...newCats]);
    ctx = await loadContext(env, { rules: body.rules !== false });
    names = byName();
  }

  const ext = txns.map((t) => t.external_id).filter(Boolean).map((x) => `ext:${x}`);
  const have = new Set();
  for (let i = 0; i < ext.length; i += 90) {
    const chunk = ext.slice(i, i + 90);
    const { results } = await db.prepare(`SELECT import_hash FROM transactions WHERE import_hash IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).all();
    for (const r of results) have.add(r.import_hash);
  }
  const groups = [];
  const problems = [];
  let skipped = 0;
  txns.forEach((x, i) => {
    const hash = x.external_id ? `ext:${x.external_id}` : null;
    if (hash && have.has(hash)) { skipped++; return; }
    const from = names.get(String(x.account || '').trim().toLowerCase());
    const to = names.get(String(x.to_account || '').trim().toLowerCase());
    try {
      const t = normalize({
        date: x.date, kind: x.kind, account_id: from && from.id, to_account_id: to && to.id,
        amount: x.amount, to_amount: x.to_amount ?? null, payee: x.payee || '', description: x.description || '',
        notes: x.notes || '', tags: x.tags || [], category_id: x.category ? cats.get(catKey(x.kind, x.category)) : null,
        import_hash: hash, source: body.source || 'firefly',
      }, ctx);
      t.id = newId('t');
      const filled = body.rules ? autoFill(t, ctx).txn : t;
      groups.push(insertStmts(db, filled, ctx, now));
    } catch (err) { problems.push({ row: i + 1, error: err.message }); }
  });
  await runBatches(db, groups);
  return { added: groups.length, skipped, problems: problems.slice(0, 50), problem_count: problems.length, made };
}

// ---------- Export and restore ----------
export const TABLES = ['accounts', 'categories', 'budget_months', 'goals', 'bills', 'recurring', 'rules', 'presets', 'payees', 'transactions', 'lines', 'goal_events', 'files',
  'securities', 'price_years', 'portfolios', 'trades', 'taxonomies', 'tax_classes', 'tax_assign'];

export async function exportAll(env) {
  const db = env.DB;
  const out = { app: 'stash', version: 1, exported_at: new Date().toISOString() };
  const meta = (await db.prepare(`SELECT key, value FROM meta WHERE key IN ('base_currency', 'tz', 'fx_manual')`).all()).results;
  out.settings = Object.fromEntries(meta.map((m) => [m.key, m.value]));
  for (const t of TABLES) out[t] = (await db.prepare(`SELECT * FROM ${t}`).all()).results;
  return out;
}

// Text cells that start like a formula get a leading apostrophe, so a spreadsheet won't run them.
const csvCell = (v) => {
  let s = v == null ? '' : String(v);
  if (/^-?\d+(\.\d+)?$/.test(s)) return s;
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export async function exportCsv(env) {
  const db = env.DB;
  const [tx, acc, cat] = await Promise.all([
    db.prepare('SELECT * FROM transactions ORDER BY date, created_at').all(),
    db.prepare('SELECT id, name, currency FROM accounts').all(),
    db.prepare('SELECT id, name FROM categories').all(),
  ]);
  const a = new Map(acc.results.map((x) => [x.id, x]));
  const c = new Map(cat.results.map((x) => [x.id, x.name]));
  const lines = [['Date', 'Type', 'Account', 'To account', 'Amount', 'Currency', 'Payee', 'Description', 'Category', 'Tags', 'Notes'].join(',')];
  for (const t of tx.results) {
    const signed = t.kind === 'income' ? t.amount : -t.amount;
    lines.push([t.date, t.kind, a.get(t.account_id)?.name, t.to_account_id ? a.get(t.to_account_id)?.name : '', (signed / 100).toFixed(2),
      t.currency || a.get(t.account_id)?.currency, t.payee, t.description, t.split ? '(split)' : c.get(t.category_id) || '', JSON.parse(t.tags || '[]').join(' '), t.notes].map(csvCell).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

// Restore one table's rows from a Stash export, into a Stash with no transactions yet.
// The page sends the tables in order (TABLES), a few hundred rows at a time.
const COLS = {};
export async function restoreRows(env, table, rows) {
  if (!TABLES.includes(table)) throw new Bad('bad_table', 'Unknown table');
  if (!Array.isArray(rows) || rows.length > IMPORT_MAX) throw new Bad('too_many', `Send at most ${IMPORT_MAX} rows at a time`);
  const db = env.DB;
  if (!COLS[table]) COLS[table] = (await db.prepare(`PRAGMA table_info(${table})`).all()).results.map((r) => r.name);
  const cols = COLS[table].filter((c) => !(table === 'accounts' && c === 'balance') && !(table === 'goals' && c === 'saved') && !(table === 'transactions' && c === 'files'));
  const stmts = rows.map((r) => {
    const row = { ...r };
    if (table === 'accounts') row.balance = row.opening_balance || 0;
    const use = table === 'accounts' ? [...cols, 'balance'] : cols;
    return db.prepare(`INSERT OR IGNORE INTO ${table} (${use.join(', ')}) VALUES (${use.map(() => '?').join(', ')})`).bind(...use.map((c) => (row[c] === undefined ? null : row[c])));
  });
  for (let i = 0; i < stmts.length; i += 100) await db.batch(stmts.slice(i, i + 100));
  return { restored: rows.length };
}
