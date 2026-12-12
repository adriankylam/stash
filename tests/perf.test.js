import { test } from 'node:test';
import assert from 'node:assert/strict';
import { holdings, performance, xirr, realisedSales, rebalance, periodRange, fyOf, cashEffect } from '../public/assets/perf.js';

const sec = new Map([['bhp', { currency: 'AUD', split_adjusted: true }], ['voo', { currency: 'USD', split_adjusted: true }]]);
const series = (pairs) => ({ dates: pairs.map((p) => p[0]), closes: pairs.map((p) => p[1]) });

test('holdings: FIFO cost, realised gain, dividends, splits', () => {
  const trades = [
    { id: 1, portfolio_id: 'p', security_id: 'bhp', date: '2025-01-02', type: 'buy', shares: 100, amount: 400000, fees: 1000 },
    { id: 2, portfolio_id: 'p', security_id: 'bhp', date: '2025-02-02', type: 'buy', shares: 100, amount: 500000, fees: 1000 },
    { id: 3, portfolio_id: 'p', security_id: 'bhp', date: '2025-03-02', type: 'sell', shares: 150, amount: 900000, fees: 1000 },
    { id: 4, portfolio_id: 'p', security_id: 'bhp', date: '2025-04-02', type: 'dividend', amount: 5000, franking: 2143 },
    { id: 5, portfolio_id: 'p', security_id: 'bhp', date: '2025-05-02', type: 'split', ratio: 2 },
  ];
  const [h] = holdings(trades);
  assert.equal(h.shares, 100);
  // Left: 50 of the second lot (cost 501000/2).
  assert.equal(h.cost, 250500);
  // Proceeds 899000 - cost (401000 + 250500).
  assert.equal(h.realised, 899000 - 651500);
  assert.equal(h.dividends, 5000);
  assert.equal(h.franking, 2143);
  assert.equal(cashEffect(trades[0]), 401000);
  assert.equal(cashEffect(trades[2]), -899000);
  const sales = realisedSales(trades);
  assert.equal(sales.length, 2);
  assert.equal(sales.reduce((a, s) => a + s.gain, 0), 899000 - 651500);
});

test('performance: time-weighted return ignores when money arrives', () => {
  // Price doubles, then a big top-up, then flat: TTWROR = 100%.
  const prices = new Map([['bhp', series([['2025-01-01', 10], ['2025-01-10', 20]])]]);
  const trades = [
    { id: 1, portfolio_id: 'p', security_id: 'bhp', date: '2025-01-01', type: 'buy', shares: 10, amount: 10000 },
    { id: 2, portfolio_id: 'p', security_id: 'bhp', date: '2025-01-15', type: 'buy', shares: 100, amount: 200000 },
  ];
  const ctx = { trades, securities: sec, prices, fx: () => null, base: 'AUD', portfolios: new Map([['p', { currency: 'AUD' }]]), only: null };
  const { summary, rows } = performance(ctx, '2025-01-01', '2025-01-31');
  assert.ok(Math.abs(summary.ttwror - 1) < 1e-9, String(summary.ttwror));
  assert.equal(summary.end_value, 110 * 2000);
  assert.equal(summary.gain, 220000 - 210000);
  assert.equal(rows.length, 31);
  assert.ok(summary.irr > 1, 'money-weighted return is large over a month');
});

test('performance: foreign shares valued with the exchange rate', () => {
  const prices = new Map([['voo', series([['2025-01-01', 100]])]]);
  const fx = series([['2025-01-01', 1.5], ['2025-01-03', 1.6]]);
  const trades = [{ id: 1, portfolio_id: 'p', security_id: 'voo', date: '2025-01-01', type: 'buy', shares: 1, amount: 15000, fx: 1.5 }];
  const ctx = { trades, securities: sec, prices, fx: (c) => (c === 'USD' ? fx : null), base: 'AUD', portfolios: new Map([['p', { currency: 'AUD' }]]), only: null };
  const { summary } = performance(ctx, '2025-01-01', '2025-01-05');
  assert.equal(summary.end_value, 16000);
  assert.ok(Math.abs(summary.ttwror - (16000 / 15000 - 1)) < 1e-9);
});

test('xirr: one year at 10%', () => {
  const r = xirr([['2024-01-01', -1000], ['2025-01-01', 1100]]);
  assert.ok(Math.abs(r - 0.1) < 0.002, String(r));
  assert.equal(xirr([['2024-01-01', -1000]]), null);
});

test('rebalance: targets per level', () => {
  const classes = [
    { id: 'eq', name: 'Shares', target: 0.8 }, { id: 'au', parent_id: 'eq', name: 'Australian', target: 0.5 }, { id: 'int', parent_id: 'eq', name: 'International', target: 0.5 },
    { id: 'cash', name: 'Cash', target: 0.2 },
  ];
  const { rows, total } = rebalance(classes, new Map([['au', 60000], ['int', 20000], ['cash', 20000]]));
  assert.equal(total, 100000);
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.equal(by.eq.value, 80000);
  assert.equal(by.au.delta, -20000);
  assert.equal(by.int.delta, 20000);
  assert.equal(by.cash.delta, 0);
});

test('periods and financial years', () => {
  assert.deepEqual(periodRange('fy', '2026-12-12'), ['2026-07-01', '2026-12-12']);
  assert.deepEqual(periodRange('lfy', '2026-03-01'), ['2024-07-01', '2025-06-30']);
  assert.equal(fyOf('2026-06-30'), '2025-26');
  assert.equal(fyOf('2026-07-01'), '2026-27');
});

test('market hours for live price updates', async () => {
  const { marketOpen, marketOf } = await import('../public/assets/perf.js');
  const vas = { ticker: 'VAS.AX', currency: 'AUD', feed: 'yahoo', kind: 'etf' };
  assert.equal(marketOf(vas), 'AU');
  assert.equal(marketOf({ ticker: 'VOO', currency: 'USD' }), 'US');
  // Thu 11 Dec 2025 02:00 UTC = 1 pm Sydney (open); 08:00 UTC = 7 pm (closed); Sat closed.
  assert.equal(marketOpen(vas, new Date('2025-12-11T02:00:00Z')), true);
  assert.equal(marketOpen(vas, new Date('2025-12-11T08:00:00Z')), false);
  assert.equal(marketOpen(vas, new Date('2025-12-13T02:00:00Z')), false);
  // 3 pm New York on a Wednesday.
  assert.equal(marketOpen({ ticker: 'VOO', currency: 'USD', feed: 'yahoo' }, new Date('2025-12-10T20:00:00Z')), true);
  assert.equal(marketOpen({ kind: 'crypto', feed: 'coingecko' }, new Date('2025-12-13T02:00:00Z')), true);
  assert.equal(marketOpen({ ...vas, feed: 'manual' }, new Date('2025-12-11T02:00:00Z')), false);
});
