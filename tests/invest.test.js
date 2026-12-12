import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshEnv, client } from './helpers.js';

async function setup() {
  const env = freshEnv();
  const api = client(env);
  const bank = (await api('POST', '/api/v1/accounts', { name: 'Everyday', kind: 'bank', opening_balance: 1000000 })).data;
  const port = (await api('POST', '/api/v1/invest/portfolios', { name: 'CommSec', cash_account_id: bank.id })).data;
  const bhp = (await api('POST', '/api/v1/invest/securities', { name: 'BHP Group', ticker: 'BHP.AX', currency: 'AUD', feed: 'manual' })).data;
  return { env, api, bank, port, bhp };
}
const acct = async (api, id) => (await api('GET', '/api/v1/accounts')).data.find((a) => a.id === id);

test('trades move money between the cash account and the portfolio', async () => {
  const { api, bank, port, bhp } = await setup();
  assert.ok(port.account_id);
  const buy = await api('POST', '/api/v1/invest/trades', { portfolio_id: port.id, security_id: bhp.id, date: '2026-01-05', type: 'buy', shares: 100, amount: 450000, fees: 1000 });
  assert.equal(buy.status, 201, JSON.stringify(buy.data));
  assert.equal((await acct(api, bank.id)).balance, 1000000 - 451000);
  assert.equal((await acct(api, port.account_id)).balance, 451000);
  const div = (await api('POST', '/api/v1/invest/trades', { portfolio_id: port.id, security_id: bhp.id, date: '2026-03-01', type: 'dividend', amount: 8000, franking: 3429 })).data[0];
  assert.equal((await acct(api, bank.id)).balance, 1000000 - 451000 + 8000);
  const tx = (await api('GET', `/api/v1/transactions/${div.txn_id}`)).data;
  assert.equal(tx.kind, 'income');
  const cats = (await api('GET', '/api/v1/categories')).data;
  assert.equal(cats.find((c) => c.id === tx.category_id).name, 'Dividends');
  // Dividends count as income in the budget.
  assert.equal((await api('GET', '/api/v1/budgets/2026-03')).data.income, 8000);
  // The cash side can't be changed directly.
  const bad = await api('PATCH', `/api/v1/transactions/${div.txn_id}`, { amount: 1 });
  assert.equal(bad.status, 400);
  // Editing the trade rewrites the cash side.
  const sell = (await api('POST', '/api/v1/invest/trades', { portfolio_id: port.id, security_id: bhp.id, date: '2026-04-01', type: 'sell', shares: 50, amount: 250000, fees: 1000 })).data[0];
  assert.equal((await acct(api, bank.id)).balance, 1000000 - 451000 + 8000 + 249000);
  await api('PATCH', `/api/v1/invest/trades/${sell.id}`, { amount: 260000 });
  assert.equal((await acct(api, bank.id)).balance, 1000000 - 451000 + 8000 + 259000);
  await api('DELETE', `/api/v1/invest/trades/${sell.id}`);
  assert.equal((await acct(api, bank.id)).balance, 1000000 - 451000 + 8000);
  const all = (await api('GET', '/api/v1/invest')).data;
  assert.equal(all.trades.length, 2);
  // Deleting the portfolio removes its account and cash sides.
  assert.equal((await api('DELETE', `/api/v1/accounts/${port.account_id}`)).status, 400);
  await api('DELETE', `/api/v1/invest/portfolios/${port.id}`);
  assert.equal((await acct(api, bank.id)).balance, 1000000);
  assert.equal(await acct(api, port.account_id), undefined);
});

test('prices: typed in, read back by year, latest kept on the security', async () => {
  const { api, bhp } = await setup();
  await api('POST', `/api/v1/invest/securities/${bhp.id}/prices`, { rows: [{ date: '2025-12-31', close: 40 }, { date: '2026-01-02', close: 41.5 }, { date: '2026-01-05', close: 42 }] });
  const p = (await api('GET', `/api/v1/invest/prices?ids=${bhp.id}`)).data[bhp.id];
  assert.deepEqual(p.dates, ['2025-12-31', '2026-01-02', '2026-01-05']);
  assert.deepEqual(p.closes, [40, 41.5, 42]);
  const s = (await api('GET', '/api/v1/invest')).data.securities.find((x) => x.id === bhp.id);
  assert.equal(s.price, 42);
});

test('refresh: Yahoo closes are stored, errors are kept on the security', async (t) => {
  const { env, api, port } = await setup();
  const cba = (await api('POST', '/api/v1/invest/securities', { name: 'CBA', ticker: 'CBA.AX', currency: 'AUD', feed: 'yahoo' })).data;
  const bad = (await api('POST', '/api/v1/invest/securities', { name: 'Nope', ticker: 'NOPE.AX', currency: 'AUD', feed: 'yahoo', watch: true })).data;
  await api('POST', '/api/v1/invest/trades', { portfolio_id: port.id, security_id: cba.id, date: '2026-12-01', type: 'buy', shares: 1, amount: 15000, cash: false });
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = async (url) => {
    if (String(url).includes('NOPE')) return new Response(JSON.stringify({ chart: { result: null, error: { description: 'No data found, symbol may be delisted' } } }), { status: 404 });
    const day = (d) => Date.parse(d + 'T00:00:00Z') / 1000;
    return new Response(JSON.stringify({ chart: { result: [{
      meta: { currency: 'AUD', gmtoffset: 39600, fullExchangeName: 'ASX' },
      timestamp: [day('2026-12-01') - 39600 + 3600 * 10, day('2026-12-02') - 39600 + 3600 * 10],
      indicators: { quote: [{ close: [150.25, 151.5] }] },
      events: { splits: { 1: { date: day('2026-06-01'), numerator: 2, denominator: 1 } } },
    }] } }), { headers: { 'content-type': 'application/json' } });
  };
  const r = (await api('POST', '/api/v1/invest/refresh', {})).data;
  assert.equal(r.checked, 2, JSON.stringify(r));
  assert.equal(r.updated, 1);
  assert.equal(r.errors.length, 1);
  const secs = (await api('GET', '/api/v1/invest')).data.securities;
  const c = secs.find((s) => s.id === cba.id);
  assert.equal(c.price, 151.5);
  assert.equal(c.price_date, '2026-12-02');
  assert.equal(c.events.splits[0].ratio, 2);
  assert.match(secs.find((s) => s.id === bad.id).feed_error, /delisted/);
  // Fresh now: nothing to do until it goes stale.
  assert.equal((await api('POST', '/api/v1/invest/refresh', {})).data.checked, 0);
  void env;
});

test('import: makes securities, skips repeats', async () => {
  const { api, port, bank } = await setup();
  const rows = [
    { date: '2026-02-01', type: 'buy', ticker: 'BHP', shares: 10, price: 45, fees: 500 },
    { date: '2026-02-02', type: 'buy', ticker: 'VAS', name: 'Vanguard Australian Shares', shares: 5, price: 100, fees: 500 },
  ];
  const dry = (await api('POST', '/api/v1/invest/import', { portfolio_id: port.id, rows, dry_run: true })).data;
  assert.equal(dry.preview.length, 2);
  assert.equal(dry.new_securities.length, 1, 'BHP matched the existing BHP.AX');
  const r = (await api('POST', '/api/v1/invest/import', { portfolio_id: port.id, rows })).data;
  assert.equal(r.imported, 2, JSON.stringify(r));
  assert.equal(r.securities_made, 1);
  const vas = (await api('GET', '/api/v1/invest')).data.securities.find((s) => s.ticker === 'VAS');
  assert.equal(vas.feed_ticker, 'VAS.AX');
  assert.equal((await acct(api, bank.id)).balance, 1000000 - 45500 - 50500);
  const again = (await api('POST', '/api/v1/invest/import', { portfolio_id: port.id, rows })).data;
  assert.equal(again.imported, 0);
  assert.equal(again.duplicates, 2);
});

test('classifications: template, assignments, saved snapshot in boot', async () => {
  const { api, bhp, port } = await setup();
  const x = (await api('POST', '/api/v1/invest/taxonomies', { template: 'asset_class' })).data;
  let all = (await api('GET', '/api/v1/invest')).data;
  const classes = all.classes.filter((c) => c.taxonomy_id === x.id);
  assert.equal(classes.length, 5);
  const eq = classes.find((c) => c.name === 'Shares');
  await api('PUT', `/api/v1/invest/taxonomies/${x.id}`, { name: 'Asset classes', classes, assign: [{ class_id: eq.id, item_id: bhp.id, weight: 1 }] });
  all = (await api('GET', '/api/v1/invest')).data;
  assert.equal(all.assign.length, 1);
  await api('PUT', '/api/v1/invest/settings', { values: { [port.account_id]: { now: 123456, months: { '2026-11': 100000 } } } });
  const boot = (await api('GET', '/api/v1/boot')).data;
  assert.equal(boot.portfolios.length, 1);
  assert.equal(boot.invest_values.values[port.account_id].now, 123456);
});
