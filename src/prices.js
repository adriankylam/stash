// Price feeds for securities. Each feed returns daily closes as [['YYYY-MM-DD', close], ...]
// in the security's own currency, oldest first.
//
//   yahoo       Yahoo Finance chart data. No key. ASX tickers end in .AX (BHP.AX), indices
//               start with ^ (^AXJO). Closes are split-adjusted (not dividend-adjusted).
//   eodhd       EOD Historical Data, needs the EODHD_KEY secret (free: 20 calls a day).
//               ASX tickers end in .AU (BHP.AU).
//   alphavantage  Alpha Vantage, needs ALPHAVANTAGE_KEY (free: 25 calls a day, last 100 days).
//   coingecko   Crypto by CoinGecko coin id (bitcoin), priced in the security's currency.
//   frankfurter Exchange rates (European Central Bank): the ticker is the currency code, the
//               price is the base currency per 1 unit. Used for foreign shares.
//   manual      No feed: prices typed in or imported from a CSV.
//
// Prices are kept one row per security and year (price_years.data = {"MM-DD": close}), so a
// 20-year history is 20 small rows to read, not 5,000.
import { isDate, addDays } from '../public/assets/dates.js';

export const FEEDS = ['yahoo', 'eodhd', 'alphavantage', 'coingecko', 'frankfurter', 'manual'];
const UA = 'Mozilla/5.0 (compatible; Stash personal finance)';

class FeedError extends Error {
  constructor(message) { super(message); this.code = 'feed_error'; }
}

async function getJson(url, headers = {}) {
  let res;
  try {
    res = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json', ...headers } });
  } catch (err) {
    throw new FeedError(`Couldn't reach ${new URL(url).host}: ${err.message}`);
  }
  if (res.status === 429) throw new FeedError(`${new URL(url).host} says too many requests; try again later`);
  if (!res.ok) {
    // Yahoo explains a bad ticker in the body ("symbol may be delisted").
    const why = await res.json().then((d) => d && d.chart && d.chart.error && d.chart.error.description).catch(() => null);
    throw new FeedError(why ? `${new URL(url).host}: ${why}` : `${new URL(url).host} answered ${res.status}`);
  }
  try { return await res.json(); } catch { throw new FeedError(`${new URL(url).host} sent something that isn't JSON`); }
}

const toUnix = (date) => Math.floor(Date.parse(date + 'T00:00:00Z') / 1000);
// A UTC timestamp to the exchange's local date, using its offset from UTC in seconds.
const localDate = (ts, offset) => new Date((ts + (offset || 0)) * 1000).toISOString().slice(0, 10);
const clean = (rows) => {
  const by = new Map();
  for (const [d, c] of rows) if (isDate(d) && Number.isFinite(c) && c > 0) by.set(d, c);
  return [...by.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1));
};

async function yahoo(sec, from, to) {
  const sym = encodeURIComponent(sec.feed_ticker || sec.ticker);
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${sym}?period1=${toUnix(from)}&period2=${toUnix(addDays(to, 1))}&interval=1d&events=split%2Cdiv&includeAdjustedClose=false`;
  const data = await getJson(url);
  const r = data && data.chart && data.chart.result && data.chart.result[0];
  if (!r) {
    const e = data && data.chart && data.chart.error;
    throw new FeedError(e && e.description ? `Yahoo: ${e.description}` : `Yahoo has no data for ${sec.feed_ticker || sec.ticker}`);
  }
  const ts = r.timestamp || [];
  const closes = (r.indicators && r.indicators.quote && r.indicators.quote[0] && r.indicators.quote[0].close) || [];
  const off = r.meta && r.meta.gmtoffset;
  const rows = ts.map((t, i) => [localDate(t, off), closes[i]]);
  // Today's live price, when the market is open.
  const m = r.meta || {};
  if (m.regularMarketPrice && m.regularMarketTime) rows.push([localDate(m.regularMarketTime, off), m.regularMarketPrice]);
  const events = r.events || {};
  // London quotes in pence (GBp) and the like: turn them into whole currency units.
  const scale = m.currency === 'GBp' || m.currency === 'ZAc' || m.currency === 'ILA' ? 0.01 : 1;
  return {
    rows: clean(rows).map(([d, c]) => [d, c * scale]),
    currency: m.currency ? fixCurrency(m.currency) : null,
    name: m.longName || m.shortName || null,
    exchange: m.fullExchangeName || m.exchangeName || null,
    splits: Object.values(events.splits || {}).map((s) => ({ date: localDate(s.date, off), ratio: s.numerator / s.denominator })),
    dividends: Object.values(events.dividends || {}).map((d) => ({ date: localDate(d.date, off), amount: d.amount * scale })),
  };
}
const fixCurrency = (c) => ({ GBp: 'GBP', ZAc: 'ZAR', ILA: 'ILS' }[c] || c);

async function eodhd(sec, from, to, env) {
  if (!env.EODHD_KEY) throw new FeedError('Add the EODHD_KEY secret to use EODHD');
  const sym = (sec.feed_ticker || sec.ticker).replace(/\.AX$/i, '.AU');
  const url = `https://eodhd.com/api/eod/${encodeURIComponent(sym)}?api_token=${encodeURIComponent(env.EODHD_KEY)}&fmt=json&period=d&from=${from}&to=${to}`;
  const data = await getJson(url);
  if (!Array.isArray(data)) throw new FeedError('EODHD: no data');
  return { rows: clean(data.map((r) => [r.date, Number(r.close)])) };
}

async function alphavantage(sec, from, to, env) {
  if (!env.ALPHAVANTAGE_KEY) throw new FeedError('Add the ALPHAVANTAGE_KEY secret to use Alpha Vantage');
  const sym = sec.feed_ticker || sec.ticker;
  const url = `https://www.alphavantage.co/query?function=TIME_SERIES_DAILY&symbol=${encodeURIComponent(sym)}&outputsize=compact&apikey=${encodeURIComponent(env.ALPHAVANTAGE_KEY)}`;
  const data = await getJson(url);
  const s = data && data['Time Series (Daily)'];
  if (!s) throw new FeedError(`Alpha Vantage: ${(data && (data.Note || data.Information || data['Error Message'])) || 'no data'}`);
  return { rows: clean(Object.entries(s).filter(([d]) => d >= from && d <= to).map(([d, v]) => [d, Number(v['4. close'])])) };
}

async function coingecko(sec, from, to) {
  const id = encodeURIComponent((sec.feed_ticker || sec.ticker).toLowerCase());
  const days = Math.min(365, Math.max(1, Math.ceil((Date.parse(to) - Date.parse(from)) / 864e5) + 1));
  const url = `https://api.coingecko.com/api/v3/coins/${id}/market_chart?vs_currency=${encodeURIComponent(sec.currency.toLowerCase())}&days=${days}&interval=daily`;
  const data = await getJson(url);
  if (!data || !Array.isArray(data.prices)) throw new FeedError('CoinGecko: no data');
  return { rows: clean(data.prices.map(([ms, p]) => [new Date(ms).toISOString().slice(0, 10), p])) };
}

async function frankfurter(sec, from, to, env, baseCcy) {
  const ccy = (sec.feed_ticker || sec.ticker).toUpperCase();
  const url = `https://api.frankfurter.dev/v1/${from}..${to}?base=${encodeURIComponent(ccy)}&symbols=${encodeURIComponent(baseCcy)}`;
  const data = await getJson(url);
  if (!data || !data.rates) throw new FeedError('Frankfurter: no rates');
  return { rows: clean(Object.entries(data.rates).map(([d, r]) => [d, Number(r[baseCcy])])) };
}

export async function fetchPrices(sec, from, to, env, baseCcy = 'AUD') {
  switch (sec.feed) {
    case 'yahoo': return yahoo(sec, from, to);
    case 'eodhd': return eodhd(sec, from, to, env);
    case 'alphavantage': return alphavantage(sec, from, to, env);
    case 'coingecko': return coingecko(sec, from, to);
    case 'frankfurter': return frankfurter(sec, from, to, env, baseCcy);
    default: return { rows: [] };
  }
}

// Search Yahoo (shares, ETFs, funds, indices) and CoinGecko (crypto) for "add a security".
export async function searchSecurities(q) {
  const out = [];
  const [y, c] = await Promise.allSettled([
    getJson(`https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=12&newsCount=0&listsCount=0`),
    getJson(`https://api.coingecko.com/api/v3/search?query=${encodeURIComponent(q)}`),
  ]);
  if (y.status === 'fulfilled') {
    for (const r of (y.value && y.value.quotes) || []) {
      if (!r.symbol) continue;
      out.push({
        feed: 'yahoo', ticker: r.symbol, name: r.longname || r.shortname || r.symbol, exchange: r.exchDisp || r.exchange || '',
        kind: { EQUITY: 'share', ETF: 'etf', MUTUALFUND: 'fund', INDEX: 'index', CRYPTOCURRENCY: 'crypto', CURRENCY: 'other' }[r.quoteType] || 'other',
      });
    }
  }
  if (c.status === 'fulfilled') {
    for (const r of ((c.value && c.value.coins) || []).slice(0, 5)) out.push({ feed: 'coingecko', ticker: r.id, name: `${r.name} (${r.symbol})`, exchange: 'CoinGecko', kind: 'crypto' });
  }
  if (!out.length && y.status === 'rejected' && c.status === 'rejected') throw y.reason;
  return out;
}

// ---------- Storage ----------
// Merges closes into the yearly rows. Returns statements.
export async function storePrices(db, securityId, rows) {
  const byYear = new Map();
  for (const [d, c] of rows) {
    const y = Number(d.slice(0, 4));
    if (!byYear.has(y)) byYear.set(y, {});
    byYear.get(y)[d.slice(5)] = Math.round(c * 1e6) / 1e6;
  }
  if (!byYear.size) return [];
  const years = [...byYear.keys()];
  const old = (await db.prepare(`SELECT year, data FROM price_years WHERE security_id = ? AND year IN (${years.map(() => '?').join(',')})`).bind(securityId, ...years).all()).results;
  const oldBy = new Map(old.map((r) => [r.year, JSON.parse(r.data)]));
  return years.map((y) => {
    const merged = { ...(oldBy.get(y) || {}), ...byYear.get(y) };
    const sorted = Object.fromEntries(Object.entries(merged).sort((a, b) => (a[0] < b[0] ? -1 : 1)));
    return db.prepare('INSERT INTO price_years (security_id, year, data) VALUES (?, ?, ?) ON CONFLICT(security_id, year) DO UPDATE SET data = excluded.data')
      .bind(securityId, y, JSON.stringify(sorted));
  });
}

// Reads a price history as { dates, closes } (from a date, optional).
export async function readPrices(db, ids, from = null) {
  const out = {};
  if (!ids.length) return out;
  const fromYear = from ? Number(from.slice(0, 4)) : 0;
  for (let i = 0; i < ids.length; i += 50) {
    const chunk = ids.slice(i, i + 50);
    const { results } = await db.prepare(`SELECT security_id, year, data FROM price_years WHERE security_id IN (${chunk.map(() => '?').join(',')}) AND year >= ? ORDER BY security_id, year`)
      .bind(...chunk, fromYear).all();
    for (const r of results) {
      const s = out[r.security_id] || (out[r.security_id] = { dates: [], closes: [] });
      for (const [md, c] of Object.entries(JSON.parse(r.data))) { s.dates.push(`${r.year}-${md}`); s.closes.push(c); }
    }
  }
  return out;
}
