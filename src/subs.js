// Subscriptions for other apps. Kennel calls these over its STASH service binding (StashSubs in
// src/worker.js): once a day for the reminders to send as Howl alerts, on its Renewals page
// for the 'tech' ones, and once to move its old hand-kept list in here.
import { today as todayIn, addDays, isDate, DEFAULT_TZ } from '../public/assets/dates.js';
import { remindersFor, reminderText, nextRenewal, priceChange, remindDays } from '../public/assets/subs.js';
import { newId } from './ledger.js';

async function base(env) {
  const rows = (await env.DB.prepare(`SELECT key, value FROM meta WHERE key IN ('tz', 'base_currency')`).all()).results;
  const m = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return { tz: m.tz || DEFAULT_TZ, currency: m.base_currency || 'AUD' };
}

export const moneyText = (currency) => {
  const f = new Intl.NumberFormat('en-AU', { style: 'currency', currency });
  return (cents) => f.format(cents / 100);
};

// Linked payments in the last 400 days, newest first, by bill (enough for yearly price changes).
async function paymentsByBill(env, today) {
  const rows = (await env.DB.prepare('SELECT id, date, amount, bill_id FROM transactions WHERE bill_id IS NOT NULL AND date >= ? ORDER BY date DESC')
    .bind(addDays(today, -400)).all()).results;
  const by = new Map();
  for (const r of rows) { if (!by.has(r.bill_id)) by.set(r.bill_id, []); if (by.get(r.bill_id).length < 2) by.get(r.bill_id).push(r); }
  return by;
}

// The Bills page: each bill's latest price change, if any ({ bill_id: { from, to, date } }).
export async function priceChanges(env, today) {
  const out = {};
  for (const [id, list] of await paymentsByBill(env, today)) { const pc = priceChange(list); if (pc) out[id] = pc; }
  return out;
}

// Reminders due today. With mark, a price change is remembered so it's sent only once.
export async function subscriptionAlerts(env, { mark = true, now = Date.now() } = {}) {
  const { tz, currency } = await base(env);
  const today = todayIn(tz, now);
  const [bills, pays] = await Promise.all([
    env.DB.prepare('SELECT * FROM bills WHERE active = 1 ORDER BY name').all().then((r) => r.results),
    paymentsByBill(env, today),
  ]);
  const money = moneyText(currency);
  const items = [];
  const seen = [];
  for (const b of bills) {
    for (const r of remindersFor(b, pays.get(b.id) || [], today)) {
      items.push({ id: b.id, name: b.name, kind: r.kind, date: r.date, daysLeft: r.daysLeft ?? null, text: reminderText(b, r, money), url: b.url || '' });
      if (r.kind === 'price') seen.push(env.DB.prepare('UPDATE bills SET price_seen = ? WHERE id = ?').bind(r.txn_id, b.id));
    }
  }
  if (mark && seen.length) await env.DB.batch(seen);
  return { today, items };
}

// Subscriptions (or bills with a tag) for another app to show, soonest first.
export async function subscriptionList(env, { tag = '', now = Date.now() } = {}) {
  const { tz, currency } = await base(env);
  const today = todayIn(tz, now);
  const sql = tag ? 'SELECT * FROM bills WHERE active = 1 AND tag = ?' : `SELECT * FROM bills WHERE active = 1 AND kind = 'subscription'`;
  const bills = (await (tag ? env.DB.prepare(sql).bind(String(tag).slice(0, 30)) : env.DB.prepare(sql)).all()).results;
  const pays = await paymentsByBill(env, today);
  const money = moneyText(currency);
  return {
    today,
    items: bills.map((b) => {
      const renews = nextRenewal(b, today);
      const daysLeft = renews ? Math.round((Date.parse(renews) - Date.parse(today)) / 864e5) : null;
      return {
        id: b.id, name: b.name, renews, daysLeft, freq: b.freq, every: b.every, auto: b.auto_renew !== 0,
        cost: b.amount_min === b.amount_max ? money(b.amount_max) : `${money(b.amount_min)} to ${money(b.amount_max)}`,
        url: b.url || '', tag: b.tag || '', trial_end: b.trial_end || null, cancel_days: b.cancel_days || 0,
        remind: remindDays(b), price_change: priceChange(pays.get(b.id) || []),
      };
    }).sort((a, c) => (a.renews || '9999') < (c.renews || '9999') ? -1 : 1),
  };
}

// Cents from text like "A$139/yr" or "$12.99". 0 when there's no number.
export function costCents(text) {
  const m = String(text || '').replace(/,/g, '').match(/\d+(?:\.\d{1,2})?/);
  return m ? Math.round(Number(m[0]) * 100) : 0;
}

// Kennel's old Renewals list (KV) into Stash, once: { id, name, renews, every: ''|'month'|'year',
// auto, cost, where }. Rows already moved (same ext_id) are skipped, so running it twice is safe.
// They keep Kennel's reminder days (30, 14, 7, 3, 1 and on the day) and get the 'tech' tag.
export async function importRenewals(env, input) {
  if (!Array.isArray(input)) return { added: 0, skipped: 0, problems: ['Send a list'] };
  const now = Date.now();
  const stmts = [];
  const problems = [];
  let skipped = 0;
  for (const r of input.slice(0, 50)) {
    const name = String(r?.name || '').trim().slice(0, 80);
    const renews = String(r?.renews || '');
    if (!name || !isDate(renews)) { problems.push(`${name || 'A row'}: no name or date`); continue; }
    const ext = `kennel:${String(r.id || name).replace(/[^a-z0-9-]/gi, '').slice(0, 40)}`;
    if (await env.DB.prepare('SELECT 1 FROM bills WHERE ext_id = ?').bind(ext).first()) { skipped++; continue; }
    const where = String(r.where || '').trim().slice(0, 200);
    const isUrl = /^https?:\/\/\S+$/i.test(where) || /^[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/i.test(where);
    const cents = costCents(r.cost);
    const freq = r.every === 'month' ? 'monthly' : 'yearly';
    stmts.push(env.DB.prepare(`INSERT INTO bills (id, name, amount_min, amount_max, freq, every, anchor, end_date, match, active, notes,
        kind, remind, auto_renew, url, tag, ext_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, 1, ?, 'subscription', '30,14,7,3,1,0', ?, ?, 'tech', ?, ?, ?)`)
      .bind(newId('b'), name, cents, cents, freq, renews, r.every ? null : renews, name,
        [r.cost ? `Cost in Kennel: ${String(r.cost).slice(0, 30)}` : '', where && !isUrl ? `Renew at ${where}` : ''].filter(Boolean).join('. '),
        r.auto ? 1 : 0, isUrl ? (/^https?:/i.test(where) ? where : `https://${where}`) : '', ext, now, now));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return { added: stmts.length, skipped, problems };
}
