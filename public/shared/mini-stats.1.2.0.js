/*
 * Mini-apps stats v1.2.0: privacy-friendly page views and events.
 * Master copy: github.com/adriankylam/mini-apps-shared. Do not edit an app's
 * copy directly.
 *
 * Load it on every page of an app that wants analytics, after mini.X.Y.Z.js:
 *   <script src="shared/mini-stats.1.2.0.js" defer></script>
 * and allow https://adrianlam.com in the page's connect-src (if it has a CSP).
 *
 * Apps where people type secrets or private work (Latchkey, Truffle, Doodle)
 * add data-paths="only":
 *   <script src="shared/mini-stats.1.2.0.js" data-paths="only" defer></script>
 * Then only the page path is ever sent: never the #fragment (which can hold
 * a paste key or CyberChef input) and no events. New in 1.2.0.
 *
 * What it sends, to https://adrianlam.com/a/e (the adrianlam.com Worker,
 * which writes to Cloudflare Workers Analytics Engine):
 *   - the host and path, plus the #/route for apps that route by hash, with
 *     ids, dates and link keys collapsed (#/edit/k3j9x0a1b2 -> #/edit/:id,
 *     Park's #BOARD.KEY -> #:id). Never the query string.
 *
 * 1.1.0: also collapses random tokens of 16+ characters (base64url ids and
 * share keys that contain - or _), so a share link's secret is never sent.
 *   - the referring site's host name, only when it is another site,
 *   - a screen size class (phone, tablet or desktop),
 *   - for events: a short name and label the app chooses.
 * The Worker adds the visitor's country. No cookies, no storage, no IDs, no
 * IP addresses or user agents stored, so nothing needs a consent banner.
 *
 * It sends nothing when the browser asks not to be tracked (Do Not Track or
 * Global Privacy Control), on http:, localhost or a local IP, under
 * automation (navigator.webdriver), or without navigator.sendBeacon.
 *
 * API for app code (always defined, a no-op when tracking is off):
 *   MiniStats.event("game_won", "minesweeper/hard")
 *     name:  lower-case letters, digits and _ (max 32)
 *     label: optional, max 64 characters; never put anything a person typed in it
 *   MiniStats.view()   count the current page again (apps that change pages
 *                      without changing the URL)
 * Page views for pushState and #hash navigation are counted automatically.
 */
(function () {
  "use strict";

  var ENDPOINT = "https://adrianlam.com/a/e";
  var nav = navigator;
  var loc = location;
  var lastPath = null;
  var firstView = true;
  var me = document.currentScript;
  var pathsOnly = !!(me && me.getAttribute("data-paths") === "only");

  var off =
    nav.doNotTrack === "1" || window.doNotTrack === "1" || nav.msDoNotTrack === "1" ||
    nav.globalPrivacyControl === true ||
    nav.webdriver === true ||
    typeof nav.sendBeacon !== "function" ||
    loc.protocol !== "https:" ||
    /^(localhost|127\.|10\.|192\.168\.|\[)|\.local$/.test(loc.hostname);

  // Collapse things that would make every visit its own page.
  function cleanSegment(s) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return ":date";
    if (s.length > 32) return ":id";
    // Random link ids and keys (base64url, 16+ chars, with a digit or a capital).
    if (s.length >= 16 && /^[\w.-]+$/.test(s) && /[\dA-Z]/.test(s)) return ":id";
    if (/^[a-z0-9]{8,}$/i.test(s) && /\d/.test(s) && /[a-z]/i.test(s)) return ":id";
    if (/^\d{5,}$/.test(s)) return ":id";
    return s;
  }

  function currentPath() {
    var path = loc.pathname.replace(/\/index\.html$/, "/");
    if (pathsOnly) return path.split("/").map(cleanSegment).join("/").slice(0, 200);
    var hash = "";
    try { hash = decodeURIComponent(loc.hash.slice(1)); } catch (e) { hash = ""; }
    // Only route-like hashes (#/lesson/3, #survival, #2026-12-01), not text.
    if (hash && /^[\w\/.:-]{1,80}$/.test(hash)) {
      hash = hash.split("/").map(cleanSegment).join("/");
      path += "#" + hash;
    }
    return path.slice(0, 200);
  }

  function device() {
    var w = Math.min(screen.width || 0, screen.height || 0) || window.innerWidth;
    var touch = window.matchMedia && matchMedia("(pointer: coarse)").matches;
    return w < 600 ? "phone" : touch ? "tablet" : "desktop";
  }

  function referrer() {
    if (!document.referrer) return "";
    try {
      var host = new URL(document.referrer).hostname;
      return host === loc.hostname ? "" : host.slice(0, 100);
    } catch (e) { return ""; }
  }

  function send(data) {
    if (off) return;
    data.h = loc.hostname;
    data.p = currentPath();
    data.d = device();
    try { nav.sendBeacon(ENDPOINT, JSON.stringify(data)); } catch (e) { /* never break the app */ }
  }

  function view(force) {
    var path = currentPath();
    if (!force && path === lastPath) return;
    lastPath = path;
    var data = { t: "view", r: firstView ? referrer() : "" };
    if (firstView) data.e = 1; // first page of this visit to the app
    firstView = false;
    send(data);
  }

  function event(name, label) {
    if (pathsOnly) return;
    name = String(name || "");
    if (!/^[a-z0-9_]{1,32}$/.test(name)) return;
    send({ t: "event", n: name, l: label == null ? "" : String(label).slice(0, 64) });
  }

  window.MiniStats = { event: event, view: function () { view(true); } };
  if (off) return;

  // Count pushState and hash navigation as page views.
  var push = history.pushState;
  history.pushState = function () {
    var result = push.apply(this, arguments);
    setTimeout(view, 0);
    return result;
  };
  window.addEventListener("popstate", function () { view(); });
  window.addEventListener("hashchange", function () { view(); });

  function start() {
    // A page the browser prerendered counts only once someone sees it.
    if (document.prerendering) {
      document.addEventListener("prerenderingchange", start, { once: true });
      return;
    }
    // Let the app settle its first route (some replace #/ with #/home).
    setTimeout(view, 0);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
