// What the homepage's Stash card shows, for Kennel over the StashSubs entrypoint (src/worker.js),
// so no other app needs to know how Stash keeps its totals.

// "2026-12" in Melbourne.
export function monthIn(now = new Date(), zone = 'Australia/Melbourne') {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit' }).formatToParts(now);
  return `${p.find((x) => x.type === 'year').value}-${p.find((x) => x.type === 'month').value}`;
}

// { month, currency, spent, budget }: this month's spending and budget in cents (budget null when none is set).
export async function stashToday(db, now = new Date()) {
  const month = monthIn(now);
  const [spent, budget] = await Promise.all([
    db.prepare("SELECT COALESCE(SUM(amount), 0) AS n FROM month_totals WHERE month = ? AND kind = 'expense'").bind(month).first(),
    db.prepare(`SELECT COALESCE(SUM(COALESCE(b.amount, c.budget)), 0) AS n, COUNT(COALESCE(b.amount, c.budget)) AS k
      FROM categories c LEFT JOIN budget_months b ON b.category_id = c.id AND b.month = ? WHERE c.archived = 0`).bind(month).first(),
  ]);
  const hasBudget = Number(budget && budget.k) > 0;
  return { month, currency: 'AUD', spent: Number(spent && spent.n) || 0, budget: hasBudget ? Number(budget.n) || 0 : null };
}
