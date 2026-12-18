// Stash Worker: /api/* only (everything else is static files from public/).
//   /api/v1/*  Access check, rate limit, write guard, then src/api.js
// Everything is private: there are no public or shared links. No cron, no queues: due
// recurring transactions and exchange rates are done on the first page load of each day.

import { error } from './lib/http.js';
import { verifyAccess, signinReason, reasonCode } from './lib/access.js';
import { ensureSchema } from './db.js';
import { makeApi } from './api.js';
import { recordTime } from './lib/timespent.js';
import { WorkerEntrypoint } from 'cloudflare:workers';
import { subscriptionAlerts, subscriptionList, importRenewals } from './subs.js';

const api = makeApi();
// What an Access service token (a future dashboard) may read.
const SERVICE_READS = /^\/api\/v1\/health\/?$/;

function isLocal(url) {
  return url.hostname === 'localhost' || url.hostname === '127.0.0.1';
}

// Writes must come from this site's own page: same origin, a custom header, and JSON
// (file uploads send the file's own type instead).
function writeGuard(request, url) {
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  if (origin && origin !== url.origin) return false;
  if (!origin && site && site !== 'same-origin') return false;
  if (request.headers.get('x-stash') !== '1') return false;
  if (url.pathname === '/api/v1/files') return true;
  const type = request.headers.get('content-type');
  if (type && !/^application\/json\b/i.test(type)) return false;
  return true;
}

export async function handle(request, env, ctx, { apiImpl = api } = {}) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);

  let who = await verifyAccess(request, env);
  if (!who && env.DEV_EMAIL && isLocal(url)) who = env.DEV_EMAIL; // wrangler dev and tests only
  if (!who) {
    // Say which part is missing, so a setup mistake is obvious (no secret values are shown).
    const why = signinReason(request, env);
    const code = reasonCode(why);
    if (code === 'not_set_up') return error(401, 'not_set_up', 'The stash Worker is missing ACCESS_TEAM, ACCESS_AUD or ALLOWED_EMAIL');
    if (code === 'no_token') return error(401, 'signin', 'Sign in through Cloudflare Access first');
    return error(401, 'token_rejected', `Access signed you in, but the token was refused (${why})`);
  }

  const write = !['GET', 'HEAD'].includes(request.method);
  if (who === 'service' && (write || !SERVICE_READS.test(url.pathname))) return error(403, 'read_only', 'This token can only read health');
  if (write && !writeGuard(request, url)) return error(403, 'cross_site', 'Changes must come from the Stash page');

  if (env.API_LIMIT) {
    const { success } = await env.API_LIMIT.limit({ key: `api:${who}` });
    if (!success) return error(429, 'rate_limited', 'Too many requests. Slow down a little.', { headers: { 'retry-after': '60' } });
  }
  if (url.pathname === '/api/v1/time') return recordTime(request, env, 'stash', who);

  try { await ensureSchema(env.DB); } catch (err) {
    console.error('schema upgrade failed', err && err.stack || err);
    return error(500, 'db_upgrade_failed', `The database upgrade failed: ${String(err && err.message || err).slice(0, 300)}`);
  }
  const res = await apiImpl(request, env, { ...ctx, who });
  return res || error(404, 'not_found', 'Not found');
}

// For Kennel only (its STASH service binding; nothing on the internet can reach this):
// subscription reminders for its 8 AM Howl alert, its Renewals page, and moving its old list.
export class StashSubs extends WorkerEntrypoint {
  async alerts(opts = {}) { await ensureSchema(this.env.DB); return subscriptionAlerts(this.env, { mark: opts.mark !== false }); }
  async list(opts = {}) { await ensureSchema(this.env.DB); return subscriptionList(this.env, { tag: opts.tag || '' }); }
  async importRenewals(items) { await ensureSchema(this.env.DB); return importRenewals(this.env, items); }
  async fetch() { return error(404, 'not_found', 'Use the RPC methods'); }
}

export default {
  fetch: (request, env, ctx) => handle(request, env, ctx),
};
