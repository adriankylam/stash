/*
 * Mini-apps shared script v1.5.0
 * Master copy: github.com/adriankylam/mini-apps-shared. Do not edit an app's
 * copy directly.
 *
 * Load it in <head> as a normal (not module, not deferred) script so the
 * theme is applied before first paint:
 *   <script src="shared/mini.1.5.0.js"></script>
 *
 * Theme modes are "system", "light" and "dark". The mode is shown as
 * <html data-theme="light|dark"> (no attribute means follow the device).
 * Since 1.5.0 every app starts on the device's light/dark setting. A light or
 * dark pick from the theme button is a short override: it is kept in the
 * cookie "mini_theme_now" on Domain=adrianlam.com (host-only elsewhere, such
 * as localhost) for at most 6 hours, never renewed, so it reaches every app
 * open meanwhile and then lapses back to the device. The tab also keeps it in
 * sessionStorage, for pages where cookies don't work (an iPhone app's web
 * view). The long-lived 1.4.0 cookie "mini_theme", localStorage "mini:theme"
 * and data-legacy-key are no longer read; the old cookie and key are removed.
 * No network requests, no inline styles, so it works under strict Content
 * Security Policies (cookies are not covered by CSP).
 *
 * API for app code:
 *   MiniTheme.get()        -> "system" | "light" | "dark"
 *   MiniTheme.set(mode)
 *   MiniTheme.cycle()      system -> light -> dark -> system
 *   MiniTheme.resolved()   -> "light" | "dark" (what is showing now)
 *   document.addEventListener("mini:theme", e => e.detail.mode / e.detail.resolved)
 *
 * Keyboard shortcuts dialog: ? opens it (unless focus is in a text field, an
 * element marked data-mini-keys="own", or the app already handled the key),
 * and so does any [data-mini-help] button. Inside an element marked
 * data-mini-keys="help" (inputs that never take a ?, like sudoku cells), ?
 * opens the dialog even from a text field. Its content comes from
 *   <script type="application/json" id="mini-help">{
 *     "groups": [["Game", [["N", "New game"], ["← → ↑ ↓", "Move"]]]],
 *     "source": "https://github.com/adriankylam/APP",
 *     "credits": "Optional credit line."
 *   }</script>
 * Keys are split on spaces into separate <kbd>s; "+" joins a chord ("Ctrl+L").
 * API: MiniHelp.open(), MiniHelp.close(), MiniHelp.add(group, rows).
 * Since 1.2.0 the dialog shows no source link (Adrian asked for no GitHub
 * links in the apps); a "source" field in #mini-help is ignored.
 *
 * App switcher (details.mini-apps, styled by the live shared stylesheet
 * https://adrianlam.com/shared/1/mini.css): closes on Escape and on a click
 * outside, sizes its iframe to the height the menu page reports (messages
 * are only accepted from that iframe and carry only a number), tells the
 * menu whether the app shows light or dark, and shows
 * the .mini-apps-offline note instead of the iframe when offline.
 * ?solo in the URL sets <html data-mini-solo>, which hides the switcher.
 *
 * Offline (1.3.0): <meta name="mini-sw" content="/sw.js"> registers the app's
 * service worker (apps that register their own need no tag). A small
 * "You're offline" note (.mini-offline, role="status") shows while the
 * browser is offline or the service worker is answering from the copy saved
 * on this device (it sends { type: 'mini-sw', offline }), and
 * <html data-mini-offline> is set meanwhile so an app can dim live parts.
 * Apps may listen for document "mini:offline" (e.detail.offline).
 */
(function () {
  'use strict';

  var OLD_KEY = 'mini:theme';      // 1.4.0: long-lived, no longer read
  var OLD_COOKIE = 'mini_theme';   // 1.4.0: long-lived, no longer read
  var KEY = 'mini:theme-now';      // sessionStorage: this tab's override
  var COOKIE = 'mini_theme_now';   // the override shared by every app
  var MAX_AGE = 6 * 3600;          // an override lapses back to the device after this
  var MODES = ['system', 'light', 'dark'];
  var LABEL = { system: 'System', light: 'Light', dark: 'Dark' };
  var root = document.documentElement;
  var media = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  var mode = 'system';

  // The shared cookie: on adrianlam.com and all its subdomains, so every app
  // sees the same override. Elsewhere (localhost, other domains) it stays on
  // the one host.
  function sharedDomain() {
    var host = location.hostname;
    return host === 'adrianlam.com' || /\.adrianlam\.com$/.test(host) ? 'adrianlam.com' : '';
  }

  function cookieAttrs(maxAge) {
    var domain = sharedDomain();
    return '; Path=/; Max-Age=' + maxAge + '; SameSite=Lax' +
      (domain ? '; Domain=' + domain : '') + (location.protocol === 'https:' ? '; Secure' : '');
  }

  function readCookie(name) {
    try {
      var parts = document.cookie.split(';');
      for (var i = 0; i < parts.length; i++) {
        var pair = parts[i].replace(/^\s+/, '');
        if (pair.indexOf(name + '=') === 0) return pair.slice(name.length + 1);
      }
    } catch (e) { /* cookies unavailable (sandboxed frame) */ }
    return null;
  }

  // Whether this page can keep cookies at all (an app's custom-scheme web
  // view may not); without them the tab's sessionStorage copy is used.
  var cookiesWork = (function () {
    try {
      document.cookie = 'mini_probe=1' + cookieAttrs(10);
      var ok = readCookie('mini_probe') === '1';
      document.cookie = 'mini_probe=' + cookieAttrs(0);
      return ok;
    } catch (e) { return false; }
  }());

  function readShared() {
    var value = readCookie(COOKIE);
    return value === 'light' || value === 'dark' ? value : null;
  }

  function readSession() {
    try {
      var value = sessionStorage.getItem(KEY);
      return value === 'light' || value === 'dark' ? value : null;
    } catch (e) { return null; }
  }

  function writeOverride(value) {
    try {
      // A new pick starts a fresh 6 hours; "system" removes the override.
      document.cookie = COOKIE + '=' + (value === 'system' ? '' : value) + cookieAttrs(value === 'system' ? 0 : MAX_AGE);
    } catch (e) { /* not saved, still applied */ }
    try {
      if (value === 'system') sessionStorage.removeItem(KEY);
      else sessionStorage.setItem(KEY, value);
    } catch (e) { /* storage unavailable */ }
  }

  // Remove what 1.4.0 kept for 400 days, so an old pick can't pin every app.
  function forgetOld() {
    try {
      if (readCookie(OLD_COOKIE) !== null) {
        document.cookie = OLD_COOKIE + '=' + cookieAttrs(0);
        if (sharedDomain()) document.cookie = OLD_COOKIE + '=; Path=/; Max-Age=0';  // a host-only copy too
      }
    } catch (e) { /* nothing to remove */ }
    try { localStorage.removeItem(OLD_KEY); } catch (e) { /* storage unavailable */ }
  }

  // The mode to show now: a live override, else the device.
  function read() {
    if (cookiesWork) return readShared() || 'system';
    return readSession() || 'system';
  }

  function resolved() {
    if (mode === 'light' || mode === 'dark') return mode;
    return media && media.matches ? 'dark' : 'light';
  }

  function paintMeta() {
    var metas = document.querySelectorAll('meta[name="theme-color"]');
    if (!metas.length || !document.body) return;
    var colour = getComputedStyle(root).getPropertyValue('--mini-surface').trim();
    if (!colour) return;
    for (var i = 0; i < metas.length; i++) metas[i].setAttribute('content', colour);
  }

  function paintButtons() {
    var next = MODES[(MODES.indexOf(mode) + 1) % MODES.length];
    var buttons = document.querySelectorAll('[data-mini-theme]');
    for (var i = 0; i < buttons.length; i++) {
      var b = buttons[i];
      b.setAttribute('data-mode', mode);
      b.setAttribute('aria-label', 'Theme: ' + LABEL[mode] + '. Switch to ' + LABEL[next] + '.');
      b.title = 'Theme: ' + LABEL[mode] + ' (click for ' + LABEL[next] + ')';
      var label = b.querySelector('.mini-theme-label');
      if (label) label.textContent = LABEL[mode];
    }
  }

  function apply(fire) {
    if (mode === 'system') root.removeAttribute('data-theme');
    else root.setAttribute('data-theme', mode);
    paintButtons();
    paintMeta();
    if (fire) {
      var detail = { mode: mode, resolved: resolved() };
      var event;
      try { event = new CustomEvent('mini:theme', { detail: detail }); }
      catch (e) { event = document.createEvent('CustomEvent'); event.initCustomEvent('mini:theme', false, false, detail); }
      document.dispatchEvent(event);
    }
  }

  function set(next) {
    if (MODES.indexOf(next) < 0) next = 'system';
    mode = next;
    writeOverride(mode);
    apply(true);
  }

  window.MiniTheme = {
    get: function () { return mode; },
    set: set,
    cycle: function () { set(MODES[(MODES.indexOf(mode) + 1) % MODES.length]); },
    resolved: resolved
  };


  // ---- Keyboard shortcuts dialog ------------------------------------------

  var help = { groups: [], source: '', credits: '' };
  var dialog = null;

  function loadHelp() {
    var el = document.getElementById('mini-help');
    if (!el) return;
    try {
      var data = JSON.parse(el.textContent);
      if (data.groups) help.groups = data.groups.concat(help.groups);
      help.source = data.source || '';
      help.credits = data.credits || '';
    } catch (e) { /* bad JSON: show the general keys only */ }
  }

  function make(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text) n.textContent = text;
    return n;
  }

  function keysCell(keys) {
    var dt = make('dt');
    String(keys).split(' ').forEach(function (k) { if (k) dt.appendChild(make('kbd', '', k)); });
    return dt;
  }

  function build() {
    if (dialog) dialog.remove();
    dialog = make('dialog', 'mini-help');
    dialog.setAttribute('aria-labelledby', 'mini-help-title');
    var head = make('div', 'mini-help-head');
    var title = make('h2', '', 'Keyboard shortcuts');
    title.id = 'mini-help-title';
    var close = make('button', 'mini-help-close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', 'Close');
    close.addEventListener('click', function () { dialog.close(); });
    head.appendChild(title); head.appendChild(close);
    dialog.appendChild(head);

    var body = make('div', 'mini-help-body');
    var groups = help.groups.concat([['General', [['?', 'Show this list'], ['Esc', 'Close it']]]]);
    groups.forEach(function (g) {
      body.appendChild(make('h3', '', g[0]));
      var dl = make('dl');
      (g[1] || []).forEach(function (row) {
        dl.appendChild(keysCell(row[0]));
        dl.appendChild(make('dd', '', row[1]));
      });
      body.appendChild(dl);
    });
    dialog.appendChild(body);

    var about = make('p', 'mini-help-about');
    var home = make('a', '', 'More at adrianlam.com');
    home.href = 'https://adrianlam.com/';
    about.appendChild(home);
    if (help.credits) about.appendChild(make('span', '', help.credits));
    dialog.appendChild(about);

    // A click on the backdrop closes it.
    dialog.addEventListener('click', function (e) { if (e.target === dialog) dialog.close(); });
    document.body.appendChild(dialog);
  }

  function openHelp() {
    if (!document.body) return;
    if (!dialog || !dialog.isConnected) build();
    if (!dialog.open) {
      if (dialog.showModal) dialog.showModal(); else dialog.setAttribute('open', '');
    }
  }

  function closeHelp() { if (dialog && dialog.open) dialog.close(); }

  function typing(t) {
    if (!t || t.nodeType !== 1) return false;
    if (t.isContentEditable) return true;
    if (t.closest && t.closest('[data-mini-keys="own"]')) return true;
    if (t.closest && t.closest('[data-mini-keys="help"]')) return false;
    var tag = t.tagName;
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (tag !== 'INPUT') return false;
    return !/^(button|checkbox|radio|range|color|file|submit|reset|image)$/i.test(t.type);
  }

  window.MiniHelp = {
    open: openHelp,
    close: closeHelp,
    add: function (group, rows) { help.groups.push([group, rows]); if (dialog) build(); }
  };

  forgetOld();
  mode = read();
  apply(false);

  if (media) {
    var onSystemChange = function () { if (mode === 'system') apply(true); };
    if (media.addEventListener) media.addEventListener('change', onSystemChange);
    else if (media.addListener) media.addListener(onSystemChange);
  }

  // Another app changed or cleared the override, or it lapsed: pick that up
  // when this tab comes back into view (or at once where the browser reports
  // cookie changes).
  function recheck() {
    var next = read();
    if (next === mode) return;
    mode = next;
    apply(true);
  }
  document.addEventListener('visibilitychange', function () { if (!document.hidden) recheck(); });
  window.addEventListener('pageshow', recheck);
  window.addEventListener('focus', recheck);
  try {
    if (window.cookieStore && cookieStore.addEventListener) cookieStore.addEventListener('change', recheck);
  } catch (e) { /* not supported */ }

  // Header-less links (?solo) hide the app switcher, like the site bar.
  try {
    if (new URLSearchParams(location.search).has('solo')) root.setAttribute('data-mini-solo', '');
  } catch (e) { /* very old browser: keep the switcher */ }

  // ---- App switcher -------------------------------------------------------

  function wireApps() {
    var all = document.querySelectorAll('details.mini-apps');
    if (!all.length) return;

    function closeAll(except) {
      for (var i = 0; i < all.length; i++) if (all[i] !== except) all[i].open = false;
    }

    Array.prototype.forEach.call(all, function (apps) {
      var frame = apps.querySelector('iframe');
      apps.addEventListener('toggle', function () {
        if (!apps.open) return;
        closeAll(apps);
        apps.classList.toggle('is-offline', navigator.onLine === false);
        // Ask the menu page for its height in case its first report was missed.
        if (frame && frame.contentWindow) {
          try { frame.contentWindow.postMessage({ type: 'adrianlam:apps-size?' }, '*'); } catch (e) { /* not loaded yet */ }
        }
      });
    });

    // Tell each menu which theme the app shows, so it matches a forced
    // light or dark choice (the system setting reaches it on its own).
    function sendTheme(frame) {
      if (!frame || !frame.contentWindow) return;
      var theme = root.getAttribute('data-theme') || 'system';
      try { frame.contentWindow.postMessage({ type: 'adrianlam:apps-theme', theme: theme }, '*'); } catch (e) { /* not loaded yet */ }
    }
    document.addEventListener('mini:theme', function () {
      for (var i = 0; i < all.length; i++) sendTheme(all[i].querySelector('iframe'));
    });

    window.addEventListener('message', function (e) {
      var data = e.data;
      if (!data || typeof data !== 'object') return;
      for (var i = 0; i < all.length; i++) {
        var frame = all[i].querySelector('iframe');
        if (!frame || e.source !== frame.contentWindow) continue;
        if (data.type === 'adrianlam:apps-size') {
          sendTheme(frame);
          var h = Number(data.height);
          if (h >= 40 && h <= 1000) all[i].style.setProperty('--mini-apps-h', Math.ceil(h) + 'px');
        } else if (data.type === 'adrianlam:apps-close') {
          all[i].open = false;
          all[i].querySelector('summary').focus();
        }
      }
    });

    document.addEventListener('click', function (e) {
      for (var i = 0; i < all.length; i++) if (all[i].open && !all[i].contains(e.target)) all[i].open = false;
    });

    document.addEventListener('keydown', function (e) {
      if (e.key !== 'Escape') return;
      for (var i = 0; i < all.length; i++) {
        if (all[i].open) { all[i].open = false; all[i].querySelector('summary').focus(); }
      }
    });
  }


  // ---- Offline note --------------------------------------------------------

  function wireOffline() {
    var meta = document.querySelector('meta[name="mini-sw"]');
    var sw = navigator.serviceWorker;
    if (meta && sw) {
      sw.register(meta.getAttribute('content') || '/sw.js', meta.getAttribute('data-scope') ? { scope: meta.getAttribute('data-scope') } : undefined)
        .catch(function () { /* private window or blocked: works online only */ });
    }
    var note = null;
    var fromCache = false;
    var shown = null;
    function update() {
      var off = fromCache || navigator.onLine === false;
      if (off === shown) return;
      shown = off;
      if (off) root.setAttribute('data-mini-offline', '');
      else root.removeAttribute('data-mini-offline');
      if (off && !note) {
        note = document.createElement('p');
        note.className = 'mini-offline';
        note.setAttribute('role', 'status');
        note.textContent = 'You’re offline. Showing the copy saved on this device.';
        var st = note.style;  // CSSOM, allowed by strict policies
        st.position = 'fixed'; st.left = '50%'; st.bottom = 'calc(12px + env(safe-area-inset-bottom, 0px))';
        st.transform = 'translateX(-50%)'; st.zIndex = '2147483000'; st.margin = '0';
        st.maxWidth = 'calc(100vw - 24px)'; st.boxSizing = 'border-box'; st.padding = '6px 14px';
        st.borderRadius = '999px'; st.font = '13px/1.4 var(--mini-font, system-ui, sans-serif)';
        st.background = 'var(--mini-surface, #fff)'; st.color = 'var(--mini-text, #1b1b1f)';
        st.border = '1px solid var(--mini-border, rgba(127,127,127,.35))';
        st.boxShadow = '0 2px 10px rgba(0,0,0,.15)'; st.pointerEvents = 'none'; st.textAlign = 'center';
        document.body.appendChild(note);
      }
      if (note) note.hidden = !off;
      try { document.dispatchEvent(new CustomEvent('mini:offline', { detail: { offline: off } })); } catch (e) { /* old browser */ }
    }
    window.addEventListener('online', function () { fromCache = false; update(); });
    window.addEventListener('offline', update);
    if (sw) {
      sw.addEventListener('message', function (e) {
        if (e.data && e.data.type === 'mini-sw') { fromCache = !!e.data.offline; update(); }
      });
      if (sw.controller) { try { sw.controller.postMessage({ type: 'mini-sw?' }); } catch (e) { /* ignore */ } }
    }
    update();
  }

  function wire() {
    document.addEventListener('click', function (e) {
      var target = e.target && e.target.closest ? e.target.closest('[data-mini-theme], [data-mini-help]') : null;
      if (!target) return;
      if (target.hasAttribute('data-mini-help')) openHelp();
      else window.MiniTheme.cycle();
    });
    // On window, so it runs after the app's own document listeners: an app
    // that uses ? itself calls preventDefault() and keeps it.
    window.addEventListener('keydown', function (e) {
      if (e.key !== '?' || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      if (typing(e.target) || document.querySelector('dialog[open]')) return;
      e.preventDefault();
      openHelp();
    });
    loadHelp();
    wireApps();
    wireOffline();
    apply(false);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire);
  else wire();
})();
