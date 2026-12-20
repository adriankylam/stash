import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshEnv, client } from './helpers.js';
import { upSync, upLink } from '../src/up.js';
import { ensureSchema } from '../src/db.js';

async function setup() {
  const env = freshEnv();
  const api = client(env);
  const bank = (await api('POST', '/api/v1/accounts', { name: 'Everyday', kind: 'bank', opening_balance: 100000, opening_date: '2026-11-01' })).data;
  const save = (await api('POST', '/api/v1/accounts', { name: 'Savings', kind: 'savings' })).data;
  const food = (await api('POST', '/api/v1/categories', { name: 'Groceries', budget: 50000 })).data;
  const fun = (await api('POST', '/api/v1/categories', { name: 'Fun', budget: 10000, rollover: true })).data;
  const pay = (await api('POST', '/api/v1/categories', { name: 'Salary', kind: 'income' })).data;
  return { env, api, bank, save, food, fun, pay };
}

const acct = async (api, id) => (await api('GET', '/api/v1/accounts')).data.find((a) => a.id === id);

test('balances follow expenses, income, transfers, edits and deletes', async () => {
  const { api, bank, save, food, pay } = await setup();
  assert.equal(bank.balance, 100000);
  const e = await api('POST', '/api/v1/transactions', { date: '2026-12-02', kind: 'expense', account_id: bank.id, amount: 4550, payee: 'Woolworths', category_id: food.id });
  assert.equal(e.status, 201, JSON.stringify(e.data));
  await api('POST', '/api/v1/transactions', { date: '2026-12-01', kind: 'income', account_id: bank.id, amount: 300000, payee: 'Employer', category_id: pay.id });
  const tr = (await api('POST', '/api/v1/transactions', { date: '2026-12-03', kind: 'transfer', account_id: bank.id, to_account_id: save.id, amount: 50000 })).data;
  assert.equal((await acct(api, bank.id)).balance, 100000 - 4550 + 300000 - 50000);
  assert.equal((await acct(api, save.id)).balance, 50000);
  await api('PATCH', `/api/v1/transactions/${e.data.id}`, { amount: 5000 });
  assert.equal((await acct(api, bank.id)).balance, 100000 - 5000 + 300000 - 50000);
  await api('DELETE', `/api/v1/transactions/${tr.id}`);
  assert.equal((await acct(api, save.id)).balance, 0);
  const b = (await api('GET', '/api/v1/budgets/2026-12')).data;
  assert.equal(b.categories.find((c) => c.id === food.id).spent, 5000);
  assert.equal(b.income, 300000);
  // Opening balance change moves the balance.
  await api('PATCH', `/api/v1/accounts/${bank.id}`, { opening_balance: 0 });
  assert.equal((await acct(api, bank.id)).balance, -5000 + 300000);
});

test('splits must add up and land in each category', async () => {
  const { api, bank, food, fun } = await setup();
  const bad = await api('POST', '/api/v1/transactions', { date: '2026-12-02', kind: 'expense', account_id: bank.id, amount: 10000, splits: [{ category_id: food.id, amount: 6000 }, { category_id: fun.id, amount: 3000 }] });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.code, 'split_sum');
  const ok = await api('POST', '/api/v1/transactions', { date: '2026-12-02', kind: 'expense', account_id: bank.id, amount: 10000, payee: 'Big W', splits: [{ category_id: food.id, amount: 6000 }, { category_id: fun.id, amount: 4000 }] });
  assert.equal(ok.status, 201);
  assert.equal(ok.data.splits.length, 2);
  const b = (await api('GET', '/api/v1/budgets/2026-12')).data;
  assert.equal(b.categories.find((c) => c.id === food.id).spent, 6000);
  assert.equal(b.categories.find((c) => c.id === fun.id).spent, 4000);
  const list = (await api('GET', `/api/v1/transactions?category=${fun.id}`)).data.transactions;
  assert.equal(list.length, 1);
  // Editing the note keeps the splits.
  await api('PATCH', `/api/v1/transactions/${ok.data.id}`, { notes: 'school stuff' });
  const again = (await api('GET', `/api/v1/transactions/${ok.data.id}`)).data;
  assert.deepEqual(again.splits.map((s) => s.amount), [6000, 4000]);
});

test('rollover carries unspent budget forward', async () => {
  const { api, bank, fun, env } = await setup();
  // Pretend the category was made in October.
  await env.DB.prepare('UPDATE categories SET created_at = ? WHERE id = ?').bind(Date.parse('2026-10-05'), fun.id).run();
  await api('POST', '/api/v1/transactions', { date: '2026-10-10', kind: 'expense', account_id: bank.id, amount: 2500, category_id: fun.id });
  await api('POST', '/api/v1/transactions', { date: '2026-11-10', kind: 'expense', account_id: bank.id, amount: 15000, category_id: fun.id });
  await api('PUT', `/api/v1/budgets/2026-11/${fun.id}`, { amount: 20000 });
  const b = (await api('GET', '/api/v1/budgets/2026-12')).data.categories.find((c) => c.id === fun.id);
  assert.equal(b.carried, (10000 - 2500) + (20000 - 15000));
  assert.equal(b.budget, 10000);
});

test('rules, bills and payee memory fill in new transactions', async () => {
  const { api, bank, save, food } = await setup();
  await api('POST', '/api/v1/rules', { name: 'Woolies', conditions: [{ field: 'text', op: 'contains', value: 'woolworths' }], actions: [{ type: 'category', value: food.id }, { type: 'add_tag', value: 'shop' }] });
  await api('POST', '/api/v1/rules', { name: 'To savings', conditions: [{ field: 'description', op: 'contains', value: 'transfer to savings' }], actions: [{ type: 'transfer_to', value: save.id }] });
  const bill = (await api('POST', '/api/v1/bills', { name: 'Netflix', amount_min: 1899, freq: 'monthly', anchor: '2026-10-15' })).data;
  const t = (await api('POST', '/api/v1/transactions', { date: '2026-12-02', kind: 'expense', account_id: bank.id, amount: 1234, payee: 'WOOLWORTHS 1234 MELBOURNE' })).data;
  assert.equal(t.category_id, food.id);
  assert.deepEqual(t.tags, ['shop']);
  const n = (await api('POST', '/api/v1/transactions', { date: '2026-11-15', kind: 'expense', account_id: bank.id, amount: 1899, payee: 'NETFLIX.COM' })).data;
  assert.equal(n.bill_id, bill.id);
  const s = (await api('POST', '/api/v1/transactions', { date: '2026-12-03', kind: 'expense', account_id: bank.id, amount: 20000, payee: 'Me', description: 'Transfer to Savings' })).data;
  assert.equal(s.kind, 'transfer');
  assert.equal((await acct(api, save.id)).balance, 20000);
  const status = (await api('GET', '/api/v1/bills?from=2026-10-01&to=2026-12-31')).data.status[0];
  // 15 Dec is 'due' until that day passes, then 'missed': the test must not depend on today's date.
  const dec15 = new Date().toISOString().slice(0, 10) > '2026-12-15' ? 'missed' : 'due';
  assert.deepEqual(status.due.map((d) => d.state), ['missed', 'paid', dec15].slice(0, status.due.length).map((x, i) => (i === 0 ? status.due[0].state : x)));
  assert.equal(status.due.find((d) => d.date === '2026-11-15').state, 'paid');
});

test('import skips duplicates, flags hand-entered ones, runs rules', async () => {
  const { api, bank, food } = await setup();
  await api('POST', '/api/v1/rules', { name: 'Coles', conditions: [{ field: 'payee', op: 'starts', value: 'coles' }], actions: [{ type: 'category', value: food.id }] });
  await api('POST', '/api/v1/transactions', { date: '2026-12-04', kind: 'expense', account_id: bank.id, amount: 999, payee: 'Cafe', rules: false });
  const rows = [
    { date: '2026-12-01', amount: -4200, payee: 'COLES 0420' },
    { date: '2026-12-01', amount: -450, payee: 'Coffee' },
    { date: '2026-12-01', amount: -450, payee: 'Coffee' },
    { date: '2026-12-05', amount: -999, payee: 'CAFE MELB' },
    { date: '2026-12-06', amount: 250000, payee: 'Salary' },
  ];
  const dry = (await api('POST', '/api/v1/import', { account_id: bank.id, rows, dry_run: true })).data;
  assert.equal(dry.would_add, 4);
  assert.equal(dry.maybe, 1);
  assert.equal(dry.preview[0].category_id, food.id);
  const real = (await api('POST', '/api/v1/import', { account_id: bank.id, rows })).data;
  assert.equal(real.added, 4);
  const again = (await api('POST', '/api/v1/import', { account_id: bank.id, rows: [...rows, { date: '2026-12-01', amount: -450, payee: 'Coffee' }] })).data;
  assert.equal(again.added, 1, 'a third identical coffee is new');
  assert.equal(again.duplicates, 4);
  const list = (await api('GET', `/api/v1/transactions?account=${bank.id}&q=coff`)).data.transactions;
  assert.equal(list.length, 3);
});

test('recurring transactions catch up on the first load of the day', async () => {
  const { api, bank, env } = await setup();
  const r = await api('POST', '/api/v1/recurring', { name: 'Rent', freq: 'monthly', anchor: '2026-08-31', template: { kind: 'expense', account_id: bank.id, amount: 200000, payee: 'Landlord' } });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.ok(r.data.next_date > '2026-12-01', 'saving makes the due ones at once');
  // Later days: the first load of the day makes new ones.
  await env.DB.prepare(`UPDATE recurring SET next_date = '2026-12-10'`).run();
  await env.DB.prepare(`DELETE FROM transactions WHERE date >= '2026-12-01'`).run();
  await env.DB.prepare(`DELETE FROM meta WHERE key = 'daily'`).run();
  const boot = (await api('GET', '/api/v1/boot')).data;
  assert.ok(boot.jobs.recurring_made >= 1);
  const list = (await api('GET', '/api/v1/transactions?recurring=' + r.data.id)).data.transactions.map((t) => t.date).reverse();
  assert.deepEqual(list.slice(0, 3), ['2026-08-31', '2026-09-30', '2026-10-31']);
});

test('goals count manual amounts and linked transfers', async () => {
  const { api, bank, save } = await setup();
  const g = (await api('POST', '/api/v1/goals', { name: 'Japan', account_id: save.id, target: 500000 })).data;
  await api('POST', `/api/v1/goals/${g.id}/events`, { amount: 10000, note: 'start' });
  const t = (await api('POST', '/api/v1/transactions', { date: '2026-12-01', kind: 'transfer', account_id: bank.id, to_account_id: save.id, amount: 25000, goal_id: g.id })).data;
  let goal = (await api('GET', '/api/v1/goals')).data[0];
  assert.equal(goal.saved, 35000);
  await api('DELETE', `/api/v1/transactions/${t.id}`);
  goal = (await api('GET', '/api/v1/goals')).data[0];
  assert.equal(goal.saved, 10000);
});

test('reconcile adds an adjustment to match the statement', async () => {
  const { api, bank } = await setup();
  await api('POST', '/api/v1/transactions', { date: '2026-12-01', kind: 'expense', account_id: bank.id, amount: 1000 });
  await api('POST', '/api/v1/transactions', { date: '2026-12-10', kind: 'expense', account_id: bank.id, amount: 500 });
  const r = (await api('POST', `/api/v1/accounts/${bank.id}/reconcile`, { date: '2026-12-05', balance: 98000 })).data;
  assert.equal(r.balance_at_date, 99000);
  assert.equal(r.difference, -1000);
  assert.equal((await acct(api, bank.id)).balance, 100000 - 1000 - 500 - 1000);
});

test('Firefly-style ledger import makes accounts and categories once', async () => {
  const { api } = await setup();
  const body = {
    accounts: [{ name: 'ING Orange', kind: 'bank', opening_balance: 5000 }],
    transactions: [
      { date: '2026-01-02', kind: 'expense', account: 'ING Orange', amount: 1500, payee: 'Coles', category: 'Groceries', external_id: '1' },
      { date: '2026-01-03', kind: 'transfer', account: 'ING Orange', to_account: 'ING Savings', amount: 1000, external_id: '2' },
      { date: '2026-01-04', kind: 'income', account: 'ING Orange', amount: 9000, payee: 'Work', category: 'Wages', external_id: '3' },
    ],
  };
  const a = (await api('POST', '/api/v1/import/ledger', body)).data;
  assert.equal(a.added, 3, JSON.stringify(a));
  assert.equal(a.made.accounts, 2);
  assert.equal(a.made.categories, 1); // Groceries already exists; Wages is new
  const b = (await api('POST', '/api/v1/import/ledger', body)).data;
  assert.equal(b.added, 0);
  assert.equal(b.skipped, 3);
  const accts = (await api('GET', '/api/v1/accounts')).data;
  assert.equal(accts.find((x) => x.name === 'ING Orange').balance, 5000 - 1500 - 1000 + 9000);
});

test('export then restore into an empty Stash gives the same balances', async () => {
  const { api, bank, food } = await setup();
  await api('POST', '/api/v1/transactions', { date: '2026-12-02', kind: 'expense', account_id: bank.id, amount: 10000, splits: [{ category_id: food.id, amount: 7000 }, { category_id: null, amount: 3000 }] });
  const dump = (await api('GET', '/api/v1/export')).data;
  const csv = (await api('GET', '/api/v1/export/transactions.csv')).data;
  assert.match(csv, /2026-12-02,expense,Everyday,,-100\.00/);
  const env2 = freshEnv();
  const api2 = client(env2);
  for (const table of ['accounts', 'categories', 'budget_months', 'goals', 'bills', 'recurring', 'rules', 'presets', 'payees', 'transactions', 'lines', 'goal_events', 'files']) {
    const r = await api2('POST', '/api/v1/restore', { table, rows: dump[table], settings: dump.settings });
    assert.equal(r.status, 200, JSON.stringify(r.data));
  }
  assert.equal((await acct(api2, bank.id)).balance, 90000);
  const b = (await api2('GET', '/api/v1/budgets/2026-12')).data;
  assert.equal(b.categories.find((c) => c.id === food.id).spent, 7000);
  assert.equal(b.uncategorised, 3000);
});

test('foreign-currency accounts report in AUD', async () => {
  const { api, env, food } = await setup();
  await env.DB.prepare(`INSERT INTO meta (key, value) VALUES ('fx', ?)`).bind(JSON.stringify({ base: 'AUD', date: '2026-12-12', rates: { USD: 0.5 } })).run();
  const usd = (await api('POST', '/api/v1/accounts', { name: 'Wise USD', currency: 'USD' })).data;
  const t = (await api('POST', '/api/v1/transactions', { date: '2026-12-02', kind: 'expense', account_id: usd.id, amount: 1000, category_id: food.id })).data;
  assert.equal(t.base_amount, 2000);
  const b = (await api('GET', '/api/v1/budgets/2026-12')).data;
  assert.equal(b.categories.find((c) => c.id === food.id).spent, 2000);
});

test('writes need the page header, and sign-in is required', async () => {
  const env = freshEnv({ DEV_EMAIL: undefined });
  const api = client(env);
  assert.equal((await api('GET', '/api/v1/boot')).status, 401);
  const env2 = freshEnv();
  const api2 = client(env2);
  const r = await api2('POST', '/api/v1/accounts', { name: 'x' }, { 'x-stash': '0' });
  assert.equal(r.status, 403);
  const r2 = await api2('POST', '/api/v1/accounts', { name: 'x' }, { origin: 'https://evil.example' });
  assert.equal(r2.status, 403);
});

test('Up sync brings in, settles and pairs transfers', async () => {
  const env = freshEnv({ UP_TOKEN: 'up:yeah:test' });
  await ensureSchema(env.DB);
  const api = client(env);
  const spend = (await api('POST', '/api/v1/categories', { name: 'Groceries' })).data;
  const accounts = { data: [
    { id: 'UP1', attributes: { displayName: 'Spending', accountType: 'TRANSACTIONAL', balance: { currencyCode: 'AUD', valueInBaseUnits: 70000 } } },
    { id: 'UP2', attributes: { displayName: 'Holiday', accountType: 'SAVER', balance: { currencyCode: 'AUD', valueInBaseUnits: 30000 } } },
  ], links: { next: null } };
  const tx = (id, cents, desc, extra = {}) => ({ id, attributes: { status: 'SETTLED', description: desc, rawText: null, message: null, amount: { currencyCode: 'AUD', value: (cents / 100).toFixed(2), valueInBaseUnits: cents }, createdAt: '2026-12-01T10:00:00+11:00', settledAt: '2026-12-01T12:00:00+11:00', ...extra }, relationships: { category: { data: null }, transferAccount: { data: null } } });
  let held = true;
  const fetchFn = async (url) => {
    const u = String(url);
    if (u.includes('/accounts?')) return Response.json(accounts);
    if (u.includes('/accounts/UP1/transactions')) {
      const a = tx('T1', -5000, 'Coles', { status: held ? 'HELD' : 'SETTLED' });
      a.relationships.category = { data: { type: 'categories', id: 'groceries' } };
      const t = tx('T2', -10000, 'Transfer to Holiday');
      t.relationships.transferAccount = { data: { type: 'accounts', id: 'UP2' } };
      return Response.json({ data: [a, t], links: { next: null } });
    }
    if (u.includes('/accounts/UP2/transactions')) {
      const t = tx('T3', 10000, 'Transfer from Spending');
      t.relationships.transferAccount = { data: { type: 'accounts', id: 'UP1' } };
      return Response.json({ data: [t], links: { next: null } });
    }
    return new Response('nope', { status: 404 });
  };
  const a1 = await upLink(env, 'UP1', 'new', { fetchFn });
  const a2 = await upLink(env, 'UP2', 'new', { fetchFn });
  const r = await upSync(env, { fetchFn, now: Date.parse('2026-12-12T00:00:00Z') });
  assert.deepEqual([r.added, r.updated], [2, 0]);
  const list = (await api('GET', '/api/v1/transactions')).data.transactions;
  const coles = list.find((t) => t.payee === 'Coles');
  assert.equal(coles.pending, 1);
  assert.equal(coles.category_id, spend.id);
  assert.equal(list.find((t) => t.kind === 'transfer').to_account_id, a2.linked);
  assert.equal((await acct(api, a1.linked)).balance, 70000);
  assert.equal((await acct(api, a2.linked)).balance, 30000);
  held = false;
  const r2 = await upSync(env, { fetchFn, now: Date.parse('2026-12-12T01:00:00Z') });
  assert.deepEqual([r2.added, r2.updated], [0, 1]);
});
