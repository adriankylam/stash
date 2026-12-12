// Stash: the page. One boot request loads the small tables (accounts, categories, budgets,
// bills, goals, schedules, rules) and monthly totals; transactions are fetched per view.
import { $, $$, h, esc, toast, ICONS } from './ui.js';
import { views } from './views.js';

export const S = { data: null, route: null };

// ---------- API ----------
export async function api(method, path, body, { raw = false, headers = {} } = {}) {
  const init = { method, headers: { 'x-stash': '1', ...headers }, credentials: 'same-origin' };
  if (body !== undefined) {
    if (body instanceof Blob || body instanceof ArrayBuffer) init.body = body;
    else { init.body = JSON.stringify(body); init.headers['content-type'] = 'application/json'; }
  }
  let res;
  try { res = await fetch('/api/v1' + path, init); } catch {
    throw Object.assign(new Error("Can't reach Stash. Check your connection."), { code: 'offline' });
  }
  if (res.status === 401 && !res.redirected) {
    // A setup problem (missing secret, wrong AUD or email) is not fixed by signing in again,
    // so show the server's reason instead of the sign-in prompt.
    const info = await res.clone().json().catch(() => ({}));
    if (info.code && info.code !== 'signin') {
      throw Object.assign(new Error(`Stash isn't set up right: ${info.error}`), { code: info.code });
    }
  }
  if (res.status === 401 || (res.redirected && !res.url.includes('/api/'))) {
    $('#signin').hidden = false;
    throw Object.assign(new Error('Sign in again'), { code: 'signin' });
  }
  if (raw) return res;
  const type = res.headers.get('content-type') || '';
  const data = type.includes('json') ? await res.json() : await res.text();
  if (!res.ok) throw Object.assign(new Error((data && data.error) || `Error ${res.status}`), { code: data && data.code, status: res.status });
  return data;
}

// Runs an action and shows its error as a toast. Returns the result or undefined.
export async function attempt(fn, okText) {
  try {
    const r = await fn();
    if (okText) toast(okText);
    return r;
  } catch (err) {
    if (err.code !== 'signin') toast(err.message, { bad: true, ms: 6000 });
    return undefined;
  }
}

export async function reload({ render = true } = {}) {
  S.data = await api('GET', '/boot');
  index();
  if (render) route();
  return S.data;
}

// Lookups built from the boot data.
export const L = { acct: new Map(), cat: new Map(), bill: new Map(), goal: new Map(), catKids: () => '' };
function index() {
  const d = S.data;
  // A portfolio's account shows its market value (worked out on the Investments page and
  // saved), not the money moved in and out of it.
  const iv = d.invest_values && d.invest_values.values;
  for (const p of d.portfolios || []) {
    const a = d.accounts.find((x) => x.id === p.account_id);
    if (!a) continue;
    a.portfolio_id = p.id;
    if (a.cash_balance == null) a.cash_balance = a.balance;
    const v = iv && iv[a.id];
    if (v) { const r = a.currency === d.settings.base_currency ? 1 : d.fx.rates[a.currency] || 1; a.balance = Math.round(v.now * r); }
  }
  L.acct = new Map(d.accounts.map((a) => [a.id, a]));
  L.cat = new Map(d.categories.map((c) => [c.id, c]));
  L.bill = new Map(d.bills.map((b) => [b.id, b]));
  L.goal = new Map(d.goals.map((g) => [g.id, g]));
  // ",kid1,kid2" for a category filter that includes sub-categories.
  L.catKids = (id) => d.categories.filter((c) => c.parent_id === id).map((c) => ',' + c.id).join('');
}
export const base = () => (S.data ? S.data.settings.base_currency : 'AUD');
export const today = () => S.data.today;

export function catName(id, { full = true } = {}) {
  const c = L.cat.get(id);
  if (!c) return '';
  const p = c.parent_id && L.cat.get(c.parent_id);
  return full && p ? `${p.name}: ${c.name}` : c.name;
}

// <option>s for categories of one kind, grouped under their parents.
export function catOptions(kind, selected, { none = 'No category', archived = false } = {}) {
  const list = S.data.categories.filter((c) => (!kind || c.kind === kind) && (archived || !c.archived || c.id === selected));
  const tops = list.filter((c) => !c.parent_id || !list.some((p) => p.id === c.parent_id));
  let out = none != null ? `<option value="">${esc(none)}</option>` : '';
  for (const t of tops) {
    const kids = list.filter((c) => c.parent_id === t.id);
    out += `<option value="${t.id}"${t.id === selected ? ' selected' : ''}>${esc(t.name)}</option>`;
    for (const k of kids) out += `<option value="${k.id}"${k.id === selected ? ' selected' : ''}> ${esc(k.name)}</option>`;
  }
  return out;
}

export function acctOptions(selected, { none = null, archived = false, exclude = null } = {}) {
  let out = none != null ? `<option value="">${esc(none)}</option>` : '';
  for (const a of S.data.accounts) {
    if ((a.archived && !archived && a.id !== selected) || a.id === exclude) continue;
    out += `<option value="${a.id}"${a.id === selected ? ' selected' : ''}>${esc(a.name)}${a.currency !== base() ? ` (${a.currency})` : ''}</option>`;
  }
  return out;
}

// ---------- Routing ----------
// #/, #/tx?..., #/accounts, #/account/<id>, #/budgets/<month>, #/bills, #/goals, #/recurring,
// #/reports, #/rules, #/categories, #/import, #/settings
export function go(hash) { if (location.hash === hash) route(); else location.hash = hash; }

export function parseRoute() {
  const raw = location.hash.replace(/^#\/?/, '');
  const [path, qs] = raw.split('?');
  const parts = path.split('/').filter(Boolean).map(decodeURIComponent);
  return { name: parts[0] || 'dashboard', args: parts.slice(1), q: new URLSearchParams(qs || '') };
}

const NAV = [
  ['dashboard', 'Overview', 'home'],
  ['tx', 'Transactions', 'list'],
  ['accounts', 'Accounts', 'bank'],
  ['invest', 'Investments', 'trend'],
  ['budgets', 'Budgets', 'pie'],
  ['bills', 'Bills', 'bill'],
  ['goals', 'Goals', 'goal'],
  ['recurring', 'Recurring', 'repeat'],
  ['reports', 'Reports', 'chart'],
  ['-'],
  ['rules', 'Rules', 'rule'],
  ['categories', 'Categories', 'tag'],
  ['import', 'Import', 'import'],
  ['settings', 'Settings', 'settings'],
];

function renderNav(active) {
  const nav = $('#nav');
  nav.innerHTML = NAV.map(([id, label, icon]) => (id === '-' ? '<hr>' : `<a href="#/${id === 'dashboard' ? '' : id}" class="sx-nav-item${active === id || (active === 'account' && id === 'accounts') ? ' active' : ''}" data-nav="${id}">${ICONS[icon]}<span>${label}</span>${id === 'recurring' && S.data && S.data.recurring_due.length ? `<b class="sx-badge" title="Waiting for you">${S.data.recurring_due.length}</b>` : ''}${id === 'bills' && S.data ? billBadge() : ''}</a>`)).join('');
}
function billBadge() {
  const missed = S.data.bill_status.reduce((a, b) => a + b.due.filter((d) => d.state === 'missed').length, 0);
  return missed ? `<b class="sx-badge bad" title="Missed">${missed}</b>` : '';
}

let renderSeq = 0;
export async function route() {
  if (!S.data) return;
  const r = parseRoute();
  S.route = r;
  renderNav(r.name);
  closeSide();
  const main = $('#main');
  const view = views[r.name] || views.dashboard;
  const seq = ++renderSeq;
  main.scrollTop = 0;
  try {
    const el = await view(r);
    if (seq !== renderSeq) return; // a newer route started
    main.replaceChildren(el);
    if (r.q.get('add') === '1') { history.replaceState(null, '', location.hash.replace(/[?&]add=1/, '')); import('./txedit.js').then((m) => m.editTxn(null)); }
    const heading = main.querySelector('h1');
    document.title = heading ? `${heading.textContent} · Stash` : 'Stash';
  } catch (err) {
    if (seq !== renderSeq) return;
    console.error(err);
    main.replaceChildren(h(`<div class="sx-page"><h1>Something went wrong</h1><p class="muted">${esc(err.message)}</p><button class="btn" type="button" data-reload>Reload</button></div>`));
  }
}

function openSide() { $('#app').classList.add('side-open'); $('#scrim').hidden = false; }
function closeSide() { $('#app').classList.remove('side-open'); $('#scrim').hidden = true; }

// ---------- Start ----------
async function start() {
  $('#menu').onclick = openSide;
  $('#scrim').onclick = closeSide;
  $('#signin button').onclick = () => location.reload();
  $('#add').onclick = () => import('./txedit.js').then((m) => m.editTxn(null));
  document.addEventListener('keydown', (e) => {
    if (e.target.closest('input, textarea, select, [contenteditable], dialog')) return;
    if (e.key === 'n' && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); import('./txedit.js').then((m) => m.editTxn(null)); }
    if (e.key === '/' ) { const f = $('#main input[type=search]'); if (f) { e.preventDefault(); f.focus(); } }
    if (e.key === 'g') { awaitingG = true; setTimeout(() => { awaitingG = false; }, 1200); return; }
    if (awaitingG) {
      const map = { o: '', t: 'tx', a: 'accounts', v: 'invest', b: 'budgets', r: 'reports', i: 'import', s: 'settings' };
      if (e.key in map) { e.preventDefault(); go('#/' + map[e.key]); }
      awaitingG = false;
    }
  });
  window.addEventListener('hashchange', route);
  document.addEventListener('click', (e) => { if (e.target.closest('[data-reload]')) location.reload(); });
  try {
    await reload({ render: false });
  } catch (err) {
    if (err.code !== 'signin') $('#main').replaceChildren(h(`<div class="sx-page"><h1>Can't load Stash</h1><p class="muted">${esc(err.message)}</p><button class="btn" type="button" data-reload>Try again</button></div>`));
    return;
  }
  if (S.data.jobs && S.data.jobs.recurring_made) toast(`Added ${S.data.jobs.recurring_made} recurring transaction${S.data.jobs.recurring_made === 1 ? '' : 's'}`);
  route();
  maybeSyncUp();
  if (S.data.portfolios && S.data.portfolios.length) import('./invest.js').then((m) => m.background());
}
let awaitingG = false;

// Up: sync in the background if it's been more than 6 hours.
async function maybeSyncUp() {
  const up = S.data.up;
  if (!up.configured || !S.data.accounts.some((a) => a.up_id)) return;
  if (up.last && Date.now() - up.last.at < 6 * 3600e3) return;
  try {
    const r = await api('POST', '/up/sync', {});
    if (r.added || r.updated) { toast(`Up: ${r.added} new, ${r.updated} updated`); await reload(); }
  } catch (err) { console.warn('Up sync', err.message); }
}

start();
