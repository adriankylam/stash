// Rules engine, shared by the Worker (imports, new transactions, "run over past ones") and
// the page (the rule editor's "test against recent transactions").
//
// A rule: { match_all: 1|0, conditions: [{ field, op, value }], actions: [{ type, value }], stop }
// A transaction here is the plain object the API uses: { kind, account_id, amount (cents,
// positive), payee, description, notes, tags: [], category_id, bill_id, goal_id, date }.

export const FIELDS = {
  text: 'Payee or description',
  payee: 'Payee',
  description: 'Description',
  notes: 'Notes',
  amount: 'Amount',
  kind: 'Type',
  account_id: 'Account',
  category_id: 'Category',
  tag: 'Tag',
  day: 'Day of month',
};

export const OPS = {
  contains: 'contains', not_contains: 'does not contain', is: 'is', is_not: 'is not',
  starts: 'starts with', ends: 'ends with', regex: 'matches pattern',
  gt: 'more than', lt: 'less than', between: 'between', empty: 'is empty', not_empty: 'is not empty',
};

export const ACTIONS = {
  category: 'Set category',
  payee: 'Set payee',
  description: 'Set description',
  notes: 'Add to notes',
  add_tag: 'Add tag',
  remove_tag: 'Remove tag',
  bill: 'Link to bill',
  goal: 'Count toward goal',
  transfer_to: 'Make a transfer to',
  kind: 'Set type',
};

const norm = (s) => String(s == null ? '' : s).toLowerCase().trim();

function fieldValue(t, field) {
  switch (field) {
    case 'text': return `${t.payee || ''} ${t.description || ''}`;
    case 'amount': return Number(t.amount) || 0;
    case 'tag': return (t.tags || []).join('\n');
    case 'day': return Number(String(t.date || '').slice(8, 10)) || 0;
    default: return t[field] == null ? '' : t[field];
  }
}

// Amount values in a rule are cents, like everything else. `between` takes "min,max".
export function testCondition(t, c) {
  const raw = fieldValue(t, c.field);
  const op = c.op || 'contains';
  if (op === 'empty') return raw === '' || raw == null || raw === 0 && c.field !== 'amount';
  if (op === 'not_empty') return !(raw === '' || raw == null);
  if (c.field === 'amount' || c.field === 'day') {
    const v = Number(raw);
    if (op === 'between') {
      const [a, b] = String(c.value).split(',').map(Number);
      return v >= Math.min(a, b) && v <= Math.max(a, b);
    }
    const w = Number(c.value);
    if (op === 'gt') return v > w;
    if (op === 'lt') return v < w;
    if (op === 'is') return v === w;
    if (op === 'is_not') return v !== w;
    return false;
  }
  if (c.field === 'tag') {
    const tags = (t.tags || []).map(norm);
    if (op === 'is' || op === 'contains') return tags.includes(norm(c.value)) || (op === 'contains' && tags.some((x) => x.includes(norm(c.value))));
    if (op === 'is_not' || op === 'not_contains') return !tags.includes(norm(c.value));
  }
  const s = norm(raw), v = norm(c.value);
  switch (op) {
    case 'contains': return v !== '' && s.includes(v);
    case 'not_contains': return !s.includes(v);
    case 'is': return s === v;
    case 'is_not': return s !== v;
    case 'starts': return v !== '' && s.startsWith(v);
    case 'ends': return v !== '' && s.endsWith(v);
    case 'regex': {
      try { return new RegExp(String(c.value), 'i').test(String(raw)); } catch { return false; }
    }
    default: return false;
  }
}

export function matches(rule, t) {
  const conds = rule.conditions || [];
  if (!conds.length) return false;
  return rule.match_all === 0 || rule.match_all === false
    ? conds.some((c) => testCondition(t, c))
    : conds.every((c) => testCondition(t, c));
}

// Returns a changed copy of t (never edits it) and the list of fields that changed.
export function applyActions(rule, t) {
  const out = { ...t, tags: [...(t.tags || [])] };
  for (const a of rule.actions || []) {
    const v = a.value;
    switch (a.type) {
      case 'category': if (out.kind !== 'transfer') out.category_id = v || null; break;
      case 'payee': out.payee = String(v || ''); break;
      case 'description': out.description = String(v || ''); break;
      case 'notes': if (v && !String(out.notes || '').includes(v)) out.notes = out.notes ? `${out.notes}\n${v}` : String(v); break;
      case 'add_tag': if (v && !out.tags.some((x) => norm(x) === norm(v))) out.tags.push(String(v)); break;
      case 'remove_tag': out.tags = out.tags.filter((x) => norm(x) !== norm(v)); break;
      case 'bill': out.bill_id = v || null; break;
      case 'goal': out.goal_id = v || null; break;
      case 'kind': if (['expense', 'income'].includes(v) && out.kind !== 'transfer') out.kind = v; break;
      case 'transfer_to':
        if (v && v !== out.account_id && out.kind === 'expense') {
          out.kind = 'transfer'; out.to_account_id = v; out.to_amount = out.to_amount || out.amount; out.category_id = null;
        }
        break;
      default: break;
    }
  }
  const changed = Object.keys(out).filter((k) => JSON.stringify(out[k]) !== JSON.stringify(t[k]));
  return { txn: out, changed };
}

// Runs every active rule in order. Returns { txn, hits: [rule ids] }.
export function runRules(rules, t) {
  let cur = t;
  const hits = [];
  for (const r of rules) {
    if (r.active === 0 || r.active === false) continue;
    if (!matches(r, cur)) continue;
    cur = applyActions(r, cur).txn;
    hits.push(r.id);
    if (r.stop) break;
  }
  return { txn: cur, hits };
}
