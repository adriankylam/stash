// Parsing broker CSV files into trade rows. No DOM here, so the tests can load it.
import { parseDate } from './parse.js';

export const FIELDS = {
  date: ['trade date', 'date', 'transaction date', 'datum', 'effective date', 'time', 'settlement date', 'payment date', 'pay date'],
  type: ['type', 'action', 'side', 'transaction type', 'buy/sell', 'buy / sell', 'typ', 'activity', 'order type', 'trade type', 'transaction'],
  ticker: ['code', 'ticker', 'symbol', 'ticker symbol', 'asx code', 'security code', 'instrument code', 'stock code', 'market code', 'instrument'],
  isin: ['isin'],
  name: ['name', 'security name', 'security', 'company', 'company name', 'stock name', 'instrument name', 'fund', 'wertpapiername'],
  shares: ['quantity', 'units', 'shares', 'qty', 'volume', 'no of units', 'number of shares', 'unit quantity', 'stück', 'amount of shares'],
  price: ['price', 'unit price', 'average price', 'avg price', 'trade price', 'price per share', 'share price', 'execution price', 'quote', 'kurs', 'effective price'],
  amount: ['consideration', 'gross amount', 'trade value', 'value', 'gross value', 'gross', 'market value', 'amount', 'betrag', 'dividend amount', 'distribution amount'],
  total: ['total', 'net amount', 'net transaction value', 'net value', 'settlement amount', 'total amount', 'total value', 'net'],
  fees: ['brokerage', 'fees', 'fee', 'commission', 'brokerage fee', 'gebühren', 'transaction fee', 'brokerage (inc gst)', 'brokerage incl gst'],
  taxes: ['taxes', 'tax', 'withholding tax', 'steuern', 'tax withheld', 'withholding'],
  franking: ['franking', 'franking credit', 'franking credits', 'imputation credit', 'imputation credits'],
  currency: ['currency', 'transaction currency', 'ccy', 'trade currency', 'currency gross amount'],
  fx: ['exchange rate', 'fx rate', 'fx'],
  note: ['note', 'notes', 'comment', 'comments', 'reference', 'confirmation number', 'order id'],
};
const LABEL = { date: 'Date', type: 'Type', ticker: 'Ticker', isin: 'ISIN', name: 'Name', shares: 'Shares', price: 'Price', amount: 'Amount', total: 'Total (with fees)', fees: 'Fees', taxes: 'Tax', franking: 'Franking credits', currency: 'Currency', fx: 'Exchange rate', note: 'Note' };

export const low = (s) => String(s || '').toLowerCase().replace(/[ ]/g, ' ').replace(/\(\$?[a-z]{0,3}\)|\$|\*/g, '').replace(/\s+/g, ' ').trim();

// "1,234.5678", "$12.30", "(12.30)", "-5", "1.234,56" -> number (null when unreadable).
export function parseNum(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  s = s.replace(/[A-Z]{3}\s*/g, '').replace(/[$\s€£¥]/g, '');
  if (s.startsWith('-')) { neg = true; s = s.slice(1); }
  if (s.startsWith('+')) s = s.slice(1);
  if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(s) || /^\d+,\d+$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
  else s = s.replace(/,/g, '');
  if (!/^\d*\.?\d+$/.test(s)) return null;
  return neg ? -Number(s) : Number(s);
}

export function guessType(text, shares) {
  const t = String(text || '').toLowerCase().trim();
  if (/drp|reinvest/.test(t)) return 'buy';
  if (/inbound|transfer in|einlieferung|deliver(y)? in|off.?market in|^in$/.test(t)) return 'deliver_in';
  if (/outbound|transfer out|auslieferung|deliver(y)? out|off.?market out|^out$/.test(t)) return 'deliver_out';
  if (/split/.test(t)) return 'split';
  if (/^(b|buy|bought|purchase|kauf)\b|buy|purchase/.test(t)) return 'buy';
  if (/^(s|sell|sold|sale|verkauf)\b|sell|sold/.test(t)) return 'sell';
  if (/div|distribution|ausschüttung|dividende|income/.test(t)) return 'dividend';
  if (/fee|gebühr|charge/.test(t)) return 'fee';
  if (!t && shares != null) return shares < 0 ? 'sell' : 'buy';
  return null;
}

// Which column holds which field, from the header row.
export function detectColumns(header) {
  const cols = header.map(low);
  const map = {};
  const used = new Set();
  for (const [field, names] of Object.entries(FIELDS)) {
    for (const n of names) {
      const i = cols.findIndex((c, k) => !used.has(k) && c === n);
      if (i >= 0) { map[field] = i; used.add(i); break; }
    }
  }
  // Looser second pass: a header that starts with a known name ("Brokerage (inc GST)").
  for (const [field, names] of Object.entries(FIELDS)) {
    if (map[field] != null) continue;
    const i = cols.findIndex((c, k) => !used.has(k) && names.some((n) => n.length > 3 && c.startsWith(n)));
    if (i >= 0) { map[field] = i; used.add(i); }
  }
  return map;
}

// CommSec's account statement: "B 100 BHP @ 45.120000" in Details, money in Debit/Credit.
export function parseCommSec(rows) {
  const head = rows[0].map(low);
  const di = head.indexOf('date'), de = head.indexOf('details'), deb = head.findIndex((c) => c.startsWith('debit')), cre = head.findIndex((c) => c.startsWith('credit')), ref = head.indexOf('reference');
  const out = [];
  for (const r of rows.slice(1)) {
    const m = String(r[de] || '').match(/^\s*([BS])\s+([\d,]+(?:\.\d+)?)\s+([A-Z0-9.]+)\s+@\s+([\d.,]+)/i);
    if (!m) continue;
    const shares = parseNum(m[2]), price = parseNum(m[4]);
    const gross = Math.round(shares * price * 100);
    const debit = Math.round(Math.abs(parseNum(r[deb]) || 0) * 100), credit = Math.round(Math.abs(parseNum(r[cre]) || 0) * 100);
    const buy = m[1].toUpperCase() === 'B';
    const fees = buy ? Math.max(0, debit - gross) : Math.max(0, gross - credit);
    out.push({ date: parseDate(r[di], 'dmy'), type: buy ? 'buy' : 'sell', ticker: m[3].toUpperCase(), shares, price, amount: gross, fees, note: ref >= 0 ? `CommSec ${r[ref]}` : 'CommSec' });
  }
  return out;
}

// Rows of the file + column map -> trade rows for the server (money in cents).
export function rowsFromMap(rows, map, { order = 'dmy', currency = null } = {}) {
  const get = (r, f) => (map[f] == null || map[f] === '' ? '' : r[Number(map[f])]);
  const out = [];
  for (const [line, r] of rows.slice(1).entries()) {
    if (!r.some((c) => String(c).trim())) continue;
    const sharesRaw = parseNum(get(r, 'shares'));
    const type = guessType(get(r, 'type'), sharesRaw);
    const rawDate = String(get(r, 'date')).trim().slice(0, 10).includes('-') && /^\d{4}-/.test(String(get(r, 'date')).trim()) ? String(get(r, 'date')).trim().slice(0, 10) : get(r, 'date');
    const date = parseDate(rawDate, /^\d{4}-/.test(String(rawDate)) ? 'ymd' : order);
    if (!type || !date) { out.push({ line: line + 2, skip: !type ? `Type "${get(r, 'type')}" not recognised` : 'No date' }); continue; }
    const shares = sharesRaw == null ? 0 : Math.abs(sharesRaw);
    const price = parseNum(get(r, 'price'));
    const fx = parseNum(get(r, 'fx'));
    const amountRaw = parseNum(get(r, 'amount'));
    const totalRaw = parseNum(get(r, 'total'));
    let amount = amountRaw != null ? Math.round(Math.abs(amountRaw) * 100) : price != null ? Math.round(shares * Math.abs(price) * (fx || 1) * 100) : totalRaw != null ? Math.round(Math.abs(totalRaw) * 100) : 0;
    let fees = parseNum(get(r, 'fees'));
    fees = fees == null ? null : Math.round(Math.abs(fees) * 100);
    if (fees == null && totalRaw != null && amount && (type === 'buy' || type === 'sell')) fees = Math.max(0, type === 'buy' ? Math.round(Math.abs(totalRaw) * 100) - amount : amount - Math.round(Math.abs(totalRaw) * 100));
    const taxes = parseNum(get(r, 'taxes'));
    const franking = parseNum(get(r, 'franking'));
    const ccy = String(get(r, 'currency') || '').trim().toUpperCase();
    out.push({
      line: line + 2, date, type, ticker: String(get(r, 'ticker') || '').trim(), isin: String(get(r, 'isin') || '').trim(), name: String(get(r, 'name') || '').trim(),
      shares, price, amount, fees: fees || 0, taxes: taxes == null ? 0 : Math.round(Math.abs(taxes) * 100), franking: franking == null ? 0 : Math.round(Math.abs(franking) * 100),
      currency: /^[A-Z]{3}$/.test(ccy) ? ccy : currency, fx: fx && fx > 0 ? fx : null, note: String(get(r, 'note') || '').trim(),
    });
  }
  return out;
}

