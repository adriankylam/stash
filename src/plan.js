// Budgets, bills and recurring transactions: the forward-looking parts.
import { addDays, addMonth, occurrences, nextAfter, isDate, FREQS } from '../public/assets/dates.js';
import { loadContext, normalize, autoFill, insertStmts, newId, runBatches } from './ledger.js';

// ---------- Budgets ----------
// Budget for a month: per category the amount (that month's own, else the usual), what was
// spent (from month_totals), and for rollover categories what carried over (up to 24 months).
export async function budgetMonth(env, month) {
  const db = env.DB;
  const from = addMonth(month, -24);
  const [cats, overrides, totals] = await Promise.all([
    db.prepare('SELECT id, name, parent_id, kind, color, icon, budget, rollover, archived, pos, created_at FROM categories ORDER BY pos, name').all(),
    db.prepare('SELECT category_id, month, amount FROM budget_months WHERE month BETWEEN ? AND ?').bind(from, month).all(),
    db.prepare('SELECT month, category_id, kind, amount FROM month_totals WHERE month BETWEEN ? AND ?').bind(from, month).all(),
  ]);
  const ov = new Map(overrides.results.map((r) => [`${r.category_id}|${r.month}`, r.amount]));
  const spentBy = new Map();
  let income = 0, spentAll = 0, uncategorised = 0;
  for (const r of totals.results) {
    const k = `${r.category_id}|${r.month}`;
    // Spending is positive; income in an expense category (a refund) lowers it.
    const signed = r.kind === 'expense' ? r.amount : -r.amount;
    spentBy.set(k, (spentBy.get(k) || 0) + signed);
    if (r.month === month) {
      if (r.kind === 'income') income += r.amount; else spentAll += r.amount;
      if (!r.category_id && r.kind === 'expense') uncategorised += r.amount;
    }
  }
  const budgetFor = (c, m) => (ov.has(`${c.id}|${m}`) ? ov.get(`${c.id}|${m}`) : c.budget);
  const rows = cats.results.map((c) => {
    const budget = budgetFor(c, month);
    const spent = c.kind === 'expense' ? spentBy.get(`${c.id}|${month}`) || 0 : -(spentBy.get(`${c.id}|${month}`) || 0);
    let carried = 0;
    if (c.rollover && c.kind === 'expense') {
      const startMonth = new Date(c.created_at).toISOString().slice(0, 7);
      for (let m = from < startMonth ? startMonth : from; m < month; m = addMonth(m, 1)) {
        const b = budgetFor(c, m);
        if (b == null) continue;
        carried += b - (spentBy.get(`${c.id}|${m}`) || 0);
      }
    }
    return { ...c, budget, own: ov.has(`${c.id}|${month}`), spent, carried };
  });
  const budgeted = rows.filter((r) => r.kind === 'expense' && r.budget != null).reduce((a, r) => a + r.budget, 0);
  return { month, categories: rows, income, spent: spentAll, uncategorised, budgeted };
}

// ---------- Bills ----------
// Expected dates in [from, to] and which payments cover them. A payment covers the closest
// expected date within 10 days either side. An expected date more than 3 days past with no
// payment is missed.
export function billStatus(bills, payments, from, to, today) {
  return bills.map((b) => {
    const dates = occurrences(b.anchor, b.freq, b.every, addDays(from, 0), to, { end: b.end_date });
    const mine = payments.filter((p) => p.bill_id === b.id).sort((a, c) => (a.date < c.date ? -1 : 1));
    const used = new Set();
    const due = dates.map((d) => {
      let best = null, bestGap = 11;
      for (const p of mine) {
        if (used.has(p.id)) continue;
        const gap = Math.abs((Date.parse(p.date) - Date.parse(d)) / 864e5);
        if (gap < bestGap) { best = p; bestGap = gap; }
      }
      if (best) used.add(best.id);
      const state = best ? 'paid' : addDays(d, 3) < today ? 'missed' : 'due';
      return { date: d, state, txn_id: best ? best.id : null, amount: best ? best.amount : null };
    });
    const extra = mine.filter((p) => !used.has(p.id) && p.date >= from && p.date <= to).map((p) => ({ date: p.date, state: 'paid', txn_id: p.id, amount: p.amount, unplanned: true }));
    return { id: b.id, due: [...due, ...extra].sort((a, c) => (a.date < c.date ? -1 : 1)), next: b.active ? nextAfter(b.anchor, b.freq, b.every, addDays(today, -1)) : null };
  });
}

export async function billsFor(env, from, to, today) {
  const db = env.DB;
  const [bills, pays] = await Promise.all([
    db.prepare('SELECT * FROM bills ORDER BY name').all(),
    db.prepare('SELECT id, date, amount, bill_id, payee FROM transactions WHERE bill_id IS NOT NULL AND date BETWEEN ? AND ? ORDER BY date').bind(addDays(from, -10), addDays(to, 10)).all(),
  ]);
  return { bills: bills.results, status: billStatus(bills.results.filter((b) => b.active), pays.results, from, to, today) };
}

export function checkSchedule(input, { partial = false } = {}) {
  const out = {};
  if (!partial || 'freq' in input) {
    if (!FREQS.includes(input.freq)) throw Object.assign(new Error('How often: daily, weekly, fortnightly, monthly, quarterly or yearly'), { code: 'bad_freq' });
    out.freq = input.freq;
  }
  if (!partial || 'every' in input) out.every = Math.min(52, Math.max(1, Number(input.every) | 0 || 1));
  if ('end_date' in input) {
    if (input.end_date && !isDate(input.end_date)) throw Object.assign(new Error('End date must be YYYY-MM-DD'), { code: 'bad_date' });
    out.end_date = input.end_date || null;
  }
  return out;
}

// ---------- Recurring transactions ----------
// Makes the transactions that are due (next_date <= today) for automatic schedules, at most
// 60 per schedule per run, and moves next_date on. Returns how many were made.
export async function catchUpRecurring(env, today, { onlyId = null, force = false } = {}) {
  const db = env.DB;
  const q = onlyId
    ? db.prepare('SELECT * FROM recurring WHERE id = ?').bind(onlyId)
    : db.prepare('SELECT * FROM recurring WHERE active = 1 AND auto = 1 AND next_date <= ?').bind(today);
  const due = (await q.all()).results;
  if (!due.length) return 0;
  const ctx = await loadContext(env);
  let made = 0;
  for (const r of due) {
    let tpl;
    try { tpl = JSON.parse(r.template); } catch { continue; }
    const groups = [];
    let next = r.next_date;
    let n = 0;
    while (next && (force ? n < 1 : next <= today) && (!r.end_date || next <= r.end_date) && n < 60) {
      try {
        const t = normalize({ ...tpl, date: next, recurring_id: r.id, source: 'recurring' }, ctx);
        t.id = newId('t');
        const { txn } = autoFill(t, { ...ctx, rules: [] });
        groups.push(insertStmts(db, txn, ctx));
      } catch (err) {
        console.error('recurring template no longer valid', r.id, err.message);
        break;
      }
      next = nextAfter(r.anchor, r.freq, r.every, next);
      n++;
    }
    if (!groups.length) continue;
    const ended = r.end_date && next && next > r.end_date;
    groups.push([db.prepare('UPDATE recurring SET next_date = ?, active = ?, updated_at = ? WHERE id = ?').bind(next || r.next_date, ended ? 0 : r.active, Date.now(), r.id)]);
    await runBatches(db, groups);
    made += groups.length - 1;
  }
  return made;
}
