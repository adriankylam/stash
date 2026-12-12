// Calendar helpers shared by the Worker (src/ imports this file) and the page. Plain
// 'YYYY-MM-DD' strings, no time zones past "what day is it in Melbourne".

export const DEFAULT_TZ = 'Australia/Melbourne';

export function today(tz = DEFAULT_TZ, now = Date.now()) {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(now));
}

export const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + 'T00:00:00Z'))
  && new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s;
export const isMonth = (s) => typeof s === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(s);

function parts(d) { return d.split('-').map(Number); }
function fmt(y, m, d) { return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`; }
const daysIn = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

export function addDays(date, n) {
  const t = new Date(date + 'T00:00:00Z');
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

// Adds months, keeping the day where it can (31 Jan + 1 month = 28/29 Feb). `day` is the
// day of month to aim for (the schedule's first day), so 31 Jan -> 28 Feb -> 31 Mar.
export function addMonths(date, n, day) {
  const [y, m, d] = parts(date);
  const total = y * 12 + (m - 1) + n;
  const ny = Math.floor(total / 12), nm = (total % 12) + 1;
  return fmt(ny, nm, Math.min(day || d, daysIn(ny, nm)));
}

export function addMonth(month, n) {
  const [y, m] = month.split('-').map(Number);
  const total = y * 12 + (m - 1) + n;
  return `${Math.floor(total / 12)}-${String((total % 12) + 1).padStart(2, '0')}`;
}

export function monthsBetween(from, to) {
  const out = [];
  for (let m = from; m <= to && out.length < 600; m = addMonth(m, 1)) out.push(m);
  return out;
}

export const FREQS = ['daily', 'weekly', 'fortnightly', 'monthly', 'quarterly', 'yearly'];

// The n-th date of a schedule starting at `anchor` (n = 0 is the anchor itself).
export function nth(anchor, freq, every, n) {
  const k = Math.max(1, every | 0) * n;
  const day = parts(anchor)[2];
  switch (freq) {
    case 'daily': return addDays(anchor, k);
    case 'weekly': return addDays(anchor, 7 * k);
    case 'fortnightly': return addDays(anchor, 14 * k);
    case 'quarterly': return addMonths(anchor, 3 * k, day);
    case 'yearly': return addMonths(anchor, 12 * k, day);
    default: return addMonths(anchor, k, day);
  }
}

// Every date of the schedule within [from, to] (inclusive), at most `max`.
export function occurrences(anchor, freq, every, from, to, { end = null, max = 400 } = {}) {
  const out = [];
  // Jump close to `from` for long-running schedules instead of walking from the anchor.
  let n = 0;
  if (from > anchor) {
    const days = (Date.parse(from) - Date.parse(anchor)) / 864e5;
    const per = { daily: 1, weekly: 7, fortnightly: 14, monthly: 28, quarterly: 89, yearly: 365 }[freq] || 28;
    n = Math.max(0, Math.floor(days / (per * Math.max(1, every | 0))) - 2);
  }
  for (let i = 0; i < 5000 && out.length < max; i++, n++) {
    const d = nth(anchor, freq, every, n);
    if (d > to || (end && d > end)) break;
    if (d >= from) out.push(d);
  }
  return out;
}

// The next date of the schedule after `date`.
export function nextAfter(anchor, freq, every, date) {
  const list = occurrences(anchor, freq, every, addDays(date, 1), addDays(date, 800), { max: 1 });
  return list[0] || null;
}
