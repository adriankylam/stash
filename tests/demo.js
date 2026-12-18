// Made-up demo data for trying Stash locally and for screenshots (never real data).
import { client } from './helpers.js';
import { addMonth } from '../public/assets/dates.js';

export async function seed(env, { months = 12, end = new Date().toISOString().slice(0, 7) } = {}) {
  const api = client(env);
  const must = async (...a) => { const r = await api(...a); if (r.status >= 300) throw new Error(`${a[0]} ${a[1]}: ${JSON.stringify(r.data)}`); return r.data; };
  await must('POST', '/api/v1/starter');
  const cats = await must('GET', '/api/v1/categories');
  const cat = (n) => cats.find((c) => c.name === n).id;
  const start = addMonth(end, -(months - 1));
  const everyday = await must('POST', '/api/v1/accounts', { name: 'Everyday', kind: 'bank', institution: 'Demo Bank', opening_balance: 420000, opening_date: `${start}-01` });
  const saver = await must('POST', '/api/v1/accounts', { name: 'Savings', kind: 'savings', institution: 'Demo Bank', opening_balance: 1250000, opening_date: `${start}-01` });
  const card = await must('POST', '/api/v1/accounts', { name: 'Credit card', kind: 'credit', credit_limit: 800000, opening_balance: -64000, opening_date: `${start}-01` });
  await must('POST', '/api/v1/accounts', { name: 'Car loan', kind: 'loan', opening_balance: -1850000, opening_date: `${start}-01` });
  const budgets = { Groceries: 90000, 'Eating out': 30000, Coffee: 6000, Fuel: 25000, Electricity: 15000, Internet: 8000, Subscriptions: 5000, Clothing: 15000, Entertainment: 12000 };
  for (const [n, b] of Object.entries(budgets)) await must('PATCH', `/api/v1/categories/${cat(n)}`, { budget: b, rollover: n === 'Clothing' });
  await must('POST', '/api/v1/rules', { name: 'Supermarkets', conditions: [{ field: 'payee', op: 'regex', value: 'woolworths|coles|aldi' }], actions: [{ type: 'category', value: cat('Groceries') }] });
  await must('POST', '/api/v1/rules', { name: 'Coffee', conditions: [{ field: 'payee', op: 'contains', value: 'cafe' }, { field: 'amount', op: 'lt', value: '1000' }], actions: [{ type: 'category', value: cat('Coffee') }] });
  await must('POST', '/api/v1/bills', { name: 'Netflix', amount_min: 1899, amount_max: 2299, freq: 'monthly', anchor: `${start}-14`, category_id: cat('Subscriptions'), kind: 'subscription', url: 'netflix.com/account' });
  const inDays = (n) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);
  await must('POST', '/api/v1/bills', { name: 'Microsoft 365', amount_min: 13900, freq: 'yearly', anchor: inDays(7), category_id: cat('Subscriptions'), kind: 'subscription', tag: 'tech', url: 'account.microsoft.com/services' });
  await must('POST', '/api/v1/bills', { name: 'Disney+', amount_min: 1599, freq: 'monthly', anchor: inDays(3), category_id: cat('Subscriptions'), kind: 'subscription', trial_end: inDays(2), cancel_days: 0 });
  await must('POST', '/api/v1/bills', { name: 'Power', amount_min: 11000, amount_max: 19000, freq: 'monthly', anchor: `${start}-22`, match: 'power co', category_id: cat('Electricity') });
  await must('POST', '/api/v1/bills', { name: 'Internet', amount_min: 7900, freq: 'monthly', anchor: `${start}-03`, match: 'nbn', category_id: cat('Internet') });
  const japan = await must('POST', '/api/v1/goals', { name: 'Japan trip', target: 800000, account_id: saver.id, target_date: `${addMonth(end, 8)}-01` });
  await must('POST', '/api/v1/goals', { name: 'Emergency fund', target: 1500000, account_id: saver.id });
  await must('POST', `/api/v1/goals/${japan.id}/events`, { amount: 150000, note: 'Start', date: `${start}-02` });

  let seedN = 7;
  const rnd = () => { seedN = (seedN * 16807) % 2147483647; return seedN / 2147483647; };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const rows = [];
  const todayStr = new Date().toISOString().slice(0, 10);
  for (let m = start; m <= end; m = addMonth(m, 1)) {
    const d = (n) => `${m}-${String(n).padStart(2, '0')}`;
    const ok = (n) => d(n) <= todayStr;
    const add = (n, x) => { if (ok(n)) rows.push({ date: d(n), ...x }); };
    add(1, { kind: 'income', account_id: everyday.id, amount: 520000, payee: 'Acme Pty Ltd', category_id: cat('Salary') });
    add(15, { kind: 'income', account_id: everyday.id, amount: 520000, payee: 'Acme Pty Ltd', category_id: cat('Salary') });
    add(2, { kind: 'expense', account_id: everyday.id, amount: 230000, payee: 'Real Estate Agent', category_id: cat('Rent or mortgage') });
    add(16, { kind: 'expense', account_id: everyday.id, amount: 230000, payee: 'Real Estate Agent', category_id: cat('Rent or mortgage') });
    add(3, { kind: 'expense', account_id: everyday.id, amount: 7900, payee: 'NBN Provider' });
    add(14, { kind: 'expense', account_id: card.id, amount: m < end ? 1899 : 2299, payee: 'Netflix' });
    add(22, { kind: 'expense', account_id: everyday.id, amount: 11000 + Math.round(rnd() * 7000), payee: 'Power Co' });
    add(5, { kind: 'transfer', account_id: everyday.id, to_account_id: saver.id, amount: 100000, payee: 'Savings', goal_id: japan.id });
    add(20, { kind: 'transfer', account_id: everyday.id, to_account_id: card.id, amount: 90000, payee: 'Card payment' });
    for (let k = 0; k < 9; k++) add(1 + Math.floor(rnd() * 27), { kind: 'expense', account_id: pick([everyday.id, card.id]), amount: 4000 + Math.round(rnd() * 16000), payee: pick(['Woolworths', 'Coles', 'Aldi']) });
    for (let k = 0; k < 10; k++) add(1 + Math.floor(rnd() * 27), { kind: 'expense', account_id: card.id, amount: 450 + Math.round(rnd() * 300), payee: pick(['Cafe Uno', 'Little Cafe']) });
    for (let k = 0; k < 4; k++) add(1 + Math.floor(rnd() * 27), { kind: 'expense', account_id: card.id, amount: 2500 + Math.round(rnd() * 9000), payee: pick(['Thai Kitchen', 'Pizza Place', 'Ramen Bar']), category_id: cat('Eating out') });
    for (let k = 0; k < 3; k++) add(1 + Math.floor(rnd() * 27), { kind: 'expense', account_id: card.id, amount: 5000 + Math.round(rnd() * 3000), payee: pick(['Servo', 'Fuel Stop']), category_id: cat('Fuel') });
    add(6 + Math.floor(rnd() * 20), { kind: 'expense', account_id: card.id, amount: 3000 + Math.round(rnd() * 12000), payee: pick(['Uniqlo', 'Myer', 'JB Hi-Fi', 'Cinema']), category_id: pick([cat('Clothing'), cat('Electronics'), cat('Entertainment')]) });
    add(10, { kind: 'expense', account_id: card.id, amount: 15600, payee: 'Bunnings', tags: ['garden'], splits: [{ category_id: cat('Household'), amount: 9600 }, { category_id: cat('Hobbies'), amount: 6000 }] });
    add(28, { kind: 'income', account_id: saver.id, amount: 3000 + Math.round(rnd() * 800), payee: 'Interest', category_id: cat('Interest') });
  }
  rows.sort((a, b) => (a.date < b.date ? -1 : 1));
  for (let i = 0; i < rows.length; i += 100) await must('POST', '/api/v1/transactions', { transactions: rows.slice(i, i + 100) });
  await must('POST', '/api/v1/recurring', { name: 'Gym', freq: 'fortnightly', anchor: `${addMonth(end, 0)}-04`, auto: false, template: { kind: 'expense', account_id: card.id, amount: 3290, payee: 'Gym', category_id: cat('Fitness') } });
  await seedInvest(must, { everyday, start, rnd });
  return { rows: rows.length };
}

// Two made-up portfolios with prices drawn as random walks (manual feed: no internet needed).
async function seedInvest(must, { everyday, rnd }) {
  const todayStr = new Date().toISOString().slice(0, 10);
  const day = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);
  const port = await must('POST', '/api/v1/invest/portfolios', { name: 'Demo Broker', cash_account_id: everyday.id });
  const pension = await must('POST', '/api/v1/invest/portfolios', { name: 'Kids account' });
  const secs = [
    ['Demo Mining Ltd', 'DMO.AX', 'share', 'AUD', 42, 0.0004, 0.018],
    ['Demo Bank Corp', 'DBK.AX', 'share', 'AUD', 105, 0.0003, 0.012],
    ['Demo Australian Shares ETF', 'DAS.AX', 'etf', 'AUD', 92, 0.0003, 0.009],
    ['Demo World ETF', 'DWX', 'etf', 'USD', 380, 0.0005, 0.010],
    ['Demo Coin', 'DMC', 'crypto', 'AUD', 30000, 0.001, 0.035],
  ];
  const ids = {};
  for (const [name, ticker, kind, currency, p0, drift, vol] of secs) {
    const s = await must('POST', '/api/v1/invest/securities', { name, ticker, kind, currency, feed: 'manual' });
    ids[ticker] = s.id;
    const rows = [];
    let p = p0;
    for (let n = 1100; n >= 0; n--) {
      const d = day(n);
      const wd = new Date(d + 'T00:00:00Z').getUTCDay();
      if (kind !== 'crypto' && (wd === 0 || wd === 6)) continue;
      p *= 1 + drift + (rnd() - 0.5) * 2 * vol;
      rows.push({ date: d, close: +p.toFixed(kind === 'crypto' ? 2 : 3) });
    }
    await must('POST', `/api/v1/invest/securities/${s.id}/prices`, { rows });
  }
  // USD rate for the world ETF.
  const usd = (await must('GET', '/api/v1/invest')).securities.find((s) => s.kind === 'fx' && s.ticker === 'USD');
  if (usd) {
    const rows = [];
    let r = 1.48;
    for (let n = 1100; n >= 0; n--) { r *= 1 + (rnd() - 0.5) * 0.008; rows.push({ date: day(n), close: +r.toFixed(4) }); }
    await must('POST', `/api/v1/invest/securities/${usd.id}/prices`, { rows });
  }
  const prices = (await must('GET', `/api/v1/invest/prices?ids=${Object.values(ids).join(',')}`));
  const px = (t, d) => { const s = prices[ids[t]]; let v = s.closes[0]; for (let i = 0; i < s.dates.length && s.dates[i] <= d; i++) v = s.closes[i]; return v; };
  const trades = [];
  const buy = (pid, t, n, d, sh, fee = 995) => trades.push({ portfolio_id: pid, security_id: ids[t], date: day(d), type: 'buy', shares: sh, amount: Math.round(sh * px(t, day(d)) * 100 * (t === 'DWX' ? 1.5 : 1)), fees: fee, fx: t === 'DWX' ? 1.5 : 1 });
  buy(port.id, 'DMO.AX', 0, 1050, 200); buy(port.id, 'DBK.AX', 0, 1000, 80); buy(port.id, 'DAS.AX', 0, 900, 150);
  buy(port.id, 'DWX', 0, 700, 20); buy(port.id, 'DAS.AX', 0, 500, 100); buy(port.id, 'DMC', 0, 400, 0.05, 0);
  buy(port.id, 'DMO.AX', 0, 300, 100); buy(pension.id, 'DAS.AX', 0, 800, 60, 0); buy(pension.id, 'DAS.AX', 0, 200, 40, 0);
  trades.push({ portfolio_id: port.id, security_id: ids['DMO.AX'], date: day(150), type: 'sell', shares: 120, amount: Math.round(120 * px('DMO.AX', day(150)) * 100), fees: 995 });
  for (const n of [880, 700, 520, 340, 160]) {
    trades.push({ portfolio_id: port.id, security_id: ids['DBK.AX'], date: day(n), type: 'dividend', amount: 80 * 230, franking: Math.round(80 * 230 * 0.4286) });
    trades.push({ portfolio_id: port.id, security_id: ids['DAS.AX'], date: day(n + 20), type: 'dividend', amount: (n > 500 ? 150 : 250) * 95, franking: Math.round((n > 500 ? 150 : 250) * 95 * 0.3) });
  }
  await must('POST', '/api/v1/invest/trades', { trades: trades.filter((t) => t.date <= todayStr) });
  const x = await must('POST', '/api/v1/invest/taxonomies', { template: 'asset_class' });
  const all = await must('GET', '/api/v1/invest');
  const cls = all.classes.filter((c) => c.taxonomy_id === x.id);
  const by = (n) => cls.find((c) => c.name === n).id;
  await must('PUT', `/api/v1/invest/taxonomies/${x.id}`, { name: 'Asset classes', classes: cls, assign: [
    { class_id: by('Shares'), item_id: ids['DMO.AX'], weight: 1 }, { class_id: by('Shares'), item_id: ids['DBK.AX'], weight: 1 },
    { class_id: by('Shares'), item_id: ids['DAS.AX'], weight: 1 }, { class_id: by('Shares'), item_id: ids.DWX, weight: 1 },
    { class_id: by('Crypto and other'), item_id: ids.DMC, weight: 1 }, { class_id: by('Cash'), item_id: everyday.id, weight: 1 },
  ] });
}
