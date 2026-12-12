import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseNum, guessType, detectColumns, rowsFromMap, parseCommSec } from '../public/assets/investparse.js';

test('numbers in broker files', () => {
  assert.equal(parseNum('$1,234.50'), 1234.5);
  assert.equal(parseNum('(9.95)'), -9.95);
  assert.equal(parseNum('1.234,56'), 1234.56);
  assert.equal(parseNum('AUD 12'), 12);
  assert.equal(parseNum(''), null);
  assert.equal(guessType('Buy'), 'buy');
  assert.equal(guessType('DRP'), 'buy');
  assert.equal(guessType('Dividend'), 'dividend');
  assert.equal(guessType('', -5), 'sell');
});

test('generic CSV with columns found by header', () => {
  const rows = [
    ['Trade Date', 'Type', 'Code', 'Quantity', 'Price', 'Brokerage (inc GST)', 'Total'],
    ['03/02/2025', 'Buy', 'VAS', '10', '100.00', '9.50', '1009.50'],
    ['04/02/2025', 'Sell', 'VAS', '-4', '$101.00', '9.50', '394.50'],
    ['05/02/2025', 'Mystery', 'VAS', '1', '1', '', ''],
  ];
  const map = detectColumns(rows[0]);
  assert.equal(map.date, 0); assert.equal(map.ticker, 2); assert.equal(map.shares, 3); assert.equal(map.fees, 5);
  const out = rowsFromMap(rows, map, { order: 'dmy' });
  assert.equal(out[0].date, '2025-02-03');
  assert.equal(out[0].amount, 100000);
  assert.equal(out[0].fees, 950);
  assert.equal(out[1].type, 'sell');
  assert.equal(out[1].shares, 4);
  assert.ok(out[2].skip);
});

test('CommSec statement details', () => {
  const rows = [
    ['Date', 'Reference', 'Details', 'Debit($)', 'Credit($)', 'Balance($)'],
    ['10/03/2025', 'C123', 'B 100 BHP @ 45.120000', '4531.95', '', ''],
    ['11/03/2025', 'C124', 'S 50 BHP @ 46.000000', '', '2290.05', ''],
    ['12/03/2025', '', 'Direct credit', '', '50.00', ''],
  ];
  const out = parseCommSec(rows);
  assert.equal(out.length, 2);
  assert.deepEqual([out[0].type, out[0].ticker, out[0].shares, out[0].amount, out[0].fees], ['buy', 'BHP', 100, 451200, 1995]);
  assert.deepEqual([out[1].type, out[1].amount, out[1].fees], ['sell', 230000, 995]);
  assert.equal(out[0].date, '2025-03-10');
});
