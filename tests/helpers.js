import { FakeD1 } from './d1.js';
import { resetSchemaCache } from '../src/db.js';
import { handle } from '../src/worker.js';

// A stand-in R2 bucket in memory.
export function fakeR2() {
  const store = new Map();
  return {
    store,
    async put(key, buf, opts = {}) { store.set(key, { buf: new Uint8Array(buf), type: opts.httpMetadata && opts.httpMetadata.contentType }); },
    async get(key) { const o = store.get(key); return o ? { body: o.buf, arrayBuffer: async () => o.buf.slice().buffer } : null; },
    async delete(keys) { for (const k of [].concat(keys)) store.delete(k); },
  };
}

export function freshEnv(extra = {}) {
  resetSchemaCache();
  return {
    DB: new FakeD1(),
    FILES: fakeR2(),
    ASSETS: { fetch: async () => new Response('asset') },
    DEV_EMAIL: 'me@example.com',
    ...extra,
  };
}

// Calls the Worker as the signed-in person from localhost (DEV_EMAIL).
export function client(env) {
  return async (method, path, body, headers = {}) => {
    const init = { method, headers: { 'x-stash': '1', origin: 'http://localhost', ...headers } };
    if (body !== undefined) {
      if (body instanceof Uint8Array) init.body = body;
      else { init.body = JSON.stringify(body); init.headers['content-type'] = 'application/json'; }
    }
    const res = await handle(new Request('http://localhost' + path, init), env, {});
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data, headers: res.headers };
  };
}
