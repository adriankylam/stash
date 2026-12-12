// Up Bank sync. Up gives each customer a personal access token (api.up.com.au/getting_started),
// saved as the Worker secret UP_TOKEN, never in D1 or the repo. Each Up account can be linked
// to a Stash account; "Sync" pulls new and changed transactions for the linked ones.
//   - Held (pending) transactions come in as pending and are updated when they settle.
//   - A transfer between two linked Up accounts comes in once, as a transfer, from the side
//     the money left.
//   - Up's category (for example "groceries") is used when a Stash category has the same name;
//     your rules run after that.
import { addDays, today as todayIn } from '../public/assets/dates.js';
import { loadContext, normalize, autoFill, payeeCategories, insertStmts, updateStmts, newId, runBatches, withSplits, Bad } from './ledger.js';

export const UP_API = 'https://api.up.com.au/api/v1';
// Workers Free allows 50 outside requests per request: share about 40 pages (100 transactions
// each) between the linked accounts. A sync that runs out says "more" and the next call goes on
// from the oldest transaction it reached (meta 'up_resume').
const PAGE_BUDGET = 40;

async function up(env, pathOrUrl, fetchFn) {
  if (!env.UP_TOKEN) throw new Bad('up_not_set_up', 'Add your Up personal access token as the Worker secret UP_TOKEN first');
  const url = pathOrUrl.startsWith('https://') ? pathOrUrl : UP_API + pathOrUrl;
  if (!url.startsWith(UP_API + '/')) throw new Bad('up_bad_link', 'Unexpected Up link');
  const res = await fetchFn(url, { headers: { authorization: `Bearer ${env.UP_TOKEN}`, accept: 'application/json' } });
  if (res.status === 401) throw new Bad('up_token', 'Up refused the token. Make a new one and update UP_TOKEN.');
  if (!res.ok) throw new Bad('up_error', `Up answered ${res.status}`);
  return res.json();
}

export async function upAccounts(env, { fetchFn = fetch } = {}) {
  const body = await up(env, '/accounts?page[size]=100', fetchFn);
  const { results } = await env.DB.prepare('SELECT id, name, up_id FROM accounts WHERE up_id IS NOT NULL').all();
  const linked = new Map(results.map((r) => [r.up_id, r]));
  return (body.data || []).map((a) => ({
    up_id: a.id,
    name: a.attributes.displayName,
    type: a.attributes.accountType, // SAVER, TRANSACTIONAL, HOME_LOAN
    balance: a.attributes.balance ? a.attributes.balance.valueInBaseUnits : null,
    currency: a.attributes.balance ? a.attributes.balance.currencyCode : 'AUD',
    linked: linked.get(a.id) || null,
  }));
}

// Link an Up account: to an existing Stash account, to a new one ('new'), or unlink (null).
export async function upLink(env, upId, accountId, { fetchFn = fetch } = {}) {
  const db = env.DB;
  await db.prepare('UPDATE accounts SET up_id = NULL WHERE up_id = ?').bind(upId).run();
  if (!accountId) return { linked: null };
  if (accountId === 'new') {
    const list = await upAccounts(env, { fetchFn });
    const a = list.find((x) => x.up_id === upId);
    if (!a) throw new Bad('not_found', 'No such Up account');
    const id = newId('a');
    const now = Date.now();
    // The opening balance is set after the first sync, so the balance matches Up's.
    await db.prepare(`INSERT INTO accounts (id, name, kind, currency, opening_balance, balance, institution, up_id, pos, created_at, updated_at)
      VALUES (?, ?, ?, ?, 0, 0, 'Up', ?, 999, ?, ?)`).bind(id, `Up ${a.name}`.slice(0, 120), a.type === 'SAVER' ? 'savings' : a.type === 'HOME_LOAN' ? 'loan' : 'bank', a.currency || 'AUD', upId, now, now).run();
    return { linked: id, created: true, up_balance: a.balance };
  }
  const r = await db.prepare('UPDATE accounts SET up_id = ? WHERE id = ?').bind(upId, accountId).run();
  if (!r.meta.changes) throw new Bad('not_found', 'No such account');
  return { linked: accountId };
}

const catName = (id) => String(id || '').replace(/-/g, ' ').toLowerCase();

// Pull transactions for every linked account since the last sync (less a week, so held ones
// that settled since are updated), or since `since` (YYYY-MM-DD) on the first sync (default:
// 90 days back).
export async function upSync(env, { since = null, fetchFn = fetch, now = Date.now() } = {}) {
  const db = env.DB;
  const meta = await db.prepare(`SELECT value FROM meta WHERE key = 'up_last_sync'`).first();
  const last = meta ? JSON.parse(meta.value) : null;
  const tz = (await db.prepare(`SELECT value FROM meta WHERE key = 'tz'`).first())?.value || undefined;
  const today = todayIn(tz, now);
  const resumeRow = await db.prepare(`SELECT value FROM meta WHERE key = 'up_resume'`).first();
  const resume = resumeRow ? JSON.parse(resumeRow.value) : null;
  const from = resume ? resume.since : since || (last && last.date ? addDays(last.date, -7) : addDays(today, -90));
  const ctx = await loadContext(env);
  const linked = [...(await db.prepare('SELECT id, up_id FROM accounts WHERE up_id IS NOT NULL').all()).results];
  if (!linked.length) throw new Bad('up_no_links', 'Link an Up account first');
  const byUp = new Map(linked.map((a) => [a.up_id, a.id]));
  const catByName = new Map([...ctx.categories.values()].map((c) => [`${c.kind}|${c.name.toLowerCase()}`, c.id]));
  let added = 0, updated = 0, more = false;
  const pending = [];
  const perAccount = Math.max(1, Math.floor(PAGE_BUDGET / linked.length));
  const until = {};
  for (const a of linked) {
    if (resume && resume.done && resume.done.includes(a.up_id)) continue;
    let url = `/accounts/${encodeURIComponent(a.up_id)}/transactions?page[size]=100&filter[since]=${encodeURIComponent(`${from}T00:00:00+00:00`)}`
      + (resume && resume.until && resume.until[a.up_id] ? `&filter[until]=${encodeURIComponent(resume.until[a.up_id])}` : '');
    let oldest = null;
    for (let p = 0; url && p < perAccount; p++) {
      const body = await up(env, url, fetchFn);
      for (const t of body.data || []) { pending.push({ t, account_id: a.id }); oldest = t.attributes.createdAt; }
      url = body.links && body.links.next;
    }
    if (url && oldest) { more = true; until[a.up_id] = oldest; }
  }
  if (more) {
    const done = linked.map((a) => a.up_id).filter((u) => !until[u]);
    await db.prepare(`INSERT INTO meta (key, value) VALUES ('up_resume', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(JSON.stringify({ since: from, until, done })).run();
  } else if (resume) await db.prepare(`DELETE FROM meta WHERE key = 'up_resume'`).run();
  // Which are here already?
  const ids = pending.map((x) => x.t.id);
  const have = new Map();
  for (let i = 0; i < ids.length; i += 90) {
    const chunk = ids.slice(i, i + 90);
    const { results } = await db.prepare(`SELECT * FROM transactions WHERE external_id IN (${chunk.map(() => '?').join(',')})`).bind(...chunk).all();
    for (const r of await withSplits(db, results)) have.set(r.external_id, r);
  }
  const payeeCats = await payeeCategories(env, pending.map((x) => x.t.attributes.description));
  const groups = [];
  for (const { t, account_id } of pending) {
    const at = t.attributes;
    const cents = at.amount.valueInBaseUnits;
    const date = todayIn(tz, Date.parse(at.settledAt || at.createdAt));
    const otherUp = t.relationships.transferAccount && t.relationships.transferAccount.data && t.relationships.transferAccount.data.id;
    const other = otherUp ? byUp.get(otherUp) : null;
    if (other && cents > 0) continue; // the other side brings it in
    const kind = other ? 'transfer' : cents < 0 ? 'expense' : 'income';
    const old = have.get(t.id);
    if (old) {
      const pendingNow = at.status === 'HELD' ? 1 : 0;
      if (old.pending !== pendingNow || old.amount !== Math.abs(cents) || old.date !== date) {
        const n = normalize({ amount: Math.abs(cents), to_amount: kind === 'transfer' ? Math.abs(cents) : null, pending: !!pendingNow, date }, ctx, old);
        groups.push(updateStmts(db, n, ctx));
        updated++;
      }
      continue;
    }
    const upCat = t.relationships.category && t.relationships.category.data && t.relationships.category.data.id;
    const notes = [at.message, at.foreignAmount ? `${at.foreignAmount.value} ${at.foreignAmount.currencyCode}` : ''].filter(Boolean).join('\n');
    try {
      const n = normalize({
        date, kind, account_id, to_account_id: other, amount: Math.abs(cents), to_amount: other ? Math.abs(cents) : null,
        payee: at.description, description: at.rawText && at.rawText !== at.description ? at.rawText : '', notes,
        category_id: upCat ? catByName.get(`${kind}|${catName(upCat)}`) || null : null,
        pending: at.status === 'HELD', external_id: t.id, source: 'up',
      }, ctx);
      n.id = newId('t');
      groups.push(insertStmts(db, autoFill(n, ctx, payeeCats).txn, ctx));
      added++;
    } catch (err) { console.error('up transaction skipped', t.id, err.message); }
  }
  await runBatches(db, groups);
  // The first sync of an account sets its opening balance so the balance matches Up's
  // (the history before the first synced day isn't brought in).
  const { results: fresh } = await db.prepare(`SELECT id, up_id, balance, opening_balance FROM accounts WHERE up_id IS NOT NULL AND opening_date IS NULL`).all();
  if (fresh.length && !more) {
    const list = await up(env, '/accounts?page[size]=100', fetchFn);
    const bal = new Map((list.data || []).map((x) => [x.id, x.attributes.balance && x.attributes.balance.valueInBaseUnits]));
    const upd = fresh.filter((f) => Number.isInteger(bal.get(f.up_id))).map((f) => db.prepare('UPDATE accounts SET opening_balance = ?, opening_date = ?, updated_at = ? WHERE id = ?')
      .bind(f.opening_balance + (bal.get(f.up_id) - f.balance), from, now, f.id));
    if (upd.length) await db.batch(upd);
  }
  await db.prepare(`INSERT INTO meta (key, value) VALUES ('up_last_sync', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .bind(JSON.stringify({ at: now, date: today, added, updated })).run();
  return { added, updated, more, since: from };
}
