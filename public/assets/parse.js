// Reading bank files in the page (nothing is uploaded until you press Import): CSV with a
// column layout per bank, OFX/QFX, QIF, and Firefly III's CSV export. Every reader returns
// rows of { date: 'YYYY-MM-DD', amount: signed cents (negative = money out), payee,
// description, external_id?, pending? }.

// ---------- CSV ----------
export function parseCSV(text) {
  const s = String(text).replace(/^﻿/, '');
  const delim = guessDelimiter(s);
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (q) {
      if (ch === '"') { if (s[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((c) => c.trim() !== '')) rows.push(row);
      row = [];
    } else cell += ch;
  }
  row.push(cell);
  if (row.some((c) => c.trim() !== '')) rows.push(row);
  return rows.map((r) => r.map((c) => c.trim()));
}

function guessDelimiter(s) {
  const line = s.split(/\r?\n/).find((l) => l.trim()) || '';
  const counts = [',', ';', '\t', '|'].map((d) => [d, line.split(d).length]);
  counts.sort((a, b) => b[1] - a[1]);
  return counts[0][1] > 1 ? counts[0][0] : ',';
}

// ---------- Dates and amounts ----------
const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12 };
const pad = (n) => String(n).padStart(2, '0');
const year = (y) => { const n = Number(y); return n < 100 ? (n > 70 ? 1900 + n : 2000 + n) : n; };
function valid(y, m, d) {
  if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCMonth() === m - 1 ? `${y}-${pad(m)}-${pad(d)}` : null;
}

// order: 'dmy' (Australian banks), 'mdy' or 'ymd'. Also reads "01 Dec 2026", "1-Dec-26",
// ISO dates with a time, and OFX's 20261201120000.
export function parseDate(raw, order = 'dmy') {
  const s = String(raw || '').trim();
  let m;
  if ((m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s))) return valid(+m[1], +m[2], +m[3]);
  if ((m = /^(\d{4})(\d{2})(\d{2})/.exec(s))) return valid(+m[1], +m[2], +m[3]);
  if ((m = /^(\d{1,2})[\s\-/.]([A-Za-z]{3,4})[A-Za-z]*[\s\-/.,]+(\d{2,4})/.exec(s))) return MON[m[2].toLowerCase()] ? valid(year(m[3]), MON[m[2].toLowerCase()], +m[1]) : null;
  if ((m = /^([A-Za-z]{3,4})[A-Za-z]*[\s\-/.]+(\d{1,2}),?[\s\-/.]+(\d{2,4})/.exec(s))) return MON[m[1].toLowerCase()] ? valid(year(m[3]), MON[m[1].toLowerCase()], +m[2]) : null;
  if ((m = /^(\d{1,4})[/.\-'](\d{1,2})[/.\-'](\d{1,4})/.exec(s))) {
    const [a, b, c] = [m[1], +m[2], m[3]];
    if (a.length === 4 || order === 'ymd') return valid(year(a), b, +c);
    if (order === 'mdy') return valid(year(c), +a, b);
    return valid(year(c), b, +a);
  }
  return null;
}

// "1,234.56", "-$12.30", "(12.30)", "12.30 CR", "12.30-" -> cents (signed). Bad -> null.
export function parseAmount(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (/\s*(DR|D)$/i.test(s)) { neg = true; s = s.replace(/\s*(DR|D)$/i, ''); }
  if (/\s*(CR|C)$/i.test(s)) s = s.replace(/\s*(CR|C)$/i, '');
  if (/-$/.test(s)) { neg = true; s = s.slice(0, -1); }
  s = s.replace(/[A-Z]{3}\s*/g, '').replace(/[$\s€£¥]/g, '');
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); }
  if (s.startsWith('+')) s = s.slice(1);
  // 1.234,56 (European) vs 1,234.56
  if (/^\d{1,3}(\.\d{3})+,\d{1,2}$/.test(s) || /^\d+,\d{1,2}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
  else s = s.replace(/,/g, '');
  if (!/^\d*\.?\d+$/.test(s)) return null;
  const c = Math.round(Number(s) * 100);
  return neg ? -c : c;
}

// ---------- Bank layouts ----------
// A layout says which column holds what. Columns are matched by header name (case does not
// matter) or by number (0 = first) for files with no header row. amount: one signed column,
// or debit + credit columns. Banks change their exports now and then: when a file doesn't fit,
// pick the columns by hand on the import screen and save that as your own layout.
export const PRESETS = [
  { id: 'commbank', name: 'CommBank', header: false, date: 0, amount: 1, description: 2, order: 'dmy',
    detect: (rows) => !isHeader(rows[0]) && rows[0].length === 4 && parseDate(rows[0][0]) && parseAmount(rows[0][1]) != null },
  { id: 'anz', name: 'ANZ', header: false, date: 0, amount: 1, description: 2, order: 'dmy',
    detect: (rows) => !isHeader(rows[0]) && rows[0].length === 3 && parseDate(rows[0][0]) && parseAmount(rows[0][1]) != null },
  { id: 'nab', name: 'NAB', header: true, date: 'date', amount: 'amount', description: 'transaction details', payee: 'merchant name', type: 'transaction type', order: 'dmy',
    detect: (rows) => hasCols(rows[0], ['date', 'amount', 'transaction details']) },
  { id: 'westpac', name: 'Westpac / St.George / BankSA / BOM', header: true, date: 'date', debit: 'debit amount', credit: 'credit amount', description: 'narrative', order: 'dmy',
    detect: (rows) => hasCols(rows[0], ['narrative', 'debit amount', 'credit amount']) },
  { id: 'ing', name: 'ING', header: true, date: 'date', debit: 'debit', credit: 'credit', description: 'description', order: 'dmy',
    detect: (rows) => hasCols(rows[0], ['date', 'description', 'credit', 'debit']) && !hasCols(rows[0], ['narrative']) },
  { id: 'up', name: 'Up', header: true, date: 'time', amount: 'total (aud)', payee: 'payee', description: 'description', category: 'category', order: 'ymd',
    detect: (rows) => hasCols(rows[0], ['time', 'payee', 'total (aud)']) },
  { id: 'macquarie', name: 'Macquarie', header: true, date: 'transaction date', debit: 'debit', credit: 'credit', description: 'details', payee: 'original description', order: 'dmy',
    detect: (rows) => hasCols(rows[0], ['transaction date', 'details', 'debit', 'credit']) },
  { id: 'bendigo', name: 'Bendigo / Suncorp / BOQ (date, amount, description)', header: false, date: 0, amount: 1, description: 2, order: 'dmy', detect: () => false },
];

const low = (s) => String(s || '').trim().toLowerCase();
export function isHeader(row) {
  return !!row && row.length > 1 && !row.some((c) => parseAmount(c) != null && /\d/.test(c) && !/^\d{4}$/.test(c)) && row.some((c) => /[a-z]/i.test(c));
}
function hasCols(row, names) { const set = new Set((row || []).map(low)); return names.every((n) => set.has(n)); }

export function detectPreset(rows, saved = []) {
  for (const p of saved) if (p.config && p.config.header && p.config.signature && low((rows[0] || []).join('|')) === p.config.signature) return { ...p.config, id: p.id, name: p.name };
  return PRESETS.find((p) => { try { return p.detect(rows); } catch { return false; } }) || null;
}

// Header names -> column numbers for a layout.
function colIndex(layout, headers, key) {
  const v = layout[key];
  if (v === undefined || v === null || v === '') return -1;
  if (typeof v === 'number') return v;
  if (/^\d+$/.test(String(v))) return Number(v);
  return headers.map(low).indexOf(low(v));
}

// rows (from parseCSV) + layout -> { rows: [...], problems: [{ line, error }] }
export function applyLayout(rows, layout) {
  const headers = layout.header ? rows[0] || [] : [];
  const body = layout.header ? rows.slice(1) : rows;
  const ix = {};
  for (const k of ['date', 'amount', 'debit', 'credit', 'payee', 'description', 'type', 'category', 'id', 'balance']) ix[k] = colIndex(layout, headers, k);
  const out = [], problems = [];
  body.forEach((r, i) => {
    const line = i + (layout.header ? 2 : 1);
    const date = parseDate(r[ix.date], layout.order || 'dmy');
    let amount = null;
    if (ix.amount >= 0) amount = parseAmount(r[ix.amount]);
    else {
      const d = ix.debit >= 0 ? parseAmount(r[ix.debit]) : null;
      const c = ix.credit >= 0 ? parseAmount(r[ix.credit]) : null;
      if (d != null || c != null) amount = (c ? Math.abs(c) : 0) - (d ? Math.abs(d) : 0);
    }
    if (amount != null && layout.flip) amount = -amount;
    if (!date || amount == null) { problems.push({ line, error: !date ? `can't read the date "${r[ix.date] ?? ''}"` : 'no amount' }); return; }
    const description = ix.description >= 0 ? clean(r[ix.description]) : '';
    const payee = ix.payee >= 0 && clean(r[ix.payee]) ? clean(r[ix.payee]) : tidyPayee(description);
    const row = { date, amount, payee, description };
    if (ix.category >= 0 && r[ix.category]) row.category = clean(r[ix.category]);
    if (ix.id >= 0 && r[ix.id]) row.external_id = clean(r[ix.id]);
    out.push(row);
  });
  return { rows: out, problems };
}

const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

// Card descriptions carry noise: "VISA PURCHASE 01/12 WOOLWORTHS 1234 MELBOURNE AU Card xx1234".
// Keep the merchant part for the payee; the full text stays as the description.
export function tidyPayee(desc) {
  let s = clean(desc);
  s = s.replace(/^(visa|eftpos|debit card|card)?\s*(purchase|payment|debit|pos)\s*(authority)?\s*/i, '');
  s = s.replace(/\b\d{2}\/\d{2}(\/\d{2,4})?\b/g, ' ');
  s = s.replace(/\b(card|crd)\s*x*\d{3,}\b.*$/i, '');
  s = s.replace(/\b(value date|ref|receipt|reference)\b.*$/i, '');
  s = s.replace(/\b(aus|au|nsw|vic|qld|wa|sa|tas|act|nt)\b\s*$/i, '');
  s = s.replace(/\s{2,}/g, ' ').trim();
  return s || clean(desc);
}

// ---------- OFX / QFX ----------
export function parseOFX(text) {
  const s = String(text);
  const tag = (block, name) => {
    const m = new RegExp(`<${name}>([^<\\r\\n]*)`, 'i').exec(block);
    return m ? m[1].trim() : '';
  };
  const rows = [];
  const re = /<STMTTRN>([\s\S]*?)(?:<\/STMTTRN>|(?=<STMTTRN>)|(?=<\/BANKTRANLIST>))/gi;
  let m;
  while ((m = re.exec(s))) {
    const b = m[1];
    const date = parseDate(tag(b, 'DTPOSTED') || tag(b, 'DTUSER'));
    const amount = parseAmount(tag(b, 'TRNAMT'));
    if (!date || amount == null) continue;
    const name = decode(tag(b, 'NAME')), memo = decode(tag(b, 'MEMO'));
    rows.push({ date, amount, payee: tidyPayee(name || memo), description: [name, memo].filter(Boolean).join(' ').trim(), external_id: tag(b, 'FITID') || undefined });
  }
  const cur = tag(s, 'CURDEF');
  const acct = tag(s, 'ACCTID');
  return { rows, currency: cur || null, account: acct || null };
}
const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'");

// ---------- QIF ----------
export function parseQIF(text, order = 'dmy') {
  const rows = [];
  let cur = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line || line.startsWith('!')) continue;
    const k = line[0], v = line.slice(1).trim();
    if (k === '^') {
      const date = parseDate(String(cur.D || '').replace(/'/g, '/'), order);
      const amount = parseAmount(cur.T || cur.U);
      if (date && amount != null) rows.push({ date, amount, payee: tidyPayee(cur.P || cur.M || ''), description: [cur.P, cur.M].filter(Boolean).join(' '), ...(cur.N ? { external_id: undefined } : {}), ...(cur.L && !cur.L.startsWith('[') ? { category: cur.L.split(':').pop() } : {}) });
      cur = {};
    } else cur[k] = v;
  }
  return { rows };
}

// ---------- Firefly III ----------
// Firefly's export (Options > Export data) gives a transactions CSV with one row per split:
// type, amount, foreign_amount, currency_code, description, date, source_name, source_type,
// destination_name, destination_type, category, tags, notes and more. Asset accounts become
// Stash accounts; expense and revenue accounts become payees.
export function parseFirefly(text) {
  const rows = parseCSV(text);
  const head = (rows[0] || []).map(low);
  const col = (n) => head.indexOf(n);
  const need = ['type', 'amount', 'date', 'source_name', 'destination_name'];
  if (need.some((n) => col(n) < 0)) return { error: `This doesn't look like a Firefly III transactions export (missing ${need.filter((n) => col(n) < 0).join(', ')})` };
  const get = (r, n) => (col(n) >= 0 ? clean(r[col(n)]) : '');
  const accounts = new Map();
  const txns = [];
  const isAsset = (t) => /asset|default account|cash|loan|debt|mortgage|liabilit/i.test(t);
  for (const r of rows.slice(1)) {
    const type = low(get(r, 'type'));
    const amount = Math.abs(parseAmount(get(r, 'amount')) || 0);
    const date = parseDate(get(r, 'date'), 'ymd');
    if (!date || !amount) continue;
    const src = get(r, 'source_name'), dst = get(r, 'destination_name');
    const srcType = get(r, 'source_type'), dstType = get(r, 'destination_type');
    const ccy = get(r, 'currency_code') || 'AUD';
    const note = get(r, 'notes');
    const tags = get(r, 'tags').split(/[,;]/).map(clean).filter(Boolean);
    const base = { date, amount, description: get(r, 'description'), category: get(r, 'category') || null, tags, notes: note,
      external_id: [get(r, 'journal_id') || get(r, 'transaction_journal_id'), get(r, 'group_id') || get(r, 'transaction_group_id')].filter(Boolean).join('-') || undefined };
    const asset = (name, t) => { if (name && isAsset(t || 'asset') && !accounts.has(name)) accounts.set(name, { name, kind: /loan|debt|mortgage|liabilit/i.test(t) ? 'loan' : /cash/i.test(t) ? 'cash' : 'bank', currency: ccy }); };
    if (type.startsWith('withdrawal')) { asset(src, srcType); txns.push({ ...base, kind: 'expense', account: src, payee: dst }); }
    else if (type.startsWith('deposit')) { asset(dst, dstType); txns.push({ ...base, kind: 'income', account: dst, payee: src }); }
    else if (type.startsWith('transfer')) {
      asset(src, srcType); asset(dst, dstType);
      const fa = Math.abs(parseAmount(get(r, 'foreign_amount')) || 0);
      txns.push({ ...base, kind: 'transfer', account: src, to_account: dst, to_amount: fa || amount, payee: '' });
    } else if (type.startsWith('opening')) {
      const name = isAsset(dstType) ? dst : src;
      asset(name, isAsset(dstType) ? dstType : srcType);
      const a = accounts.get(name);
      if (a) { a.opening_balance = (isAsset(dstType) ? 1 : -1) * amount; a.opening_date = date; }
    } else if (type.startsWith('reconciliation')) {
      const name = isAsset(dstType) ? dst : src;
      txns.push({ ...base, kind: isAsset(dstType) ? 'income' : 'expense', account: name, payee: 'Balance adjustment' });
    }
  }
  return { accounts: [...accounts.values()], transactions: txns };
}

// What kind of file is this?
export function sniff(name, text) {
  const n = low(name), head = String(text).slice(0, 2000);
  if (/\.(ofx|qfx)$/.test(n) || /<OFX>|OFXHEADER/i.test(head)) return 'ofx';
  if (/\.qif$/.test(n) || /^!Type:/im.test(head)) return 'qif';
  if (/\.json$/.test(n) && /"app"\s*:\s*"stash"/.test(head)) return 'stash';
  const first = low(head.split(/\r?\n/)[0]);
  if (first.includes('source_name') && first.includes('destination_name')) return 'firefly';
  return 'csv';
}
