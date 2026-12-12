// Time spent: the page reports how long it was open in front of you, so Kennel
// can show hours per person per app (Analytics tab). Same file in Dogear,
// Pedigree, Stash and Paws; the server side is src/lib/timespent.js.
//
// A 15-second tick counts only while the tab is visible AND there was a click,
// key, touch, scroll or mouse move in the last 2 minutes, so a tab left open
// overnight counts nothing. The total goes to /api/v1/time (same site, behind
// Access, so the Worker knows who you are) every 5 minutes and when you leave
// or switch away. Nothing else is sent: no page, no content.
(function () {
  "use strict";
  var me = document.currentScript;
  var header = me && me.getAttribute("data-header");
  if (!header || !window.fetch || navigator.webdriver) return;
  var TICK = 15, IDLE_MS = 120000, FLUSH_MS = 300000, MAX = 900;
  var lastActive = Date.now();
  var pending = 0;

  function active() { lastActive = Date.now(); }
  ["pointerdown", "keydown", "wheel", "scroll", "touchstart", "mousemove"].forEach(function (e) {
    window.addEventListener(e, active, { passive: true, capture: true });
  });

  setInterval(function () {
    if (document.visibilityState === "visible" && Date.now() - lastActive < IDLE_MS) pending += TICK;
  }, TICK * 1000);

  function flush() {
    if (pending < 1) return;
    var s = Math.min(pending, MAX);
    pending -= s;
    var headers = { "Content-Type": "application/json" };
    headers[header] = "1";
    fetch("/api/v1/time", { method: "POST", headers: headers, body: JSON.stringify({ s: s }), keepalive: true, credentials: "same-origin" })
      .then(function (r) { if (r.status >= 500) pending = Math.min(pending + s, 3600); })
      .catch(function () { pending = Math.min(pending + s, 3600); }); // offline: try again next time
  }
  setInterval(flush, FLUSH_MS);
  window.addEventListener("pagehide", flush);
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "hidden") flush(); });
})();
