#!/usr/bin/env node
// App kit check: the architecture baseline every app shares (Dec 2026). Copied into each
// app as .github/kit-check.mjs by the shared template's sync.sh, and run by the style
// check (so every app's CI runs it with no workflow change). Don't edit an app's copy.
// Master copy: github.com/adriankylam/mini-apps-shared (kit/kit-check.mjs).
//
//   node .github/kit-check.mjs [app-dir]
//
// Checks (each has an id; a deliberate exception goes in .github/kit-allow as
// "<id> <reason>", one per line):
//   kit-files        src/lib/http.js and tools/rev.js, where present, are untouched kit copies
//   workers-dev      wrangler.jsonc sets "workers_dev": false
//   preview-urls     wrangler.jsonc sets "preview_urls": false
//   compat-date      "compatibility_date" is the kit's date (bumped for all apps together)
//   assets-dir       assets.directory is ./public (or ./dist for a built app)
//   run-worker-first a Worker runs only on /api/* (assets.run_worker_first: ["/api/*"])
//   headers-base     _headers sets X-Content-Type-Options: nosniff and a Referrer-Policy on /*
//   csp-hardening    the /* CSP (or every page CSP) has frame-ancestors, object-src and base-uri
//   csp-full         the app has at least one full CSP (default-src) for its pages
//   csp-insights     no CSP allows static.cloudflareinsights.com (own beacon only)
//   package-scripts  package.json has "test" and "dev" scripts
//   ci-dry-run       a workflow runs "wrangler deploy --dry-run"
//
// STRICT is on: any problem fails CI. (Set it to false only to roll out a new rule,
// so apps get a warning first.)
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';

export const STRICT = true;
export const COMPAT_DATE = '2026-12-09';

export function kitCheck(app = '.') {
  const problems = [];
  const add = (id, msg) => problems.push({ id, msg });
  const read = (p) => readFileSync(join(app, p), 'utf8');
  const has = (p) => existsSync(join(app, p));

  const allow = new Map();
  if (has('.github/kit-allow')) {
    for (const line of read('.github/kit-allow').split('\n')) {
      const t = line.replace(/#.*/, '').trim();
      if (!t) continue;
      const [id, ...why] = t.split(/\s+/);
      if (!why.length) add('kit-allow', `.github/kit-allow: "${t}" needs a reason`);
      else allow.set(id, false);
    }
  }

  // kit-files
  if (has('.github/kit.sha256')) {
    for (const line of read('.github/kit.sha256').split('\n')) {
      const m = line.match(/^([0-9a-f]{64})\s+\*?(.+)$/);
      if (!m) continue;
      if (!has(m[2])) { add('kit-files', `${m[2]} is missing: run the template's sync.sh`); continue; }
      const got = createHash('sha256').update(readFileSync(join(app, m[2]))).digest('hex');
      if (got !== m[1]) add('kit-files', `${m[2]} was edited: change kit/ in mini-apps-shared and sync instead`);
    }
  }

  // wrangler.jsonc
  let w = null;
  if (has('wrangler.jsonc')) {
    try { w = parseJsonc(read('wrangler.jsonc')); } catch (e) { add('wrangler', `wrangler.jsonc doesn't parse: ${e.message}`); }
  } else add('wrangler', 'no wrangler.jsonc');
  if (w) {
    if (w.workers_dev !== false) add('workers-dev', 'wrangler.jsonc: set "workers_dev": false (no workers.dev address)');
    if (w.preview_urls !== false) add('preview-urls', 'wrangler.jsonc: set "preview_urls": false');
    // Domains are not required in "routes": wrangler deploy replaces the Worker's custom
    // domains with that list, so a list that misses one set in the dashboard removes it.
    if (w.compatibility_date !== COMPAT_DATE) add('compat-date', `wrangler.jsonc: compatibility_date is ${w.compatibility_date}, the kit's is ${COMPAT_DATE}`);
    const dir = (w.assets && w.assets.directory || '').replace(/\/$/, '');
    if (!['./public', 'public', './dist', 'dist'].includes(dir)) add('assets-dir', `wrangler.jsonc: assets.directory is "${dir || '(none)'}"; serve ./public so repo files can't be served`);
    if (w.main) {
      const rwf = w.assets && w.assets.run_worker_first;
      if (!(Array.isArray(rwf) && rwf.length === 1 && rwf[0] === '/api/*')) add('run-worker-first', `wrangler.jsonc: the Worker should run only on /api/* (run_worker_first is ${JSON.stringify(rwf)})`);
    }
  }

  // _headers
  const staticDir = w && w.assets && w.assets.directory && /dist/.test(w.assets.directory) ? 'public' : (has('public') ? 'public' : '.');
  const hf = join(staticDir, '_headers');
  if (!has(hf)) add('headers-base', `${hf} is missing`);
  else {
    const blocks = parseHeaders(read(hf));
    const star = blocks.get('/*') || [];
    const get = (list, name) => list.filter(([k]) => k === name).map(([, v]) => v);
    if (!get(star, 'x-content-type-options').some((v) => /nosniff/i.test(v))) add('headers-base', `${hf}: /* needs X-Content-Type-Options: nosniff`);
    if (!get(star, 'referrer-policy').length) add('headers-base', `${hf}: /* needs a Referrer-Policy`);
    const csps = [...blocks].flatMap(([path, list]) => get(list, 'content-security-policy').map((v) => ({ path, v: v.toLowerCase() })));
    const starCsp = csps.filter((c) => c.path === '/*');
    const pageCsps = csps.filter((c) => !/sw\.js$|\/assets\/|\.(js|css)$/.test(c.path));
    const hardened = (c) => /frame-ancestors/.test(c.v) && (/object-src/.test(c.v) || /default-src 'none'/.test(c.v)) && /base-uri/.test(c.v);
    const pool = starCsp.length ? starCsp : pageCsps;
    if (!pool.length || !pool.every(hardened)) add('csp-hardening', `${hf}: the /* CSP (or each page CSP) needs frame-ancestors, object-src and base-uri`);
    if (!csps.some((c) => /default-src/.test(c.v))) add('csp-full', `${hf}: no full CSP (default-src ...) for the pages; start from default-src 'none'`);
    if (csps.some((c) => c.v.includes('static.cloudflareinsights.com'))) add('csp-insights', `${hf}: a CSP still allows static.cloudflareinsights.com; the apps use the shared beacon only`);
  }

  // package.json
  if (!has('package.json')) add('package-scripts', 'no package.json with "test" and "dev" scripts');
  else {
    try {
      const s = JSON.parse(read('package.json')).scripts || {};
      for (const k of ['test', 'dev']) if (!s[k]) add('package-scripts', `package.json: add a "${k}" script`);
    } catch { add('package-scripts', "package.json doesn't parse"); }
  }

  // CI
  const wf = join(app, '.github', 'workflows');
  const flows = existsSync(wf) ? readdirSync(wf).filter((f) => /\.ya?ml$/.test(f)).map((f) => readFileSync(join(wf, f), 'utf8')).join('\n') : '';
  if (!/wrangler(@[\w.]+)? deploy --dry-run/.test(flows)) add('ci-dry-run', 'no workflow runs "wrangler deploy --dry-run" (Workers Builds does not build PRs)');

  const out = [];
  for (const p of problems) {
    if (allow.has(p.id)) { allow.set(p.id, true); continue; }
    out.push(p);
  }
  for (const [id, used] of allow) if (!used) out.push({ id: 'kit-allow', msg: `.github/kit-allow: "${id}" matches nothing; remove it` });
  return out;
}

// Comments and trailing commas, as wrangler accepts them.
export function parseJsonc(text) {
  let out = '', i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '"') { let j = i + 1; while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1; out += text.slice(i, j + 1); i = j + 1; continue; }
    if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (c === '/' && text[i + 1] === '*') { const e = text.indexOf('*/', i + 2); i = e < 0 ? text.length : e + 2; continue; }
    out += c; i++;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

// Cloudflare _headers: an unindented path line, then indented "Name: value" lines.
export function parseHeaders(text) {
  const blocks = new Map();
  let cur = null;
  for (const raw of text.split('\n')) {
    if (/^\s*#/.test(raw) || !raw.trim()) continue;
    if (!/^\s/.test(raw)) { cur = raw.trim(); if (!blocks.has(cur)) blocks.set(cur, []); continue; }
    const m = raw.trim().match(/^([^:!]+):\s*(.*)$/);
    if (cur && m) blocks.get(cur).push([m[1].trim().toLowerCase(), m[2]]);
  }
  return blocks;
}

export function report(app = '.') {
  const out = kitCheck(app);
  if (!out.length) { console.log('App kit check: OK'); return 0; }
  const label = STRICT ? 'problem(s)' : 'warning(s), not failing yet';
  const say = STRICT ? console.error : console.log;
  say(`App kit check: ${out.length} ${label}\n` + out.map((p) => `  - [${p.id}] ${p.msg}`).join('\n'));
  say('See github.com/adriankylam/mini-apps-shared#app-kit. Deliberate exceptions go in .github/kit-allow.');
  return STRICT ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) process.exit(report(process.argv[2] || '.'));
