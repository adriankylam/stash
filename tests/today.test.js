import { test } from 'node:test';
import assert from 'node:assert/strict';
import { stashToday, monthIn } from '../src/today.js';
import { StashSubs } from '../src/worker.js';
import { FakeD1 } from './d1.js';
import { resetSchemaCache } from '../src/db.js';

function fakeDb(rules) {
  const seen = [];
  const make = (sql, args = []) => {
    const hit = () => { seen.push({ sql, args }); const r = rules.find(([re]) => re.test(sql)); if (!r) throw new Error(`no rule for ${sql}`); return r[1]; };
    return { bind: (...a) => make(sql, a), first: async () => hit(), all: async () => ({ results: hit() }), run: async () => ({ meta: hit() }) };
  };
  return { seen, prepare: (sql) => make(sql) };
}

test('month in Melbourne', () => {
  assert.equal(monthIn(new Date('2026-11-30T14:00:00Z')), '2026-12'); // 1 am on 1 Dec in Melbourne
});

test('spent and budget this month, null budget when none is set', async () => {
  const db = fakeDb([[/month_totals/, { n: 218400 }], [/budget_months/, { n: 300000, k: 4 }]]);
  assert.deepEqual(await stashToday(db, new Date('2026-12-12T12:00:00Z')), { month: '2026-12', currency: 'AUD', spent: 218400, budget: 300000 });
  assert.deepEqual(db.seen.map((x) => x.args), [['2026-12'], ['2026-12']]);
});

test('Kennel asks over the entrypoint, on the real tables', async () => {
  resetSchemaCache();
  const r = await new StashSubs({}, { DB: new FakeD1() }).today();
  assert.deepEqual([r.spent, r.budget], [0, null]);
});
