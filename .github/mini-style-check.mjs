#!/usr/bin/env node
// Mini-apps style check. Copied into each app as .github/mini-style-check.mjs by
// the shared template's sync.sh; don't edit an app's copy. Master copy:
// github.com/adriankylam/mini-apps-shared (tools/mini-style-check.mjs).
//
//   node .github/mini-style-check.mjs [app-dir]
//
// Fails (exit 1) when an app drifts from the shared look:
//   1. shared/ isn't an untouched copy of one template version: a file was
//      edited by hand, added or removed (checked against
//      .github/mini-shared.sha256, which sync.sh writes).
//   2. A page or script loads a mini.X.Y.Z.js other than the version in
//      shared/. From 1.2.0 (no stylesheet in shared/): something still loads a
//      local mini.X.Y.Z.css, or a page that loads the script doesn't link the
//      live stylesheet, https://adrianlam.com/shared/1/mini.css.
//   3. An app stylesheet gives one of the base tokens (background, surfaces,
//      text, muted, accent, font) its own value instead of var(--mini-*), in
//      :root, html or body, in light or dark, or sets a --mini-* token itself.
//      App colours with other names (tiles, grid lines, meters, syntax
//      colours) are the app's own and are not checked.
// Deliberate exceptions go in .github/mini-style-allow, one per line:
//   <file, * matches anything>  <property>  <reason>
//   public/sudoku/assets/*/style.css  --ink  grid digits are darker than body text
// No dependencies; Node 18 or newer.
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, relative } from 'node:path';

const app = process.argv[2] || '.';
const staticDir = existsSync(join(app, 'public')) ? join(app, 'public') : app;
const sharedDir = join(staticDir, 'shared');
const problems = [];
const rel = (p) => relative(app, p) || '.';

// Base tokens every app must take from the template. Names are the ones the
// apps use for the same thing.
const BASE = new Set([
  'bg', 'background', 'surface', 'surface-2', 'surface2', 'panel', 'card',
  'text', 'ink', 'fg', 'muted',
  'accent', 'accent-hover', 'accent-strong', 'accent-text', 'accent-ink', 'accent-fg',
  'font', 'font-family', 'sans',
]);
const BODY_PROPS = new Set(['background', 'background-color', 'color', 'font-family']);
const SKIP_DIRS = new Set(['.git', 'node_modules', 'shared', 'vendor', 'licenses', 'tests', 'test']);

function walkAll(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walkAll(p, out); else out.push(p);
  }
  return out;
}

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const s = statSync(p);
    if (s.isDirectory()) { if (!SKIP_DIRS.has(name) && !name.startsWith('vendor')) walk(p, out); }
    else out.push(p);
  }
  return out;
}

// ---- 1. shared/ is an untouched copy -------------------------------------
const LIVE = 'https://adrianlam.com/shared/1/mini.css';
let version = null;      // the script's version, from shared/mini.X.Y.Z.js
let localCss = false;    // templates up to 1.1.x copied the stylesheet too
let names = [];          // files in shared/
if (!existsSync(sharedDir)) {
  problems.push(`${rel(sharedDir)}/ is missing: run the template's sync.sh`);
} else {
  names = readdirSync(sharedDir);
  const js = names.filter((f) => /^mini\.\d+\.\d+\.\d+\.js$/.test(f));
  if (js.length !== 1) problems.push(`${rel(sharedDir)}/ should hold exactly one mini.X.Y.Z.js (found ${js.length})`);
  else version = js[0].slice(5, -3);
  localCss = names.includes(`mini.${version}.css`);
  const sums = join(app, '.github', 'mini-shared.sha256');
  if (!existsSync(sums)) {
    problems.push(`${rel(sums)} is missing: run the template's sync.sh`);
  } else {
    const listed = new Set();
    for (const line of readFileSync(sums, 'utf8').split('\n')) {
      const m = line.match(/^([0-9a-f]{64})\s+\*?(.+)$/);
      if (!m) continue;
      listed.add(m[2]);
      const f = join(sharedDir, m[2]);
      if (!existsSync(f)) { problems.push(`${rel(f)} is missing: run the template's sync.sh`); continue; }
      const got = createHash('sha256').update(readFileSync(f)).digest('hex');
      if (got !== m[1]) problems.push(`${rel(f)} was edited: change the template in mini-apps-shared and sync instead`);
    }
    for (const f of walkAll(sharedDir)) {
      const name = relative(sharedDir, f).split('\\').join('/');
      if (!listed.has(name)) problems.push(`${rel(f)} isn't part of the template: shared/ is replaced on every sync`);
    }
  }
}

const files = walk(app);

// ---- 2. pages load the version in shared/ (and the live stylesheet) ------
if (version) {
  for (const f of files) {
    if (!/\.(html|js|mjs|cjs|webmanifest)$/.test(f) && !f.endsWith('_headers')) continue;
    if (f.endsWith('mini-style-check.mjs')) continue;
    const text = readFileSync(f, 'utf8');
    for (const m of text.matchAll(/mini\.(\d+\.\d+\.\d+)\.(css|js)\b/g)) {
      if (m[2] === 'js' && m[1] !== version) { problems.push(`${rel(f)} loads mini.${m[1]}.js, but shared/ holds ${version}`); break; }
      if (m[2] === 'css' && !localCss) { problems.push(`${rel(f)} still loads a local mini.${m[1]}.css: link ${LIVE} instead`); break; }
      if (m[2] === 'css' && m[1] !== version) { problems.push(`${rel(f)} loads mini.${m[1]}.css, but shared/ holds ${version}`); break; }
    }
    for (const m of text.matchAll(/mini-sw\.(\d+\.\d+\.\d+)\.js\b/g)) {
      if (!names.includes(`mini-sw.${m[1]}.js`)) { problems.push(`${rel(f)} loads mini-sw.${m[1]}.js, which isn't in shared/`); break; }
    }
    if (!localCss && f.endsWith('.html') && !/(^|[\\/])404\.html$/.test(f) && text.includes(`shared/mini.${version}.js`) && !text.includes(LIVE)) {
      problems.push(`${rel(f)} loads the shared script but not the live stylesheet (${LIVE})`);
    }
  }
}

// ---- 3. base tokens come from the template ------------------------------
// A small CSS walker: enough for plain stylesheets (selectors, nested at-rules,
// comments, strings). It keeps comments inside declarations so the allow
// marker can be seen.
function* declarations(css) {
  const stack = [];
  let buf = '', i = 0;
  const line = (pos) => css.slice(0, pos).split('\n').length;
  let start = 0;
  while (i < css.length) {
    const c = css[i];
    if (c === '/' && css[i + 1] === '*') {
      const end = css.indexOf('*/', i + 2);
      const stop = end < 0 ? css.length : end + 2;
      buf += css.slice(i, stop); i = stop; continue;
    }
    if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < css.length && css[j] !== c) j += css[j] === '\\' ? 2 : 1;
      buf += css.slice(i, j + 1); i = j + 1; continue;
    }
    if (c === '{') { stack.push(buf.replace(/\/\*[\s\S]*?\*\//g, '').trim()); buf = ''; start = i + 1; i++; continue; }
    if (c === ';' || c === '}') {
      const decl = buf.trim();
      if (decl && stack.length) yield { selector: stack[stack.length - 1], decl, line: line(start + buf.search(/\S/)) };
      buf = ''; start = i + 1;
      if (c === '}') stack.pop();
      i++; continue;
    }
    buf += c; i++;
  }
}

const allow = [];
const allowFile = join(app, '.github', 'mini-style-allow');
if (existsSync(allowFile)) {
  for (const line of readFileSync(allowFile, 'utf8').split('\n')) {
    const t = line.replace(/#.*/, '').trim();
    if (!t) continue;
    const [glob, prop, ...why] = t.split(/\s+/);
    if (!prop || !why.length) { problems.push(`${rel(allowFile)}: "${t}" needs a file, a property and a reason`); continue; }
    const re = new RegExp('^' + glob.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
    allow.push({ re, prop: prop.toLowerCase(), used: false, t });
  }
}
const allowed = (file, prop) => {
  const a = allow.find((x) => x.prop === prop && x.re.test(rel(file).split('\\').join('/')));
  if (a) a.used = true;
  return !!a;
};

const isRootish = (sel) => sel.split(',').some((s) => /(^|[\s>~+(])(:root|html|body)(?![\w-])/.test(s.trim()) || /^(:root|html|body)\b/.test(s.trim()));
let checked = 0;
for (const f of files) {
  if (!f.endsWith('.css')) continue;
  checked++;
  const css = readFileSync(f, 'utf8');
  for (const { selector, decl, line } of declarations(css)) {
    if (selector.startsWith('@') || !isRootish(selector)) continue;
    const colon = decl.indexOf(':');
    if (colon < 0) continue;
    const prop = decl.slice(0, colon).replace(/\/\*[\s\S]*?\*\//g, '').trim().toLowerCase();
    const raw = decl.slice(colon + 1);
    if (allowed(f, prop)) continue;
    const value = raw.replace(/\/\*[\s\S]*?\*\//g, '').trim();
    const where = `${rel(f)}:${line}`;
    if (prop.startsWith('--')) {
      const name = prop.slice(2);
      if (name.startsWith('mini-')) { problems.push(`${where} sets ${prop}: change the template instead, or map the app's own variable onto it`); continue; }
      if (BASE.has(name) && !/var\(--mini-/.test(value)) problems.push(`${where} ${prop}: ${value} should be var(--mini-…) (the shared ${name})`);
    } else if (BODY_PROPS.has(prop) && selector.split(',').some((x) => /^(html\s+)?body$/.test(x.trim())) && !/var\(/.test(value) && !/^(inherit|transparent|none|currentcolor)$/i.test(value)) {
      problems.push(`${where} body ${prop}: ${value} should use the shared tokens`);
    }
  }
}

for (const a of allow) if (!a.used) problems.push(`${rel(allowFile)}: "${a.t}" matches nothing; remove it`);

// ---- 4. the app kit baseline (kit-check.mjs, installed beside this file) --
let kitFailed = false;
const kitCheck = new URL('./kit-check.mjs', import.meta.url);
if (existsSync(kitCheck)) {
  const { report } = await import(kitCheck.href);
  kitFailed = report(app) !== 0;
}

if (problems.length) {
  console.error(`Mini-apps style check: ${problems.length} problem(s)\n` + problems.map((p) => '  - ' + p).join('\n'));
  console.error('\nSee github.com/adriankylam/mini-apps-shared#style-check. Deliberate exceptions go in .github/mini-style-allow.');
  process.exit(1);
}
if (kitFailed) process.exit(1);
console.log(`Mini-apps style check: OK (script ${version}, ${localCss ? 'local' : 'live'} stylesheet, ${checked} app stylesheet(s))`);
