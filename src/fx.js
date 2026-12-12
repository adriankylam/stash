// Exchange rates for accounts in other currencies. Reports and budgets are in the base
// currency (AUD by default); a transaction in another currency gets its base amount on the
// day it is written. Rates come from Frankfurter (European Central Bank reference rates,
// free, no key), at most once a day and only when an account uses another currency.
// Rates set by hand in Settings win over fetched ones.
//
// meta 'fx' = { base: 'AUD', date: 'YYYY-MM-DD', rates: { USD: 0.65, ... } } where
// 1 unit of base = rate units of the other currency.

export const FX_URL = 'https://api.frankfurter.dev/v1/latest';

export async function loadFx(env) {
  const rows = (await env.DB.prepare(`SELECT key, value FROM meta WHERE key IN ('fx', 'fx_manual', 'base_currency')`).all()).results;
  const get = (k) => { const r = rows.find((x) => x.key === k); return r ? r.value : null; };
  let fx = {};
  let manual = {};
  try { fx = JSON.parse(get('fx') || '{}'); } catch { fx = {}; }
  try { manual = JSON.parse(get('fx_manual') || '{}'); } catch { manual = {}; }
  const base = get('base_currency') || 'AUD';
  const rates = fx.base === base ? { ...(fx.rates || {}) } : {};
  for (const [k, v] of Object.entries(manual)) if (Number(v) > 0) rates[k] = Number(v);
  return { base, date: fx.base === base ? fx.date || null : null, rates, manual };
}

// Cents in `currency` -> cents in the base currency. Unknown rate: the amount as is (the
// page warns about accounts with no rate).
export function baseAmount(amount, currency, fx) {
  if (!currency || currency === fx.base) return amount;
  const r = fx.rates[currency];
  return r > 0 ? Math.round(amount / r) : amount;
}

// Fetch fresh rates if any account uses another currency and today's aren't in yet.
export async function refreshFx(env, today, { fetchFn = fetch } = {}) {
  const fx = await loadFx(env);
  if (fx.date === today) return fx;
  const { results } = await env.DB.prepare('SELECT DISTINCT currency FROM accounts WHERE currency != ?').bind(fx.base).all();
  const need = results.map((r) => r.currency).filter((c) => /^[A-Z]{3}$/.test(c));
  if (!need.length) return fx;
  try {
    const res = await fetchFn(`${FX_URL}?base=${encodeURIComponent(fx.base)}&symbols=${need.map(encodeURIComponent).join(',')}`, { headers: { accept: 'application/json' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    const rates = {};
    for (const [k, v] of Object.entries(body.rates || {})) if (/^[A-Z]{3}$/.test(k) && Number(v) > 0) rates[k] = Number(v);
    const value = JSON.stringify({ base: fx.base, date: today, source_date: body.date || null, rates });
    await env.DB.prepare(`INSERT INTO meta (key, value) VALUES ('fx', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(value).run();
    return loadFx(env);
  } catch (err) {
    console.error('exchange rates fetch failed', String(err && err.message || err));
    return fx;
  }
}
