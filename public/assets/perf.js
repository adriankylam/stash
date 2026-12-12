// Investment maths, shared by the page and the tests (no DOM, no fetch).
//
// Units: money is whole cents. Shares and prices are plain numbers (prices in the security's
// own currency per share). A trade's money fields (amount, fees, taxes, franking) are cents in
// the portfolio's currency; `fx` on a trade is portfolio currency per 1 unit of security
// currency on the day (1 when they match).
//
// Trade types:
//   buy, sell          shares change hands for amount (gross), plus fees and taxes
//   dividend           amount (gross) paid, taxes withheld, franking credits attached
//   fee                a fee on its own (amount), with or without a security
//   deliver_in/out     shares arrive or leave without cash (amount = their value)
//   split              shares multiply by `ratio` (2 for a 2-for-1 split)
//   move               shares go from this portfolio to to_portfolio_id, cost kept
import { addDays } from './dates.js';

export const TRADE_TYPES = ['buy', 'sell', 'dividend', 'fee', 'deliver_in', 'deliver_out', 'split', 'move'];
export const TRADE_LABEL = {
  buy: 'Buy', sell: 'Sell', dividend: 'Dividend', fee: 'Fee', deliver_in: 'Shares in', deliver_out: 'Shares out', split: 'Split', move: 'Move',
};
const EPS = 1e-9;
const round = (n) => Math.round(n);

// Money that leaves (+) or reaches (-) the linked cash account for a trade, in portfolio cents.
export function cashEffect(t) {
  switch (t.type) {
    case 'buy': return t.amount + (t.fees || 0) + (t.taxes || 0);
    case 'sell': return -(t.amount - (t.fees || 0) - (t.taxes || 0));
    case 'dividend': return -(t.amount - (t.taxes || 0));
    case 'fee': return t.amount + (t.fees || 0) + (t.taxes || 0);
    default: return 0;
  }
}

const byDate = (a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : (ORDER[a.type] ?? 5) - (ORDER[b.type] ?? 5) || String(a.id).localeCompare(String(b.id)));
// Within a day: splits first, then shares arriving, then the rest.
const ORDER = { split: 0, deliver_in: 1, buy: 2, move: 3, dividend: 4, fee: 5, sell: 6, deliver_out: 7 };
export const sortTrades = (trades) => [...trades].sort(byDate);

// ---------- Holdings (cost and gains) ----------
// Holdings per portfolio and security up to `asOf` (inclusive): FIFO lots, average cost,
// realised gains, dividends, fees and taxes. Money in portfolio cents.
export function holdings(trades, { asOf = null } = {}) {
  const book = new Map(); // `${portfolio}|${security}` -> position
  const pos = (p, s) => {
    const k = `${p}|${s}`;
    if (!book.has(k)) book.set(k, { portfolio_id: p, security_id: s, shares: 0, lots: [], cost: 0, realised: 0, dividends: 0, franking: 0, fees: 0, taxes: 0, bought: 0, sold: 0, first: null, last: null });
    return book.get(k);
  };
  for (const t of sortTrades(trades)) {
    if (asOf && t.date > asOf) break;
    if (!t.security_id) continue;
    const h = pos(t.portfolio_id, t.security_id);
    h.first = h.first || t.date; h.last = t.date;
    const fees = t.fees || 0, taxes = t.taxes || 0;
    h.fees += fees; h.taxes += taxes;
    if (t.type === 'buy' || t.type === 'deliver_in') {
      const cost = t.amount + fees + taxes;
      if (t.shares > EPS) h.lots.push({ shares: t.shares, cost, date: t.date });
      h.shares += t.shares; h.cost += cost; h.bought += cost;
    } else if (t.type === 'sell' || t.type === 'deliver_out') {
      const proceeds = t.type === 'sell' ? t.amount - fees - taxes : t.amount;
      const used = takeLots(h, t.shares);
      if (t.type === 'sell') h.realised += proceeds - used;
      h.sold += proceeds;
    } else if (t.type === 'dividend') {
      h.dividends += t.amount - taxes; h.franking += t.franking || 0;
    } else if (t.type === 'split' && t.ratio > 0) {
      h.shares *= t.ratio;
      for (const l of h.lots) l.shares *= t.ratio;
    } else if (t.type === 'move' && t.to_portfolio_id) {
      const moving = Math.min(t.shares, h.shares);
      const taken = takeLotsList(h, moving);
      const to = pos(t.to_portfolio_id, t.security_id);
      to.first = to.first || t.date; to.last = t.date;
      for (const l of taken) { to.lots.push(l); to.shares += l.shares; to.cost += l.cost; }
    }
  }
  for (const h of book.values()) {
    if (Math.abs(h.shares) < 1e-7) { h.shares = 0; h.lots = []; h.cost = 0; }
    h.cost = round(h.lots.reduce((a, l) => a + l.cost, 0));
    h.avg_price = h.shares > EPS ? h.cost / h.shares : 0; // cents per share
  }
  return [...book.values()];
}

function takeLotsList(h, shares) {
  let left = shares;
  const out = [];
  while (left > EPS && h.lots.length) {
    const l = h.lots[0];
    if (l.shares <= left + EPS) { out.push(l); left -= l.shares; h.lots.shift(); } else {
      const part = { shares: left, cost: l.cost * (left / l.shares), date: l.date };
      l.cost -= part.cost; l.shares -= left; out.push(part); left = 0;
    }
  }
  const moved = shares - Math.max(0, left);
  h.shares -= moved;
  h.cost = h.lots.reduce((a, l) => a + l.cost, 0);
  return out;
}
function takeLots(h, shares) {
  return takeLotsList(h, shares).reduce((a, l) => a + l.cost, 0);
}

// ---------- Prices ----------
// A price series: { dates: ['YYYY-MM-DD'...] ascending, closes: [number...] }.
// priceOn(series, date) -> the last close on or before date (null before the first).
export function priceOn(series, date) {
  if (!series || !series.dates.length) return null;
  const d = series.dates;
  if (date < d[0]) return null;
  let lo = 0, hi = d.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (d[mid] <= date) lo = mid; else hi = mid - 1;
  }
  return series.closes[lo];
}

// Walks forward through a series day by day (cheaper than a search per day).
function cursor(series) {
  let i = -1;
  return (date) => {
    if (!series) return null;
    const d = series.dates;
    while (i + 1 < d.length && d[i + 1] <= date) i++;
    return i >= 0 ? series.closes[i] : null;
  };
}

// ---------- Valuation and performance ----------
// ctx: {
//   trades, securities: Map(id -> { currency, split_adjusted }), prices: Map(id -> series),
//   fx: (currency) -> series of base-currency per 1 unit (null for base), base: 'AUD',
//   portfolios: Map(id -> { currency }), only: Set of portfolio ids (null = all)
// }
// Returns per-day rows from `from` to `to`: { date, value, inflow, outflow, invested, r, index }
// plus summary { ttwror, ttwror_pa, irr, gain, start_value, end_value, inflow, outflow, max_drawdown, ... }.
export function performance(ctx, from, to) {
  const only = ctx.only;
  const trades = sortTrades(ctx.trades.filter((t) => !only || only.has(t.portfolio_id) || (t.type === 'move' && only.has(t.to_portfolio_id))));
  const fxCur = new Map();
  const fxOn = (ccy, date) => {
    if (!ccy || ccy === ctx.base) return 1;
    if (!fxCur.has(ccy)) fxCur.set(ccy, cursor(ctx.fx(ccy)));
    const r = fxCur.get(ccy)(date);
    return r == null ? (ctx.fxLatest && ctx.fxLatest(ccy)) || 1 : r;
  };
  const priceCur = new Map();
  const splitsAfter = new Map(); // security -> [{date, ratio}]
  for (const t of trades) if (t.type === 'split' && t.ratio > 0) {
    if (!splitsAfter.has(t.security_id)) splitsAfter.set(t.security_id, []);
    splitsAfter.get(t.security_id).push({ date: t.date, ratio: t.ratio });
  }
  // Split-adjusted feeds report old prices divided by later splits: undo that.
  const unadjust = (sid, date) => {
    const sec = ctx.securities.get(sid);
    if (!sec || !sec.split_adjusted) return 1;
    let f = 1;
    for (const s of splitsAfter.get(sid) || []) if (s.date > date) f *= s.ratio;
    return f;
  };
  const held = new Map(); // `${p}|${s}` -> shares (only portfolios in scope)
  const inScope = (p) => !only || only.has(p);
  const lastPrice = new Map();
  const value = (date) => {
    let v = 0;
    for (const [k, shares] of held) {
      if (Math.abs(shares) < EPS) continue;
      const sid = k.slice(k.indexOf('|') + 1);
      if (!priceCur.has(sid)) priceCur.set(sid, cursor(ctx.prices.get(sid)));
      let p = priceCur.get(sid)(date);
      if (p == null) p = lastPrice.get(sid) ?? null; // no price yet: fall back to what was paid
      if (p == null) continue;
      const sec = ctx.securities.get(sid);
      v += shares * p * unadjust(sid, date) * 100 * fxOn(sec && sec.currency, date);
    }
    return v;
  };
  // Portfolio money -> base money on a day.
  const toBase = (t, cents) => cents * fxOn(ctx.portfolios.get(t.portfolio_id)?.currency, t.date);

  // Applies one trade to the holdings; returns the base-currency money in and out of the view.
  const apply = (t, d) => {
    let inflow = 0, outflow = 0;
    const k = `${t.portfolio_id}|${t.security_id}`;
    const mine = inScope(t.portfolio_id);
    if (t.security_id && (t.type === 'buy' || t.type === 'sell') && t.shares > EPS) {
      // Remember the trade price in security currency, for days without a quote.
      lastPrice.set(t.security_id, t.amount / 100 / t.shares / (t.fx || 1) / unadjust(t.security_id, t.date));
    }
    if (t.type === 'buy' || t.type === 'deliver_in') {
      if (mine) { held.set(k, (held.get(k) || 0) + t.shares); inflow += toBase(t, t.amount + (t.type === 'buy' ? (t.fees || 0) + (t.taxes || 0) : 0)); }
    } else if (t.type === 'sell' || t.type === 'deliver_out') {
      if (mine) { held.set(k, (held.get(k) || 0) - t.shares); outflow += toBase(t, t.type === 'sell' ? t.amount - (t.fees || 0) - (t.taxes || 0) : t.amount); }
    } else if (t.type === 'dividend') {
      if (mine) outflow += toBase(t, t.amount - (t.taxes || 0));
    } else if (t.type === 'fee') {
      if (mine) outflow -= toBase(t, t.amount + (t.fees || 0) + (t.taxes || 0));
    } else if (t.type === 'split' && t.ratio > 0) {
      for (const [kk, sh] of held) if (kk.endsWith('|' + t.security_id)) held.set(kk, sh * t.ratio);
    } else if (t.type === 'move' && t.to_portfolio_id) {
      const fromIn = inScope(t.portfolio_id), toIn = inScope(t.to_portfolio_id);
      const k2 = `${t.to_portfolio_id}|${t.security_id}`;
      if (fromIn) held.set(k, (held.get(k) || 0) - t.shares);
      if (toIn) held.set(k2, (held.get(k2) || 0) + t.shares);
      if (fromIn !== toIn) {
        // Between a portfolio in view and one outside it: a transfer at market value.
        const sec = ctx.securities.get(t.security_id);
        const p = priceOn(ctx.prices.get(t.security_id), d) ?? lastPrice.get(t.security_id) ?? 0;
        const mv = t.shares * p * unadjust(t.security_id, d) * 100 * fxOn(sec && sec.currency, d);
        if (toIn) inflow += mv; else outflow += mv;
      }
    }
    return [inflow, outflow];
  };

  let ti = 0;
  const before = addDays(from, -1);
  while (ti < trades.length && trades[ti].date <= before) apply(trades[ti], trades[ti++].date);
  const startValue = value(before);
  const rows = [];
  const flows = []; // for IRR: [date, cents] (+ = money put in)
  if (startValue) flows.push([before, startValue]);
  let prevValue = startValue, index = 1, peak = 1, maxDD = 0, totIn = 0, totOut = 0, invested = startValue;
  for (let d = from; d <= to; d = addDays(d, 1)) {
    let inflow = 0, outflow = 0;
    while (ti < trades.length && trades[ti].date <= d) {
      const [i, o] = apply(trades[ti++], d);
      inflow += i; outflow += o;
    }
    const v = value(d);
    const denom = prevValue + inflow;
    const r = denom > 0.5 ? (v + outflow) / denom - 1 : 0;
    index *= 1 + r;
    peak = Math.max(peak, index);
    maxDD = Math.min(maxDD, index / peak - 1);
    totIn += inflow; totOut += outflow; invested += inflow - outflow;
    if (inflow || outflow) flows.push([d, inflow - outflow]);
    rows.push({ date: d, value: round(v), inflow: round(inflow), outflow: round(outflow), invested: round(invested), r, index, drawdown: index / peak - 1 });
    prevValue = v;
  }
  const endValue = rows.length ? rows[rows.length - 1].value : 0;
  const days = Math.max(1, rows.length);
  const ttwror = index - 1;
  const ttwrorPa = days >= 365 ? Math.pow(index, 365 / days) - 1 : ttwror;
  const irrFlows = flows.map(([d, c]) => [d, -c]);
  if (rows.length) irrFlows.push([to, endValue]);
  const irr = xirr(irrFlows);
  return {
    rows,
    summary: {
      start_value: round(startValue), end_value: endValue, inflow: round(totIn), outflow: round(totOut),
      gain: round(endValue - startValue - totIn + totOut), ttwror, ttwror_pa: ttwrorPa, irr, max_drawdown: maxDD, days,
    },
  };
}

// Money-weighted return (annual) from dated cash flows [[date, cents], ...]
// (+ = money to the investor). Null when it can't be solved.
export function xirr(flows) {
  const f = flows.filter(([, c]) => Math.abs(c) > 0.5);
  if (f.length < 2 || !f.some(([, c]) => c > 0) || !f.some(([, c]) => c < 0)) return null;
  const t0 = Date.parse(f[0][0] + 'T00:00:00Z');
  const ts = f.map(([d, c]) => [(Date.parse(d + 'T00:00:00Z') - t0) / 864e5 / 365, c]);
  const npv = (r) => ts.reduce((a, [t, c]) => a + c / Math.pow(1 + r, t), 0);
  // Bisection on a wide bracket: slow but never runs away.
  let lo = -0.9999, hi = 10;
  let flo = npv(lo), fhi = npv(hi);
  if (!Number.isFinite(flo) || !Number.isFinite(fhi) || flo * fhi > 0) {
    // Try a smaller bracket before giving up.
    hi = 1; fhi = npv(hi);
    if (flo * fhi > 0) return null;
  }
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2, fm = npv(mid);
    if (Math.abs(fm) < 1e-6 || hi - lo < 1e-9) return mid;
    if (flo * fm < 0) { hi = mid; fhi = fm; } else { lo = mid; flo = fm; }
  }
  return (lo + hi) / 2;
}

// Price return of one series between two dates (for a benchmark line): index per day.
export function seriesIndex(series, from, to) {
  const out = [];
  const at = cursor(series);
  let first = null;
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const p = at(d);
    if (p != null && first == null) first = p;
    out.push({ date: d, index: first ? p / first : 1 });
  }
  return out;
}

// Returns per calendar month from daily rows: [{ month, r }].
export function monthlyReturns(rows) {
  const out = [];
  let cur = null, idx = 1;
  for (const row of rows) {
    const m = row.date.slice(0, 7);
    if (m !== cur) { if (cur) out.push({ month: cur, r: idx - 1 }); cur = m; idx = 1; }
    idx *= 1 + row.r;
  }
  if (cur) out.push({ month: cur, r: idx - 1 });
  return out;
}

// ---------- Periods ----------
// Australian financial year runs 1 July to 30 June.
export function periodRange(key, today, firstDate) {
  const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7));
  const fyStart = m >= 7 ? y : y - 1;
  const ago = (days) => addDays(today, -days);
  switch (key) {
    case '1m': return [ago(30), today];
    case '3m': return [ago(91), today];
    case '6m': return [ago(182), today];
    case 'ytd': return [`${y}-01-01`, today];
    case 'fy': return [`${fyStart}-07-01`, today];
    case 'lfy': return [`${fyStart - 1}-07-01`, `${fyStart}-06-30`];
    case '1y': return [ago(365), today];
    case '3y': return [ago(365 * 3 + 1), today];
    case '5y': return [ago(365 * 5 + 1), today];
    default: return [firstDate || ago(365), today];
  }
}
export const PERIODS = [['1m', '1M'], ['3m', '3M'], ['6m', '6M'], ['ytd', 'YTD'], ['fy', 'This FY'], ['lfy', 'Last FY'], ['1y', '1Y'], ['3y', '3Y'], ['5y', '5Y'], ['all', 'All']];

// Financial year label for a date: '2025-26' for 2025-07-01..2026-06-30.
export function fyOf(date) {
  const y = Number(date.slice(0, 4)), m = Number(date.slice(5, 7));
  const s = m >= 7 ? y : y - 1;
  return `${s}-${String((s + 1) % 100).padStart(2, '0')}`;
}

// Realised gains per sale, FIFO, with the holding period (for the CGT discount: more than
// 12 months). Returns [{ trade, security_id, portfolio_id, date, proceeds, cost, gain, long }].
export function realisedSales(trades) {
  const lots = new Map();
  const out = [];
  for (const t of sortTrades(trades)) {
    if (!t.security_id) continue;
    const k = `${t.portfolio_id}|${t.security_id}`;
    if (!lots.has(k)) lots.set(k, []);
    const L = lots.get(k);
    if (t.type === 'buy' || t.type === 'deliver_in') L.push({ shares: t.shares, cost: t.amount + (t.type === 'buy' ? (t.fees || 0) + (t.taxes || 0) : 0), date: t.date });
    else if (t.type === 'split' && t.ratio > 0) {
      for (const [kk, LL] of lots) if (kk.endsWith('|' + t.security_id)) for (const l of LL) l.shares *= t.ratio;
    } else if (t.type === 'move' && t.to_portfolio_id) {
      const k2 = `${t.to_portfolio_id}|${t.security_id}`;
      if (!lots.has(k2)) lots.set(k2, []);
      let left = t.shares;
      while (left > EPS && L.length) {
        const l = L[0];
        if (l.shares <= left + EPS) { lots.get(k2).push(L.shift()); left -= l.shares; } else {
          const c = l.cost * (left / l.shares);
          lots.get(k2).push({ shares: left, cost: c, date: l.date });
          l.cost -= c; l.shares -= left; left = 0;
        }
      }
    } else if (t.type === 'sell' || t.type === 'deliver_out') {
      let left = t.shares;
      const proceeds = t.type === 'sell' ? t.amount - (t.fees || 0) - (t.taxes || 0) : t.amount;
      while (left > EPS && L.length) {
        const l = L[0];
        const take = Math.min(left, l.shares);
        const cost = l.cost * (take / l.shares);
        const part = proceeds * (take / t.shares);
        if (t.type === 'sell') {
          const long = addDays(l.date, 365) < t.date;
          out.push({ trade: t.id, security_id: t.security_id, portfolio_id: t.portfolio_id, date: t.date, bought: l.date, shares: take, proceeds: round(part), cost: round(cost), gain: round(part - cost), long });
        }
        l.shares -= take; l.cost -= cost; left -= take;
        if (l.shares <= EPS) L.shift();
      }
    }
  }
  return out;
}

// ---------- Allocation and rebalancing ----------
// classes: [{ id, parent_id, name, target }] where target is the share of the parent (0..1).
// values: Map(class id -> base cents assigned directly). Returns rows with total value,
// actual share, target share of the whole, and the amount to buy (+) or sell (-).
export function rebalance(classes, values, total = null) {
  const kids = new Map();
  for (const c of classes) {
    const p = c.parent_id || '';
    if (!kids.has(p)) kids.set(p, []);
    kids.get(p).push(c);
  }
  const sum = new Map();
  const walk = (id) => {
    let v = values.get(id) || 0;
    for (const k of kids.get(id) || []) v += walk(k.id);
    sum.set(id, v);
    return v;
  };
  let whole = 0;
  for (const top of kids.get('') || []) whole += walk(top.id);
  if (total == null) total = whole;
  const out = [];
  const visit = (id, depth, parentTarget) => {
    for (const c of kids.get(id) || []) {
      const t = c.target == null ? null : Number(c.target);
      const targetAbs = t == null || parentTarget == null ? null : parentTarget * t;
      const v = sum.get(c.id) || 0;
      out.push({
        id: c.id, name: c.name, depth, value: round(v), actual: total ? v / total : 0,
        target: targetAbs, delta: targetAbs == null ? null : round(targetAbs * total - v), leaf: !(kids.get(c.id) || []).length,
      });
      visit(c.id, depth + 1, targetAbs);
    }
  };
  visit('', 0, 1);
  return { rows: out, total: round(total), assigned: round(whole) };
}

// Is this security's market open now (plus ~20 minutes for delayed prices)? Crypto: always.
// [time zone, open, close] in minutes after local midnight, weekdays.
const MARKETS = {
  AU: ['Australia/Sydney', 600, 980], US: ['America/New_York', 570, 960], CA: ['America/Toronto', 570, 960],
  GB: ['Europe/London', 480, 990], EU: ['Europe/Berlin', 540, 1050], NZ: ['Pacific/Auckland', 600, 1005],
  JP: ['Asia/Tokyo', 540, 930], HK: ['Asia/Hong_Kong', 570, 970], SG: ['Asia/Singapore', 540, 1020],
};
const SUFFIX = { AX: 'AU', AU: 'AU', L: 'GB', LON: 'GB', TO: 'CA', V: 'CA', NZ: 'NZ', T: 'JP', HK: 'HK', SI: 'SG', DE: 'EU', F: 'EU', PA: 'EU', AS: 'EU', MI: 'EU', MC: 'EU', SW: 'EU', US: 'US' };
const CCY_MARKET = { AUD: 'AU', USD: 'US', CAD: 'CA', GBP: 'GB', GBp: 'GB', EUR: 'EU', CHF: 'EU', NZD: 'NZ', JPY: 'JP', HKD: 'HK', SGD: 'SG' };
export function marketOf(s) {
  const t = String(s.feed_ticker || s.ticker || '');
  const m = t.match(/\.([A-Z]+)$/);
  if (m && SUFFIX[m[1]]) return SUFFIX[m[1]];
  return CCY_MARKET[s.currency] || null;
}
export function marketOpen(s, now = new Date()) {
  if (s.kind === 'crypto' || s.feed === 'coingecko') return true;
  if (s.kind === 'fx' || s.feed === 'manual' || s.feed === 'frankfurter') return false;
  const m = MARKETS[marketOf(s)];
  if (!m) return false;
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: m[0], weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now).map((x) => [x.type, x.value]));
  if (parts.weekday === 'Sat' || parts.weekday === 'Sun') return false;
  const mins = Number(parts.hour) * 60 + Number(parts.minute);
  return mins >= m[1] && mins <= m[2] + 20;
}
