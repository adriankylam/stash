// Subscriptions: which reminders are due on a day, and price changes. Pure functions, used by
// the Worker (src/subs.js, for Kennel's 8 AM Howl alerts) and by the Bills page.
import { addDays, nextAfter } from './dates.js';

const LONG = new Set(['quarterly', 'yearly']);
const TRIAL_DAYS = [3, 1, 0];

const dayDiff = (a, b) => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 864e5);

// Days before the renewal (or the cancel-by date) that a reminder goes out. '' = the usual:
// subscriptions renewing every 3 months or more get 7 and 1 days; monthly ones and plain bills
// get none (only trial ends and price changes), so nothing buzzes every month.
export function remindDays(b) {
  const r = String(b.remind || '').trim();
  if (r === 'off') return [];
  if (r) return [...new Set(r.split(',').map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n >= 0 && n <= 365))].sort((a, c) => c - a);
  if (b.kind !== 'subscription') return [];
  const months = { monthly: 1, quarterly: 3, yearly: 12 }[b.freq];
  return LONG.has(b.freq) || (months && months * (b.every || 1) >= 3) ? [7, 1] : [];
}

// Checks the remind text from the form: '', 'off' or day numbers. Returns the clean text, or
// undefined when it can't be read.
export function cleanRemind(v) {
  const t = String(v == null ? '' : v).trim().toLowerCase();
  if (!t || t === 'off') return t;
  const parts = t.split(/[\s,]+/).filter(Boolean);
  if (parts.length > 8 || parts.some((x) => !/^\d{1,3}$/.test(x) || Number(x) > 365)) return undefined;
  return [...new Set(parts.map(Number))].sort((a, c) => c - a).join(',');
}

// The next renewal on or after today, or null when the bill has ended.
export function nextRenewal(b, today) {
  const next = nextAfter(b.anchor, b.freq, b.every || 1, addDays(today, -1));
  if (!next || (b.end_date && next > b.end_date)) return null;
  return next;
}

// The newest two linked payments, if their amounts differ by more than 1% (and 1 cent).
export function priceChange(payments) {
  const mine = [...payments].sort((a, c) => (a.date < c.date ? 1 : a.date > c.date ? -1 : 0));
  if (mine.length < 2) return null;
  const [now, before] = mine;
  const a = Math.abs(before.amount), z = Math.abs(now.amount);
  if (Math.abs(z - a) <= Math.max(1, a * 0.01)) return null;
  return { from: a, to: z, date: now.date, txn_id: now.id };
}

// What one bill or subscription says on `today`. Returns a list of reminders:
//   { kind: 'renewal' | 'cancel' | 'trial' | 'price', date, daysLeft, ... }
// A price change is reported once per payment (price_seen) and only for a payment in the
// last 14 days, so importing old statements doesn't set off alerts.
export function remindersFor(b, payments, today) {
  if (!b.active) return [];
  const out = [];
  const next = nextRenewal(b, today);
  const days = remindDays(b);
  if (next && days.length) {
    const cancelBy = b.cancel_days > 0 ? addDays(next, -b.cancel_days) : null;
    const target = cancelBy && cancelBy >= today ? cancelBy : next;
    const left = dayDiff(target, today);
    if (days.includes(left)) out.push({ kind: target === cancelBy ? 'cancel' : 'renewal', date: target, renews: next, daysLeft: left });
  }
  if (b.trial_end && b.trial_end >= today) {
    const left = dayDiff(b.trial_end, today);
    if (TRIAL_DAYS.includes(left)) out.push({ kind: 'trial', date: b.trial_end, daysLeft: left });
  }
  const pc = b.kind === 'subscription' ? priceChange(payments) : null; // a bill's amount varies anyway
  if (pc && pc.txn_id !== b.price_seen && dayDiff(today, pc.date) <= 14) out.push({ kind: 'price', ...pc });
  return out;
}

const when = (n) => (n === 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${n} days`);

// One line for an alert. money(cents) formats an amount.
export function reminderText(b, r, money) {
  const price = b.amount_min === b.amount_max ? money(b.amount_max) : `${money(b.amount_min)} to ${money(b.amount_max)}`;
  switch (r.kind) {
    case 'cancel': return `${b.name}: cancel ${when(r.daysLeft)} (${r.date}) or it renews on ${r.renews} for ${price}`;
    case 'trial': return `${b.name}: free trial ends ${when(r.daysLeft)} (${r.date})`;
    case 'price': return `${b.name}: price went ${r.to > r.from ? 'up' : 'down'} from ${money(r.from)} to ${money(r.to)} (${r.date})`;
    default: return `${b.name}: ${b.auto_renew === 0 ? 'due' : 'renews'} ${when(r.daysLeft)} (${r.date}), ${price}${b.auto_renew === 0 ? ', renew it yourself' : ''}`;
  }
}
