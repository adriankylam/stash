// Local server for trying Stash: public/ as static files and the real Worker (src/worker.js)
// on an in-memory database and file store. No outside network.
//   node .github/serve.mjs            -> http://localhost:8787 (signed in as me@example.com)
//   DEMO=1 node .github/serve.mjs     -> with made-up demo data (tests/demo.js)
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { handle } from '../src/worker.js';
import { resetSchemaCache } from '../src/db.js';
import { FakeD1 } from '../tests/d1.js';
import { fakeR2 } from '../tests/helpers.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon', '.txt': 'text/plain' };
const CSP = (await readFile(join(ROOT, '_headers'), 'utf8')).match(/^\/\*\n(?:.*\n)*?\s+Content-Security-Policy: (.*)$/m)[1];

const assets = { fetch: async (req) => {
  const path = decodeURIComponent(new URL(req.url).pathname);
  if (path.includes('..')) return new Response('bad path', { status: 400 });
  try {
    const file = path.endsWith('/') ? `${path}index.html` : path;
    const body = await readFile(join(ROOT, file));
    return new Response(body, { headers: { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store', ...(file.endsWith('.html') ? { 'content-security-policy': CSP } : {}) } });
  } catch { return new Response('not found', { status: 404 }); }
} };

export function makeEnv({ signedIn = true } = {}) {
  resetSchemaCache();
  return { DB: new FakeD1(), FILES: fakeR2(), ASSETS: assets, ...(signedIn ? { DEV_EMAIL: 'me@example.com' } : {}) };
}

export function serve(env, port = 0) {
  return new Promise((resolve) => {
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const url = `http://localhost:${server.address().port}${req.url}`;
      const waits = [];
      try {
        const r = await handle(new Request(url, { method: req.method, headers: req.headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.concat(chunks) }), server.env, { waitUntil: (p) => waits.push(p), passThroughOnException() {} });
        res.writeHead(r.status, Object.fromEntries(r.headers));
        res.end(Buffer.from(await r.arrayBuffer()));
      } catch (e) {
        console.error(e);
        res.writeHead(500); res.end(String(e.stack || e));
      }
      await Promise.allSettled(waits);
    });
    server.env = env;
    server.listen(port, () => resolve(server));
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = makeEnv({ signedIn: !process.env.SIGNED_OUT });
  if (process.env.DEMO) await (await import('../tests/demo.js')).seed(env);
  const server = await serve(env, Number(process.env.PORT || 8787));
  console.log(`Stash on http://localhost:${server.address().port}`);
}
