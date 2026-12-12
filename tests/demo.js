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
  await must('POST', '/api/v1/bills', { name: 'Netflix', amount_min: 1899, freq: 'monthly', anchor: `${start}-14`, category_id: cat('Subscriptions') });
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
    add(14, { kind: 'expense', account_id: card.id, amount: 1899, payee: 'Netflix' });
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
  return { rows: rows.length };
}
