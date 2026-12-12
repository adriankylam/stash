// Small UI pieces: elements, money, dialogs, toasts, a tooltip and the charts.
export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
export function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
export function h(html) {
  const t = document.createElement('template');
  t.innerHTML = html.trim();
  return t.content.firstElementChild;
}

// ---------- Money and dates ----------
const fmts = new Map();
export function money(cents, currency = 'AUD', { sign = false, whole = false } = {}) {
  const key = `${currency}|${whole}`;
  if (!fmts.has(key)) {
    let f;
    try { f = new Intl.NumberFormat('en-AU', { style: 'currency', currency, minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: whole ? 0 : 2 }); }
    catch { f = new Intl.NumberFormat('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
    fmts.set(key, f);
  }
  const v = (cents || 0) / 100;
  const s = fmts.get(key).format(whole ? Math.round(v) : v);
  return sign && cents > 0 ? '+' + s : s;
}
// Short form for chart axes: $1.2k, $35k, $1.4m
export function moneyShort(cents) {
  const v = Math.abs(cents) / 100, neg = cents < 0 ? '-' : '';
  if (v >= 1e6) return `${neg}$${(v / 1e6).toFixed(v >= 1e7 ? 0 : 1)}m`;
  if (v >= 1e3) return `${neg}$${(v / 1e3).toFixed(v >= 1e4 ? 0 : 1)}k`;
  return `${neg}$${Math.round(v)}`;
}
// Text in an amount box -> cents (null if it doesn't read). Allows "12", "12.5", "$1,200".
export function toCents(text) {
  const s = String(text || '').replace(/[$,\s]/g, '');
  if (!/^-?\d*\.?\d{0,2}$/.test(s) || s === '' || s === '-' || s === '.') return null;
  return Math.round(Number(s) * 100);
}
export const centsText = (c) => (c == null ? '' : (c / 100).toFixed(2));

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export function dateText(d, { year = 'auto', today } = {}) {
  if (!d) return '';
  const [y, m, day] = d.split('-').map(Number);
  const showYear = year === true || (year === 'auto' && today && String(y) !== today.slice(0, 4));
  return `${day} ${MONTHS[m - 1]}${showYear ? ' ' + y : ''}`;
}
export function monthText(m, { short = false, year = true } = {}) {
  const [y, mm] = m.split('-').map(Number);
  return `${(short ? MONTHS : LONG)[mm - 1]}${year ? ' ' + y : ''}`;
}
export function dayName(d) {
  return new Date(d + 'T00:00:00Z').toLocaleDateString('en-AU', { weekday: 'long', timeZone: 'UTC' });
}

// ---------- Toasts ----------
let toastEl = null, toastT = null;
export function toast(text, { action, onAction, ms = 4000, bad = false } = {}) {
  if (!toastEl) { toastEl = h('<div class="sx-toast" role="status" aria-live="polite"></div>'); document.body.append(toastEl); }
  toastEl.innerHTML = `<span>${esc(text)}</span>${action ? `<button type="button">${esc(action)}</button>` : ''}`;
  toastEl.classList.toggle('bad', bad);
  toastEl.classList.add('show');
  const hide = () => toastEl.classList.remove('show');
  if (action) toastEl.querySelector('button').onclick = () => { hide(); onAction && onAction(); };
  clearTimeout(toastT);
  toastT = setTimeout(hide, ms);
}

// ---------- Dialogs ----------
// dialog({ title, body (element or html), wide, onClose }) -> { el, close, body }
export function dialog({ title, body, wide = false, onClose, actions = '' }) {
  const d = h(`<dialog class="sx-dialog${wide ? ' wide' : ''}" aria-label="${esc(title)}">
    <form method="dialog" class="sx-dialog-in">
      <header><h2>${esc(title)}</h2><button type="button" class="icon-btn" data-close aria-label="Close"><svg viewBox="0 0 24 24"><path d="m6 6 12 12M18 6 6 18"/></svg></button></header>
      <div class="sx-dialog-body"></div>
      ${actions ? `<footer>${actions}</footer>` : ''}
    </form></dialog>`);
  const bodyEl = d.querySelector('.sx-dialog-body');
  if (typeof body === 'string') bodyEl.innerHTML = body; else if (body) bodyEl.append(body);
  document.body.append(d);
  let closed = false;
  const close = (v) => { if (closed) return; closed = true; d.close(); d.remove(); onClose && onClose(v); };
  d.querySelector('[data-close]').onclick = () => close();
  d.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
  d.querySelector('form').addEventListener('submit', (e) => e.preventDefault());
  d.showModal();
  return { el: d, body: bodyEl, close };
}

export function confirmBox(text, { ok = 'Delete', danger = true } = {}) {
  return new Promise((resolve) => {
    const dlg = dialog({ title: 'Are you sure?', body: `<p>${esc(text)}</p>`, actions: `<button type="button" class="btn" data-no>Cancel</button><button type="button" class="btn ${danger ? 'danger-fill' : 'primary'}" data-yes>${esc(ok)}</button>`, onClose: (v) => resolve(!!v) });
    dlg.el.querySelector('[data-no]').onclick = () => dlg.close(false);
    dlg.el.querySelector('[data-yes]').onclick = () => dlg.close(true);
    dlg.el.querySelector('[data-yes]').focus();
  });
}

// ---------- Tooltip ----------
let tipEl = null;
export function tip(target, html) {
  if (!tipEl) { tipEl = h('<div class="sx-tip" role="tooltip"></div>'); document.body.append(tipEl); }
  if (!html) { tipEl.classList.remove('show'); return; }
  tipEl.innerHTML = html;
  tipEl.classList.add('show');
  const r = target.getBoundingClientRect();
  const w = tipEl.offsetWidth, hh = tipEl.offsetHeight;
  let x = r.left + r.width / 2 - w / 2, y = r.top - hh - 8;
  if (y < 4) y = r.bottom + 8;
  x = Math.max(4, Math.min(window.innerWidth - w - 4, x));
  tipEl.style.left = `${x}px`; tipEl.style.top = `${y}px`;
}
// Any element with data-tip shows it on hover and focus.
export function wireTips(root) {
  for (const el of $$('[data-tip]', root)) {
    el.addEventListener('pointerenter', () => tip(el, el.dataset.tip));
    el.addEventListener('pointerleave', () => tip(null, null));
    el.addEventListener('focus', () => tip(el, el.dataset.tip));
    el.addEventListener('blur', () => tip(null, null));
  }
}

// ---------- Charts (plain SVG) ----------
// Columns: grouped bars per x label. series: [{ name, cls, values: [cents] }].
// Each bar group is one hover target showing every series' value.
export function barChart({ labels, series, height = 200, width = 640, zeroLine = true, fmt = (v) => money(v, 'AUD', { whole: true }) }) {
  const W = typeof window !== 'undefined' && window.innerWidth < 700 ? 420 : width, H = height, padL = 46, padB = 22, padT = 8;
  const all = series.flatMap((s) => s.values);
  const max = Math.max(1, ...all), min = Math.min(0, ...all);
  const nice = niceMax(max);
  const lo = min < 0 ? -niceMax(-min) : 0;
  const y = (v) => padT + (H - padT - padB) * (1 - (v - lo) / (nice - lo || 1));
  const gw = (W - padL - 4) / labels.length;
  const bw = Math.max(3, Math.min(22, (gw - 6) / series.length - 2));
  let bars = '', hits = '';
  labels.forEach((lab, i) => {
    const gx = padL + i * gw + (gw - (bw + 2) * series.length + 2) / 2;
    series.forEach((s, k) => {
      const v = s.values[i] || 0;
      const x = gx + k * (bw + 2);
      const top = y(Math.max(0, v)), bot = y(Math.min(0, v));
      const hgt = Math.max(v ? 1 : 0, bot - top);
      if (hgt) bars += `<path class="${s.cls}" d="${roundedBar(x, top, bw, hgt, v >= 0)}"/>`;
    });
    const t = `<b>${esc(lab.full || lab)}</b>${series.map((s) => `<div><i class="sw ${s.cls}"></i>${esc(s.name)}: ${esc(fmt(s.values[i] || 0))}</div>`).join('')}`;
    hits += `<rect class="hit" x="${padL + i * gw}" y="${padT}" width="${gw}" height="${H - padT - padB}" data-tip="${esc(t)}" tabindex="0"/>`;
  });
  const ticks = [lo, ...(lo < 0 ? [0] : []), nice / 2, nice].filter((v, i, a) => a.indexOf(v) === i);
  const grid = ticks.map((v) => `<line class="grid${v === 0 && zeroLine ? ' zero' : ''}" x1="${padL}" x2="${W}" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="${padL - 6}" y="${y(v) + 4}" text-anchor="end">${esc(moneyShort(v))}</text>`).join('');
  const every = Math.ceil(labels.length / 12);
  const xl = labels.map((l, i) => (i % every ? '' : `<text class="axis" x="${padL + i * gw + gw / 2}" y="${H - 6}" text-anchor="middle">${esc(l.short || l)}</text>`)).join('');
  const legend = series.length > 1 ? `<div class="sx-legend">${series.map((s) => `<span><i class="sw ${s.cls}"></i>${esc(s.name)}</span>`).join('')}</div>` : '';
  const el = h(`<figure class="sx-chart">${legend}<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(series.map((s) => s.name).join(' and '))} by month">${grid}${bars}${xl}${hits}</svg></figure>`);
  wireTips(el);
  return el;
}

// A line over time (net worth). points: [{ label, short, value }]
export function lineChart({ points, height = 180, width = 640, name = 'Net worth', fmt = (v) => money(v, 'AUD', { whole: true }) }) {
  const W = typeof window !== 'undefined' && window.innerWidth < 700 ? 420 : width, H = height, padL = 52, padB = 22, padT = 10;
  if (!points.length) return h('<p class="muted">Nothing to show yet.</p>');
  const vals = points.map((p) => p.value);
  let max = Math.max(...vals), min = Math.min(...vals);
  if (max === min) { max += 100; min -= 100; }
  const span = max - min;
  const top = niceMax(max + span * 0.05), bottom = min >= 0 ? Math.max(0, min - span * 0.1) : -niceMax(-(min - span * 0.05));
  const x = (i) => padL + (points.length === 1 ? (W - padL) / 2 : (i * (W - padL - 8)) / (points.length - 1));
  const y = (v) => padT + (H - padT - padB) * (1 - (v - bottom) / (top - bottom || 1));
  const d = points.map((p, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)} ${y(p.value).toFixed(1)}`).join(' ');
  const area = `${d} L${x(points.length - 1).toFixed(1)} ${y(Math.max(bottom, 0)).toFixed(1)} L${x(0).toFixed(1)} ${y(Math.max(bottom, 0)).toFixed(1)} Z`;
  const ticks = [bottom, (bottom + top) / 2, top];
  const grid = ticks.map((v) => `<line class="grid" x1="${padL}" x2="${W}" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="${padL - 6}" y="${y(v) + 4}" text-anchor="end">${esc(moneyShort(Math.round(v)))}</text>`).join('');
  const every = Math.ceil(points.length / 12);
  const xl = points.map((p, i) => (i % every ? '' : `<text class="axis" x="${x(i)}" y="${H - 6}" text-anchor="middle">${esc(p.short)}</text>`)).join('');
  const step = (W - padL) / Math.max(1, points.length);
  const hits = points.map((p, i) => `<rect class="hit" x="${x(i) - step / 2}" y="${padT}" width="${step}" height="${H - padT - padB}" data-i="${i}" data-tip="${esc(`<b>${esc(p.label)}</b><div>${esc(name)}: ${esc(fmt(p.value))}</div>`)}" tabindex="0"/>`).join('');
  const last = points[points.length - 1];
  const el = h(`<figure class="sx-chart"><svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(name)} over time">${grid}<path class="area" d="${area}"/><path class="line" d="${d}"/>
    <line class="cross" x1="0" x2="0" y1="${padT}" y2="${H - padB}" hidden/><circle class="dot" r="4" cx="${x(points.length - 1)}" cy="${y(last.value)}"/>${xl}${hits}</svg></figure>`);
  const cross = el.querySelector('.cross'), dot = el.querySelector('.dot');
  for (const r of $$('.hit', el)) {
    const show = () => { const i = Number(r.dataset.i); cross.hidden = false; cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i)); dot.setAttribute('cx', x(i)); dot.setAttribute('cy', y(points[i].value)); };
    r.addEventListener('pointerenter', show); r.addEventListener('focus', show);
    r.addEventListener('pointerleave', () => { cross.hidden = true; dot.setAttribute('cx', x(points.length - 1)); dot.setAttribute('cy', y(last.value)); });
  }
  wireTips(el);
  return el;
}

// A thin meter: spent against a budget. Over budget shows the overflow in the "bad" colour.
export function meter(spent, budget, { goal = false } = {}) {
  if (!budget) return '';
  const pct = Math.max(0, Math.min(100, (spent / budget) * 100));
  const over = spent > budget;
  return `<span class="sx-meter${goal ? (over || pct >= 100 ? ' done' : '') : over ? ' over' : pct > 85 ? ' near' : ''}" role="meter" aria-valuemin="0" aria-valuemax="${budget}" aria-valuenow="${Math.max(0, spent)}"><span style="width:${pct.toFixed(1)}%"></span></span>`;
}

function niceMax(v) {
  if (v <= 0) return 100;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  for (const m of [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10]) if (m * p >= v) return m * p;
  return 10 * p;
}
function roundedBar(x, y, w, hgt, up) {
  const r = Math.min(4, w / 2, hgt);
  if (up) return `M${x} ${y + hgt}V${y + r}Q${x} ${y} ${x + r} ${y}H${x + w - r}Q${x + w} ${y} ${x + w} ${y + r}V${y + hgt}Z`;
  return `M${x} ${y}V${y + hgt - r}Q${x} ${y + hgt} ${x + r} ${y + hgt}H${x + w - r}Q${x + w} ${y + hgt} ${x + w} ${y + hgt - r}V${y}Z`;
}

export const ICONS = {
  home: '<svg viewBox="0 0 24 24"><path d="M4 11 12 4l8 7M6.5 9.5V20h11V9.5"/></svg>',
  list: '<svg viewBox="0 0 24 24"><path d="M9 6.5h11M9 12h11M9 17.5h11"/><circle cx="4.8" cy="6.5" r="1"/><circle cx="4.8" cy="12" r="1"/><circle cx="4.8" cy="17.5" r="1"/></svg>',
  bank: '<svg viewBox="0 0 24 24"><path d="M3.5 9.5 12 4.5l8.5 5M5.5 10v7.5M10 10v7.5M14 10v7.5M18.5 10v7.5M3.5 20h17"/></svg>',
  pie: '<svg viewBox="0 0 24 24"><path d="M12 3.5v8.5h8.5A8.5 8.5 0 1 1 12 3.5z"/><path d="M15 3.8A8.5 8.5 0 0 1 20.2 9H15z"/></svg>',
  bill: '<svg viewBox="0 0 24 24"><path d="M6 3.5h12v17l-3-2-3 2-3-2-3 2z"/><path d="M9 8.5h6M9 12h6"/></svg>',
  goal: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><circle cx="12" cy="12" r="4.5"/><circle cx="12" cy="12" r="1"/></svg>',
  repeat: '<svg viewBox="0 0 24 24"><path d="M4.5 10.5V9a3 3 0 0 1 3-3h11M15.5 3l3 3-3 3M19.5 13.5V15a3 3 0 0 1-3 3h-11M8.5 21l-3-3 3-3"/></svg>',
  chart: '<svg viewBox="0 0 24 24"><path d="M4 20V4M4 20h16M8 16v-5M12 16V8M16 16v-3"/></svg>',
  rule: '<svg viewBox="0 0 24 24"><path d="M4 6h10M4 12h7M4 18h10M17 4.5l3 3-3 3M14 16.5l3 3 3-3"/></svg>',
  import: '<svg viewBox="0 0 24 24"><path d="M12 4v11M7.5 10.5 12 15l4.5-4.5M5 19.5h14"/></svg>',
  settings: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M5.6 18.4l1.8-1.8M16.6 7.4l1.8-1.8"/></svg>',
  tag: '<svg viewBox="0 0 24 24"><path d="M3.5 12.5v-8h8l9 9-8 8z"/><circle cx="8" cy="9" r="1.3"/></svg>',
  plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
  menu: '<svg viewBox="0 0 24 24"><path d="M4 7h16M4 12h16M4 17h16"/></svg>',
  search: '<svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/></svg>',
  trash: '<svg viewBox="0 0 24 24"><path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13"/></svg>',
  edit: '<svg viewBox="0 0 24 24"><path d="M4.5 19.5 5 16 15.5 5.5l3 3L8 19zM13.5 7.5l3 3"/></svg>',
  clip: '<svg viewBox="0 0 24 24"><path d="M19 11.5 12 18.5a4.5 4.5 0 0 1-6.4-6.4l7.4-7.4a3 3 0 0 1 4.3 4.3l-7.4 7.4a1.5 1.5 0 0 1-2.1-2.1l6.7-6.7"/></svg>',
  split: '<svg viewBox="0 0 24 24"><path d="M4 12h6l5-6h5M10 12l5 6h5M17.5 3.5 20 6l-2.5 2.5M17.5 15.5 20 18l-2.5 2.5"/></svg>',
  check: '<svg viewBox="0 0 24 24"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
  back: '<svg viewBox="0 0 24 24"><path d="M15 5 8 12l7 7"/></svg>',
  next: '<svg viewBox="0 0 24 24"><path d="m9 5 7 7-7 7"/></svg>',
  sync: '<svg viewBox="0 0 24 24"><path d="M19.5 12a7.5 7.5 0 0 1-13 5.1M4.5 12a7.5 7.5 0 0 1 13-5.1M17.5 3v4h-4M6.5 21v-4h4"/></svg>',
  transfer: '<svg viewBox="0 0 24 24"><path d="M4 8h15M15.5 4.5 19 8l-3.5 3.5M20 16H5M8.5 12.5 5 16l3.5 3.5"/></svg>',
  trend: '<svg viewBox="0 0 24 24"><path d="M3.5 17.5 9 12l4 4 7.5-8.5M15 7.5h5.5V13"/></svg>',
  dots: '<svg viewBox="0 0 24 24"><circle cx="5.5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="18.5" cy="12" r="1.3"/></svg>',
};
