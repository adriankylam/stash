/*
 * Mini-apps shared service worker v1.0.0
 * Master copy: github.com/adriankylam/mini-apps-shared. Do not edit an app's
 * copy directly.
 *
 * One offline engine for every app. The app's own /sw.js only says what to
 * keep, then loads this file:
 *
 *   self.MINI_SW = {
 *     name: 'scout',            // cache name prefix (required); two workers on one
 *                               // site need names where neither starts with the
 *                               // other plus '-' ('tricks-courses', 'tricks-study')
 *     version: 'v1',            // cache is name + '-' + version; bump to start afresh
 *     pages: ['/'],             // pages saved on install; their CSS, JS, icons and
 *                               // images are found in the HTML and saved too
 *     files: [],                // anything else to save on install
 *   };
 *   importScripts('/shared/mini-sw.1.0.0.js');
 *
 * Optional settings:
 *   versioned: RegExp   paths that never change (cache-first). Default: /shared/,
 *                       /icons/, a version folder (assets/1.4.0/), and any file
 *                       whose name carries a version or hash (name.v2.css,
 *                       app.1.2.0.js, app.3f9c1a2b.js). A plain /assets/app.js
 *                       is network-first, so an unhashed file is never stale.
 *   navigate: RegExp    only these navigations are answered (default: all in scope).
 *   fallback(path)      the saved page to show offline for a path that was never
 *                       saved, or null for a plain "You're offline" notice.
 *                       Default: the longest page in `pages` that path starts
 *                       with, else the first page (right for one-page apps).
 *                       Content sites (guides, lessons) return null.
 *   skip: RegExp        paths left to the network entirely. /api/ is always skipped
 *                       unless `api` matches it.
 *   api: RegExp         API reads to keep for offline reading (network-first, last
 *                       good answer offline). Only for data that is fine to keep on
 *                       the device. Off by default: private data stays on the server.
 *   apiMax: number      most API answers kept (default 400, oldest dropped).
 *   liveCss: boolean    keep the live shared stylesheet for offline (default true).
 *                       sw.js's CSP needs connect-src https://adrianlam.com for it.
 *
 * sw.js runs under the CSP its own response carries: it needs script-src 'self'
 * (or a default-src that allows it) to load this file.
 *
 * Rules (the same as every hand-written worker before it):
 *   - Pages are network-first, so an update shows at once; the saved copy is
 *     only used offline. Only plain successful answers are kept: a redirect
 *     (an expired Cloudflare Access sign-in) always reaches the page.
 *   - Versioned files are cache-first. Other same-origin files are network-first
 *     and kept for offline once they have loaded.
 *   - Writes (anything but GET), other origins, /api/ and WebSockets are never
 *     touched. The app switcher's list (adrianlam.com/apps/) is never cached.
 *   - When a page or file comes from the saved copy because the network failed,
 *     the page is told ({ type: 'mini-sw', offline: true }), and told again when
 *     the network is back; mini.js shows a small "You're offline" note.
 *   - Installing prunes versioned files the pages no longer use; activating
 *     deletes this app's older caches (other apps' caches on the origin stay).
 */
(function () {
  'use strict';

  var C = self.MINI_SW || {};
  if (!C.name) throw new Error('mini-sw: set self.MINI_SW.name before importScripts');
  var CACHE = C.name + '-' + (C.version || 'v1');
  var SCOPE = new URL(self.registration.scope).pathname;
  var PAGES = (C.pages || [SCOPE]).map(norm);
  var FILES = C.files || [];
  var LIVE_CSS = 'https://adrianlam.com/shared/1/mini.css';
  var VERSIONED = C.versioned || /^\/(?:shared|icons)\/|\/v?\d+\.\d+\.\d+\/|\.(?:v\d+|\d+\.\d+\.\d+|[0-9a-f]{8,})\.[a-z0-9]+$/;
  var ASSET = /\.(?:js|mjs|css|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|json|webmanifest|wasm)$/i;
  var API_MAX = C.apiMax || 400;
  var offline = {};  // clientId -> true while that page is showing saved copies

  // "/a/index.html?x" and "/a/" are the same saved page.
  function norm(path) {
    var u = new URL(path, self.location.origin + SCOPE);
    return u.pathname.replace(/index\.html$/, '');
  }

  function keep(res) {
    return res && res.ok && res.type === 'basic' && !res.redirected;
  }

  // Same-origin files a page, stylesheet or module script loads (not links
  // to other pages).
  var PATTERNS = {
    // quoted or bare attribute values (minified upstream pages drop the quotes)
    html: /\s(?:href|src)\s*=\s*(?:"([^"#]*)"|'([^'#]*)'|([^\s>"'#]+))/g,
    css: /url\(\s*["']?([^"')]+)["']?\s*\)|@import\s+["']([^"']+)["']/g,
    // static and dynamic imports with a literal path: import x from './a.js',
    // import './a.js', export { x } from './a.js', import('./a.js')
    js: /(?:\bimport|\bexport)\s*(?:[\w*{}\s,$]+\sfrom\s*)?\(?\s*["']((?:\.{1,2}\/|\/)[^"']+)["']/g,
  };
  function refs(text, base, kind) {
    var out = [];
    var re = new RegExp(PATTERNS[kind].source, 'g');
    var m;
    while ((m = re.exec(text))) {
      var ref = m[1] || m[2] || m[3];
      if (!ref || /^(?:data|blob|mailto|javascript):/i.test(ref)) continue;
      var u;
      try { u = new URL(ref, base); } catch (e) { continue; }
      if (u.origin !== self.location.origin) continue;
      if (kind !== 'html' || ASSET.test(u.pathname)) out.push(u.pathname);
    }
    return out;
  }

  // Save one page and everything it loads that isn't saved yet: its files,
  // what its stylesheets point at, and the modules its scripts import.
  // On install (deep) saved scripts and stylesheets are read again for what they
  // load; after a page change only new files are, since a saved file's imports
  // were saved with it. Bundles over 1 MB aren't read (no imports to follow).
  async function savePage(cache, page, html, deep) {
    var urls = refs(html, self.location.origin + page, 'html');
    var seen = {};
    for (var i = 0; i < urls.length; i++) {
      var u = urls[i];
      if (seen[u]) continue;
      seen[u] = true;
      var kind = /\.css$/i.test(u) ? 'css' : /\.m?js$/i.test(u) ? 'js' : null;
      var hit = await cache.match(u);
      if (hit && (!kind || !deep)) continue;
      var res = hit || await fetch(u).catch(function () { return null; });
      if (!hit) {
        if (!keep(res)) continue;
        await cache.put(u, res.clone());
      }
      if (kind && Number(res.headers.get('Content-Length') || 0) < 1e6) {
        var text = await res.text();
        if (text.length < 1e6) urls = urls.concat(refs(text, self.location.origin + u, kind));
      }
    }
    return Object.keys(seen);
  }

  async function install() {
    var cache = await caches.open(CACHE);
    var used = FILES.map(norm);
    await Promise.all(used.filter(function (f) { return PAGES.indexOf(f) < 0; }).map(async function (f) {
      var r = await fetch(f, { cache: 'no-cache' }).catch(function () { return null; });
      if (keep(r)) await cache.put(f, r);
    }));
    for (var p = 0; p < PAGES.length; p++) {
      var res = await fetch(PAGES[p], { cache: 'no-cache' }).catch(function () { return null; });
      if (!keep(res)) continue;
      await cache.put(PAGES[p], res.clone());
      used = used.concat(await savePage(cache, PAGES[p], await res.text(), true));
    }
    // Versioned files the pages no longer load (older builds).
    var keys = await cache.keys();
    for (var k = 0; k < keys.length; k++) {
      var url = new URL(keys[k].url);
      if (url.origin === self.location.origin && VERSIONED.test(url.pathname) && used.indexOf(url.pathname) < 0) {
        await cache.delete(keys[k]);
      }
    }
  }

  self.addEventListener('install', function (e) {
    e.waitUntil(install().catch(function () {}).then(function () { return self.skipWaiting(); }));
  });

  self.addEventListener('activate', function (e) {
    e.waitUntil(caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) {
        return k !== CACHE && k.indexOf(C.name + '-') === 0;
      }).map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); }));
  });

  // Tell a page whether it is showing saved copies (only when that changes).
  function tell(clientId, isOffline) {
    if (!clientId || !!offline[clientId] === isOffline) return;
    offline[clientId] = isOffline;
    self.clients.get(clientId).then(function (c) {
      if (c) c.postMessage({ type: 'mini-sw', offline: isOffline });
    });
  }

  self.addEventListener('message', function (e) {
    if (e.data && e.data.type === 'mini-sw?' && e.source) {
      e.source.postMessage({ type: 'mini-sw', offline: !!offline[e.source.id] });
    }
  });

  function fallbackFor(path) {
    if (C.fallback) return C.fallback(path);
    var best = null;
    for (var i = 0; i < PAGES.length; i++) {
      if (path.indexOf(PAGES[i]) === 0 && (!best || PAGES[i].length > best.length)) best = PAGES[i];
    }
    return best || PAGES[0];
  }

  // A page for a path that was never saved. It has its own strict policy.
  function notice() {
    var html = '<!doctype html><html lang="en"><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1"><title>Offline</title>' +
      '<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;' +
      'background:#f7f7f8;color:#1b1b1f}@media(prefers-color-scheme:dark){body{background:#151518;color:#ececf1}}' +
      'main{max-width:22rem;padding:2rem;text-align:center}a{color:#3b82f6}</style>' +
      '<main><h1>You\'re offline</h1><p>This page hasn\'t been saved on this device yet. ' +
      'It will be once you open it with a connection.</p><p><a href="' + (PAGES[0] || '/') + '">Go to the start page</a></p></main></html>';
    return new Response(html, { status: 503, headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
      'Cache-Control': 'no-store',
    } });
  }

  async function onNavigate(e, path) {
    var cache = await caches.open(CACHE);
    var page = norm(path);
    try {
      var res = await fetch(e.request);
      tell(e.resultingClientId, false);
      if (keep(res)) {
        var copy = res.clone();
        e.waitUntil(cache.put(page, copy.clone()).then(async function () {
          // keep the files a changed page loads, so the next offline visit has them
          if (/text\/html/.test(copy.headers.get('Content-Type') || '')) await savePage(cache, page, await copy.text());
        }).catch(function () {}));
      }
      return res;
    } catch (err) {
      var spare = fallbackFor(page);
      var hit = await cache.match(page, { ignoreSearch: true }) || (spare ? await cache.match(norm(spare)) : null);
      // The page isn't a client yet: it asks once it has loaded ('mini-sw?').
      if (e.resultingClientId) offline[e.resultingClientId] = true;
      return hit || notice();
    }
  }

  async function cacheFirst(e) {
    var hit = await caches.match(e.request, { ignoreSearch: true });
    if (hit) return hit;
    var res = await fetch(e.request);
    tell(e.clientId, false);
    if (keep(res)) {
      var copy = res.clone();
      e.waitUntil(caches.open(CACHE).then(function (c) { return c.put(e.request, copy); }));
    }
    return res;
  }

  async function networkFirst(e, key, isApi) {
    var cache = await caches.open(CACHE);
    try {
      var res = await fetch(e.request);
      tell(e.clientId, false);
      if (keep(res) || (key === LIVE_CSS && (res.ok || res.type === 'opaque'))) {
        var copy = res.clone();
        e.waitUntil(cache.put(key, copy).then(function () { return isApi && trim(cache); }).catch(function () {}));
      }
      return res;
    } catch (err) {
      var hit = await cache.match(key, { ignoreSearch: !isApi, ignoreVary: true });
      if (hit) { tell(e.clientId, true); return hit; }
      tell(e.clientId, true);
      throw err;
    }
  }

  async function trim(cache) {
    var keys = (await cache.keys()).filter(function (r) { return C.api.test(new URL(r.url).pathname); });
    for (var i = 0; i < keys.length - API_MAX; i++) await cache.delete(keys[i]);
  }

  self.addEventListener('fetch', function (e) {
    var req = e.request;
    if (req.method !== 'GET') return;
    var url = new URL(req.url);
    if (url.href === LIVE_CSS) {
      if (C.liveCss !== false) e.respondWith(networkFirst(e, LIVE_CSS, false));
      return;
    }
    if (url.origin !== self.location.origin) return;
    var path = url.pathname;
    if (C.api && C.api.test(path)) { e.respondWith(networkFirst(e, req, true)); return; }
    if (/^\/api(\/|$)/.test(path) || (C.skip && C.skip.test(path))) return;
    if (req.mode === 'navigate') {
      if (C.navigate && !C.navigate.test(path)) return;
      e.respondWith(onNavigate(e, path));
      return;
    }
    if (VERSIONED.test(path)) { e.respondWith(cacheFirst(e)); return; }
    e.respondWith(networkFirst(e, req, false));
  });
})();
