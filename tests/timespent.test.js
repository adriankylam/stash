import test from 'node:test';
import assert from 'node:assert/strict';
import { recordTime } from '../src/lib/timespent.js';

const post = (body) => new Request('https://x/api/v1/time', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });

test('time spent: writes seconds for the signed-in person, refuses bad input', async () => {
  const points = [];
  const env = { TIME: { writeDataPoint: (p) => points.push(p) } };
  assert.equal((await recordTime(post({ s: 300 }), env, 'app', 'Adrian@Example.com')).status, 204);
  assert.deepEqual(points[0], { indexes: ['app'], blobs: ['app', 'adrian@example.com'], doubles: [300] });
  for (const s of [0, -5, 901, 'x', null]) assert.equal((await recordTime(post({ s }), env, 'app', 'a@b.c')).status, 400, String(s));
  assert.equal((await recordTime(post({ s: 10 }), env, 'app', 'service')).status, 204);
  assert.equal((await recordTime(post({ s: 10 }), {}, 'app', 'a@b.c')).status, 204, 'no binding: accepted, nothing written');
  assert.equal(points.length, 1);
});
