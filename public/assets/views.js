// Views: the overview, transactions and accounts. The others load on first use.
import { $, $$, h, esc, money, dateText, monthText, meter, barChart, lineChart, toast, ICONS, wireTips, dialog, toCents, centsText, confirmBox } from './ui.js';
import { S, L, api, attempt, reload, go, base, today, catName, catOptions, acctOptions, route } from './app.js';
import { addMonth, addDays } from './dates.js';

const lazy = (file, name) => async (r) => (await import(file))[name](r);
export const views = {
  dashboard,
  tx: txView,
  accounts: accountsView,
  account: accountView,
  budgets: lazy('./planning.js', 'budgets'),
  bills: lazy('./planning.js', 'bills'),
  goals: lazy('./planning.js', 'goals'),
  recurring: lazy('./planning.js', 'recurring'),
  reports: lazy('./reports.js', 'reports'),
  rules: lazy('./setup.js', 'rules'),
  categories: lazy('./setup.js', 'categories'),
  import: lazy('./importer.js', 'importer'),
  settings: lazy('./setup.js', 'settings'),
  invest: lazy('./invest.js', 'invest'),
};

export const editTxn = (...a) => import('./txedit.js').then((m) => m.editTxn(...a));

const KIND_LABEL = { bank: 'Bank', savings: 'Savings', cash: 'Cash', credit: 'Credit card', loan: 'Loan', investment: 'Investment' };
export const kindLabel = (k) => KIND_LABEL[k] || k;

// Base-currency value of an account balance (for net worth).
export function inBase(cents, currency) {
  if (currency === base()) return cents;
  const r = S.data.fx.rates[currency];
  return r > 0 ? Math.round(cents / r) : cents;
}

// Net worth at the end of each month, from opening balances and per-month changes.
export function netWorthSeries(months) {
  const accts = S.data.accounts.filter((a) => a.net_worth);
  const ids = new Set(accts.map((a) => a.id));
  const byAcct = new Map(accts.map((a) => [a.id, { a, deltas: new Map() }]));
  for (const r of S.data.account_months) if (ids.has(r.account_id)) byAcct.get(r.account_id).deltas.set(r.month, r.delta);
  return months.map((m) => {
    let total = 0;
    for (const { a, deltas } of byAcct.values()) {
      if (a.opening_date && a.opening_date.slice(0, 7) > m && ![...deltas.keys()].some((k) => k <= m)) continue;
      // A portfolio: its market value at the month's end, when the Investments page saved it.
      if (a.portfolio_id) {
        const v = S.data.invest_values && S.data.invest_values.values[a.id];
        if (v) { total += m >= today().slice(0, 7) ? v.now : v.months[m] || 0; continue; }
      }
      // Balance at end of m = current balance - changes after m.
      let after = 0;
      for (const [k, v] of deltas) if (k > m) after += v;
      total += inBase(a.balance - after, a.currency);
    }
    return { label: monthText(m), short: monthText(m, { short: true, year: false }), value: total };
  });
}

export function lastMonths(n, end = today().slice(0, 7)) {
  const out = [];
  for (let i = n - 1; i >= 0; i--) out.push(addMonth(end, -i));
  return out;
}

// ---------- Overview ----------
async function dashboard() {
  const d = S.data;
  if (!d.accounts.length) return welcome();
  const month = today().slice(0, 7);
  const months = lastMonths(12);
  const tot = (m, kind) => d.month_totals.filter((r) => r.month === m && r.kind === kind).reduce((a, r) => a + r.amount, 0);
  const spent = tot(month, 'expense') - d.month_totals.filter((r) => r.month === month && r.kind === 'income' && r.category_id && L.cat.get(r.category_id)?.kind === 'expense').reduce((a, r) => a + r.amount, 0);
  const income = tot(month, 'income');
  const nw = netWorthSeries(months);
  const net = nw[nw.length - 1].value;
  const prevNet = nw.length > 1 ? nw[nw.length - 2].value : net;
  const budget = d.categories.filter((c) => c.kind === 'expense' && c.budget != null && !c.archived).reduce((a, c) => a + c.budget, 0);
  const spentInBudgets = budgetedSpend(month);
  const dayOf = Number(today().slice(8, 10));
  const daysIn = new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 0)).getUTCDate();

  const el = h(`<div class="sx-page wide">
    <header class="sx-head"><h1>Overview</h1><div class="sx-head-actions"><button class="btn primary" type="button" data-add>${ICONS.plus}<span>Add</span></button></div></header>
    <section class="sx-tiles">
      <div class="sx-tile"><span class="sx-tile-label">Net worth</span><strong>${esc(money(net, base(), { whole: true }))}</strong><span class="muted small">${net >= prevNet ? 'Up' : 'Down'} ${esc(money(Math.abs(net - prevNet), base(), { whole: true }))} since last month</span></div>
      <div class="sx-tile"><span class="sx-tile-label">Spent in ${esc(monthText(month, { year: false }))}</span><strong>${esc(money(spent, base(), { whole: true }))}</strong>${budget ? `${meter(spentInBudgets, budget)}<span class="muted small">${spentInBudgets <= budget ? `${esc(money(budget - spentInBudgets, base(), { whole: true }))} left in budgets` : `${esc(money(spentInBudgets - budget, base(), { whole: true }))} over budgets`} · day ${dayOf} of ${daysIn}</span>` : '<span class="muted small">No budgets set yet</span>'}</div>
      <div class="sx-tile"><span class="sx-tile-label">Income in ${esc(monthText(month, { year: false }))}</span><strong>${esc(money(income, base(), { whole: true }))}</strong><span class="muted small">${income - spent >= 0 ? 'Saved' : 'Short by'} ${esc(money(Math.abs(income - spent), base(), { whole: true }))} so far</span></div>
    </section>
    <div class="sx-grid">
      <section class="sx-card span2"><h2>Money in and out</h2><div data-chart="flow"></div></section>
      <section class="sx-card"><h2><a href="#/accounts">Accounts</a></h2><div data-accts></div></section>
      <section class="sx-card"><h2><a href="#/budgets">This month by category</a></h2><div data-cats></div></section>
      <section class="sx-card"><h2><a href="#/bills">Bills coming up</a></h2><div data-bills></div></section>
      <section class="sx-card"><h2><a href="#/goals">Goals</a></h2><div data-goals></div></section>
      <section class="sx-card span2"><h2>Net worth</h2><div data-chart="nw"></div></section>
      <section class="sx-card span2"><h2><a href="#/tx">Latest transactions</a></h2><div data-latest><p class="muted">Loading…</p></div></section>
    </div></div>`);
  el.querySelector('[data-add]').onclick = () => editTxn(null);

  el.querySelector('[data-chart="flow"]').append(barChart({ width: 860,
    labels: months.map((m) => ({ short: monthText(m, { short: true, year: false }), full: monthText(m) })),
    series: [
      { name: 'Money in', cls: 's1', values: months.map((m) => tot(m, 'income')) },
      { name: 'Money out', cls: 's2', values: months.map((m) => tot(m, 'expense')) },
    ],
  }));
  el.querySelector('[data-chart="nw"]').append(lineChart({ points: nw, width: 860 }));

  // Accounts
  const accts = d.accounts.filter((a) => !a.archived);
  el.querySelector('[data-accts]').innerHTML = `<ul class="sx-rows">${accts.map((a) => `<li><a href="#/account/${a.id}"><span>${esc(a.name)}${a.pending ? '' : ''}</span><span class="num ${a.balance < 0 ? 'neg' : ''}">${esc(money(a.balance, a.currency))}</span></a></li>`).join('')}</ul>`;

  // Categories this month (top 8 by spending), each against its budget.
  const byCat = new Map();
  for (const r of d.month_totals) {
    if (r.month !== month) continue;
    const c = L.cat.get(r.category_id);
    if (r.kind === 'income' && (!c || c.kind !== 'expense')) continue;
    const top = c && c.parent_id ? c.parent_id : r.category_id || '';
    byCat.set(top, (byCat.get(top) || 0) + (r.kind === 'expense' ? r.amount : -r.amount));
  }
  const budgetOf = (id) => d.categories.filter((c) => (c.id === id || c.parent_id === id) && c.budget != null).reduce((a, c) => a + c.budget, 0);
  const top = [...byCat].filter(([, v]) => v > 0).sort((a, b) => b[1] - a[1]).slice(0, 8);
  const maxV = Math.max(1, ...top.map(([id, v]) => Math.max(v, budgetOf(id))));
  el.querySelector('[data-cats]').innerHTML = top.length ? `<ul class="sx-hbars">${top.map(([id, v]) => {
    const b = budgetOf(id);
    return `<li><a href="#/tx?category=${encodeURIComponent(id || '')}${id ? '' : '&uncategorised=1'}&from=${month}-01&to=${month}-31" data-tip="${esc(`<b>${esc(id ? catName(id) : 'No category')}</b><div>Spent ${esc(money(v, base()))}${b ? ` of ${esc(money(b, base()))}` : ''}</div>`)}">
      <span class="lbl">${esc(id ? catName(id) : 'No category')}</span>
      <span class="bar"><span class="fill${b && v > b ? ' over' : ''}" style="width:${((v / maxV) * 100).toFixed(1)}%"></span>${b ? `<span class="mark" style="left:${((b / maxV) * 100).toFixed(1)}%"></span>` : ''}</span>
      <span class="num">${esc(money(v, base(), { whole: true }))}</span></a></li>`;
  }).join('')}</ul>` : '<p class="muted">No spending yet this month.</p>';
  wireTips(el.querySelector('[data-cats]'));

  // Bills
  const upcoming = [];
  for (const st of d.bill_status) {
    const b = L.bill.get(st.id);
    for (const due of st.due) if (due.state === 'missed' || (due.state === 'due' && due.date <= addDays(today(), 21))) upcoming.push({ b, due });
  }
  upcoming.sort((a, b) => (a.due.date < b.due.date ? -1 : 1));
  el.querySelector('[data-bills]').innerHTML = upcoming.length ? `<ul class="sx-rows">${upcoming.slice(0, 8).map(({ b, due }) => `<li><a href="#/bills"><span>${esc(b.name)} <span class="muted small">${due.state === 'missed' ? '<b class="bad">Missed</b> ' : ''}${esc(dateText(due.date, { today: today() }))}</span></span><span class="num">${esc(money(b.amount_max, base()))}</span></a></li>`).join('')}</ul>` : '<p class="muted">Nothing due in the next three weeks.</p>';

  // Goals
  const gl = d.goals.filter((g) => !g.archived);
  el.querySelector('[data-goals]').innerHTML = gl.length ? `<ul class="sx-rows">${gl.slice(0, 6).map((g) => `<li class="goal"><a href="#/goals"><span>${esc(g.name)}</span><span class="num">${Math.floor((g.saved / (g.target || 1)) * 100)}%</span></a>${meter(g.saved, g.target, { goal: true })}</li>`).join('')}</ul>` : '<p class="muted"><a href="#/goals">Set a savings goal</a></p>';

  // Latest transactions
  api('GET', '/transactions?limit=8').then((r) => {
    const box = el.querySelector('[data-latest]');
    box.replaceChildren(r.transactions.length ? txTable(r.transactions, { compact: true }) : h('<p class="muted">No transactions yet. <a href="#/import">Import a bank file</a> or press Add.</p>'));
  }).catch(() => {});
  return el;
}

// Spending this month in categories that have a budget (a top category's budget covers its
// sub-categories without their own).
export function budgetedSpend(month, totals = S.data.month_totals) {
  const has = (id) => { const c = L.cat.get(id); if (!c) return false; if (c.budget != null) return true; const p = c.parent_id && L.cat.get(c.parent_id); return !!(p && p.budget != null); };
  let sum = 0;
  for (const r of totals) {
    if (r.month !== month || !has(r.category_id) || L.cat.get(r.category_id).kind !== 'expense') continue;
    sum += r.kind === 'expense' ? r.amount : -r.amount;
  }
  return sum;
}

function welcome() {
  const el = h(`<div class="sx-page"><h1>Welcome to Stash</h1>
    <p>Stash keeps track of your money: accounts, spending, budgets, bills and savings goals. Start in three steps.</p>
    <ol class="sx-steps">
      <li><b>Add your accounts.</b> Your everyday account, savings, credit cards and loans, each with today's balance or the balance on the day your bank history starts.<div><button class="btn primary" type="button" data-acct>Add an account</button></div></li>
      <li><b>Pick categories.</b> Start with a set made for Australian households, and change it any time.<div><button class="btn" type="button" data-starter ${S.data.categories.length ? 'disabled' : ''}>${S.data.categories.length ? 'Categories ready' : 'Add the starter categories'}</button></div></li>
      <li><b>Bring in transactions.</b> Import a CSV, OFX or QIF file from your bank, link Up Bank, or bring everything over from Firefly III.<div><a class="btn" href="#/import">Import</a></div></li>
    </ol></div>`);
  el.querySelector('[data-acct]').onclick = () => editAccount(null);
  el.querySelector('[data-starter]').onclick = async () => { if (await attempt(() => api('POST', '/starter'), 'Categories added')) reload(); };
  return el;
}

// ---------- Transaction table ----------
// rows grouped by day; click a row to edit; optional selection for bulk changes.
export function txTable(rows, { compact = false, select = null, account = null, running = null } = {}) {
  const wrap = h(`<div class="sx-tx${compact ? ' compact' : ''}"></div>`);
  let day = null, list = null;
  let bal = running;
  for (const t of rows) {
    if (t.date !== day) {
      day = t.date;
      wrap.append(h(`<div class="sx-day">${esc(dateText(t.date, { today: today() }))}${t.date === today() ? ' · Today' : ''}</div>`));
      list = h('<ul></ul>');
      wrap.append(list);
    }
    const a = L.acct.get(t.account_id);
    const cur = (a && a.currency) || base();
    let signed = t.kind === 'income' ? t.amount : -t.amount;
    let cls = t.kind === 'income' ? 'pos' : '';
    let amt = t.amount;
    if (t.kind === 'transfer') {
      if (account && t.to_account_id === account) { signed = t.to_amount; amt = t.to_amount; cls = 'pos'; } else cls = 'xfer';
    }
    const toCur = t.kind === 'transfer' && account === t.to_account_id ? (L.acct.get(t.to_account_id)?.currency || base()) : cur;
    const cat = t.kind === 'transfer'
      ? `${ICONS.transfer}<span>${esc(account === t.to_account_id ? `From ${L.acct.get(t.account_id)?.name || '?'}` : `To ${L.acct.get(t.to_account_id)?.name || '?'}`)}</span>`
      : t.splits ? `${ICONS.split}<span>Split (${t.splits.length})</span>` : t.category_id ? `<span>${esc(catName(t.category_id))}</span>` : '<span class="none">No category</span>';
    const li = h(`<li data-id="${t.id}" tabindex="0">
      ${select ? `<label class="sel"><input type="checkbox" aria-label="Select"${select.has(t.id) ? ' checked' : ''}></label>` : ''}
      <div class="who"><span class="payee">${esc(t.payee || t.description || (t.kind === 'transfer' ? 'Transfer' : '(no payee)'))}</span>
        <span class="meta">${cat}${!account && !compact ? `<span class="acct">${esc(a ? a.name : '')}</span>` : ''}${t.tags.map((g) => `<span class="tag">${esc(g)}</span>`).join('')}${t.pending ? '<span class="pend">Pending</span>' : ''}${t.files ? ICONS.clip : ''}${t.bill_id ? `<span class="billtag">${esc(L.bill.get(t.bill_id)?.name || 'Bill')}</span>` : ''}</span></div>
      <div class="amt"><span class="num ${cls}">${t.kind === 'income' || cls === 'pos' ? '+' : t.kind === 'transfer' && cls === 'xfer' ? '' : '−'}${esc(money(amt, toCur).replace('-', ''))}</span>${bal != null ? `<span class="run">${esc(money(bal, toCur))}</span>` : ''}</div></li>`);
    if (bal != null) bal -= signed;
    li.addEventListener('click', (e) => {
      if (e.target.closest('.sel')) return;
      editTxn(t.id);
    });
    li.addEventListener('keydown', (e) => { if (e.key === 'Enter') editTxn(t.id); });
    if (select) {
      li.querySelector('input').addEventListener('change', (e) => { if (e.target.checked) select.add(t.id); else select.delete(t.id); select.onChange && select.onChange(); });
    }
    list.append(li);
  }
  wrap.running = bal;
  return wrap;
}

// ---------- Transactions ----------
async function txView(r) {
  return txListPage(r, {});
}

const FILTERS = ['account', 'category', 'kind', 'from', 'to', 'q', 'tag', 'bill', 'goal', 'recurring', 'uncategorised', 'pending', 'payee', 'min', 'max'];

export async function txListPage(r, { account = null, header = null }) {
  const q = new URLSearchParams();
  for (const k of FILTERS) if (r.q.get(k)) q.set(k, r.q.get(k));
  if (account) q.set('account', account.id);
  const sel = new Set();
  const el = h(`<div class="sx-page wide">
    ${header ? '' : `<header class="sx-head"><h1>Transactions</h1><div class="sx-head-actions"><button class="btn primary" type="button" data-add>${ICONS.plus}<span>Add</span></button></div></header>`}
    <form class="sx-filters" role="search">
      <input type="search" name="q" placeholder="Search payee, description, notes" value="${esc(r.q.get('q') || '')}" aria-label="Search">
      ${account ? '' : `<select name="account" aria-label="Account">${acctOptions(r.q.get('account'), { none: 'All accounts', archived: true })}</select>`}
      <select name="category" aria-label="Category"><option value="">All categories</option><option value="__none"${r.q.get('uncategorised') ? ' selected' : ''}>No category</option>${catOptions(null, r.q.get('category'), { none: null, archived: true })}</select>
      <select name="kind" aria-label="Type"><option value="">All types</option>${['expense', 'income', 'transfer'].map((k) => `<option value="${k}"${r.q.get('kind') === k ? ' selected' : ''}>${k[0].toUpperCase() + k.slice(1)}</option>`).join('')}</select>
      <input type="date" name="from" value="${esc(r.q.get('from') || '')}" aria-label="From">
      <input type="date" name="to" value="${esc(r.q.get('to') || '')}" aria-label="To">
      ${[...q.keys()].filter((k) => k !== 'account' || !account).length ? '<a class="btn ghost small" data-clear href="">Clear</a>' : ''}
    </form>
    <div class="sx-active-filters">${['tag', 'bill', 'goal', 'recurring', 'pending', 'payee'].filter((k) => r.q.get(k)).map((k) => `<span class="chip">${esc(filterLabel(k, r.q.get(k)))}</span>`).join('')}</div>
    <div class="sx-bulk" hidden><span data-count></span>
      <select data-bulk-cat aria-label="Set category">${catOptions(null, null, { none: 'Set category…' })}<option value="__clear">No category</option></select>
      <button class="btn small" type="button" data-bulk="tag">Add tag</button>
      <button class="btn small" type="button" data-bulk="rules">Run rules</button>
      <button class="btn small" type="button" data-bulk="reconciled">Mark reconciled</button>
      <button class="btn small danger" type="button" data-bulk="delete">Delete</button>
      <button class="btn ghost small" type="button" data-bulk="none">Clear selection</button></div>
    <div data-list><p class="muted">Loading…</p></div>
    <div class="sx-more" hidden><button class="btn" type="button">Show more</button></div>
  </div>`);
  if (header) el.prepend(header);
  const addBtn = el.querySelector('[data-add]');
  if (addBtn) addBtn.onclick = () => editTxn(null, { account_id: account && account.id });
  const form = el.querySelector('.sx-filters');
  const apply = () => {
    const fd = new FormData(form);
    const n = new URLSearchParams();
    for (const k of ['tag', 'bill', 'goal', 'recurring', 'pending', 'payee']) if (r.q.get(k)) n.set(k, r.q.get(k));
    for (const [k, v] of fd) {
      if (!v) continue;
      if (k === 'category' && v === '__none') n.set('uncategorised', '1');
      else n.set(k, v);
    }
    location.hash = `#/${account ? `account/${account.id}` : 'tx'}${n.toString() ? '?' + n : ''}`;
  };
  form.addEventListener('change', apply);
  form.addEventListener('submit', (e) => { e.preventDefault(); apply(); });
  const clear = el.querySelector('[data-clear]');
  if (clear) clear.href = `#/${account ? `account/${account.id}` : 'tx'}`;

  const box = el.querySelector('[data-list]');
  const more = el.querySelector('.sx-more');
  const bulk = el.querySelector('.sx-bulk');
  const filtered = [...q.keys()].some((k) => k !== 'account');
  let next = null;
  let running = account && !filtered ? account.balance : null;
  sel.onChange = () => { bulk.hidden = !sel.size; bulk.querySelector('[data-count]').textContent = `${sel.size} selected`; };
  const load = async (first) => {
    const qs = new URLSearchParams(q);
    if (next) qs.set('cursor', next);
    qs.set('limit', '100');
    const res = await api('GET', '/transactions?' + qs);
    next = res.next;
    if (first) box.replaceChildren();
    if (!res.transactions.length && first) box.append(h(`<p class="muted sx-empty">${filtered ? 'No transactions match.' : 'No transactions yet.'}</p>`));
    const t = txTable(res.transactions, { select: sel, account: account && account.id, running });
    running = t.running;
    box.append(t);
    more.hidden = !next;
  };
  more.querySelector('button').onclick = () => load(false);
  load(true).catch((err) => { box.replaceChildren(h(`<p class="bad">${esc(err.message)}</p>`)); });

  el.querySelector('[data-bulk-cat]').onchange = async (e) => {
    const v = e.target.value;
    if (!v) return;
    if (await attempt(() => api('POST', '/transactions/bulk', { ids: [...sel], action: 'set', set: { category_id: v === '__clear' ? null : v } }), 'Category set')) { await reload(); }
  };
  el.querySelector('.sx-bulk').addEventListener('click', async (e) => {
    const b = e.target.closest('[data-bulk]');
    if (!b) return;
    const ids = [...sel];
    const what = b.dataset.bulk;
    if (what === 'none') { sel.clear(); $$('.sel input', el).forEach((i) => { i.checked = false; }); sel.onChange(); return; }
    if (what === 'delete') {
      if (!(await confirmBox(`Delete ${ids.length} transaction${ids.length === 1 ? '' : 's'}?`))) return;
      if (await attempt(() => api('POST', '/transactions/bulk', { ids, action: 'delete' }), 'Deleted')) await reload();
    } else if (what === 'tag') {
      const tag = prompt('Tag to add'); // eslint-disable-line no-alert
      if (tag && await attempt(() => api('POST', '/transactions/bulk', { ids, action: 'set', set: { add_tag: tag } }), 'Tag added')) await reload();
    } else if (what === 'rules') {
      const r2 = await attempt(() => api('POST', '/transactions/bulk', { ids, action: 'rules' }));
      if (r2) { toast(`Rules changed ${r2.changed}`); await reload(); }
    } else if (what === 'reconciled') {
      if (await attempt(() => api('POST', '/transactions/bulk', { ids, action: 'set', set: { reconciled: true } }), 'Marked reconciled')) await reload();
    }
  });
  return el;
}

function filterLabel(k, v) {
  if (k === 'bill') return `Bill: ${L.bill.get(v)?.name || v}`;
  if (k === 'goal') return `Goal: ${L.goal.get(v)?.name || v}`;
  if (k === 'recurring') return `Recurring: ${S.data.recurring.find((x) => x.id === v)?.name || v}`;
  if (k === 'pending') return 'Pending only';
  if (k === 'tag') return `Tag: ${v}`;
  if (k === 'payee') return `Payee: ${v}`;
  return `${k}: ${v}`;
}

// ---------- Accounts ----------
async function accountsView() {
  const d = S.data;
  const groups = ['bank', 'savings', 'cash', 'credit', 'loan', 'investment'];
  let netTotal = 0;
  for (const a of d.accounts) if (a.net_worth && !a.archived) netTotal += inBase(a.balance, a.currency);
  const el = h(`<div class="sx-page">
    <header class="sx-head"><h1>Accounts</h1><div class="sx-head-actions"><button class="btn primary" type="button" data-new>${ICONS.plus}<span>New account</span></button></div></header>
    <p class="sx-lead">Net worth <strong>${esc(money(netTotal, base()))}</strong></p>
    ${groups.map((g) => {
      const list = d.accounts.filter((a) => a.kind === g && !a.archived);
      if (!list.length) return '';
      const sum = list.reduce((a, x) => a + inBase(x.balance, x.currency), 0);
      return `<section class="sx-card"><h2>${esc(kindLabel(g))}<span class="num muted">${esc(money(sum, base()))}</span></h2><ul class="sx-rows big">${list.map((a) => `<li><a href="#/account/${a.id}"><span>${esc(a.name)}<span class="muted small">${esc([a.institution, a.number && `…${a.number.slice(-4)}`, a.up_id && 'Up sync', a.currency !== base() && a.currency].filter(Boolean).join(' · '))}</span></span><span class="num ${a.balance < 0 ? 'neg' : ''}">${esc(money(a.balance, a.currency))}${a.credit_limit ? `<span class="muted small">${esc(money(a.credit_limit + a.balance, a.currency, { whole: true }))} available</span>` : ''}</span></a></li>`).join('')}</ul></section>`;
    }).join('')}
    ${d.accounts.some((a) => a.archived) ? `<details class="sx-card"><summary>Archived</summary><ul class="sx-rows">${d.accounts.filter((a) => a.archived).map((a) => `<li><a href="#/account/${a.id}"><span>${esc(a.name)}</span><span class="num">${esc(money(a.balance, a.currency))}</span></a></li>`).join('')}</ul></details>` : ''}
  </div>`);
  el.querySelector('[data-new]').onclick = () => editAccount(null);
  return el;
}

async function accountView(r) {
  const a = L.acct.get(r.args[0]);
  if (!a) return h('<div class="sx-page"><h1>Not found</h1><p><a href="#/accounts">Back to accounts</a></p></div>');
  if (a.portfolio_id) { location.replace(`#/invest?p=${a.portfolio_id}`); return h('<div class="sx-page"></div>'); }
  const months = lastMonths(12);
  const deltas = new Map(S.data.account_months.filter((x) => x.account_id === a.id).map((x) => [x.month, x.delta]));
  const pts = months.map((m) => {
    let after = 0;
    for (const [k, v] of deltas) if (k > m) after += v;
    return { label: monthText(m), short: monthText(m, { short: true, year: false }), value: a.balance - after };
  });
  const header = h(`<div><header class="sx-head"><div><a class="sx-back" href="#/accounts">${ICONS.back}Accounts</a><h1>${esc(a.name)}</h1></div>
    <div class="sx-head-actions"><button class="btn" type="button" data-rec>Reconcile</button><button class="btn" type="button" data-edit>${ICONS.edit}<span>Edit</span></button><button class="btn primary" type="button" data-add>${ICONS.plus}<span>Add</span></button></div></header>
    <p class="sx-lead">Balance <strong class="${a.balance < 0 ? 'neg' : ''}">${esc(money(a.balance, a.currency))}</strong> <span class="muted">${esc(kindLabel(a.kind))}${a.institution ? ' · ' + esc(a.institution) : ''}${a.up_id ? ' · synced with Up' : ''}</span></p>
    <section class="sx-card" data-chart></section></div>`);
  header.querySelector('[data-chart]').append(lineChart({ points: pts, width: 900, height: 160, name: 'Balance', fmt: (v) => money(v, a.currency) }));
  header.querySelector('[data-edit]').onclick = () => editAccount(a);
  header.querySelector('[data-add]').onclick = () => editTxn(null, { account_id: a.id });
  header.querySelector('[data-rec]').onclick = () => reconcile(a);
  return txListPage(r, { account: a, header });
}

export function editAccount(a) {
  const isNew = !a;
  a = a || { kind: 'bank', currency: base(), opening_balance: 0, net_worth: 1 };
  const dlg = dialog({
    title: isNew ? 'New account' : 'Edit account',
    body: `<div class="sx-form">
      <label class="field">Name<input name="name" required maxlength="120" value="${esc(a.name || '')}" autocomplete="off"></label>
      <div class="row2"><label class="field">Type<select name="kind">${Object.entries(KIND_LABEL).map(([k, v]) => `<option value="${k}"${a.kind === k ? ' selected' : ''}>${v}</option>`).join('')}</select></label>
      <label class="field">Currency<input name="currency" maxlength="3" value="${esc(a.currency)}" pattern="[A-Za-z]{3}" autocapitalize="characters"></label></div>
      <div class="row2"><label class="field">${isNew ? 'Balance' : 'Opening balance'}<input name="opening_balance" inputmode="decimal" value="${esc(centsText(a.opening_balance))}"></label>
      <label class="field">On<input type="date" name="opening_date" value="${esc(a.opening_date || (isNew ? today() : ''))}"></label></div>
      <p class="muted small">${isNew ? "Today's balance, or the balance just before the first transaction you'll import. A credit card or loan you owe on is negative." : 'The balance before the first transaction in Stash.'}</p>
      <div class="row2"><label class="field">Bank<input name="institution" maxlength="80" value="${esc(a.institution || '')}" placeholder="e.g. ING"></label>
      <label class="field">Account number (last digits)<input name="number" maxlength="40" value="${esc(a.number || '')}"></label></div>
      <label class="field credit">Credit limit<input name="credit_limit" inputmode="decimal" value="${esc(centsText(a.credit_limit))}"></label>
      <label class="sx-switch"><input type="checkbox" name="net_worth"${a.net_worth ? ' checked' : ''}> Count in net worth</label>
      ${isNew ? '' : `<label class="sx-switch"><input type="checkbox" name="archived"${a.archived ? ' checked' : ''}> Archived (closed account, hidden from lists)</label>`}
      <label class="field">Notes<textarea name="notes" rows="2">${esc(a.notes || '')}</textarea></label></div>`,
    actions: `${isNew ? '' : '<button type="button" class="btn danger" data-del>Delete</button><span class="grow"></span>'}<button type="button" class="btn" data-close2>Cancel</button><button type="submit" class="btn primary" data-save>Save</button>`,
  });
  const f = dlg.body;
  const kindSel = f.querySelector('[name=kind]');
  const showCredit = () => { f.querySelector('.credit').hidden = kindSel.value !== 'credit'; };
  kindSel.onchange = showCredit; showCredit();
  dlg.el.querySelector('[data-close2]').onclick = () => dlg.close();
  dlg.el.querySelector('[data-save]').onclick = async () => {
    const v = (n) => f.querySelector(`[name=${n}]`).value.trim();
    const ob = toCents(v('opening_balance') || '0');
    if (ob == null) return toast('Check the balance', { bad: true });
    const body = { name: v('name'), kind: v('kind'), currency: v('currency').toUpperCase(), opening_balance: ob, opening_date: v('opening_date') || null,
      institution: v('institution') || null, number: v('number') || null, notes: f.querySelector('[name=notes]').value,
      credit_limit: v('credit_limit') ? toCents(v('credit_limit')) : null, net_worth: f.querySelector('[name=net_worth]').checked };
    if (!isNew) body.archived = f.querySelector('[name=archived]').checked;
    if (!body.name) return toast('Give the account a name', { bad: true });
    const res = await attempt(() => (isNew ? api('POST', '/accounts', body) : api('PATCH', `/accounts/${a.id}`, body)), isNew ? 'Account added' : 'Saved');
    if (res) { dlg.close(); await reload(); if (isNew && S.route.name !== 'dashboard') go(`#/account/${res.id}`); }
  };
  const del = dlg.el.querySelector('[data-del]');
  if (del) del.onclick = async () => {
    if (!(await confirmBox(`Delete ${a.name} and all of its transactions? Archiving keeps them instead.`))) return;
    let r2;
    do { r2 = await attempt(() => api('DELETE', `/accounts/${a.id}?with_transactions=1`)); } while (r2 && r2.more);
    if (r2) { dlg.close(); toast('Account deleted'); await reload({ render: false }); go('#/accounts'); }
  };
  f.querySelector('[name=name]').focus();
}

function reconcile(a) {
  const dlg = dialog({
    title: `Reconcile ${a.name}`,
    body: `<div class="sx-form"><p class="muted">Enter the closing balance from a statement. Stash marks everything up to that day as reconciled, and adds an adjustment if the balances differ.</p>
      <div class="row2"><label class="field">Statement date<input type="date" name="date" value="${esc(today())}"></label>
      <label class="field">Statement balance<input name="balance" inputmode="decimal" placeholder="${esc(centsText(a.balance))}"></label></div>
      <p data-out class="muted"></p></div>`,
    actions: '<button type="button" class="btn" data-check>Check</button><button type="button" class="btn primary" data-go>Reconcile</button>',
  });
  const read = () => ({ date: dlg.body.querySelector('[name=date]').value, balance: toCents(dlg.body.querySelector('[name=balance]').value) });
  dlg.el.querySelector('[data-check]').onclick = async () => {
    const b = read();
    if (b.balance == null) return toast('Enter the statement balance', { bad: true });
    const r = await attempt(() => api('POST', `/accounts/${a.id}/reconcile`, { ...b, adjust: false }));
    if (r) dlg.body.querySelector('[data-out]').textContent = r.difference === 0 ? 'It matches. Everything up to that day is now marked reconciled.' : `Stash shows ${money(r.balance_at_date, a.currency)} on that day: ${money(Math.abs(r.difference), a.currency)} ${r.difference > 0 ? 'less' : 'more'} than the statement. Look for a missing or doubled transaction, or press Reconcile to add an adjustment.`;
  };
  dlg.el.querySelector('[data-go]').onclick = async () => {
    const b = read();
    if (b.balance == null) return toast('Enter the statement balance', { bad: true });
    const r = await attempt(() => api('POST', `/accounts/${a.id}/reconcile`, b));
    if (r) { dlg.close(); toast(r.adjustment ? `Reconciled, with an adjustment of ${money(Math.abs(r.difference), a.currency)}` : 'Reconciled'); await reload(); }
  };
}

export { route };
