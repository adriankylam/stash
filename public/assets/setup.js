// Rules, categories and settings (including Up Bank, export, restore and reset).
import { $, $$, h, esc, money, dateText, toast, dialog, toCents, centsText, confirmBox, ICONS } from './ui.js';
import { S, L, api, attempt, reload, go, base, today, catName, catOptions, acctOptions } from './app.js';
import { FIELDS, OPS, ACTIONS } from './rules.js';

// ---------- Rules ----------
const TEXT_OPS = ['contains', 'not_contains', 'is', 'is_not', 'starts', 'ends', 'regex', 'empty', 'not_empty'];
const NUM_OPS = ['gt', 'lt', 'between', 'is', 'is_not'];
const opsFor = (field) => (field === 'amount' || field === 'day' ? NUM_OPS : field === 'kind' || field === 'account_id' || field === 'category_id' ? ['is', 'is_not', 'empty', 'not_empty'] : TEXT_OPS);

function describeRule(r) {
  const cond = r.conditions.map((c) => `${FIELDS[c.field] || c.field} ${OPS[c.op] || c.op}${['empty', 'not_empty'].includes(c.op) ? '' : ` “${valueText(c.field, c.value)}”`}`).join(r.match_all ? ' and ' : ' or ');
  const act = r.actions.map((a) => `${(ACTIONS[a.type] || a.type).toLowerCase()}${a.value ? ` ${actionValueText(a)}` : ''}`).join(', ');
  return `If ${cond.toLowerCase()}, ${act}`;
}
function valueText(field, v) {
  if (field === 'amount') return String(v).split(',').map((x) => money(Number(x), base())).join(' and ');
  if (field === 'account_id') return L.acct.get(v)?.name || v;
  if (field === 'category_id') return catName(v) || v;
  return v;
}
function actionValueText(a) {
  if (a.type === 'category') return catName(a.value) || '(deleted category)';
  if (a.type === 'bill') return L.bill.get(a.value)?.name || '(deleted bill)';
  if (a.type === 'goal') return L.goal.get(a.value)?.name || '(deleted goal)';
  if (a.type === 'transfer_to') return L.acct.get(a.value)?.name || '(deleted account)';
  return `“${a.value}”`;
}

export async function rules() {
  const list = S.data.rules;
  const el = h(`<div class="sx-page">
    <header class="sx-head"><h1>Rules</h1><div class="sx-head-actions"><button class="btn" type="button" data-all>Run all on past transactions</button><button class="btn primary" type="button" data-new>${ICONS.plus}<span>New rule</span></button></div></header>
    <p class="muted">Rules sort new transactions as they come in (imports, Up, and ones you add without a category). They run top to bottom; drag to reorder.</p>
    <ol class="sx-rules">${list.map((r) => `<li draggable="true" data-id="${r.id}" class="${r.active ? '' : 'off'}">
      <span class="grip" aria-hidden="true">⋮⋮</span>
      <button type="button" class="sx-row-btn" data-edit="${r.id}"><span><b>${esc(r.name)}</b>${r.active ? '' : ' <span class="muted small">(off)</span>'}<span class="muted small">${esc(describeRule(r))}${r.stop ? '. Then stop.' : ''}</span></span><span class="muted small">${r.hits ? `${r.hits} hits` : ''}</span></button></li>`).join('')}</ol>
    ${list.length ? '' : '<p class="muted">Example: if the payee contains “WOOLWORTHS”, set the category to Groceries. Tip: on the Import screen you can make a rule from any row.</p>'}
  </div>`);
  el.querySelector('[data-new]').onclick = () => editRule(null);
  el.querySelector('[data-all]').onclick = () => applyPast(null);
  el.addEventListener('click', (e) => { const b = e.target.closest('[data-edit]'); if (b) editRule(list.find((x) => x.id === b.dataset.edit)); });
  // Drag to reorder
  let dragged = null;
  el.addEventListener('dragstart', (e) => { dragged = e.target.closest('li[data-id]'); });
  el.addEventListener('dragover', (e) => {
    const over = e.target.closest('li[data-id]');
    if (!dragged || !over || over === dragged) return;
    e.preventDefault();
    const r = over.getBoundingClientRect();
    over.parentNode.insertBefore(dragged, e.clientY > r.top + r.height / 2 ? over.nextSibling : over);
  });
  el.addEventListener('drop', async (e) => {
    e.preventDefault();
    if (!dragged) return;
    dragged = null;
    const ids = $$('li[data-id]', el).map((li) => li.dataset.id);
    if (await attempt(() => api('POST', '/rules/order', { ids }))) await reload({ render: false });
  });
  return el;
}

export function editRule(r, preset = null) {
  const isNew = !r;
  r = r || preset || { name: '', active: 1, match_all: 1, stop: 0, conditions: [{ field: 'text', op: 'contains', value: '' }], actions: [{ type: 'category', value: '' }] };
  const conds = r.conditions.map((c) => ({ ...c }));
  const acts = r.actions.map((a) => ({ ...a }));
  const body = h(`<div class="sx-form sx-rule-form">
    <label class="field">Name<input name="name" maxlength="80" value="${esc(r.name)}"></label>
    <h3>When <select name="match_all" aria-label="Match"><option value="1"${r.match_all ? ' selected' : ''}>all</option><option value="0"${r.match_all ? '' : ' selected'}>any</option></select> of these are true</h3>
    <div data-conds></div><button type="button" class="btn small" data-add-cond>${ICONS.plus}<span>Condition</span></button>
    <h3>Then</h3>
    <div data-acts></div><button type="button" class="btn small" data-add-act>${ICONS.plus}<span>Action</span></button>
    <label class="sx-switch"><input type="checkbox" name="stop"${r.stop ? ' checked' : ''}> Stop here (don't run the rules below this one)</label>
    <label class="sx-switch"><input type="checkbox" name="active"${r.active ? ' checked' : ''}> On</label>
    <div data-test class="sx-test"></div>
  </div>`);
  const condValue = (c, i) => {
    if (['empty', 'not_empty'].includes(c.op)) return '<span></span>';
    if (c.field === 'kind') return `<select data-k="value" data-i="${i}">${['expense', 'income', 'transfer'].map((k) => `<option${c.value === k ? ' selected' : ''}>${k}</option>`).join('')}</select>`;
    if (c.field === 'account_id') return `<select data-k="value" data-i="${i}">${acctOptions(c.value)}</select>`;
    if (c.field === 'category_id') return `<select data-k="value" data-i="${i}">${catOptions(null, c.value)}</select>`;
    if (c.field === 'amount' && c.op === 'between') {
      const [a, b] = String(c.value || ',').split(',');
      return `<span class="pair"><input data-k="lo" data-i="${i}" inputmode="decimal" value="${esc(centsText(a === '' ? null : Number(a)))}" aria-label="From"><input data-k="hi" data-i="${i}" inputmode="decimal" value="${esc(centsText(b === '' || b == null ? null : Number(b)))}" aria-label="To"></span>`;
    }
    if (c.field === 'amount') return `<input data-k="cents" data-i="${i}" inputmode="decimal" value="${esc(centsText(c.value === '' ? null : Number(c.value)))}" aria-label="Amount">`;
    return `<input data-k="value" data-i="${i}" value="${esc(c.value)}" aria-label="Value">`;
  };
  const actValue = (a, i) => {
    const sel = (opts) => `<select data-k="value" data-i="${i}">${opts}</select>`;
    switch (a.type) {
      case 'category': return sel(catOptions(null, a.value, { none: 'No category' }));
      case 'bill': return sel(`<option value="">None</option>${S.data.bills.map((b) => `<option value="${b.id}"${b.id === a.value ? ' selected' : ''}>${esc(b.name)}</option>`).join('')}`);
      case 'goal': return sel(`<option value="">None</option>${S.data.goals.map((g) => `<option value="${g.id}"${g.id === a.value ? ' selected' : ''}>${esc(g.name)}</option>`).join('')}`);
      case 'transfer_to': return sel(acctOptions(a.value, { none: 'Pick an account' }));
      case 'kind': return sel(['expense', 'income'].map((k) => `<option${a.value === k ? ' selected' : ''}>${k}</option>`).join(''));
      default: return `<input data-k="value" data-i="${i}" value="${esc(a.value)}" aria-label="Value">`;
    }
  };
  const draw = () => {
    body.querySelector('[data-conds]').innerHTML = conds.map((c, i) => `<div class="sx-rule-row" data-cond="${i}">
      <select data-k="field" data-i="${i}" aria-label="Field">${Object.entries(FIELDS).map(([k, v]) => `<option value="${k}"${c.field === k ? ' selected' : ''}>${v}</option>`).join('')}</select>
      <select data-k="op" data-i="${i}" aria-label="Test">${opsFor(c.field).map((o) => `<option value="${o}"${c.op === o ? ' selected' : ''}>${OPS[o]}</option>`).join('')}</select>
      ${condValue(c, i)}<button type="button" class="icon-btn small" data-rm-cond="${i}" aria-label="Remove">${ICONS.trash}</button></div>`).join('');
    body.querySelector('[data-acts]').innerHTML = acts.map((a, i) => `<div class="sx-rule-row" data-act="${i}">
      <select data-k="type" data-i="${i}" aria-label="Action">${Object.entries(ACTIONS).map(([k, v]) => `<option value="${k}"${a.type === k ? ' selected' : ''}>${v}</option>`).join('')}</select>
      ${actValue(a, i)}<button type="button" class="icon-btn small" data-rm-act="${i}" aria-label="Remove">${ICONS.trash}</button></div>`).join('');
  };
  draw();
  const onInput = (e) => {
    const k = e.target.dataset.k, i = Number(e.target.dataset.i);
    if (!k) return;
    const inCond = e.target.closest('[data-cond]');
    if (inCond) {
      const c = conds[i];
      if (k === 'field') { c.field = e.target.value; if (!opsFor(c.field).includes(c.op)) c.op = opsFor(c.field)[0]; c.value = ''; draw(); }
      else if (k === 'op') { c.op = e.target.value; if (c.field === 'amount') c.value = ''; draw(); }
      else if (k === 'cents') c.value = String(toCents(e.target.value) ?? '');
      else if (k === 'lo' || k === 'hi') { const [a, b] = String(c.value || ',').split(','); const v = String(toCents(e.target.value) ?? ''); c.value = k === 'lo' ? `${v},${b || ''}` : `${a || ''},${v}`; }
      else c.value = e.target.value;
    } else {
      const a = acts[i];
      if (k === 'type') { a.type = e.target.value; a.value = ''; draw(); } else a.value = e.target.value;
    }
  };
  body.addEventListener('change', onInput);
  body.addEventListener('input', (e) => { if (e.target.tagName === 'INPUT') onInput(e); });
  body.addEventListener('click', (e) => {
    const rc = e.target.closest('[data-rm-cond]'), ra = e.target.closest('[data-rm-act]');
    if (rc) { conds.splice(Number(rc.dataset.rmCond), 1); draw(); }
    if (ra) { acts.splice(Number(ra.dataset.rmAct), 1); draw(); }
  });
  body.querySelector('[data-add-cond]').onclick = () => { conds.push({ field: 'text', op: 'contains', value: '' }); draw(); };
  body.querySelector('[data-add-act]').onclick = () => { acts.push({ type: 'add_tag', value: '' }); draw(); };
  const collect = () => ({
    name: body.querySelector('[name=name]').value.trim() || (conds[0] && conds[0].value ? `${conds[0].value}` : 'Rule'),
    match_all: body.querySelector('[name=match_all]').value === '1', stop: body.querySelector('[name=stop]').checked, active: body.querySelector('[name=active]').checked,
    conditions: conds, actions: acts,
  });
  const dlg = dialog({
    title: isNew ? 'New rule' : 'Edit rule', body, wide: true,
    actions: `${isNew ? '' : '<button type="button" class="btn danger" data-del>Delete</button>'}<button type="button" class="btn" data-test-btn>Test</button><span class="grow"></span><button type="button" class="btn" data-save-run>Save and run on past ones</button><button type="button" class="btn primary" data-ok>Save</button>`,
  });
  dlg.el.querySelector('[data-test-btn]').onclick = async () => {
    const rule = { ...collect(), match_all: collect().match_all ? 1 : 0 };
    const res = await attempt(() => api('POST', '/rules/test', { rule }));
    if (!res) return;
    body.querySelector('[data-test]').innerHTML = `<h3>${res.matches.length ? `Matches ${res.matches.length}${res.matches.length === 50 ? '+' : ''} of the latest ${res.checked}` : `No matches in the latest ${res.checked}`}</h3>
      <ul class="sx-rows">${res.matches.slice(0, 12).map((m) => `<li><span>${esc(dateText(m.date))} · ${esc(m.payee || m.description)}${m.after.category_id ? ` <span class="muted small">→ ${esc(catName(m.after.category_id))}</span>` : ''}</span><span class="num">${esc(money(m.amount, base()))}</span></li>`).join('')}</ul>`;
  };
  const save = async () => {
    const b = collect();
    if (!b.conditions.length || !b.actions.length) { toast('A rule needs a condition and an action', { bad: true }); return null; }
    return attempt(() => (isNew ? api('POST', '/rules', b) : api('PATCH', `/rules/${r.id}`, b)), 'Rule saved');
  };
  dlg.el.querySelector('[data-ok]').onclick = async () => { if (await save()) { dlg.close(); await reload(); } };
  dlg.el.querySelector('[data-save-run]').onclick = async () => { const saved = await save(); if (saved) { dlg.close(); await reload({ render: false }); applyPast(saved.id); } };
  const del = dlg.el.querySelector('[data-del]');
  if (del) del.onclick = async () => { if (await confirmBox(`Delete the rule ${r.name}?`) && await attempt(() => api('DELETE', `/rules/${r.id}`), 'Deleted')) { dlg.close(); await reload(); } };
}

function applyPast(ruleId) {
  const dlg = dialog({
    title: ruleId ? 'Run this rule on past transactions' : 'Run all rules on past transactions',
    body: `<div class="sx-form"><div class="row2"><label class="field">From<input type="date" name="from" value="${today().slice(0, 4) - 1}-01-01"></label><label class="field">To<input type="date" name="to" value="${esc(today())}"></label></div>
      <p class="muted small">Changes only transactions the rules match. Check first to see what would change.</p><div data-out></div></div>`,
    actions: '<button type="button" class="btn" data-dry>Check</button><span class="grow"></span><button type="button" class="btn primary" data-go>Run</button>',
  });
  const run = async (dry) => {
    const from = dlg.body.querySelector('[name=from]').value, to = dlg.body.querySelector('[name=to]').value;
    let next = null, changed = 0, matched = 0, preview = [];
    do {
      const r = await attempt(() => api('POST', '/rules/apply', { rule_id: ruleId, from, to, dry_run: dry, cursor: next }));
      if (!r) return;
      changed += r.changed; matched += r.matched; next = r.next;
      if (r.preview) preview = preview.concat(r.preview);
    } while (next);
    if (dry) {
      dlg.body.querySelector('[data-out]').innerHTML = `<p><b>${matched}</b> would change.</p><ul class="sx-rows">${preview.slice(0, 15).map((p) => `<li><span>${esc(dateText(p.date))} · ${esc(p.payee)}</span><span class="muted small">${esc(catName(p.before) || 'none')} → ${esc(catName(p.after) || 'none')}</span></li>`).join('')}</ul>`;
    } else { dlg.close(); toast(`Changed ${changed} transaction${changed === 1 ? '' : 's'}`); await reload(); }
  };
  dlg.el.querySelector('[data-dry]').onclick = () => run(true);
  dlg.el.querySelector('[data-go]').onclick = () => run(false);
}

// ---------- Categories ----------
export async function categories() {
  const d = S.data;
  const el = h(`<div class="sx-page">
    <header class="sx-head"><h1>Categories</h1><div class="sx-head-actions">${d.categories.length ? '' : '<button class="btn" type="button" data-starter>Add the starter set</button>'}<button class="btn primary" type="button" data-new>${ICONS.plus}<span>New category</span></button></div></header>
    ${['expense', 'income'].map((kind) => {
      const list = d.categories.filter((c) => c.kind === kind);
      const tops = list.filter((c) => !c.parent_id);
      return `<section class="sx-card"><h2>${kind === 'expense' ? 'Spending' : 'Income'}</h2>${tops.length ? `<ul class="sx-tree">${tops.map((t) => `<li><button type="button" class="sx-row-btn${t.archived ? ' off' : ''}" data-edit="${t.id}"><span>${esc(t.name)}</span><span class="muted small">${t.budget != null ? esc(money(t.budget, base(), { whole: true })) + ' a month' : ''}</span></button>
        <ul>${list.filter((c) => c.parent_id === t.id).map((c) => `<li><button type="button" class="sx-row-btn${c.archived ? ' off' : ''}" data-edit="${c.id}"><span>${esc(c.name)}</span><span class="muted small">${c.budget != null ? esc(money(c.budget, base(), { whole: true })) + ' a month' : ''}</span></button></li>`).join('')}</ul></li>`).join('')}</ul>` : '<p class="muted">None yet.</p>'}</section>`;
    }).join('')}</div>`);
  el.querySelector('[data-new]').onclick = () => editCategory(null);
  const st = el.querySelector('[data-starter]');
  if (st) st.onclick = async () => { if (await attempt(() => api('POST', '/starter'), 'Categories added')) reload(); };
  el.addEventListener('click', (e) => { const b = e.target.closest('[data-edit]'); if (b) editCategory(L.cat.get(b.dataset.edit)); });
  return el;
}

function editCategory(c) {
  const isNew = !c;
  c = c || { kind: 'expense' };
  const tops = (kind) => S.data.categories.filter((x) => !x.parent_id && x.kind === kind && x.id !== c.id);
  const dlg = dialog({
    title: isNew ? 'New category' : `Edit ${c.name}`,
    body: `<div class="sx-form"><label class="field">Name<input name="name" maxlength="80" value="${esc(c.name || '')}"></label>
      <div class="row2"><label class="field">For<select name="kind"${isNew ? '' : ' disabled'}><option value="expense"${c.kind === 'expense' ? ' selected' : ''}>Spending</option><option value="income"${c.kind === 'income' ? ' selected' : ''}>Income</option></select></label>
      <label class="field">Inside<select name="parent_id"></select></label></div>
      <div class="row2"><label class="field">Monthly budget<input name="budget" inputmode="decimal" value="${esc(centsText(c.budget))}" placeholder="None"></label>
      <label class="sx-switch"><input type="checkbox" name="rollover"${c.rollover ? ' checked' : ''}> Carry over unspent</label></div>
      ${isNew ? '' : `<label class="sx-switch"><input type="checkbox" name="archived"${c.archived ? ' checked' : ''}> Archived (hidden from pickers)</label>`}</div>`,
    actions: `${isNew ? '' : '<button type="button" class="btn danger" data-del>Delete</button>'}<span class="grow"></span><button type="button" class="btn primary" data-ok>Save</button>`,
  });
  const q = (n) => dlg.body.querySelector(`[name=${n}]`);
  const fill = () => { q('parent_id').innerHTML = `<option value="">Nothing (top level)</option>${tops(q('kind').value).map((t) => `<option value="${t.id}"${t.id === c.parent_id ? ' selected' : ''}>${esc(t.name)}</option>`).join('')}`; };
  q('kind').onchange = fill; fill();
  q('name').focus();
  dlg.el.querySelector('[data-ok]').onclick = async () => {
    const budget = q('budget').value.trim() ? toCents(q('budget').value) : null;
    if (!q('name').value.trim()) return toast('Give it a name', { bad: true });
    const b = { name: q('name').value.trim(), parent_id: q('parent_id').value || null, budget, rollover: q('rollover').checked };
    if (isNew) b.kind = q('kind').value; else b.archived = q('archived').checked;
    if (await attempt(() => (isNew ? api('POST', '/categories', b) : api('PATCH', `/categories/${c.id}`, b)), 'Saved')) { dlg.close(); await reload(); }
  };
  const del = dlg.el.querySelector('[data-del]');
  if (del) del.onclick = async () => { if (await confirmBox(`Delete ${c.name}? Its transactions keep their amounts but lose the category.`) && await attempt(() => api('DELETE', `/categories/${c.id}`), 'Deleted')) { dlg.close(); await reload(); } };
}

// ---------- Settings ----------
export async function settings() {
  const d = S.data;
  const s = d.settings;
  const foreign = [...new Set(d.accounts.map((a) => a.currency).filter((c) => c !== s.base_currency))];
  const el = h(`<div class="sx-page">
    <header class="sx-head"><h1>Settings</h1></header>
    <section class="sx-card"><h2>General</h2><div class="sx-form">
      <div class="row2"><label class="field">Main currency<input name="base_currency" maxlength="3" value="${esc(s.base_currency)}"${d.totals.transactions ? ' disabled title="Fixed once there are transactions"' : ''}></label>
      <label class="field">Time zone<input name="tz" value="${esc(s.tz)}" list="sx-tz"></label></div>
      <datalist id="sx-tz">${['Australia/Melbourne', 'Australia/Sydney', 'Australia/Brisbane', 'Australia/Adelaide', 'Australia/Perth', 'Australia/Hobart', 'Australia/Darwin', 'Pacific/Auckland', 'UTC'].map((z) => `<option value="${z}">`).join('')}</datalist>
      <button type="button" class="btn" data-save-general>Save</button></div></section>
    ${foreign.length ? `<section class="sx-card"><h2>Exchange rates</h2><p class="muted small">How much one ${esc(s.base_currency)} buys. Fetched daily from the European Central Bank's reference rates${d.fx.date ? ` (last ${esc(d.fx.date)})` : ''}; type a rate to fix it.</p>
      <div class="sx-form">${foreign.map((c) => `<label class="field">1 ${esc(s.base_currency)} = ? ${esc(c)}<input data-fx="${esc(c)}" inputmode="decimal" value="${esc(s.fx_manual[c] || '')}" placeholder="${esc(d.fx.rates[c] || 'unknown')}"></label>`).join('')}<button type="button" class="btn" data-save-fx>Save rates</button></div></section>` : ''}
    <section class="sx-card"><h2>Up Bank</h2><div data-up></div></section>
    <section class="sx-card"><h2>Your data</h2>
      <p class="muted small">${d.totals.transactions} transactions${d.totals.files ? `, ${d.totals.files} files (${Math.round(d.totals.file_bytes / 1024 / 1024 * 10) / 10} MB)` : ''}. Everything is stored in your own Cloudflare account; nothing is shared.</p>
      <div class="sx-row-actions"><a class="btn" href="/api/v1/export" download>Download everything (JSON)</a><a class="btn" href="/api/v1/export/transactions.csv" download>Transactions (CSV)</a></div>
      <p class="muted small">To restore a JSON download, use Import. Files attached to transactions are not in the download.</p>
      <details><summary class="bad">Delete everything</summary><div class="sx-form"><p>This deletes every account, transaction, budget, rule and file. Download a copy first.</p><label class="field">Type DELETE EVERYTHING<input name="confirm" autocomplete="off"></label><button type="button" class="btn danger-fill" data-reset>Delete everything</button></div></details>
    </section>
    <section class="sx-card"><h2>Keyboard</h2><ul class="sx-rows"><li><span>Add a transaction</span><kbd>N</kbd></li><li><span>Search</span><kbd>/</kbd></li><li><span>Go to Overview, Transactions, Accounts, Budgets, Reports, Import, Settings</span><span><kbd>G</kbd> then <kbd>O T A B R I S</kbd></span></li></ul></section>
  </div>`);
  el.querySelector('[data-save-general]').onclick = async () => {
    const b = { tz: el.querySelector('[name=tz]').value.trim() };
    if (!el.querySelector('[name=base_currency]').disabled) b.base_currency = el.querySelector('[name=base_currency]').value.trim().toUpperCase();
    if (await attempt(() => api('PUT', '/settings', b), 'Saved')) await reload();
  };
  const fxBtn = el.querySelector('[data-save-fx]');
  if (fxBtn) fxBtn.onclick = async () => {
    const m = {};
    for (const i of $$('[data-fx]', el)) if (Number(i.value) > 0) m[i.dataset.fx] = Number(i.value);
    if (await attempt(() => api('PUT', '/settings', { fx_manual: m }), 'Rates saved')) await reload();
  };
  el.querySelector('[data-reset]').onclick = async () => {
    const v = el.querySelector('[name=confirm]').value;
    if (v !== 'DELETE EVERYTHING') return toast('Type DELETE EVERYTHING first', { bad: true });
    if (await attempt(() => api('POST', '/reset', { confirm: v }), 'Everything deleted')) { await reload({ render: false }); go('#/'); }
  };
  upSection(el.querySelector('[data-up]'));
  return el;
}

async function upSection(box) {
  const up = S.data.up;
  if (!up.configured) {
    box.innerHTML = `<p>Sync transactions straight from Up instead of downloading files.</p><ol class="small"><li>In the Up app or at api.up.com.au, make a <b>personal access token</b>.</li><li>In Cloudflare, open the <b>stash</b> Worker, then Settings, Variables and Secrets, and add a secret named <code>UP_TOKEN</code> with the token.</li><li>Come back here to link your Up accounts.</li></ol><p class="muted small">The token can read your Up accounts and transactions (it can't move money). It stays a Worker secret, never in the database or the code.</p>`;
    return;
  }
  box.innerHTML = '<p class="muted">Loading your Up accounts…</p>';
  let list;
  try { list = await api('GET', '/up/accounts'); } catch (err) { box.innerHTML = `<p class="bad">${esc(err.message)}</p>`; return; }
  box.innerHTML = `<p class="muted small">${up.last ? `Last synced ${esc(new Date(up.last.at).toLocaleString('en-AU'))}: ${up.last.added} new, ${up.last.updated} updated.` : 'Not synced yet.'} Stash syncs when you open it, at most every 6 hours.</p>
    <table class="sx-table"><thead><tr><th>Up account</th><th class="num">Balance</th><th>Stash account</th></tr></thead><tbody>${list.map((a) => `<tr><td>${esc(a.name)} <span class="muted small">${esc(a.type.toLowerCase())}</span></td><td class="num">${esc(money(a.balance, a.currency))}</td>
      <td><select data-up="${esc(a.up_id)}"><option value="">Not linked</option><option value="new">Make a new account</option>${acctOptions(a.linked && a.linked.id, { none: null })}</select></td></tr>`).join('')}</tbody></table>
    <div class="sx-form"><label class="field">First sync brings in transactions from<input type="date" name="since" value="${esc(new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10))}"></label>
    <div class="sx-row-actions"><button type="button" class="btn primary" data-sync>${ICONS.sync}<span>Sync now</span></button></div></div>`;
  for (const sel of $$('[data-up]', box)) {
    const cur = list.find((x) => x.up_id === sel.dataset.up);
    if (!cur.linked) sel.value = '';
    sel.onchange = async () => {
      const r = await attempt(() => api('PUT', '/up/link', { up_id: sel.dataset.up, account_id: sel.value || null }), sel.value ? 'Linked' : 'Unlinked');
      if (r) { await reload({ render: false }); upSection(box); }
    };
  }
  box.querySelector('[data-sync]').onclick = async (e) => {
    e.currentTarget.disabled = true;
    const first = !up.last;
    let r;
    do {
      r = await attempt(() => api('POST', '/up/sync', first ? { since: box.querySelector('[name=since]').value } : {}));
    } while (r && r.more);
    if (r) { toast(`Up: ${r.added} new, ${r.updated} updated`); await reload({ render: false }); upSection(box); }
  };
}
