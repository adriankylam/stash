// Time spent (see public/assets/timespent.js): POST /api/v1/time { s: seconds }
// from the signed-in web app. Written to Workers Analytics Engine (binding TIME,
// dataset app_time; no D1, so it never adds to the D1 read limit), read by
// Kennel's Analytics tab:
//   index1 / blob1 app   blob2 signed-in email   double1 seconds
// One report covers at most 15 minutes; the page sends one every 5.
export const TIME_MAX = 900;

export async function recordTime(request, env, app, email) {
  const reply = (status, body) => new Response(body ? JSON.stringify(body) : null,
    { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  if (request.method !== 'POST') return reply(405, { error: 'method_not_allowed' });
  let body = null;
  try { body = await request.json(); } catch { /* checked below */ }
  const s = Math.round(Number(body && body.s));
  if (!Number.isFinite(s) || s < 1 || s > TIME_MAX) return reply(400, { error: 'bad_seconds' });
  if (!email || email === 'service') return reply(204);
  if (env.TIME) env.TIME.writeDataPoint({ indexes: [app], blobs: [app, String(email).toLowerCase().slice(0, 200)], doubles: [s] });
  return reply(204);
}
