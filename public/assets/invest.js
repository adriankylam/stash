// Investments: portfolios, holdings, performance, allocation, income and tax, trades,
// securities. The page loads every trade and the price history it needs, and does the
// maths here (perf.js); the Worker only stores and fetches.
import { $, $$, h, esc, money, moneyShort, dateText, monthText, toast, dialog, confirmBox, wireTips, barChart, ICONS } from './ui.js';
import { S, api, attempt, base, today, go, acctOptions, reload } from './app.js';
import { addDays } from './dates.js';
import {
  TRADE_TYPES, TRADE_LABEL, holdings, performance, monthlyReturns, periodRange, PERIODS, fyOf, realisedSales, rebalance, seriesIndex, cashEffect, sortTrades, marketOpen,
} from './perf.js';

const I = { data: null, prices: new Map(), priceFrom: new Map(), refreshed: 0 };
const KIND_LABEL = { share: 'Share', etf: 'ETF', fund: 'Managed fund', crypto: 'Crypto', bond: 'Bond', index: 'Index', fx: 'Exchange rate', other: 'Other' };
const FEED_LABEL = { yahoo: 'Yahoo Finance', eodhd: 'EODHD', alphavantage: 'Alpha Vantage', coingecko: 'CoinGecko', frankfurter: 'Frankfurter (exchange rates)', manual: 'None (type or import prices)' };
const pct = (v, d = 1) => (v == null || !Number.isFinite(v) ? '–' : `${v > 0 ? '+' : ''}${(v * 100).toFixed(d)}%`);
const signCls = (v) => (v > 0 ? 'pos' : v < 0 ? 'neg' : '');
const shareText = (n) => (n == null ? '' : (+n.toFixed(6)).toLocaleString('en-AU', { maximumFractionDigits: 6 }));
const priceText = (p, ccy) => (p == null ? '–' : `${new Intl.NumberFormat('en-AU', { style: 'currency', currency: ccy || 'AUD', minimumFractionDigits: 2, maximumFractionDigits: p < 1 ? 6 : 3 }).format(p)}`);

// ---------- Data ----------
async function load({ force = false } = {}) {
  if (!I.data || force) {
    I.data = await api('GET', '/invest');
    I.sec = new Map(I.data.securities.map((s) => [s.id, s]));
    I.port = new Map(I.data.portfolios.map((p) => [p.id, p]));
  }
  return I.data;
}
const secName = (id) => { const s = I.sec.get(id); return s ? s.name : '?'; };
const secLabel = (s) => (s ? s.ticker || s.name : '?');

// Prices for the given securities from a date (kept between pages).
async function loadPrices(ids, from) {
  const need = ids.filter((id) => !I.prices.has(id) || (I.priceFrom.get(id) || '9999') > from);
  for (let i = 0; i < need.length; i += 40) {
    const chunk = need.slice(i, i + 40);
    const got = await api('GET', `/invest/prices?ids=${chunk.join(',')}&from=${from}`);
    for (const id of chunk) { I.prices.set(id, got[id] || { dates: [], closes: [] }); I.priceFrom.set(id, from); }
  }
}

// Fetches new prices for stale securities (a few calls at most), then reloads.
async function refreshPrices({ force = false, quiet = false, ids = null } = {}) {
  let changed = 0, errors = [];
  for (let round = 0; round < 6; round++) {
    const r = await api('POST', '/invest/refresh', { force, ids });
    changed += r.updated; errors = errors.concat(r.errors);
    if (!r.left) break;
  }
  I.refreshed = Date.now();
  if (changed) { I.prices.clear(); I.priceFrom.clear(); await load({ force: true }); }
  if (!quiet) {
    if (errors.length) toast(`Prices: ${errors.length} couldn't update (${errors[0].name}: ${errors[0].error})`, { bad: true, ms: 8000 });
    else toast(changed ? `Prices updated for ${changed} securit${changed === 1 ? 'y' : 'ies'}` : 'Prices are up to date');
  }
  return changed;
}

const firstTradeDate = (trades) => (trades.length ? sortTrades(trades)[0].date : today());
const fxSec = (ccy) => I.data.securities.find((s) => s.kind === 'fx' && s.ticker === ccy);
// Base currency per 1 unit, today.
const fxNow = (ccy) => {
  if (!ccy || ccy === base()) return 1;
  const s = fxSec(ccy);
  if (s && s.price) return s.price;
  const r = S.data.fx.rates[ccy];
  return r > 0 ? 1 / r : 1;
};

function perfCtx(only) {
  return {
    trades: I.data.trades, securities: I.sec, prices: I.prices, base: base(),
    fx: (ccy) => { const s = fxSec(ccy); return s ? I.prices.get(s.id) : null; },
    fxLatest: fxNow,
    portfolios: I.port, only,
  };
}

async function pricesForAll(from) {
  const ids = new Set(I.data.trades.map((t) => t.security_id).filter(Boolean));
  for (const s of I.data.securities) if (s.kind === 'fx') ids.add(s.id);
  if (I.data.benchmark) ids.add(I.data.benchmark);
  await loadPrices([...ids], from);
}

// Current positions with market values (base cents), per portfolio and security.
function positions(only = null) {
  const hs = holdings(I.data.trades).filter((p) => !only || only.has(p.portfolio_id));
  return hs.map((p) => {
    const s = I.sec.get(p.security_id) || {};
    const port = I.port.get(p.portfolio_id) || {};
    const fxP = fxNow(port.currency); // portfolio currency -> base
    const value = s.price != null ? Math.round(p.shares * s.price * 100 * fxNow(s.currency)) : Math.round(p.cost * fxP);
    const dayMove = s.price != null && s.prev_price ? Math.round(p.shares * (s.price - s.prev_price) * 100 * fxNow(s.currency)) : 0;
    const cost = Math.round(p.cost * fxP);
    return { ...p, sec: s, value, cost_base: cost, unrealised: value - cost, day: dayMove, realised_base: Math.round(p.realised * fxP), dividends_base: Math.round(p.dividends * fxP) };
  });
}

// ---------- Shared page parts ----------
const TABS = [['', 'Overview'], ['performance', 'Performance'], ['allocation', 'Allocation'], ['income', 'Income and tax'], ['trades', 'Trades'], ['securities', 'Securities'], ['import', 'Import']];
function tabs(active, q) {
  const p = q && q.get('p') ? `?p=${encodeURIComponent(q.get('p'))}` : '';
  return `<nav class="sx-tabs" aria-label="Investments">${TABS.map(([k, label]) => `<a href="#/invest${k ? '/' + k : ''}${k === 'securities' || k === 'import' ? '' : p}"${k === active ? ' aria-current="page"' : ''}>${label}</a>`).join('')}</nav>`;
}
function portfolioPicker(q) {
  const cur = q.get('p') || '';
  if (I.data.portfolios.length < 2) return '';
  return `<select data-port aria-label="Portfolio"><option value="">All portfolios</option>${I.data.portfolios.filter((p) => !p.archived || p.id === cur).map((p) => `<option value="${p.id}"${p.id === cur ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select>`;
}
function periodPicker(cur) {
  return `<select data-period aria-label="Period">${PERIODS.map(([k, l]) => `<option value="${k}"${k === cur ? ' selected' : ''}>${l}</option>`).join('')}</select>`;
}
function wirePickers(el, r) {
  const set = (k, v) => {
    const q = new URLSearchParams(r.q);
    if (v) q.set(k, v); else q.delete(k);
    go(`#/invest${r.args[0] ? '/' + r.args.join('/') : ''}${q.toString() ? '?' + q : ''}`);
  };
  const pp = el.querySelector('[data-port]'); if (pp) pp.onchange = () => set('p', pp.value);
  const pe = el.querySelector('[data-period]'); if (pe) pe.onchange = () => set('period', pe.value);
}
const onlySet = (q) => (q.get('p') ? new Set([q.get('p')]) : null);

function empty() {
  const el = h(`<div class="sx-page"><header class="sx-head"><h1>Investments</h1></header>
    <section class="sx-card"><h2>Track shares, ETFs, funds and crypto</h2>
    <p>Start with a portfolio for each brokerage account (CommSec, SelfWealth, Stake, Pearler…). Link it to the bank account trades are paid from, and Stash records the money side of each buy, sell and dividend there.</p>
    <p class="muted small">Prices come from Yahoo Finance (ASX tickers end in .AX, like BHP.AX), with no key needed.</p>
    <div class="sx-row-actions"><button class="btn primary" type="button" data-new>${ICONS.plus}<span>New portfolio</span></button><a class="btn" href="#/invest/import">Import trades</a></div></section></div>`);
  el.querySelector('[data-new]').onclick = () => editPortfolio(null);
  return el;
}

// ---------- Charts ----------
// Lines over time sharing one axis. series: [{ name, cls, values }], labels: dates.
function linesChart({ dates, series, height = 220, width = 900, fmt, axis }) {
  const W = window.innerWidth < 700 ? 420 : width, H = height, padL = 56, padB = 22, padT = 10;
  if (!dates.length) return h('<p class="muted">Nothing to show yet.</p>');
  const all = series.flatMap((s) => s.values).filter((v) => v != null && Number.isFinite(v));
  let max = Math.max(...all), min = Math.min(...all);
  if (max === min) { max += 1; min -= 1; }
  const span = max - min;
  max += span * 0.06; min -= span * 0.06;
  const n = dates.length;
  const x = (i) => padL + (n === 1 ? (W - padL) / 2 : (i * (W - padL - 8)) / (n - 1));
  const y = (v) => padT + (H - padT - padB) * (1 - (v - min) / (max - min));
  const path = (vals) => {
    let d = '', pen = false;
    vals.forEach((v, i) => { if (v == null || !Number.isFinite(v)) { pen = false; return; } d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`; pen = true; });
    return d;
  };
  const ticks = [min + (max - min) * 0.05, (min + max) / 2, max - (max - min) * 0.05];
  const zero = min < 0 && max > 0 ? `<line class="grid zero" x1="${padL}" x2="${W}" y1="${y(0)}" y2="${y(0)}"/>` : '';
  const grid = ticks.map((v) => `<line class="grid" x1="${padL}" x2="${W}" y1="${y(v)}" y2="${y(v)}"/><text class="axis" x="${padL - 6}" y="${y(v) + 4}" text-anchor="end">${esc(axis(v))}</text>`).join('');
  const labelEvery = Math.ceil(n / 8);
  const xl = dates.map((d, i) => (i % labelEvery ? '' : `<text class="axis" x="${x(i)}" y="${H - 6}" text-anchor="middle">${esc(n > 400 ? d.slice(0, 7) : dateText(d, { year: n > 200 }))}</text>`)).join('');
  // One hover strip per step (at most ~300 so the DOM stays small).
  const step = Math.max(1, Math.ceil(n / 300));
  const sw = ((W - padL - 8) / Math.max(1, n - 1)) * step;
  let hits = '';
  for (let i = 0; i < n; i += step) {
    const t = `<b>${esc(dateText(dates[i], { year: true }))}</b>${series.map((s) => `<div><i class="sw ${s.cls}"></i>${esc(s.name)}: ${esc(s.values[i] == null ? '–' : fmt(s.values[i], s))}</div>`).join('')}`;
    hits += `<rect class="hit" x="${x(i) - sw / 2}" y="${padT}" width="${sw}" height="${H - padT - padB}" data-i="${i}" data-tip="${esc(t)}"/>`;
  }
  const legend = series.length > 1 ? `<div class="sx-legend">${series.map((s) => `<span><i class="sw ${s.cls}"></i>${esc(s.name)}</span>`).join('')}</div>` : '';
  const el = h(`<figure class="sx-chart">${legend}<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(series.map((s) => s.name).join(', '))} over time">${grid}${zero}
    ${series.map((s, k) => `<path class="${k ? 'line l2' : 'line'}" d="${path(s.values)}"/>`).join('')}
    <line class="cross" x1="0" x2="0" y1="${padT}" y2="${H - padB}" hidden/>${series.map((s, k) => `<circle class="dot${k ? ' d2' : ''}" r="4" hidden/>`).join('')}${xl}${hits}</svg></figure>`);
  const cross = el.querySelector('.cross'), dots = $$('circle.dot', el);
  for (const r of $$('.hit', el)) {
    r.addEventListener('pointerenter', () => {
      const i = Number(r.dataset.i);
      cross.hidden = false; cross.setAttribute('x1', x(i)); cross.setAttribute('x2', x(i));
      series.forEach((s, k) => { const v = s.values[i]; dots[k].hidden = v == null; if (v != null) { dots[k].setAttribute('cx', x(i)); dots[k].setAttribute('cy', y(v)); } });
    });
    r.addEventListener('pointerleave', () => { cross.hidden = true; dots.forEach((d) => { d.hidden = true; }); });
  }
  wireTips(el);
  return el;
}

// Shares of a whole as one bar, split in segments with a 2px gap; a table carries the numbers.
function shareBar(rows) {
  const total = rows.reduce((a, r) => a + Math.max(0, r.value), 0) || 1;
  return `<div class="sx-sharebar" role="img" aria-label="Allocation">${rows.filter((r) => r.value > 0).map((r, i) => `<span style="flex:${(r.value / total).toFixed(5)}" class="c${i % 8}" data-tip="${esc(`<b>${esc(r.name)}</b><div>${esc(money(r.value, base(), { whole: true }))} · ${(r.value / total * 100).toFixed(1)}%</div>`)}"></span>`).join('')}</div>`;
}

// ---------- Overview ----------
async function overview(r) {
  await load();
  if (!I.data.portfolios.length) return empty();
  const only = onlySet(r.q);
  const period = r.q.get('period') || '1y';
  const first = firstTradeDate(I.data.trades);
  const [from, to] = periodRange(period, today(), first);
  const start = from < first ? first : from;
  await pricesForAll(addDays(first, -7) < start ? addDays(first, -7) : addDays(start, -7));
  const perf = performance(perfCtx(only), start, to);
  const pos = positions(only).filter((p) => p.shares > 0);
  const total = pos.reduce((a, p) => a + p.value, 0);
  const cost = pos.reduce((a, p) => a + p.cost_base, 0);
  const day = pos.reduce((a, p) => a + p.day, 0);
  const sm = perf.summary;
  const rows = perf.rows;
  const stale = I.data.securities.filter((s) => s.feed_error && pos.some((p) => p.security_id === s.id));

  const el = h(`<div class="sx-page wide">
    <header class="sx-head"><h1>Investments</h1><div class="sx-head-actions">${portfolioPicker(r.q)}
      <button class="btn" type="button" data-refresh title="Prices also update every 15 minutes while a market is open and this page is in view">${ICONS.sync}<span>Update prices</span></button>
      <button class="btn" type="button" data-newp>New portfolio</button>
      <button class="btn primary" type="button" data-trade>${ICONS.plus}<span>Add trade</span></button></div></header>
    ${tabs('', r.q)}
    ${stale.length ? `<p class="sx-note warn">${esc(stale.length)} price${stale.length === 1 ? '' : 's'} couldn't update: ${stale.map((s) => `<a href="#/invest/security/${s.id}">${esc(secLabel(s))}</a>`).join(', ')}.</p>` : ''}
    <section class="sx-tiles">
      <div class="sx-tile"><span class="sx-tile-label">Market value</span><strong>${esc(money(total, base(), { whole: true }))}</strong><span class="small ${signCls(day)}">${day ? `${esc(money(day, base(), { sign: true, whole: true }))} today` : '<span class="muted">No change today</span>'}</span></div>
      <div class="sx-tile"><span class="sx-tile-label">Gain on holdings</span><strong class="${signCls(total - cost)}">${esc(money(total - cost, base(), { sign: true, whole: true }))}</strong><span class="muted small">${pct(cost ? (total - cost) / cost : null)} on ${esc(money(cost, base(), { whole: true }))} cost</span></div>
      <div class="sx-tile"><span class="sx-tile-label">Return, ${esc(PERIODS.find((p) => p[0] === period)[1])} (time-weighted)</span><strong class="${signCls(sm.ttwror)}">${pct(sm.ttwror)}</strong><span class="muted small">${sm.days >= 365 ? `${pct(sm.ttwror_pa)} a year · ` : ''}money-weighted ${pct(sm.irr)} a year</span></div>
      <div class="sx-tile"><span class="sx-tile-label">Gain in period</span><strong class="${signCls(sm.gain)}">${esc(money(sm.gain, base(), { sign: true, whole: true }))}</strong><span class="muted small">incl. dividends ${esc(money(dividendsIn(only, start, to), base(), { whole: true }))}</span></div>
    </section>
    <section class="sx-card"><h2>Value and money put in <span>${periodPicker(period)}</span></h2><div data-chart></div></section>
    <section class="sx-card"><h2>Holdings</h2><div class="sx-table-wrap"><table class="sx-table" data-hold></table></div></section>
  </div>`);
  const thin = rows.filter((x, i) => rows.length < 800 || i % Math.ceil(rows.length / 800) === 0 || i === rows.length - 1);
  el.querySelector('[data-chart]').append(linesChart({
    dates: thin.map((x) => x.date),
    series: [{ name: 'Market value', cls: 's1', values: thin.map((x) => x.value) }, { name: 'Money put in', cls: 's2', values: thin.map((x) => x.invested) }],
    fmt: (v) => money(v, base(), { whole: true }), axis: (v) => moneyShort(Math.round(v)),
  }));
  el.querySelector('[data-hold]').append(...holdingsTable(pos, total));
  el.querySelector('[data-refresh]').onclick = async (e) => { e.currentTarget.disabled = true; await attempt(() => refreshPrices({ force: true })); go(location.hash); };
  el.querySelector('[data-trade]').onclick = () => editTrade(null, { portfolio_id: r.q.get('p') || undefined });
  el.querySelector('[data-newp]').onclick = () => editPortfolio(null);
  wirePickers(el, r);
  wireTips(el);
  saveSnapshot();
  return el;
}

function dividendsIn(only, from, to) {
  return I.data.trades.filter((t) => t.type === 'dividend' && t.date >= from && t.date <= to && (!only || only.has(t.portfolio_id)))
    .reduce((a, t) => a + Math.round((t.amount - t.taxes) * fxNow(I.port.get(t.portfolio_id)?.currency)), 0);
}

function holdingsTable(pos, total) {
  const bySec = new Map();
  for (const p of pos) {
    const k = p.security_id;
    const g = bySec.get(k) || { ...p, ports: [] };
    if (bySec.has(k)) { g.shares += p.shares; g.value += p.value; g.cost_base += p.cost_base; g.unrealised += p.unrealised; g.day += p.day; g.dividends_base += p.dividends_base; }
    g.ports.push(I.port.get(p.portfolio_id)?.name);
    bySec.set(k, g);
  }
  const list = [...bySec.values()].sort((a, b) => b.value - a.value);
  const head = h(`<thead><tr><th>Security</th><th class="num">Shares</th><th class="num">Price</th><th class="num">Today</th><th class="num">Value</th><th class="num">Cost</th><th class="num">Gain</th><th class="num">Share</th></tr></thead>`);
  const body = h(`<tbody>${list.map((p) => {
    const s = p.sec;
    const move = s.prev_price ? (s.price - s.prev_price) / s.prev_price : null;
    return `<tr><th scope="row"><a href="#/invest/security/${s.id}">${esc(s.name)}</a><div class="muted small">${esc([s.ticker, I.data.portfolios.length > 1 ? p.ports.join(', ') : ''].filter(Boolean).join(' · '))}${s.feed_error ? ' · <span class="warn">price out of date</span>' : ''}</div></th>
      <td class="num">${esc(shareText(p.shares))}</td><td class="num">${esc(priceText(s.price, s.currency))}<div class="muted small">${s.price_date ? esc(dateText(s.price_date, { today: today() })) : 'no price yet'}</div></td>
      <td class="num ${signCls(move)}">${pct(move, 2)}</td><td class="num">${esc(money(p.value, base(), { whole: true }))}</td><td class="num">${esc(money(p.cost_base, base(), { whole: true }))}</td>
      <td class="num ${signCls(p.unrealised)}">${esc(money(p.unrealised, base(), { sign: true, whole: true }))}<div class="small">${pct(p.cost_base ? p.unrealised / p.cost_base : null)}</div></td>
      <td class="num">${total ? ((p.value / total) * 100).toFixed(1) : '0'}%</td></tr>`;
  }).join('')}</tbody>`);
  const tot = list.reduce((a, p) => ({ v: a.v + p.value, c: a.c + p.cost_base, d: a.d + p.day }), { v: 0, c: 0, d: 0 });
  const foot = h(`<tfoot><tr><th>Total</th><td></td><td></td><td class="num ${signCls(tot.d)}">${esc(money(tot.d, base(), { sign: true, whole: true }))}</td><td class="num">${esc(money(tot.v, base(), { whole: true }))}</td><td class="num">${esc(money(tot.c, base(), { whole: true }))}</td><td class="num ${signCls(tot.v - tot.c)}">${esc(money(tot.v - tot.c, base(), { sign: true, whole: true }))}</td><td class="num">100%</td></tr></tfoot>`);
  if (!list.length) return [h('<tbody><tr><td class="muted">Nothing held yet. Add a trade, or import your broker’s history.</td></tr></tbody>')];
  return [head, body, foot];
}

// Saves each portfolio's market value (now and at month ends) for net worth on the overview.
let snapT = 0;
async function saveSnapshot() {
  if (Date.now() - snapT < 60e3 || !I.data.portfolios.length) return;
  snapT = Date.now();
  try {
    const first = firstTradeDate(I.data.trades);
    const from = addDays(today(), -760) > first ? addDays(today(), -760) : first;
    await pricesForAll(addDays(first, -7));
    const values = {};
    for (const p of I.data.portfolios) {
      const perf = performance(perfCtx(new Set([p.id])), from, today());
      const months = {};
      for (const row of perf.rows) months[row.date.slice(0, 7)] = row.value;
      const now = positions(new Set([p.id])).reduce((a, x) => a + x.value, 0);
      values[p.account_id] = { now, months };
    }
    await api('PUT', '/invest/settings', { values });
    S.data.invest_values = { at: Date.now(), values };
  } catch (err) { console.warn('Investments snapshot', err.message); }
}

// Called once after the app starts: refresh prices now and then, and keep net worth current.
export async function background() {
  if (!S.data.portfolios || !S.data.portfolios.length) return;
  const iv = S.data.invest_values;
  if (iv && Date.now() - iv.at < 3 * 3600e3) return;
  try {
    await load();
    await refreshPrices({ quiet: true });
    snapT = 0;
    await saveSnapshot();
    if (location.hash === '' || location.hash === '#/' || location.hash.startsWith('#/accounts')) reload();
  } catch (err) { console.warn('Investments update', err.message); }
}

// ---------- Performance ----------
async function performancePage(r) {
  await load();
  if (!I.data.portfolios.length) return empty();
  const only = onlySet(r.q);
  const period = r.q.get('period') || '1y';
  const first = firstTradeDate(I.data.trades);
  const [from0, to] = periodRange(period, today(), first);
  const from = from0 < first ? first : from0;
  await pricesForAll(addDays(first, -7));
  const perf = performance(perfCtx(only), from, to);
  const sm = perf.summary;
  const bench = I.data.benchmark && I.sec.get(I.data.benchmark);
  const bi = bench ? seriesIndex(I.prices.get(bench.id), from, to) : null;
  const monthly = monthlyReturns(perf.rows);
  const years = [...new Set(monthly.map((m) => m.month.slice(0, 4)))];
  const byMonth = new Map(monthly.map((m) => [m.month, m.r]));
  const yearR = (y) => monthly.filter((m) => m.month.startsWith(y)).reduce((a, m) => a * (1 + m.r), 1) - 1;
  const benchOpts = I.data.securities.filter((s) => s.kind !== 'fx');

  const el = h(`<div class="sx-page wide">
    <header class="sx-head"><h1>Performance</h1><div class="sx-head-actions">${portfolioPicker(r.q)}${periodPicker(period)}</div></header>
    ${tabs('performance', r.q)}
    <section class="sx-tiles">
      <div class="sx-tile"><span class="sx-tile-label">Time-weighted return</span><strong class="${signCls(sm.ttwror)}">${pct(sm.ttwror, 2)}</strong><span class="muted small">${sm.days >= 365 ? `${pct(sm.ttwror_pa, 2)} a year` : `over ${sm.days} days`}. Ignores when money went in or out: it measures the investments.</span></div>
      <div class="sx-tile"><span class="sx-tile-label">Money-weighted return (IRR)</span><strong class="${signCls(sm.irr)}">${pct(sm.irr, 2)}</strong><span class="muted small">A year. Counts when money went in: it measures your result.</span></div>
      <div class="sx-tile"><span class="sx-tile-label">Biggest fall</span><strong class="${signCls(sm.max_drawdown)}">${pct(sm.max_drawdown, 1)}</strong><span class="muted small">From a high to the lowest point after it</span></div>
      <div class="sx-tile"><span class="sx-tile-label">Gain</span><strong class="${signCls(sm.gain)}">${esc(money(sm.gain, base(), { sign: true, whole: true }))}</strong><span class="muted small">${esc(money(sm.start_value, base(), { whole: true }))} → ${esc(money(sm.end_value, base(), { whole: true }))}, ${esc(money(sm.inflow, base(), { whole: true }))} in, ${esc(money(sm.outflow, base(), { whole: true }))} out</span></div>
    </section>
    <section class="sx-card"><h2>Cumulative return <label class="small muted">Compare with <select data-bench><option value="">Nothing</option>${benchOpts.map((s) => `<option value="${s.id}"${bench && bench.id === s.id ? ' selected' : ''}>${esc(secLabel(s))} · ${esc(s.name)}</option>`).join('')}</select></label></h2><div data-cum></div>
      <p class="muted small">Add an index such as ^AXJO (ASX 200) or ^GSPC (S&amp;P 500) under Securities to compare with it. Index lines are price only, without dividends.</p></section>
    <section class="sx-card"><h2>Falls from the high (drawdown)</h2><div data-dd></div></section>
    <section class="sx-card"><h2>Monthly returns</h2><div class="sx-table-wrap"><table class="sx-table sx-heat small"><thead><tr><th>Year</th>${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].map((m) => `<th class="num">${m}</th>`).join('')}<th class="num">Year</th></tr></thead>
      <tbody>${years.map((y) => `<tr><th scope="row">${y}</th>${Array.from({ length: 12 }, (_, i) => { const v = byMonth.get(`${y}-${String(i + 1).padStart(2, '0')}`); return `<td class="num ${v == null ? '' : v < 0 ? 'down' : 'up'}" style="--a:${v == null ? 0 : Math.min(1, Math.abs(v) / 0.08).toFixed(2)}">${v == null ? '' : pct(v)}</td>`; }).join('')}<td class="num"><b>${pct(yearR(y))}</b></td></tr>`).join('')}</tbody></table></div></section>
  </div>`);
  const step = Math.max(1, Math.ceil(perf.rows.length / 800));
  const thin = perf.rows.filter((x, i) => i % step === 0 || i === perf.rows.length - 1);
  const biBy = bi ? new Map(bi.map((b) => [b.date, b.index])) : null;
  const series = [{ name: 'Portfolio', cls: 's1', values: thin.map((x) => x.index - 1) }];
  if (biBy) series.push({ name: secLabel(bench), cls: 's2', values: thin.map((x) => (biBy.get(x.date) ?? 1) - 1) });
  el.querySelector('[data-cum]').append(linesChart({ dates: thin.map((x) => x.date), series, fmt: (v) => pct(v, 2), axis: (v) => pct(v, 0) }));
  el.querySelector('[data-dd]').append(linesChart({ dates: thin.map((x) => x.date), series: [{ name: 'Drawdown', cls: 's1', values: thin.map((x) => x.drawdown) }], height: 140, fmt: (v) => pct(v, 1), axis: (v) => pct(v, 0) }));
  el.querySelector('[data-bench]').onchange = async (e) => {
    await attempt(() => api('PUT', '/invest/settings', { benchmark: e.target.value || null }));
    I.data.benchmark = e.target.value || null;
    if (e.target.value) await attempt(() => refreshPrices({ quiet: true, ids: [e.target.value] }));
    go(location.hash);
  };
  wirePickers(el, r);
  wireTips(el);
  return el;
}

// ---------- Allocation ----------
async function allocation(r) {
  await load();
  const only = onlySet(r.q);
  const pos = positions(only).filter((p) => p.shares > 0);
  const total = pos.reduce((a, p) => a + p.value, 0);
  const tx = I.data.taxonomies;
  const cur = tx.find((t) => t.id === r.q.get('t')) || tx[0];
  // Cash accounts can be classified too (as "cash" in an asset-class view).
  const cashAccts = S.data.accounts.filter((a) => !a.archived && a.net_worth && ['bank', 'savings', 'cash'].includes(a.kind));
  const el = h(`<div class="sx-page wide">
    <header class="sx-head"><h1>Allocation</h1><div class="sx-head-actions">${portfolioPicker(r.q)}<button class="btn" type="button" data-newt>New classification</button></div></header>
    ${tabs('allocation', r.q)}
    <div data-body></div></div>`);
  const bodyEl = el.querySelector('[data-body]');
  // By security, always.
  const bySec = [...pos.reduce((m, p) => m.set(p.security_id, (m.get(p.security_id) || 0) + p.value), new Map())].map(([id, v]) => ({ name: secLabel(I.sec.get(id)), value: v })).sort((a, b) => b.value - a.value);
  const byKind = [...pos.reduce((m, p) => m.set(p.sec.kind, (m.get(p.sec.kind) || 0) + p.value), new Map())].map(([k, v]) => ({ name: KIND_LABEL[k] || k, value: v })).sort((a, b) => b.value - a.value);
  const byCcy = [...pos.reduce((m, p) => m.set(p.sec.currency, (m.get(p.sec.currency) || 0) + p.value), new Map())].map(([k, v]) => ({ name: k, value: v })).sort((a, b) => b.value - a.value);
  const simple = (title, rows) => `<section class="sx-card"><h2>${esc(title)}</h2>${shareBar(rows)}<ul class="sx-rows">${rows.map((x, i) => `<li><span><i class="sw c${i % 8}"></i>${esc(x.name)}</span><span class="num">${esc(money(x.value, base(), { whole: true }))} <span class="muted">${total ? ((x.value / total) * 100).toFixed(1) : 0}%</span></span></li>`).join('')}</ul></section>`;

  if (cur) {
    const classes = I.data.classes.filter((c) => c.taxonomy_id === cur.id);
    const assigns = I.data.assign.filter((a) => a.taxonomy_id === cur.id);
    const values = new Map();
    let assigned = 0;
    const itemValue = new Map(pos.reduce((m, p) => m.set(p.security_id, (m.get(p.security_id) || 0) + p.value), new Map()));
    for (const a of cashAccts) itemValue.set(a.id, Math.round(a.balance * fxNow(a.currency)));
    for (const a of assigns) {
      const v = Math.round((itemValue.get(a.item_id) || 0) * a.weight);
      values.set(a.class_id, (values.get(a.class_id) || 0) + v); assigned += v;
    }
    const cashIncluded = assigns.some((a) => cashAccts.some((c) => c.id === a.item_id));
    const whole = total + (cashIncluded ? cashAccts.filter((a) => assigns.some((x) => x.item_id === a.id)).reduce((s, a) => s + (itemValue.get(a.id) || 0), 0) : 0);
    const reb = rebalance(classes, values, whole);
    const unassigned = pos.filter((p) => !assigns.some((a) => a.item_id === p.security_id));
    const tops = reb.rows.filter((x) => x.depth === 0);
    bodyEl.append(h(`<section class="sx-card"><h2><span>${tx.length > 1 ? `<select data-tax aria-label="Classification">${tx.map((t) => `<option value="${t.id}"${t.id === cur.id ? ' selected' : ''}>${esc(t.name)}</option>`).join('')}</select>` : esc(cur.name)}</span><span class="sx-head-actions"><button class="btn small" type="button" data-edit>${ICONS.edit}<span>Edit classes and targets</span></button></span></h2>
      ${shareBar(tops.map((x) => ({ name: x.name, value: x.value })))}
      <div class="sx-table-wrap"><table class="sx-table"><thead><tr><th>Class</th><th class="num">Value</th><th class="num">Now</th><th class="num">Target</th><th class="num">Off by</th><th class="num">To rebalance</th></tr></thead>
      <tbody>${reb.rows.map((x) => { const top = reb.rows.filter((y) => y.depth === 0).indexOf(x); return `<tr><th scope="row" style="padding-left:${8 + x.depth * 18}px">${top >= 0 ? `<i class="sw c${top % 8}"></i>` : ''}${esc(x.name)}</th><td class="num">${esc(money(x.value, base(), { whole: true }))}</td><td class="num">${(x.actual * 100).toFixed(1)}%</td>
        <td class="num">${x.target == null ? '<span class="muted">–</span>' : (x.target * 100).toFixed(1) + '%'}</td><td class="num ${x.target == null ? '' : Math.abs(x.actual - x.target) > 0.05 ? 'warn' : ''}">${x.target == null ? '' : pct(x.actual - x.target)}</td>
        <td class="num ${signCls(x.delta)}">${x.delta == null || !x.leaf ? '' : `${x.delta > 0 ? 'Buy ' : x.delta < 0 ? 'Sell ' : ''}${esc(money(Math.abs(x.delta), base(), { whole: true }))}`}</td></tr>`; }).join('')}</tbody></table></div>
      ${unassigned.length ? `<p class="warn small">Not classified yet: ${unassigned.map((p) => esc(secLabel(p.sec))).join(', ')}. Edit to put them in a class.</p>` : ''}
      <details class="sx-more-fields"><summary>Rebalance with new money</summary><div class="sx-row-actions"><label class="field">Adding<input data-extra inputmode="decimal" placeholder="0.00"></label><button class="btn small" type="button" data-calc>Work it out</button></div><div data-plan class="small"></div></details>
    </section>`));
    bodyEl.querySelector('[data-edit]').onclick = () => editTaxonomy(cur, pos, cashAccts);
    const ts = bodyEl.querySelector('[data-tax]');
    if (ts) ts.onchange = () => { const q = new URLSearchParams(r.q); q.set('t', ts.value); go(`#/invest/allocation?${q}`); };
    bodyEl.querySelector('[data-calc]').onclick = () => {
      const add = Math.round(Number(String(bodyEl.querySelector('[data-extra]').value).replace(/[$,\s]/g, '')) * 100) || 0;
      const plan = rebalance(classes, values, whole + add).rows.filter((x) => x.leaf && x.delta != null);
      // With new money only, buy where under target, in proportion to the gap.
      const under = plan.filter((x) => x.delta > 0);
      const gap = under.reduce((a, x) => a + x.delta, 0) || 1;
      bodyEl.querySelector('[data-plan]').innerHTML = under.length
        ? `<ul class="sx-rows">${under.map((x) => `<li><span>${esc(x.name)}</span><span class="num">Buy ${esc(money(Math.round(Math.min(x.delta, (add * x.delta) / gap)), base(), { whole: true }))}</span></li>`).join('')}</ul>`
        : '<p class="muted">Everything is at or above its target.</p>';
    };
  } else {
    bodyEl.append(h(`<section class="sx-card"><h2>Classify your investments</h2><p>Group securities (and cash accounts) into classes such as asset class, region or sector, set target shares, and Stash shows what to buy or sell to get back on target.</p>
      <div class="sx-row-actions"><button class="btn" type="button" data-tpl="asset_class">Asset classes</button><button class="btn" type="button" data-tpl="region">Regions</button><button class="btn" type="button" data-tpl="sector">Sectors</button></div></section>`));
    for (const b of $$('[data-tpl]', bodyEl)) b.onclick = async () => { const x = await attempt(() => api('POST', '/invest/taxonomies', { template: b.dataset.tpl })); if (x) { await load({ force: true }); go(`#/invest/allocation?t=${x.id}`); } };
  }
  const grid = h('<div class="sx-grid"></div>');
  grid.innerHTML = simple('By security', bySec) + simple('By kind', byKind) + simple('By currency', byCcy);
  bodyEl.append(grid);
  el.querySelector('[data-newt]').onclick = async () => {
    const x = await attempt(() => api('POST', '/invest/taxonomies', { name: 'New classification', classes: [{ id: 'k' + Date.now().toString(36), name: 'Class 1', target: 1 }] }));
    if (x) { await load({ force: true }); go(`#/invest/allocation?t=${x.id}`); }
  };
  wirePickers(el, r);
  wireTips(el);
  return el;
}

function editTaxonomy(tax, pos, cashAccts) {
  const classes = I.data.classes.filter((c) => c.taxonomy_id === tax.id).map((c) => ({ ...c }));
  const assign = I.data.assign.filter((a) => a.taxonomy_id === tax.id).map((a) => ({ ...a }));
  const items = [...new Map(pos.map((p) => [p.security_id, { id: p.security_id, name: `${secLabel(p.sec)} · ${p.sec.name}` }])).values(),
    ...I.data.securities.filter((s) => s.watch && s.kind !== 'fx' && !pos.some((p) => p.security_id === s.id)).map((s) => ({ id: s.id, name: `${secLabel(s)} · ${s.name}` })),
    ...cashAccts.map((a) => ({ id: a.id, name: `${a.name} (cash account)` }))];
  const body = h('<div class="sx-form"></div>');
  const render = () => {
    const opts = (sel) => `<option value="">Not classified</option>${classes.map((c) => `<option value="${esc(c.id)}"${c.id === sel ? ' selected' : ''}>${esc(c.parent_id ? '  ' + c.name : c.name)}</option>`).join('')}`;
    const sum = (pid) => classes.filter((c) => (c.parent_id || null) === pid).reduce((a, c) => a + (Number(c.target) || 0), 0);
    body.innerHTML = `<label class="field">Name<input data-name value="${esc(tax.name)}" maxlength="80"></label>
      <h3>Classes and target shares</h3><p class="muted small">Targets are shares of the class above (or the whole). Leave a target empty for no target.</p>
      <div data-classes>${classes.map((c, i) => `<div class="sx-rule-row" data-i="${i}"><input data-cname value="${esc(c.name)}" aria-label="Class name" maxlength="80">
        <select data-parent aria-label="Inside">${`<option value="">Top level</option>` + classes.filter((x) => x.id !== c.id && !x.parent_id).map((x) => `<option value="${esc(x.id)}"${x.id === c.parent_id ? ' selected' : ''}>Inside ${esc(x.name)}</option>`).join('')}</select>
        <input data-target inputmode="decimal" style="max-width:90px" aria-label="Target %" placeholder="%" value="${c.target == null ? '' : +(c.target * 100).toFixed(2)}">
        <button type="button" class="icon-btn small" data-del aria-label="Remove class">${ICONS.trash}</button></div>`).join('')}</div>
      <p class="small ${Math.abs(sum(null) - 1) > 0.001 && classes.some((c) => !c.parent_id && c.target != null) ? 'warn' : 'muted'}">Top-level targets add up to ${(sum(null) * 100).toFixed(1)}%.</p>
      <button type="button" class="btn small" data-addc>${ICONS.plus}<span>Add a class</span></button>
      <h3>What goes where</h3><p class="muted small">A security split across classes (a diversified fund) can be given a share of each: use "split" to add another line.</p>
      <div data-assign>${items.map((it) => {
        const mine = assign.filter((a) => a.item_id === it.id);
        const lines = mine.length ? mine : [{ item_id: it.id, class_id: '', weight: 1 }];
        return lines.map((a, k) => `<div class="sx-rule-row" data-item="${esc(it.id)}" data-k="${k}"><span style="flex:1 1 200px">${k ? '' : esc(it.name)}</span><select data-class aria-label="Class for ${esc(it.name)}">${opts(a.class_id)}</select>
          <input data-weight inputmode="decimal" style="max-width:80px" aria-label="Share %" value="${+(a.weight * 100).toFixed(2)}">${k ? `<button type="button" class="icon-btn small" data-unsplit aria-label="Remove line">${ICONS.trash}</button>` : `<button type="button" class="btn small ghost" data-split>Split</button>`}</div>`).join('');
      }).join('')}</div>`;
  };
  const read = () => {
    tax.name = body.querySelector('[data-name]').value;
    $$('[data-classes] > div', body).forEach((row) => {
      const c = classes[Number(row.dataset.i)];
      c.name = row.querySelector('[data-cname]').value;
      c.parent_id = row.querySelector('[data-parent]').value || null;
      const t = row.querySelector('[data-target]').value.trim();
      c.target = t === '' ? null : Number(t) / 100;
    });
    assign.length = 0;
    for (const row of $$('[data-assign] > div', body)) {
      const cid = row.querySelector('[data-class]').value;
      if (cid) assign.push({ item_id: row.dataset.item, class_id: cid, weight: (Number(row.querySelector('[data-weight]').value) || 0) / 100 });
    }
  };
  render();
  body.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    read();
    if (b.matches('[data-addc]')) classes.push({ id: 'k' + Math.random().toString(36).slice(2, 10), name: 'New class', target: null, parent_id: null });
    else if (b.matches('[data-del]')) { const c = classes.splice(Number(b.closest('[data-i]').dataset.i), 1)[0]; for (const x of classes) if (x.parent_id === c.id) x.parent_id = null; }
    else if (b.matches('[data-split]')) { const it = b.closest('[data-item]').dataset.item; const have = assign.filter((a) => a.item_id === it); if (!have.length) assign.push({ item_id: it, class_id: '', weight: 0.5 }); assign.push({ item_id: it, class_id: '', weight: 0.5 }); }
    else if (b.matches('[data-unsplit]')) { const row = b.closest('[data-item]'); const it = row.dataset.item; const list = assign.filter((a) => a.item_id === it); const gone = list[Number(row.dataset.k)]; if (gone) assign.splice(assign.indexOf(gone), 1); }
    else return;
    render();
  });
  const dlg = dialog({ title: 'Edit classification', body, wide: true, actions: `<button type="button" class="btn danger" data-deltax>${ICONS.trash}<span>Delete</span></button><span class="grow"></span><button type="button" class="btn primary" data-save>Save</button>` });
  dlg.el.querySelector('[data-save]').onclick = async () => {
    read();
    const ok = await attempt(() => api('PUT', `/invest/taxonomies/${tax.id}`, { name: tax.name, classes, assign: assign.filter((a) => a.class_id) }), 'Saved');
    if (ok) { dlg.close(); await load({ force: true }); go(location.hash); }
  };
  dlg.el.querySelector('[data-deltax]').onclick = async () => {
    if (!(await confirmBox(`Delete the classification "${tax.name}"?`))) return;
    if (await attempt(() => api('DELETE', `/invest/taxonomies/${tax.id}`))) { dlg.close(); await load({ force: true }); go('#/invest/allocation'); }
  };
}

// ---------- Income and tax ----------
async function income(r) {
  await load();
  const only = onlySet(r.q);
  const trades = I.data.trades.filter((t) => !only || only.has(t.portfolio_id));
  const fxP = (t) => fxNow(I.port.get(t.portfolio_id)?.currency);
  const divs = trades.filter((t) => t.type === 'dividend');
  const years = [...new Set(divs.map((t) => fyOf(t.date)))].sort();
  const fy = r.q.get('fy') || fyOf(today());
  const fyStart = `${fy.slice(0, 4)}-07-01`, fyEnd = `${Number(fy.slice(0, 4)) + 1}-06-30`;
  // Dividends by month over the last 24 months.
  const months = [];
  for (let i = 23; i >= 0; i--) { const d = new Date(Date.UTC(+today().slice(0, 4), +today().slice(5, 7) - 1 - i, 1)); months.push(d.toISOString().slice(0, 7)); }
  const perMonth = months.map((m) => divs.filter((t) => t.date.startsWith(m)).reduce((a, t) => a + Math.round((t.amount - t.taxes) * fxP(t)), 0));
  const inFy = (t) => t.date >= fyStart && t.date <= fyEnd;
  const fyDivs = divs.filter(inFy);
  const bySec = new Map();
  for (const t of fyDivs) {
    const g = bySec.get(t.security_id) || { gross: 0, taxes: 0, franking: 0, n: 0 };
    g.gross += Math.round(t.amount * fxP(t)); g.taxes += Math.round(t.taxes * fxP(t)); g.franking += Math.round(t.franking * fxP(t)); g.n++;
    bySec.set(t.security_id, g);
  }
  const sales = realisedSales(I.data.trades).filter((s) => (!only || only.has(s.portfolio_id)) && s.date >= fyStart && s.date <= fyEnd);
  const short = sales.filter((s) => !s.long), long = sales.filter((s) => s.long);
  const sum = (l, k) => l.reduce((a, x) => a + x[k], 0);
  const gainsPos = (l) => l.filter((x) => x.gain > 0).reduce((a, x) => a + x.gain, 0);
  const losses = sales.filter((x) => x.gain < 0).reduce((a, x) => a + x.gain, 0);
  const fees = trades.filter(inFy).reduce((a, t) => a + Math.round(((t.type === 'fee' ? t.amount : 0) + (t.fees || 0)) * fxP(t)), 0);
  const taxes = trades.filter(inFy).reduce((a, t) => a + Math.round((t.taxes || 0) * fxP(t)), 0);
  const fyOpts = [...new Set([...years, fyOf(today()), ...sales.map((s) => fyOf(s.date))])].sort().reverse();
  const el = h(`<div class="sx-page wide">
    <header class="sx-head"><h1>Income and tax</h1><div class="sx-head-actions">${portfolioPicker(r.q)}<select data-fy aria-label="Financial year">${fyOpts.map((y) => `<option value="${y}"${y === fy ? ' selected' : ''}>FY ${y}</option>`).join('')}</select></div></header>
    ${tabs('income', r.q)}
    <section class="sx-card"><h2>Dividends paid, by month</h2><div data-divchart></div></section>
    <section class="sx-tiles">
      <div class="sx-tile"><span class="sx-tile-label">Dividends, FY ${esc(fy)}</span><strong>${esc(money(sum([...bySec.values()], 'gross'), base(), { whole: true }))}</strong><span class="muted small">Franking credits ${esc(money(sum([...bySec.values()], 'franking'), base()))} · withheld ${esc(money(sum([...bySec.values()], 'taxes'), base()))}</span></div>
      <div class="sx-tile"><span class="sx-tile-label">Capital gains, FY ${esc(fy)}</span><strong class="${signCls(sum(sales, 'gain'))}">${esc(money(sum(sales, 'gain'), base(), { sign: true, whole: true }))}</strong><span class="muted small">Held over 12 months ${esc(money(gainsPos(long), base(), { whole: true }))} · under ${esc(money(gainsPos(short), base(), { whole: true }))} · losses ${esc(money(losses, base(), { whole: true }))}</span></div>
      <div class="sx-tile"><span class="sx-tile-label">Fees and taxes paid, FY ${esc(fy)}</span><strong>${esc(money(fees + taxes, base(), { whole: true }))}</strong><span class="muted small">Brokerage and fees ${esc(money(fees, base()))} · taxes ${esc(money(taxes, base()))}</span></div>
    </section>
    <section class="sx-card"><h2>Dividends by security, FY ${esc(fy)}</h2><div class="sx-table-wrap"><table class="sx-table"><thead><tr><th>Security</th><th class="num">Payments</th><th class="num">Gross</th><th class="num">Withheld</th><th class="num">Franking credits</th><th class="num">Grossed up</th></tr></thead>
      <tbody>${[...bySec].sort((a, b) => b[1].gross - a[1].gross).map(([id, g]) => `<tr><th scope="row"><a href="#/invest/security/${id}">${esc(secName(id))}</a></th><td class="num">${g.n}</td><td class="num">${esc(money(g.gross, base()))}</td><td class="num">${esc(money(g.taxes, base()))}</td><td class="num">${esc(money(g.franking, base()))}</td><td class="num">${esc(money(g.gross + g.franking, base()))}</td></tr>`).join('') || '<tr><td class="muted" colspan="6">No dividends this year.</td></tr>'}</tbody></table></div></section>
    <section class="sx-card"><h2>Sales, FY ${esc(fy)} (first in, first out)</h2><div class="sx-table-wrap"><table class="sx-table small"><thead><tr><th>Sold</th><th>Security</th><th class="num">Shares</th><th>Bought</th><th class="num">Proceeds</th><th class="num">Cost</th><th class="num">Gain</th><th>Held 12 months+</th></tr></thead>
      <tbody>${sales.map((s) => `<tr><td>${esc(dateText(s.date, { year: true }))}</td><td><a href="#/invest/security/${s.security_id}">${esc(secLabel(I.sec.get(s.security_id)))}</a></td><td class="num">${esc(shareText(s.shares))}</td><td>${esc(dateText(s.bought, { year: true }))}</td><td class="num">${esc(money(s.proceeds, base()))}</td><td class="num">${esc(money(s.cost, base()))}</td><td class="num ${signCls(s.gain)}">${esc(money(s.gain, base(), { sign: true }))}</td><td>${s.long ? 'Yes' : 'No'}</td></tr>`).join('') || '<tr><td class="muted" colspan="8">No sales this year.</td></tr>'}</tbody></table></div>
      <p class="muted small">Figures for your records and your accountant; they aren't tax advice. Amounts in other currencies use today's exchange rate. The 12-month column helps with the CGT discount.</p></section>
  </div>`);
  el.querySelector('[data-divchart]').append(barChart({ labels: months.map((m) => ({ short: monthText(m, { short: true, year: false }), full: monthText(m) })), series: [{ name: 'Dividends', cls: 's1', values: perMonth }], height: 170, width: 900 }));
  el.querySelector('[data-fy]').onchange = (e) => { const q = new URLSearchParams(r.q); q.set('fy', e.target.value); go(`#/invest/income?${q}`); };
  wirePickers(el, r);
  return el;
}

// ---------- Trades ----------
async function tradesPage(r) {
  await load();
  const only = onlySet(r.q);
  const sec = r.q.get('s');
  const type = r.q.get('type');
  const list = sortTrades(I.data.trades).reverse().filter((t) => (!only || only.has(t.portfolio_id) || only.has(t.to_portfolio_id)) && (!sec || t.security_id === sec) && (!type || t.type === type));
  const el = h(`<div class="sx-page wide">
    <header class="sx-head"><h1>Trades</h1><div class="sx-head-actions">${portfolioPicker(r.q)}
      <select data-type aria-label="Type"><option value="">All types</option>${TRADE_TYPES.map((k) => `<option value="${k}"${k === type ? ' selected' : ''}>${TRADE_LABEL[k]}</option>`).join('')}</select>
      <button class="btn primary" type="button" data-trade>${ICONS.plus}<span>Add trade</span></button></div></header>
    ${tabs('trades', r.q)}
    ${sec ? `<p class="sx-active-filters"><span class="chip">${esc(secName(sec))} <a href="#/invest/trades" aria-label="Clear">×</a></span></p>` : ''}
    <section class="sx-card">${tradeTable(list.slice(0, 1000))}${list.length > 1000 ? `<p class="muted small">Showing the latest 1,000 of ${list.length}.</p>` : ''}</section></div>`);
  wireTradeRows(el);
  el.querySelector('[data-trade]').onclick = () => editTrade(null, { portfolio_id: r.q.get('p') || undefined, security_id: sec || undefined });
  el.querySelector('[data-type]').onchange = (e) => { const q = new URLSearchParams(r.q); if (e.target.value) q.set('type', e.target.value); else q.delete('type'); go(`#/invest/trades?${q}`); };
  wirePickers(el, r);
  return el;
}

function tradeTable(list) {
  if (!list.length) return '<p class="muted">No trades yet.</p>';
  return `<div class="sx-table-wrap"><table class="sx-table small sx-trades"><thead><tr><th>Date</th><th>Type</th><th>Security</th><th>Portfolio</th><th class="num">Shares</th><th class="num">Price</th><th class="num">Amount</th><th class="num">Fees and tax</th><th class="num">Cash</th></tr></thead><tbody>
    ${list.map((t) => {
      const p = I.port.get(t.portfolio_id) || {};
      const price = t.shares && t.amount ? t.amount / 100 / t.shares : null;
      const cash = cashEffect(t);
      return `<tr data-id="${t.id}" tabindex="0"><td>${esc(dateText(t.date, { year: true }))}</td><td>${esc(TRADE_LABEL[t.type])}${t.type === 'split' ? ` ${+t.ratio}:1` : ''}${t.type === 'move' ? ` → ${esc(I.port.get(t.to_portfolio_id)?.name || '?')}` : ''}</td>
        <td>${t.security_id ? esc(secLabel(I.sec.get(t.security_id))) : '<span class="muted">–</span>'}</td><td>${esc(p.name || '')}</td><td class="num">${t.shares ? esc(shareText(t.shares)) : ''}</td>
        <td class="num">${price ? esc(priceText(price, p.currency)) : ''}</td><td class="num">${t.amount ? esc(money(t.amount, p.currency)) : ''}${t.franking ? `<div class="muted">+${esc(money(t.franking, p.currency))} franking</div>` : ''}</td>
        <td class="num">${t.fees || t.taxes ? esc(money((t.fees || 0) + (t.taxes || 0), p.currency)) : ''}</td><td class="num ${cash < 0 ? 'pos' : ''}">${cash ? `${cash < 0 ? '+' : '−'}${esc(money(Math.abs(cash), p.currency))}` : ''}${cash && !t.txn_id ? '<div class="muted">not recorded</div>' : ''}</td></tr>`;
    }).join('')}</tbody></table></div>`;
}
function wireTradeRows(el) {
  for (const tr of $$('.sx-trades tbody tr', el)) {
    const open = () => editTrade(I.data.trades.find((t) => t.id === tr.dataset.id));
    tr.addEventListener('click', open);
    tr.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); });
  }
}

// ---------- Add / edit a trade ----------
export async function editTrade(t, preset = {}) {
  await load();
  if (!I.data.portfolios.length) { toast('Make a portfolio first'); return editPortfolio(null); }
  const isNew = !t;
  t = t || { type: 'buy', date: today(), portfolio_id: preset.portfolio_id || I.data.portfolios.find((p) => !p.archived)?.id, security_id: preset.security_id || null, shares: null, amount: null, fees: 0, taxes: 0, franking: 0, fx: 1, ...preset };
  const secs = I.data.securities.filter((s) => s.kind !== 'fx' && (!s.archived || s.id === t.security_id));
  const portOpts = (sel, { none } = {}) => `${none ? `<option value="">${none}</option>` : ''}${I.data.portfolios.filter((p) => !p.archived || p.id === sel).map((p) => `<option value="${p.id}"${p.id === sel ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}`;
  const c2 = (c) => (c == null || c === '' ? '' : (c / 100).toFixed(2));
  const price0 = t.shares && t.amount ? +(t.amount / 100 / t.shares / (t.fx || 1)).toFixed(6) : '';
  const body = h(`<div class="sx-form">
    <div class="sx-seg" role="radiogroup" aria-label="Type" style="flex-wrap:wrap">${['buy', 'sell', 'dividend', 'fee', 'split', 'deliver_in', 'deliver_out', 'move'].map((k) => `<button type="button" role="radio" data-type="${k}" aria-checked="${t.type === k}">${TRADE_LABEL[k]}</button>`).join('')}</div>
    <div class="row2"><label class="field">Portfolio<select name="portfolio_id">${portOpts(t.portfolio_id)}</select></label><label class="field">Date<input type="date" name="date" required value="${esc(t.date)}"></label></div>
    <div class="sx-cat-row"><label class="field grow" data-for="sec">Security<select name="security_id">${`<option value="">${t.type === 'fee' ? 'None (a portfolio fee)' : 'Pick one'}</option>`}${secs.map((s) => `<option value="${s.id}"${s.id === t.security_id ? ' selected' : ''}>${esc(secLabel(s))} · ${esc(s.name)}</option>`).join('')}</select></label>
      <button type="button" class="btn small" data-newsec>${ICONS.plus}<span>New</span></button></div>
    <label class="field" data-for="to">Move to<select name="to_portfolio_id">${portOpts(t.to_portfolio_id, { none: 'Pick one' })}</select></label>
    <div class="row3" data-for="qty"><label class="field">Shares<input name="shares" inputmode="decimal" value="${t.shares ?? ''}"></label>
      <label class="field" data-for="price">Price per share<input name="price" inputmode="decimal" value="${price0}"></label>
      <label class="field" data-for="amt"><span data-amt-label>Amount</span><input name="amount" inputmode="decimal" value="${c2(t.amount)}"></label></div>
    <label class="field" data-for="ratio">Split ratio (new shares for each old one; 2 for 2-for-1, 0.1 for 1-for-10)<input name="ratio" inputmode="decimal" value="${t.ratio ?? ''}"></label>
    <div class="row3" data-for="costs"><label class="field">Brokerage and fees<input name="fees" inputmode="decimal" value="${c2(t.fees)}"></label>
      <label class="field">Tax withheld<input name="taxes" inputmode="decimal" value="${c2(t.taxes)}"></label>
      <label class="field" data-for="franking">Franking credits<input name="franking" inputmode="decimal" value="${c2(t.franking)}"></label></div>
    <label class="field" data-for="fx">Exchange rate (<span data-pccy></span> per 1 <span data-sccy></span>)<input name="fx" inputmode="decimal" value="${t.fx ?? 1}"></label>
    <p class="muted small" data-summary></p>
    <label class="field">Note<input name="note" maxlength="1000" value="${esc(t.note || '')}"></label>
    <label class="sx-switch" data-for="cash"><input type="checkbox" name="cash"${isNew || t.txn_id ? ' checked' : ''}> Record the money in <span data-cashname></span></label>
  </div>`);
  const dlg = dialog({ title: isNew ? 'Add a trade' : 'Edit trade', body, actions: `${isNew ? '' : `<button type="button" class="btn danger" data-del>${ICONS.trash}<span>Delete</span></button>`}<span class="grow"></span><button type="button" class="btn" data-cancel>Cancel</button><button type="submit" class="btn primary" data-save>Save</button>` });
  const f = (n) => body.querySelector(`[name=${n}]`);
  let type = t.type;
  const num = (n) => { const v = String(f(n).value).replace(/[$,\s]/g, ''); return v === '' ? null : Number(v); };
  const cents = (n) => { const v = num(n); return v == null || !Number.isFinite(v) ? 0 : Math.round(v * 100); };
  const sync = () => {
    for (const b of $$('[data-type]', body)) b.setAttribute('aria-checked', String(b.dataset.type === type));
    const show = (k, on) => { const e = body.querySelector(`[data-for="${k}"]`); if (e) e.hidden = !on; };
    show('to', type === 'move');
    show('qty', type !== 'fee' && type !== 'split');
    show('price', ['buy', 'sell', 'deliver_in', 'deliver_out'].includes(type));
    show('amt', type !== 'move' && type !== 'split');
    show('ratio', type === 'split');
    show('costs', ['buy', 'sell', 'dividend', 'fee'].includes(type));
    show('franking', type === 'dividend');
    if (type === 'fee' || type === 'dividend') body.querySelector('[data-for="qty"]').hidden = false;
    body.querySelector('[data-for="qty"] label:first-child').hidden = type === 'fee' || type === 'dividend';
    body.querySelector('[data-amt-label]').textContent = type === 'dividend' ? 'Dividend (before tax withheld)' : type === 'fee' ? 'Fee' : type.startsWith('deliver') ? 'Value' : 'Amount (shares × price)';
    const p = I.port.get(f('portfolio_id').value) || {};
    const s = I.sec.get(f('security_id').value);
    const foreign = s && p.currency && s.currency !== p.currency;
    show('fx', !!foreign && ['buy', 'sell', 'deliver_in', 'deliver_out', 'dividend'].includes(type));
    body.querySelector('[data-pccy]').textContent = p.currency || '';
    body.querySelector('[data-sccy]').textContent = s ? s.currency : '';
    const cashAcct = p.cash_account_id && S.data.accounts.find((a) => a.id === p.cash_account_id);
    show('cash', !!cashAcct && ['buy', 'sell', 'dividend', 'fee'].includes(type));
    body.querySelector('[data-cashname]').textContent = cashAcct ? cashAcct.name : '';
    const tr = { type, amount: cents('amount'), fees: cents('fees'), taxes: cents('taxes') };
    const c = cashEffect(tr);
    body.querySelector('[data-summary]').textContent = c ? `${c > 0 ? 'Costs' : 'Pays'} ${money(Math.abs(c), p.currency || base())} in total.` : '';
  };
  const fillAmount = () => {
    const sh = num('shares'), pr = num('price'), fx = num('fx') || 1;
    if (sh && pr && !body.querySelector('[data-for="price"]').hidden) f('amount').value = (sh * pr * fx).toFixed(2);
  };
  f('shares').addEventListener('input', () => { fillAmount(); sync(); });
  f('price').addEventListener('input', () => { fillAmount(); sync(); });
  f('fx').addEventListener('input', () => { fillAmount(); sync(); });
  for (const n of ['amount', 'fees', 'taxes', 'portfolio_id', 'security_id']) f(n).addEventListener('input', sync);
  f('security_id').addEventListener('change', () => {
    const s = I.sec.get(f('security_id').value), p = I.port.get(f('portfolio_id').value);
    if (s && p && s.currency !== p.currency) f('fx').value = (fxNow(s.currency) / fxNow(p.currency)).toFixed(4);
    if (s && s.price && !num('price')) f('price').value = s.price;
    sync();
  });
  for (const b of $$('[data-type]', body)) b.onclick = () => { type = b.dataset.type; sync(); };
  body.querySelector('[data-newsec]').onclick = async () => {
    const s = await addSecurity();
    if (!s) return;
    await load({ force: true });
    const sel = f('security_id');
    sel.append(h(`<option value="${s.id}">${esc(secLabel(s))} · ${esc(s.name)}</option>`));
    sel.value = s.id; sel.dispatchEvent(new Event('change'));
  };
  sync();
  dlg.el.querySelector('[data-cancel]').onclick = () => dlg.close();
  if (!isNew) dlg.el.querySelector('[data-del]').onclick = async () => {
    if (!(await confirmBox(`Delete this ${TRADE_LABEL[t.type].toLowerCase()}${t.txn_id ? ' and its cash entry' : ''}?`))) return;
    if (await attempt(() => api('DELETE', `/invest/trades/${t.id}`), 'Deleted')) { dlg.close(); await afterChange(); }
  };
  dlg.el.querySelector('[data-save]').onclick = async (e) => {
    const out = {
      type, portfolio_id: f('portfolio_id').value, date: f('date').value, security_id: f('security_id').value || null,
      shares: num('shares') || 0, amount: cents('amount'), fees: cents('fees'), taxes: cents('taxes'), franking: cents('franking'),
      fx: num('fx') || 1, ratio: num('ratio'), to_portfolio_id: f('to_portfolio_id').value || null, note: f('note').value,
      cash: body.querySelector('[data-for="cash"]').hidden ? true : f('cash').checked,
    };
    e.currentTarget.disabled = true;
    const ok = await attempt(() => (isNew ? api('POST', '/invest/trades', out) : api('PATCH', `/invest/trades/${t.id}`, out)), 'Saved');
    e.currentTarget.disabled = false;
    if (ok) {
      dlg.close();
      if (out.security_id) { const s = I.sec.get(out.security_id); if (s && !s.price_date && s.feed !== 'manual') await attempt(() => refreshPrices({ quiet: true, ids: [s.id] })); }
      await afterChange();
    }
  };
}
async function afterChange() {
  await load({ force: true });
  snapT = 0;
  await reload({ render: false });
  go(location.hash);
}

// ---------- Portfolios ----------
export function editPortfolio(p) {
  const isNew = !p;
  p = p || { name: '', cash_account_id: '' };
  const body = h(`<div class="sx-form">
    <label class="field">Name<input name="name" required maxlength="120" value="${esc(p.name)}" placeholder="CommSec"></label>
    <label class="field">Paid from and to<select name="cash_account_id">${acctOptions(p.cash_account_id, { none: 'No cash account (record trades only)' })}</select></label>
    <p class="muted small">Buys come out of this account and sales and dividends go into it, as transactions you can see there. Pick the bank account linked to your broker, or a cash account the broker holds.</p>
    ${isNew ? '' : `<label class="sx-switch"><input type="checkbox" name="archived"${p.archived ? ' checked' : ''}> Archived (sold out, kept for history)</label>`}
    <label class="field">Notes<textarea name="notes" rows="2">${esc(p.notes || '')}</textarea></label></div>`);
  const dlg = dialog({ title: isNew ? 'New portfolio' : 'Edit portfolio', body, actions: `${isNew ? '' : `<button type="button" class="btn danger" data-del>${ICONS.trash}<span>Delete</span></button>`}<span class="grow"></span><button type="submit" class="btn primary" data-save>Save</button>` });
  const f = (n) => body.querySelector(`[name=${n}]`);
  dlg.el.querySelector('[data-save]').onclick = async () => {
    const out = { name: f('name').value, cash_account_id: f('cash_account_id').value || null, notes: f('notes').value };
    if (!isNew) out.archived = f('archived').checked;
    const r = await attempt(() => (isNew ? api('POST', '/invest/portfolios', out) : api('PATCH', `/invest/portfolios/${p.id}`, out)), 'Saved');
    if (r) { dlg.close(); await afterChange(); }
  };
  if (!isNew) dlg.el.querySelector('[data-del]').onclick = async () => {
    if (!(await confirmBox(`Delete "${p.name}" with all its trades and their cash entries? Securities and prices stay.`))) return;
    if (await attempt(() => api('DELETE', `/invest/portfolios/${p.id}`), 'Deleted')) { dlg.close(); await afterChange(); go('#/invest'); }
  };
}

// ---------- Securities ----------
async function securitiesPage(r) {
  await load();
  const show = r.q.get('show') || 'all';
  const heldIds = new Set(holdings(I.data.trades).filter((p) => p.shares > 0).map((p) => p.security_id));
  const list = I.data.securities.filter((s) => s.kind !== 'fx' && (show === 'archived' ? s.archived : !s.archived) && (show !== 'watch' || s.watch));
  const fxList = I.data.securities.filter((s) => s.kind === 'fx');
  const el = h(`<div class="sx-page wide">
    <header class="sx-head"><h1>Securities</h1><div class="sx-head-actions">
      <select data-show aria-label="Show">${[['all', 'All'], ['watch', 'Watchlist'], ['archived', 'Archived']].map(([k, l]) => `<option value="${k}"${k === show ? ' selected' : ''}>${l}</option>`).join('')}</select>
      <button class="btn" type="button" data-refresh>${ICONS.sync}<span>Update prices</span></button><button class="btn primary" type="button" data-add>${ICONS.plus}<span>Add security</span></button></div></header>
    ${tabs('securities')}
    <section class="sx-card"><div class="sx-table-wrap"><table class="sx-table"><thead><tr><th>Security</th><th>Kind</th><th>Prices from</th><th class="num">Price</th><th class="num">Change</th><th></th></tr></thead><tbody>
      ${list.map((s) => { const mv = s.prev_price ? (s.price - s.prev_price) / s.prev_price : null; return `<tr><th scope="row"><a href="#/invest/security/${s.id}">${esc(s.name)}</a><div class="muted small">${esc([s.ticker, s.isin, s.exchange].filter(Boolean).join(' · '))}</div></th><td>${esc(KIND_LABEL[s.kind] || s.kind)}</td>
        <td>${esc(FEED_LABEL[s.feed] || s.feed)}${s.feed_error ? `<div class="warn small">${esc(s.feed_error)}</div>` : ''}</td><td class="num">${esc(priceText(s.price, s.currency))}<div class="muted small">${s.price_date ? esc(dateText(s.price_date, { today: today() })) : ''}</div></td><td class="num ${signCls(mv)}">${pct(mv, 2)}</td>
        <td>${heldIds.has(s.id) ? '<span class="chip">Held</span>' : ''}${s.watch ? ' <span class="chip">Watching</span>' : ''}</td></tr>`; }).join('') || '<tr><td class="muted" colspan="6">None yet.</td></tr>'}</tbody></table></div></section>
    ${fxList.length ? `<section class="sx-card"><h2>Exchange rates</h2><ul class="sx-rows">${fxList.map((s) => `<li><a href="#/invest/security/${s.id}"><span>${esc(s.ticker)} → ${esc(base())}</span><span class="num">${s.price ? s.price.toFixed(4) : '–'} <span class="muted small">${s.price_date ? esc(dateText(s.price_date, { today: today() })) : ''}</span></span></a></li>`).join('')}</ul></section>` : ''}
  </div>`);
  el.querySelector('[data-add]').onclick = async () => { const s = await addSecurity(); if (s) go(`#/invest/security/${s.id}`); };
  el.querySelector('[data-refresh]').onclick = async (e) => { e.currentTarget.disabled = true; await attempt(() => refreshPrices({ force: true })); go(location.hash); };
  el.querySelector('[data-show]').onchange = (e) => go(`#/invest/securities?show=${e.target.value}`);
  return el;
}

// Search Yahoo and CoinGecko, or type the details in. Resolves to the new security.
function addSecurity() {
  return new Promise((resolve) => {
    const body = h(`<div class="sx-form">
      <label class="field">Search by name or ticker<input data-q type="search" placeholder="BHP, VAS, Vanguard, bitcoin" autocomplete="off"></label>
      <ul class="sx-rows" data-results></ul>
      <details class="sx-more-fields"><summary>Or type it in</summary>
        <div class="row2"><label class="field">Name<input name="name" maxlength="120"></label><label class="field">Ticker<input name="ticker" maxlength="30" placeholder="BHP.AX"></label></div>
        <div class="row3"><label class="field">Kind<select name="kind">${Object.entries(KIND_LABEL).filter(([k]) => k !== 'fx').map(([k, l]) => `<option value="${k}">${l}</option>`).join('')}</select></label>
          <label class="field">Currency<input name="currency" maxlength="3" value="${esc(base())}"></label><label class="field">ISIN<input name="isin" maxlength="12"></label></div>
        <label class="field">Prices from<select name="feed">${Object.entries(FEED_LABEL).filter(([k]) => k !== 'frankfurter').map(([k, l]) => `<option value="${k}">${l}${k === 'eodhd' && !I.data.keys.eodhd ? ' (needs EODHD_KEY)' : k === 'alphavantage' && !I.data.keys.alphavantage ? ' (needs ALPHAVANTAGE_KEY)' : ''}</option>`).join('')}</select></label>
        <button type="button" class="btn" data-manual>Add</button></details></div>`);
    const dlg = dialog({ title: 'Add a security', body, wide: true, onClose: (v) => resolve(v || null) });
    const q = body.querySelector('[data-q]'), out = body.querySelector('[data-results]');
    let timer = null, seq = 0;
    const create = async (input) => {
      const s = await attempt(() => api('POST', '/invest/securities', input));
      if (!s) return;
      await load({ force: true });
      if (s.feed !== 'manual') await attempt(() => refreshPrices({ quiet: true, ids: [s.id] }));
      dlg.close(I.sec.get(s.id) || s);
    };
    q.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(async () => {
        const my = ++seq;
        if (q.value.trim().length < 2) { out.innerHTML = ''; return; }
        out.innerHTML = '<li class="muted">Searching…</li>';
        const res = await attempt(() => api('GET', `/invest/search?q=${encodeURIComponent(q.value.trim())}`));
        if (my !== seq) return;
        out.innerHTML = (res || []).map((x, i) => `<li><button type="button" class="sx-row-btn" data-i="${i}"><span>${esc(x.name)}<span class="muted small">${esc([x.ticker, x.exchange, KIND_LABEL[x.kind]].filter(Boolean).join(' · '))}</span></span><span class="small">${I.data.securities.some((s) => s.feed === x.feed && (s.feed_ticker || s.ticker) === x.ticker) ? 'Already added' : 'Add'}</span></button></li>`).join('') || '<li class="muted">Nothing found. Type it in below.</li>';
        for (const b of $$('[data-i]', out)) b.onclick = () => {
          const x = res[Number(b.dataset.i)];
          const have = I.data.securities.find((s) => s.feed === x.feed && (s.feed_ticker || s.ticker) === x.ticker);
          if (have) return dlg.close(have);
          const ccy = x.feed === 'coingecko' ? base() : /\.AX$/.test(x.ticker) || x.ticker.startsWith('^AX') ? 'AUD' : /\.L$/.test(x.ticker) ? 'GBP' : /\.NZ$/.test(x.ticker) ? 'NZD' : /\.TO$/.test(x.ticker) ? 'CAD' : !x.ticker.includes('.') ? 'USD' : base();
          create({ name: x.name, ticker: x.feed === 'coingecko' ? x.name.match(/\(([^)]+)\)$/)?.[1]?.toUpperCase() || x.ticker : x.ticker, feed: x.feed, feed_ticker: x.ticker, kind: x.kind, currency: ccy, exchange: x.exchange, watch: false });
        };
      }, 300);
    });
    body.querySelector('[data-manual]').onclick = () => {
      const f = (n) => body.querySelector(`[name=${n}]`);
      const ticker = f('ticker').value.trim();
      create({ name: f('name').value || ticker, ticker, isin: f('isin').value, kind: f('kind').value, currency: f('currency').value.toUpperCase(), feed: f('feed').value, feed_ticker: ticker });
    };
    q.focus();
  });
}

async function securityPage(r) {
  await load();
  const s = I.sec.get(r.args[1]);
  if (!s) return h('<div class="sx-page"><h1>Not found</h1><p><a href="#/invest/securities">Back to securities</a></p></div>');
  const period = r.q.get('period') || '1y';
  const trades = sortTrades(I.data.trades.filter((t) => t.security_id === s.id));
  const [from, to] = periodRange(period, today(), trades[0]?.date || addDays(today(), -365 * 5));
  await loadPrices([s.id], from);
  const ser = I.prices.get(s.id) || { dates: [], closes: [] };
  const idx = ser.dates.findIndex((d) => d >= from);
  const dates = idx < 0 ? [] : ser.dates.slice(idx), closes = idx < 0 ? [] : ser.closes.slice(idx);
  const pos = positions().filter((p) => p.security_id === s.id && (p.shares > 0 || p.realised || p.dividends));
  const ev = s.events || {};
  const recordedSplits = new Set(trades.filter((t) => t.type === 'split').map((t) => t.date));
  const missingSplits = (ev.splits || []).filter((x) => !recordedSplits.has(x.date) && trades.length && x.date > trades[0].date);
  const first = closes[0], last = closes[closes.length - 1];
  const el = h(`<div class="sx-page wide">
    <header class="sx-head"><div><a class="sx-back" href="#/invest/securities">${ICONS.back}Securities</a><h1>${esc(s.name)}</h1></div>
      <div class="sx-head-actions">${periodPicker(period)}<button class="btn" type="button" data-edit>${ICONS.edit}<span>Edit</span></button>${s.kind !== 'fx' ? `<button class="btn primary" type="button" data-trade>${ICONS.plus}<span>Add trade</span></button>` : ''}</div></header>
    <p class="sx-lead"><strong>${esc(priceText(s.price, s.currency))}</strong> <span class="muted">${esc([s.ticker, s.exchange, KIND_LABEL[s.kind], s.price_date && `at ${dateText(s.price_date, { today: today() })}`].filter(Boolean).join(' · '))}</span>
      ${first && last ? ` <span class="${signCls(last - first)}">${pct(last / first - 1)} over the period</span>` : ''}</p>
    ${s.feed_error ? `<p class="sx-note warn">Prices couldn't update: ${esc(s.feed_error)}. Check the ticker under Edit (ASX tickers end in .AX).</p>` : ''}
    ${missingSplits.length ? `<p class="sx-note warn">${esc(FEED_LABEL[s.feed])} reports ${missingSplits.map((x) => `a ${+x.ratio.toFixed(4)}-for-1 split on ${dateText(x.date, { year: true })}`).join(', ')} that isn't in your trades. <button class="btn small" type="button" data-addsplit>Add ${missingSplits.length === 1 ? 'it' : 'them'}</button></p>` : ''}
    <section class="sx-card"><h2>Price</h2><div data-chart></div></section>
    ${pos.length ? `<section class="sx-card"><h2>Your holding</h2><div class="sx-table-wrap"><table class="sx-table"><thead><tr><th>Portfolio</th><th class="num">Shares</th><th class="num">Average cost</th><th class="num">Value</th><th class="num">Unrealised</th><th class="num">Realised</th><th class="num">Dividends</th></tr></thead><tbody>
      ${pos.map((p) => `<tr><th scope="row">${esc(I.port.get(p.portfolio_id)?.name || '')}</th><td class="num">${esc(shareText(p.shares))}</td><td class="num">${p.shares ? esc(priceText(p.avg_price / 100, I.port.get(p.portfolio_id)?.currency)) : ''}</td><td class="num">${esc(money(p.value, base(), { whole: true }))}</td><td class="num ${signCls(p.unrealised)}">${p.shares ? esc(money(p.unrealised, base(), { sign: true, whole: true })) : ''}</td><td class="num ${signCls(p.realised_base)}">${esc(money(p.realised_base, base(), { sign: true, whole: true }))}</td><td class="num">${esc(money(p.dividends_base, base(), { whole: true }))}</td></tr>`).join('')}</tbody></table></div></section>` : ''}
    ${trades.length ? `<section class="sx-card"><h2>Trades <a class="small" href="#/invest/trades?s=${s.id}">All</a></h2>${tradeTable([...trades].reverse().slice(0, 50))}</section>` : ''}
    ${`<section class="sx-card"><h2>Prices</h2><p class="muted small">${ser.dates.length ? `${ser.dates.length} closes loaded from ${esc(dateText(ser.dates[0], { year: true }))}.` : 'No prices yet.'} You can add a price, or import a CSV with date and close columns.</p>
      <div class="sx-row-actions"><label class="field">Date<input type="date" data-pdate value="${esc(today())}"></label><label class="field">Close<input data-pclose inputmode="decimal"></label><button class="btn small" type="button" data-padd>Save price</button>
      <label class="btn small">Import CSV<input type="file" accept=".csv,text/csv" hidden data-pfile></label>${s.feed !== 'manual' ? '<button class="btn small" type="button" data-pfetch>Fetch again</button>' : ''}</div></section>`}
  </div>`);
  el.querySelector('[data-chart]').append(linesChart({ dates, series: [{ name: s.ticker || s.name, cls: 's1', values: closes }], height: 220, fmt: (v) => priceText(v, s.currency), axis: (v) => (v >= 100 ? v.toFixed(0) : v.toFixed(2)) }));
  el.querySelector('[data-edit]').onclick = () => editSecurity(s);
  const tb = el.querySelector('[data-trade]'); if (tb) tb.onclick = () => editTrade(null, { security_id: s.id });
  wireTradeRows(el);
  const as = el.querySelector('[data-addsplit]');
  if (as) as.onclick = async () => {
    const port = [...new Set(trades.map((t) => t.portfolio_id))];
    const list = missingSplits.flatMap((x) => port.map((p) => ({ type: 'split', portfolio_id: p, security_id: s.id, date: x.date, ratio: x.ratio })));
    if (await attempt(() => api('POST', '/invest/trades', { trades: list }), 'Split added')) await afterChange();
  };
  el.querySelector('[data-padd]').onclick = async () => {
    const d = el.querySelector('[data-pdate]').value, c = Number(el.querySelector('[data-pclose]').value);
    if (!(c > 0)) return toast('Give the closing price', { bad: true });
    if (await attempt(() => api('POST', `/invest/securities/${s.id}/prices`, { rows: [{ date: d, close: c }] }), 'Saved')) { I.prices.delete(s.id); await afterChange(); }
  };
  el.querySelector('[data-pfile]').onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const { parseCSV, parseDate } = await import('./parse.js');
    const { parseNum } = await import('./investimport.js');
    const rows = parseCSV(await file.text());
    const head = rows[0].map((x) => String(x).toLowerCase());
    const di = Math.max(0, head.findIndex((x) => /date/.test(x)));
    let ci = head.findIndex((x) => /^(close|adj|price|last|nav|kurs|schluss)/.test(x));
    if (ci < 0) ci = 1;
    const out = rows.slice(1).map((r) => ({ date: parseDate(r[di], /^\d{4}-/.test(r[di]) ? 'ymd' : 'dmy'), close: parseNum(r[ci]) })).filter((x) => x.date && x.close > 0);
    if (!out.length) return toast("Couldn't find dates and prices in that file", { bad: true });
    if (await attempt(() => api('POST', `/invest/securities/${s.id}/prices`, { rows: out }), `Imported ${out.length} prices`)) { I.prices.delete(s.id); await afterChange(); }
  };
  const pf = el.querySelector('[data-pfetch]');
  if (pf) pf.onclick = async () => { pf.disabled = true; await attempt(() => refreshPrices({ force: true, ids: [s.id] })); I.prices.delete(s.id); go(location.hash); };
  wirePickers(el, r);
  return el;
}

function editSecurity(s) {
  const body = h(`<div class="sx-form">
    <div class="row2"><label class="field">Name<input name="name" maxlength="120" value="${esc(s.name)}"></label><label class="field">Ticker<input name="ticker" maxlength="30" value="${esc(s.ticker || '')}"></label></div>
    <div class="row3"><label class="field">Kind<select name="kind">${Object.entries(KIND_LABEL).map(([k, l]) => `<option value="${k}"${k === s.kind ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
      <label class="field">Currency<input name="currency" maxlength="3" value="${esc(s.currency)}"></label><label class="field">ISIN<input name="isin" maxlength="12" value="${esc(s.isin || '')}"></label></div>
    <div class="row2"><label class="field">Prices from<select name="feed">${Object.entries(FEED_LABEL).map(([k, l]) => `<option value="${k}"${k === s.feed ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
      <label class="field">Ticker at that source<input name="feed_ticker" maxlength="60" value="${esc(s.feed_ticker || '')}" placeholder="BHP.AX on Yahoo, BHP.AU on EODHD, bitcoin on CoinGecko"></label></div>
    <label class="sx-switch"><input type="checkbox" name="split_adjusted"${s.split_adjusted ? ' checked' : ''}> Old prices from this source are adjusted for splits (Yahoo and EODHD: yes)</label>
    <label class="sx-switch"><input type="checkbox" name="watch"${s.watch ? ' checked' : ''}> On my watchlist (keep its price up to date)</label>
    <label class="sx-switch"><input type="checkbox" name="archived"${s.archived ? ' checked' : ''}> Archived</label>
    <label class="field">Notes<textarea name="notes" rows="2">${esc(s.notes || '')}</textarea></label></div>`);
  const dlg = dialog({ title: 'Edit security', body, actions: `<button type="button" class="btn danger" data-del>${ICONS.trash}<span>Delete</span></button><span class="grow"></span><button type="submit" class="btn primary" data-save>Save</button>` });
  const f = (n) => body.querySelector(`[name=${n}]`);
  dlg.el.querySelector('[data-save]').onclick = async () => {
    const out = { name: f('name').value, ticker: f('ticker').value, kind: f('kind').value, currency: f('currency').value.toUpperCase(), isin: f('isin').value, feed: f('feed').value, feed_ticker: f('feed_ticker').value, split_adjusted: f('split_adjusted').checked, watch: f('watch').checked, archived: f('archived').checked, notes: f('notes').value };
    const changedFeed = out.feed !== s.feed || out.feed_ticker !== (s.feed_ticker || '');
    if (await attempt(() => api('PATCH', `/invest/securities/${s.id}`, out), 'Saved')) {
      dlg.close();
      if (changedFeed && out.feed !== 'manual') { await load({ force: true }); await attempt(() => refreshPrices({ ids: [s.id], force: true })); I.prices.delete(s.id); }
      await afterChange();
    }
  };
  dlg.el.querySelector('[data-del]').onclick = async () => {
    if (!(await confirmBox(`Delete ${s.name} and its prices?`))) return;
    if (await attempt(() => api('DELETE', `/invest/securities/${s.id}`), 'Deleted')) { dlg.close(); await load({ force: true }); go('#/invest/securities'); }
  };
}

// ---------- Router ----------
// ---------- Live updates ----------
// While an Investments page is open and in view, prices of securities whose market is open
// are fetched every 15 minutes (crypto any time). Yahoo's ASX prices run ~20 minutes late,
// so each market's window runs on a little past its close.
const LIVE_MS = 15 * 60e3;
let liveTimer = 0;
function busy() {
  return document.querySelector('dialog[open]') || (document.activeElement && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName) && document.activeElement.closest('.sx-page'));
}
async function liveTick() {
  if (!location.hash.startsWith('#/invest') || location.hash.startsWith('#/invest/import')) { clearInterval(liveTimer); liveTimer = 0; return; }
  if (document.visibilityState !== 'visible' || !I.data || Date.now() - I.refreshed < LIVE_MS - 30e3) return;
  const held = new Set(holdings(I.data.trades).filter((p) => p.shares > 1e-9).map((p) => p.security_id));
  const ids = I.data.securities.filter((s) => (held.has(s.id) || s.watch) && !s.archived && marketOpen(s)).map((s) => s.id);
  I.refreshed = Date.now();
  if (!ids.length) return;
  try {
    const changed = await refreshPrices({ force: true, quiet: true, ids });
    if (changed && !busy() && location.hash.startsWith('#/invest')) { saveSnapshot().catch(() => {}); go(location.hash); }
  } catch (err) { console.warn('Live prices', err.message); }
}
function startLive() {
  if (!I.refreshed) I.refreshed = Date.now();
  if (liveTimer) return;
  liveTimer = setInterval(liveTick, 60e3);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && liveTimer) liveTick(); });
}

export async function invest(r) {
  startLive();
  const sub = r.args[0] || '';
  if (sub === 'performance') return performancePage(r);
  if (sub === 'allocation') return allocation(r);
  if (sub === 'income') return income(r);
  if (sub === 'trades') return tradesPage(r);
  if (sub === 'securities') return securitiesPage(r);
  if (sub === 'security') return securityPage(r);
  if (sub === 'import') { await load(); return (await import('./investimport.js')).importPage(r, { I, load, tabs, afterChange, editPortfolio }); }
  if (sub === 'portfolio') { const p = I.port && I.port.get(r.args[1]); if (p) setTimeout(() => editPortfolio(p)); return overview({ ...r, q: new URLSearchParams(`p=${r.args[1]}`) }); }
  return overview(r);
}
