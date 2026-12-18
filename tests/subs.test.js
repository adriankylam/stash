import test from 'node:test';
import assert from 'node:assert/strict';
import { remindDays, cleanRemind, remindersFor, priceChange, reminderText } from '../public/assets/subs.js';
import { subscriptionAlerts, subscriptionList, importRenewals, costCents } from '../src/subs.js';
import { StashSubs } from '../src/worker.js';
import { freshEnv, client } from './helpers.js';

const sub = (x) => ({ kind: 'subscription', active: 1, every: 1, amount_min: 1000, amount_max: 1000, auto_renew: 1, remind: '', cancel_days: 0, ...x });
const money = (c) => `$${(c / 100).toFixed(2)}`;

test('usual reminder days: long subscriptions only', () => {
  assert.deepEqual(remindDays(sub({ freq: 'yearly' })), [7, 1]);
  assert.deepEqual(remindDays(sub({ freq: 'monthly' })), []);
  assert.deepEqual(remindDays(sub({ freq: 'monthly', every: 6 })), [7, 1]);
  assert.deepEqual(remindDays({ kind: 'bill', freq: 'yearly' }), []);
  assert.deepEqual(remindDays(sub({ freq: 'monthly', remind: '14,3' })), [14, 3]);
  assert.deepEqual(remindDays(sub({ freq: 'yearly', remind: 'off' })), []);
  assert.equal(cleanRemind(' 1, 7 7 '), '7,1');
  assert.equal(cleanRemind('soon'), undefined);
  assert.equal(cleanRemind('Off'), 'off');
});

test('renewal, cancel-by and trial reminders', () => {
  const y = sub({ name: 'M365', freq: 'yearly', anchor: '2025-12-25' });
  assert.deepEqual(remindersFor(y, [], '2026-12-18').map((r) => [r.kind, r.date, r.daysLeft]), [['renewal', '2026-12-25', 7]]);
  assert.equal(remindersFor(y, [], '2026-12-19').length, 0);
  const c = sub({ name: 'Gym', freq: 'yearly', anchor: '2027-01-31', cancel_days: 30 });
  const r = remindersFor(c, [], '2026-12-31');
  assert.deepEqual(r.map((x) => [x.kind, x.date, x.renews]), [['cancel', '2027-01-01', '2027-01-31']]);
  assert.match(reminderText(c, r[0], money), /cancel tomorrow \(2027-01-01\) or it renews on 2027-01-31 for \$10\.00/);
  const t = sub({ name: 'Disney+', freq: 'monthly', anchor: '2026-12-21', trial_end: '2026-12-20' });
  assert.deepEqual(remindersFor(t, [], '2026-12-17').map((x) => x.kind), ['trial']);
  assert.equal(remindersFor(t, [], '2026-12-16').length, 0);
  assert.equal(remindersFor({ ...y, active: 0 }, [], '2026-12-18').length, 0);
  assert.equal(remindersFor({ ...y, end_date: '2026-06-01' }, [], '2026-12-18').length, 0);
});

test('price changes: once, recent, subscriptions only', () => {
  const pays = [{ id: 'a', date: '2026-11-14', amount: 1899 }, { id: 'b', date: '2026-12-14', amount: 2299 }];
  assert.deepEqual(priceChange(pays), { from: 1899, to: 2299, date: '2026-12-14', txn_id: 'b' });
  assert.equal(priceChange([{ id: 'a', date: '2026-11-14', amount: 1899 }, { id: 'b', date: '2026-12-14', amount: 1900 }]), null);
  const n = sub({ name: 'Netflix', freq: 'monthly', anchor: '2026-01-14' });
  assert.deepEqual(remindersFor(n, pays, '2026-12-18').map((x) => x.kind), ['price']);
  assert.equal(remindersFor({ ...n, price_seen: 'b' }, pays, '2026-12-18').length, 0);
  assert.equal(remindersFor(n, pays, '2027-01-10').length, 0, 'older than 14 days');
  assert.equal(remindersFor({ ...n, kind: 'bill' }, pays, '2026-12-18').length, 0);
});

test('cost text to cents', () => {
  assert.equal(costCents('A$139/yr'), 13900);
  assert.equal(costCents('$1,299.5'), 129950);
  assert.equal(costCents(''), 0);
});

test('Kennel: import its list, list tech ones, alerts once', async () => {
  const env = freshEnv();
  const api = client(env);
  assert.equal((await api('GET', '/api/v1/bills')).status, 200); // runs the migrations
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Australia/Melbourne' });
  const plus = (n) => new Date(Date.parse(today) + n * 864e5).toISOString().slice(0, 10);
  const list = [
    { id: 'm365', name: 'Microsoft 365', renews: plus(7), every: 'year', auto: true, cost: 'A$139/yr', where: 'account.microsoft.com' },
    { id: 'lic', name: 'Some licence', renews: plus(30), every: '', auto: false, cost: '', where: 'the vendor portal' },
  ];
  const subs = new StashSubs({}, env);
  assert.deepEqual(await subs.importRenewals(list), { added: 2, skipped: 0, problems: [] });
  assert.deepEqual(await subs.importRenewals(list), { added: 0, skipped: 2, problems: [] });
  const l = await subs.list({ tag: 'tech' });
  assert.deepEqual(l.items.map((x) => [x.name, x.renews, x.daysLeft, x.cost, x.auto]), [
    ['Microsoft 365', plus(7), 7, '$139.00', true], ['Some licence', plus(30), 30, '$0.00', false]]);
  assert.equal(l.items[0].url, 'https://account.microsoft.com');
  const a = await subs.alerts();
  assert.deepEqual(a.items.map((x) => [x.name, x.kind, x.daysLeft]), [['Microsoft 365', 'renewal', 7], ['Some licence', 'renewal', 30]]);
  assert.match(a.items[0].text, /Microsoft 365: renews in 7 days .*\$139\.00/);
  assert.match(a.items[1].text, /due in 30 days .*renew it yourself/);

  // A price change is alerted once.
  const b = (await api('POST', '/api/v1/bills', { name: 'Netflix', amount_min: 1899, amount_max: 2299, freq: 'monthly', anchor: plus(20), kind: 'subscription', url: 'netflix.com' })).data;
  assert.equal(b.url, 'https://netflix.com');
  const acc = (await api('POST', '/api/v1/accounts', { name: 'Card', kind: 'credit' })).data;
  await api('POST', '/api/v1/transactions', { transactions: [
    { date: plus(-40), kind: 'expense', account_id: acc.id, amount: 1899, payee: 'Netflix', bill_id: b.id },
    { date: plus(-2), kind: 'expense', account_id: acc.id, amount: 2299, payee: 'Netflix', bill_id: b.id }] });
  const first = await subscriptionAlerts(env);
  assert.deepEqual(first.items.filter((x) => x.kind === 'price').map((x) => x.text.replace(/ \(.*/, '')), ['Netflix: price went up from $18.99 to $22.99']);
  assert.equal((await subscriptionAlerts(env)).items.filter((x) => x.kind === 'price').length, 0);
  assert.ok((await api('GET', '/api/v1/bills')).data.prices[b.id]);
  assert.equal((await subscriptionList(env)).items.length, 3);
  assert.equal((await api('PATCH', `/api/v1/bills/${b.id}`, { remind: 'soon' })).status, 400);
  assert.equal((await api('PATCH', `/api/v1/bills/${b.id}`, { url: 'javascript:alert(1)' })).status, 400);
  assert.equal((await importRenewals(env, 'x')).problems[0], 'Send a list');
});
