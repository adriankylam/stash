// Budgets, bills, goals and recurring transactions.
import { $, $$, h, esc, money, dateText, monthText, meter, toast, dialog, toCents, centsText, confirmBox, ICONS, wireTips } from './ui.js';
import { S, L, api, attempt, reload, go, base, today, catName, catOptions, acctOptions } from './app.js';
import { addMonth, FREQS } from './dates.js';
import { remindDays } from './subs.js';
import { budgetedSpend } from './views.js';

const FREQ_LABEL = { daily: 'day', weekly: 'week', fortnightly: 'fortnight', monthly: 'month', quarterly: 'quarter', yearly: 'year' };
export const freqText = (freq, every) => (every > 1 ? `Every ${every} ${FREQ_LABEL[freq]}s` : `Every ${FREQ_LABEL[freq]}`);
const freqOptions = (sel) => FREQS.map((f) => `<option value="${f}"${f === sel ? ' selected' : ''}>${f[0].toUpperCase() + f.slice(1)}</option>`).join('');

// ---------- Budgets ----------
export async function budgets(r) {
  const month = /^\d{4}-\d{2}$/.test(r.args[0] || '') ? r.args[0] : today().slice(0, 7);
  const b = await api('GET', `/budgets/${month}`);
  const showAll = r.q.get('all') === '1';
  const used = (c) => c.budget != null || c.spent || c.carried;
  const all = b.categories.filter((c) => c.kind === 'expense' && (!c.archived || c.spent));
  const cats = showAll ? all : all.filter((c) => used(c) || all.some((k) => k.parent_id === c.id && used(k)));
  const hidden = all.length - cats.length;
  const tops = cats.filter((c) => !c.parent_id || !cats.some((p) => p.id === c.parent_id));
  const kids = (id) => cats.filter((c) => c.parent_id === id);
  const left = (c) => (c.budget == null ? null : c.budget + c.carried - c.spent);
  const sumTree = (c) => {
    const ks = kids(c.id);
    const budget = [c, ...ks].some((x) => x.budget != null) ? [c, ...ks].reduce((a, x) => a + (x.budget || 0) + (x.carried || 0), 0) : null;
    return { budget, spent: [c, ...ks].reduce((a, x) => a + x.spent, 0) };
  };
  const toBudget = b.income - b.budgeted;
  const inBudgets = budgetedSpend(month, b.categories.map((c) => ({ month, category_id: c.id, kind: 'expense', amount: c.spent })));
  const row = (c, sub) => {
    const l = left(c);
    const tree = sub ? null : sumTree(c);
    const shownBudget = sub || !kids(c.id).length ? (c.budget == null ? null : c.budget + c.carried) : tree.budget;
    const spent = sub || !kids(c.id).length ? c.spent : tree.spent;
    return `<tr class="${sub ? 'sub' : 'top'}" data-id="${c.id}">
      <th scope="row"><a href="#/tx?category=${c.id}${sub ? '' : kids(c.id).map((k) => ',' + k.id).join('')}&from=${month}-01&to=${month}-31">${esc(c.name)}</a>${c.rollover ? ' <span class="muted small" title="Unspent money carries over">rolls over</span>' : ''}</th>
      <td class="num"><button type="button" class="sx-amount-btn${c.own ? ' own' : ''}" data-set="${c.id}" aria-label="Budget for ${esc(c.name)}" title="${c.own ? 'Set for this month only' : 'Usual monthly amount'}">${c.budget == null ? '<span class="muted">Set</span>' : esc(money(c.budget, base(), { whole: c.budget % 100 === 0 }))}</button>${c.carried ? `<div class="muted small">${c.carried > 0 ? '+' : ''}${esc(money(c.carried, base(), { whole: true }))} carried</div>` : ''}</td>
      <td class="num">${esc(money(spent, base()))}</td>
      <td class="meter">${shownBudget ? meter(spent, shownBudget) : ''}</td>
      <td class="num ${shownBudget != null && shownBudget - spent < 0 ? 'neg' : ''}">${shownBudget == null ? '' : esc(money(shownBudget - spent, base()))}</td></tr>`;
  };
  void left;
  const el = h(`<div class="sx-page wide">
    <header class="sx-head"><h1>Budgets</h1>
      <div class="sx-month"><a class="icon-btn" href="#/budgets/${addMonth(month, -1)}" aria-label="Previous month">${ICONS.back}</a><span>${esc(monthText(month))}</span><a class="icon-btn" href="#/budgets/${addMonth(month, 1)}" aria-label="Next month">${ICONS.next}</a>${month !== today().slice(0, 7) ? `<a class="btn small" href="#/budgets">This month</a>` : ''}</div></header>
    <section class="sx-tiles">
      <div class="sx-tile"><span class="sx-tile-label">Money in</span><strong>${esc(money(b.income, base(), { whole: true }))}</strong></div>
      <div class="sx-tile"><span class="sx-tile-label">Budgeted</span><strong>${esc(money(b.budgeted, base(), { whole: true }))}</strong><span class="muted small">${toBudget >= 0 ? `${esc(money(toBudget, base(), { whole: true }))} of income not budgeted` : `${esc(money(-toBudget, base(), { whole: true }))} more than income`}</span></div>
      <div class="sx-tile"><span class="sx-tile-label">Spent</span><strong>${esc(money(b.spent, base(), { whole: true }))}</strong>${b.budgeted ? `${meter(inBudgets, b.budgeted)}<span class="muted small">${esc(money(inBudgets, base(), { whole: true }))} of it in budgeted categories</span>` : ''}${b.uncategorised ? `<a class="small" href="#/tx?uncategorised=1&from=${month}-01&to=${month}-31">${esc(money(b.uncategorised, base()))} has no category</a>` : ''}</div>
    </section>
    ${tops.length ? `<div class="sx-table-wrap"><table class="sx-table sx-budget"><thead><tr><th>Category</th><th class="num">Budget</th><th class="num">Spent</th><th><span class="sr">Progress</span></th><th class="num">Left</th></tr></thead>
      <tbody>${tops.map((c) => row(c, false) + kids(c.id).map((k) => row(k, true)).join('')).join('')}</tbody></table></div>` : '<p class="muted">No spending categories yet. <a href="#/categories">Add some</a>.</p>'}
    ${hidden ? `<p><a href="#/budgets/${month}?all=1">Show ${hidden} categories with no budget and no spending</a></p>` : showAll ? `<p><a href="#/budgets/${month}">Hide unused categories</a></p>` : ''}
    <p class="muted small">Press an amount to change it: for every month, or for ${esc(monthText(month, { year: false }))} only. A category's budget includes its sub-categories' spending when only the top one has a budget.</p>
  </div>`);
  el.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-set]');
    if (!btn) return;
    const c = b.categories.find((x) => x.id === btn.dataset.set);
    const dlg = dialog({
      title: `Budget for ${c.name}`,
      body: `<div class="sx-form"><label class="field">Amount each month<input name="amt" inputmode="decimal" value="${esc(centsText(c.budget))}" placeholder="No budget"></label>
        <label class="sx-switch"><input type="radio" name="scope" value="all" ${c.own ? '' : 'checked'}> Every month</label>
        <label class="sx-switch"><input type="radio" name="scope" value="one" ${c.own ? 'checked' : ''}> ${esc(monthText(month))} only</label>
        <label class="sx-switch"><input type="checkbox" name="roll" ${c.rollover ? 'checked' : ''}> Carry unspent money (or overspending) into next month</label></div>`,
      actions: `${c.own ? '<button type="button" class="btn ghost" data-reset>Use the usual amount</button>' : ''}<span class="grow"></span><button type="button" class="btn primary" data-ok>Save</button>`,
    });
    const amtIn = dlg.body.querySelector('[name=amt]');
    amtIn.select();
    const reset = dlg.el.querySelector('[data-reset]');
    if (reset) reset.onclick = async () => { if (await attempt(() => api('PUT', `/budgets/${month}/${c.id}`, { amount: null }))) { dlg.close(); go(`#/budgets/${month}`); } };
    dlg.el.querySelector('[data-ok]').onclick = async () => {
      const raw = amtIn.value.trim();
      const amount = raw ? toCents(raw) : null;
      if (raw && amount == null) return toast('Check the amount', { bad: true });
      const one = dlg.body.querySelector('[name=scope]:checked').value === 'one';
      const roll = dlg.body.querySelector('[name=roll]').checked;
      const ok = await attempt(async () => {
        if (one) await api('PUT', `/budgets/${month}/${c.id}`, { amount });
        else { await api('PATCH', `/categories/${c.id}`, { budget: amount, rollover: roll }); if (c.own) await api('PUT', `/budgets/${month}/${c.id}`, { amount: null }); }
        if (one && roll !== !!c.rollover) await api('PATCH', `/categories/${c.id}`, { rollover: roll });
        return true;
      });
      if (ok) { dlg.close(); await reload({ render: false }); go(`#/budgets/${month}`); }
    };
  });
  return el;
}

// ---------- Bills ----------
export async function bills() {
  const res = await api('GET', '/bills');
  const status = new Map(res.status.map((s) => [s.id, s]));
  const active = res.bills.filter((b) => b.active);
  const perMonth = active.reduce((a, b) => a + monthly(b), 0);
  const el = h(`<div class="sx-page">
    <header class="sx-head"><h1>Bills and subscriptions</h1><div class="sx-head-actions"><button class="btn primary" type="button" data-new>${ICONS.plus}<span>New bill</span></button></div></header>
    ${active.length ? `<p class="sx-lead">About <strong>${esc(money(perMonth, base(), { whole: true }))}</strong> a month, ${esc(money(perMonth * 12, base(), { whole: true }))} a year.</p>` : ''}
    <ul class="sx-cards">${res.bills.map((b) => {
      const st = status.get(b.id);
      const recent = st ? st.due.slice(-4) : [];
      return `<li class="sx-card bill${b.active ? '' : ' off'}"><button type="button" class="sx-card-btn" data-edit="${b.id}">
        <span class="t">${esc(b.name)}</span>
        <span class="num">${esc(b.amount_min === b.amount_max ? money(b.amount_max, base()) : `${money(b.amount_min, base(), { whole: true })} to ${money(b.amount_max, base(), { whole: true })}`)}</span>
        <span class="muted small">${esc(freqText(b.freq, b.every))}${st && st.next ? ` · ${b.kind === 'subscription' && b.auto_renew !== 0 ? 'renews' : 'next'} ${esc(dateText(st.next, { today: today() }))}` : b.active ? '' : ' · paused'}${b.category_id ? ` · ${esc(catName(b.category_id))}` : ''}</span>
        ${subLine(b, b.kind === 'subscription' && res.prices && res.prices[b.id])}</button>
        <div class="sx-dues">${recent.map((d) => `<a class="due ${d.state}" href="${d.txn_id ? '#/tx?bill=' + b.id : '#/bills'}" data-tip="${esc(`<b>${esc(dateText(d.date, { year: true }))}</b><div>${d.state === 'paid' ? `Paid ${esc(money(d.amount, base()))}` : d.state === 'missed' ? 'No payment found' : 'Coming up'}</div>`)}">${d.state === 'paid' ? ICONS.check : ''}<span>${esc(dateText(d.date))}</span><span class="sr">${d.state}</span></a>`).join('')}</div></li>`;
    }).join('')}</ul>
    ${res.bills.some((b) => b.kind === 'subscription') ? '<p class="muted small">Subscription reminders come to your phone as Howl alerts with Kennel\'s 8 AM check: 7 and 1 days before a renewal every 3 months or more, 3 and 1 days before and on the day a free trial ends, and when a payment\'s price changes. Change the days on each subscription.</p>' : ''}
    ${res.bills.length ? '<p class="muted small">Payments are linked to a bill when the payee or description contains the bill\'s match text and the amount is in range, or when you pick the bill on a transaction. A due date counts as paid by a payment within 10 days of it, and as missed 3 days after it passes.</p>' : '<p class="muted">Add your regular bills and subscriptions (rent, power, phone, streaming) to see what is coming up and spot a missed payment.</p>'}
  </div>`);
  wireTips(el);
  el.querySelector('[data-new]').onclick = () => editBill(null);
  el.addEventListener('click', (e) => { const b = e.target.closest('[data-edit]'); if (b) editBill(res.bills.find((x) => x.id === b.dataset.edit)); });
  return el;
}

// Under a subscription: trial end, reminder days, tag, and a price change.
function subLine(b, pc) {
  const bits = [];
  if (b.kind === 'subscription') {
    if (b.trial_end && b.trial_end >= today()) bits.push(`Free trial ends ${dateText(b.trial_end, { today: today() })}`);
    if (b.cancel_days) bits.push(`${b.cancel_days} days' notice to cancel`);
    const days = remindDays(b);
    bits.push(days.length ? `Reminders ${days.map((d) => (d ? `${d}d` : 'on the day')).join(', ')}` : 'No renewal reminders');
    if (b.auto_renew === 0) bits.push('Renew by hand');
  }
  if (b.tag) bits.push(`#${b.tag}`);
  const price = pc ? `<span class="small ${pc.to > pc.from ? 'neg' : 'pos'}">Price ${pc.to > pc.from ? 'up' : 'down'}: ${esc(money(pc.from, base()))} → ${esc(money(pc.to, base()))} on ${esc(dateText(pc.date))}</span>` : '';
  return (bits.length ? `<span class="muted small">${b.kind === 'subscription' ? '<span class="sx-tag">Subscription</span> ' : ''}${esc(bits.join(' · '))}</span>` : '') + price;
}

function monthly(b) {
  const avg = (b.amount_min + b.amount_max) / 2;
  const per = { daily: 365 / 12, weekly: 52 / 12, fortnightly: 26 / 12, monthly: 1, quarterly: 1 / 3, yearly: 1 / 12 }[b.freq] || 1;
  return Math.round((avg * per) / (b.every || 1));
}

function editBill(b) {
  const isNew = !b;
  b = b || { freq: 'monthly', every: 1, anchor: today(), active: 1, match: '' };
  const dlg = dialog({
    title: isNew ? 'New bill or subscription' : `Edit ${b.name}`,
    body: `<div class="sx-form">
      <label class="field">Name<input name="name" maxlength="80" value="${esc(b.name || '')}" placeholder="e.g. Netflix"></label>
      <div class="row2"><label class="field">Amount (lowest)<input name="min" inputmode="decimal" value="${esc(centsText(b.amount_min))}"></label>
      <label class="field">Amount (highest)<input name="max" inputmode="decimal" value="${esc(centsText(b.amount_max))}" placeholder="Same"></label></div>
      <div class="row2"><label class="field">How often<select name="freq">${freqOptions(b.freq)}</select></label>
      <label class="field">Every<input name="every" type="number" min="1" max="52" value="${b.every || 1}"></label></div>
      <div class="row2"><label class="field">A due date<input type="date" name="anchor" value="${esc(b.anchor)}"></label>
      <label class="field">Ends (optional)<input type="date" name="end_date" value="${esc(b.end_date || '')}"></label></div>
      <label class="field">Match payments containing<input name="match" maxlength="80" value="${esc(b.match)}" placeholder="Defaults to the name"></label>
      <div class="row2"><label class="field">Category<select name="category_id">${catOptions('expense', b.category_id)}</select></label>
      <label class="field">Paid from<select name="account_id">${acctOptions(b.account_id, { none: 'Any account' })}</select></label></div>
      <label class="sx-switch"><input type="checkbox" name="sub"${b.kind === 'subscription' ? ' checked' : ''}> Subscription (renewal reminders on your phone)</label>
      <fieldset class="sx-sub"${b.kind === 'subscription' ? '' : ' hidden'}><legend class="sr">Subscription</legend>
      <div class="row2"><label class="field">Remind me, days before<input name="remind" maxlength="40" value="${esc(b.remind === 'off' ? 'off' : b.remind || '')}" placeholder="Usual: 7, 1 (yearly)"></label>
      <label class="field">Notice to cancel (days)<input name="cancel_days" type="number" min="0" max="365" value="${b.cancel_days || 0}"></label></div>
      <div class="row2"><label class="field">Free trial ends<input type="date" name="trial_end" value="${esc(b.trial_end || '')}"></label>
      <label class="field">Tag<input name="tag" maxlength="30" value="${esc(b.tag || '')}" placeholder="e.g. tech"></label></div>
      <label class="field">Website (to manage or cancel)<input name="url" maxlength="300" inputmode="url" value="${esc(b.url || '')}" placeholder="https://"></label>
      <label class="sx-switch"><input type="checkbox" name="auto_renew"${b.auto_renew === 0 ? '' : ' checked'}> Renews by itself</label>
      <p class="muted small">Write <b>off</b> for no renewal reminders. "Tech" ones also show in Kennel's Renewals.</p></fieldset>
      ${isNew ? '' : `<label class="sx-switch"><input type="checkbox" name="active"${b.active ? ' checked' : ''}> Active</label>`}
      <label class="field">Notes<textarea name="notes" rows="2">${esc(b.notes || '')}</textarea></label></div>`,
    actions: `${isNew ? '' : `<button type="button" class="btn danger" data-del>Delete</button><a class="btn ghost" href="#/tx?bill=${b.id}">Payments</a>`}<span class="grow"></span><button type="button" class="btn primary" data-ok>Save</button>`,
  });
  const v = (n) => dlg.body.querySelector(`[name=${n}]`).value.trim();
  dlg.el.querySelector('[data-ok]').onclick = async () => {
    const min = toCents(v('min'));
    const max = v('max') ? toCents(v('max')) : min;
    if (!v('name') || min == null || max == null) return toast('Give a name and an amount', { bad: true });
    const body = { name: v('name'), amount_min: min, amount_max: max, freq: v('freq'), every: Number(v('every')) || 1, anchor: v('anchor'), end_date: v('end_date') || null,
      match: v('match') || v('name'), category_id: v('category_id') || null, account_id: v('account_id') || null, notes: dlg.body.querySelector('[name=notes]').value };
    if (!isNew) body.active = dlg.body.querySelector('[name=active]').checked;
    const sub = dlg.body.querySelector('[name=sub]').checked;
    body.kind = sub ? 'subscription' : 'bill';
    body.tag = v('tag');
    if (sub) Object.assign(body, { remind: v('remind'), cancel_days: Number(v('cancel_days')) || 0, trial_end: v('trial_end') || null, url: v('url'), auto_renew: dlg.body.querySelector('[name=auto_renew]').checked });
    if (await attempt(() => (isNew ? api('POST', '/bills', body) : api('PATCH', `/bills/${b.id}`, body)), 'Saved')) {
      dlg.close();
      if (isNew && await confirmBox('Link past payments that match this bill? Rules can do this too.', { ok: 'Link them', danger: false })) await linkPast(body);
      await reload();
    }
  };
  const subBox = dlg.body.querySelector('[name=sub]');
  subBox.onchange = () => { dlg.body.querySelector('.sx-sub').hidden = !subBox.checked; };
  const del = dlg.el.querySelector('[data-del]');
  if (del) del.onclick = async () => { if (await confirmBox(`Delete ${b.name}? Its payments stay, unlinked.`) && await attempt(() => api('DELETE', `/bills/${b.id}`), 'Deleted')) { dlg.close(); await reload(); } };
  const ghost = dlg.el.querySelector('a.btn.ghost');
  if (ghost) ghost.onclick = () => dlg.close();
}

// Link existing payments by making a one-off rule run (not saved).
async function linkPast(bill) {
  const saved = (await api('GET', '/bills')).bills.find((x) => x.name === bill.name);
  if (!saved) return;
  const rule = await api('POST', '/rules', { name: `Link ${bill.name}`, active: false, conditions: [{ field: 'text', op: 'contains', value: bill.match }, { field: 'amount', op: 'between', value: `${Math.floor(bill.amount_min * 0.95)},${Math.ceil(bill.amount_max * 1.05)}` }], actions: [{ type: 'bill', value: saved.id }, ...(bill.category_id ? [{ type: 'category', value: bill.category_id }] : [])] });
  let next = null, changed = 0;
  do {
    const r = await api('POST', '/rules/apply', { rule_id: rule.id, cursor: next });
    changed += r.changed; next = r.next;
  } while (next);
  await api('DELETE', `/rules/${rule.id}`);
  toast(`Linked ${changed} past payment${changed === 1 ? '' : 's'}`);
}

// ---------- Goals ----------
export async function goals() {
  const list = S.data.goals;
  const el = h(`<div class="sx-page">
    <header class="sx-head"><h1>Savings goals</h1><div class="sx-head-actions"><button class="btn primary" type="button" data-new>${ICONS.plus}<span>New goal</span></button></div></header>
    ${list.length ? '' : '<p class="muted">Put money aside for something: a holiday, a car, an emergency fund. Add money by hand, or pick the goal on a transfer into its account.</p>'}
    <ul class="sx-cards">${list.filter((g) => !g.archived).map(goalCard).join('')}</ul>
    ${list.some((g) => g.archived) ? `<details><summary>Archived</summary><ul class="sx-cards">${list.filter((g) => g.archived).map(goalCard).join('')}</ul></details>` : ''}
  </div>`);
  el.querySelector('[data-new]').onclick = () => editGoal(null);
  el.addEventListener('click', (e) => {
    const b = e.target.closest('[data-goal]');
    if (!b) return;
    const g = list.find((x) => x.id === b.dataset.goal);
    if (b.dataset.act === 'add' || b.dataset.act === 'out') moveMoney(g, b.dataset.act === 'out');
    else editGoal(g);
  });
  return el;
}

function goalCard(g) {
  const pct = Math.floor((g.saved / (g.target || 1)) * 100);
  const a = g.account_id && L.acct.get(g.account_id);
  let pace = '';
  if (g.target_date && g.saved < g.target) {
    const months = Math.max(1, (Date.parse(g.target_date) - Date.parse(today())) / (30.44 * 864e5));
    pace = `${money(Math.ceil((g.target - g.saved) / months), base(), { whole: true })} a month to reach it by ${dateText(g.target_date, { year: true })}`;
  }
  return `<li class="sx-card goal"><button type="button" class="sx-card-btn" data-goal="${g.id}">
    <span class="t">${esc(g.name)}</span><span class="num">${pct}%</span>
    <span class="muted small">${esc(money(g.saved, base()))} of ${esc(money(g.target, base()))}${a ? ` · in ${esc(a.name)}` : ''}</span></button>
    ${meter(g.saved, g.target, { goal: true })}
    <p class="muted small">${esc(g.saved >= g.target ? 'Reached!' : pace || `${money(g.target - g.saved, base())} to go`)}</p>
    <div class="sx-row-actions"><button type="button" class="btn small" data-goal="${g.id}" data-act="add">${ICONS.plus}<span>Add money</span></button><button type="button" class="btn small ghost" data-goal="${g.id}" data-act="out">Take out</button><a class="btn small ghost" href="#/tx?goal=${g.id}">Transactions</a></div></li>`;
}

function editGoal(g) {
  const isNew = !g;
  g = g || {};
  const dlg = dialog({
    title: isNew ? 'New savings goal' : `Edit ${g.name}`,
    body: `<div class="sx-form"><label class="field">Name<input name="name" maxlength="80" value="${esc(g.name || '')}" placeholder="e.g. Japan trip"></label>
      <div class="row2"><label class="field">Target<input name="target" inputmode="decimal" value="${esc(centsText(g.target))}"></label>
      <label class="field">By (optional)<input type="date" name="target_date" value="${esc(g.target_date || '')}"></label></div>
      <label class="field">Kept in<select name="account_id">${acctOptions(g.account_id, { none: 'Any account' })}</select></label>
      ${isNew ? '' : `<label class="sx-switch"><input type="checkbox" name="archived"${g.archived ? ' checked' : ''}> Archived</label><div data-events class="sx-events"></div>`}
      <label class="field">Notes<textarea name="notes" rows="2">${esc(g.notes || '')}</textarea></label></div>`,
    actions: `${isNew ? '' : '<button type="button" class="btn danger" data-del>Delete</button>'}<span class="grow"></span><button type="button" class="btn primary" data-ok>Save</button>`,
  });
  const v = (n) => dlg.body.querySelector(`[name=${n}]`).value.trim();
  if (!isNew) {
    api('GET', `/goals/${g.id}/events`).then((ev) => {
      dlg.body.querySelector('[data-events]').innerHTML = ev.length ? `<h3>History</h3><ul class="sx-rows">${ev.slice(0, 30).map((x) => `<li><span>${esc(dateText(x.date, { year: true }))} <span class="muted small">${esc(x.note || (x.txn_id ? 'Transaction' : ''))}</span></span><span class="num ${x.amount < 0 ? 'neg' : 'pos'}">${esc(money(x.amount, base(), { sign: true }))}${x.txn_id ? '' : ` <button type="button" class="icon-btn tiny" data-ev="${x.id}" aria-label="Remove">${ICONS.trash}</button>`}</span></li>`).join('')}</ul>` : '';
    });
    dlg.body.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-ev]');
      if (b && await attempt(() => api('DELETE', `/goals/${g.id}/events/${b.dataset.ev}`), 'Removed')) { b.closest('li').remove(); await reload({ render: false }); }
    });
  }
  dlg.el.querySelector('[data-ok]').onclick = async () => {
    const target = toCents(v('target'));
    if (!v('name') || target == null) return toast('Give a name and a target', { bad: true });
    const body = { name: v('name'), target, target_date: v('target_date') || null, account_id: v('account_id') || null, notes: dlg.body.querySelector('[name=notes]').value };
    if (!isNew) body.archived = dlg.body.querySelector('[name=archived]').checked;
    if (await attempt(() => (isNew ? api('POST', '/goals', body) : api('PATCH', `/goals/${g.id}`, body)), 'Saved')) { dlg.close(); await reload(); }
  };
  const del = dlg.el.querySelector('[data-del]');
  if (del) del.onclick = async () => { if (await confirmBox(`Delete the goal ${g.name}? No money moves; transactions stay.`) && await attempt(() => api('DELETE', `/goals/${g.id}`), 'Deleted')) { dlg.close(); await reload(); } };
}

function moveMoney(g, out) {
  const dlg = dialog({
    title: out ? `Take money out of ${g.name}` : `Add money to ${g.name}`,
    body: `<div class="sx-form"><div class="row2"><label class="field">Amount<input name="amt" inputmode="decimal"></label><label class="field">Date<input type="date" name="date" value="${esc(today())}"></label></div>
      <label class="field">Note<input name="note" maxlength="200"></label><p class="muted small">This only counts the money toward the goal. To move money between accounts, add a transfer and pick the goal on it.</p></div>`,
    actions: '<span class="grow"></span><button type="button" class="btn primary" data-ok>Save</button>',
  });
  dlg.body.querySelector('[name=amt]').focus();
  dlg.el.querySelector('[data-ok]').onclick = async () => {
    const c = toCents(dlg.body.querySelector('[name=amt]').value);
    if (!c) return toast('Enter an amount', { bad: true });
    if (await attempt(() => api('POST', `/goals/${g.id}/events`, { amount: out ? -Math.abs(c) : Math.abs(c), date: dlg.body.querySelector('[name=date]').value, note: dlg.body.querySelector('[name=note]').value }), 'Saved')) { dlg.close(); await reload(); }
  };
}

// ---------- Recurring ----------
export async function recurring() {
  const list = S.data.recurring;
  const due = new Set(S.data.recurring_due);
  const el = h(`<div class="sx-page">
    <header class="sx-head"><h1>Recurring transactions</h1><div class="sx-head-actions"><button class="btn primary" type="button" data-new>${ICONS.plus}<span>New schedule</span></button></div></header>
    ${list.length ? '' : '<p class="muted">Schedules add a transaction on each date: your pay, rent, a regular transfer to savings. Automatic ones are added on the first visit of the day; others wait for you to confirm.</p>'}
    <ul class="sx-rows big">${list.map((r) => {
      const t = r.template;
      const a = L.acct.get(t.account_id);
      return `<li class="${r.active ? '' : 'off'}"><button type="button" class="sx-row-btn" data-edit="${r.id}"><span>${esc(r.name)}<span class="muted small">${esc(freqText(r.freq, r.every))} · ${r.active ? `next ${esc(dateText(r.next_date, { today: today() }))}` : 'paused'} · ${r.auto ? 'automatic' : 'asks first'} · ${esc(a ? a.name : '?')}${t.kind === 'transfer' ? ` to ${esc(L.acct.get(t.to_account_id)?.name || '?')}` : t.category_id ? ` · ${esc(catName(t.category_id))}` : ''}</span></span>
        <span class="num ${t.kind === 'income' ? 'pos' : ''}">${t.kind === 'income' ? '+' : t.kind === 'expense' ? '−' : ''}${esc(money(t.amount, a ? a.currency : base()))}</span></button>
        ${due.has(r.id) ? `<div class="sx-row-actions"><b class="sx-badge">Due ${esc(dateText(r.next_date))}</b><button type="button" class="btn small primary" data-run="${r.id}">Add it</button><button type="button" class="btn small ghost" data-skip="${r.id}">Skip</button></div>` : ''}</li>`;
    }).join('')}</ul></div>`);
  el.querySelector('[data-new]').onclick = () => editRecurring(null);
  el.addEventListener('click', async (e) => {
    const ed = e.target.closest('[data-edit]'), run = e.target.closest('[data-run]'), skip = e.target.closest('[data-skip]');
    if (ed) editRecurring(list.find((x) => x.id === ed.dataset.edit));
    if (run && await attempt(() => api('POST', `/recurring/${run.dataset.run}/run`), 'Added')) await reload();
    if (skip && await attempt(() => api('POST', `/recurring/${skip.dataset.skip}/skip`), 'Skipped')) await reload();
  });
  return el;
}

function editRecurring(r) {
  const isNew = !r;
  r = r || { freq: 'monthly', every: 1, anchor: today(), auto: 1, active: 1, template: { kind: 'expense', account_id: (S.data.accounts.find((a) => !a.archived) || {}).id, amount: null, payee: '', tags: [] } };
  const t = r.template;
  const dlg = dialog({
    title: isNew ? 'New recurring transaction' : `Edit ${r.name}`,
    body: `<div class="sx-form">
      <label class="field">Name<input name="name" maxlength="80" value="${esc(r.name || '')}" placeholder="e.g. Pay, Rent"></label>
      <div class="row2"><label class="field">Type<select name="kind">${['expense', 'income', 'transfer'].map((k) => `<option value="${k}"${t.kind === k ? ' selected' : ''}>${k === 'expense' ? 'Money out' : k === 'income' ? 'Money in' : 'Transfer'}</option>`).join('')}</select></label>
      <label class="field">Amount<input name="amount" inputmode="decimal" value="${esc(centsText(t.amount))}"></label></div>
      <div class="row2"><label class="field">Account<select name="account_id">${acctOptions(t.account_id)}</select></label>
      <label class="field xfer">To account<select name="to_account_id">${acctOptions(t.to_account_id, { none: 'Pick one' })}</select></label>
      <label class="field cat">Category<select name="category_id"></select></label></div>
      <label class="field">Payee<input name="payee" maxlength="200" value="${esc(t.payee || '')}"></label>
      <div class="row2"><label class="field">How often<select name="freq">${freqOptions(r.freq)}</select></label>
      <label class="field">Every<input name="every" type="number" min="1" max="52" value="${r.every}"></label></div>
      <div class="row2"><label class="field">${isNew ? 'First date' : 'Next date'}<input type="date" name="next" value="${esc(isNew ? r.anchor : r.next_date)}"></label>
      <label class="field">Ends (optional)<input type="date" name="end_date" value="${esc(r.end_date || '')}"></label></div>
      <label class="sx-switch"><input type="checkbox" name="auto"${r.auto ? ' checked' : ''}> Add automatically (otherwise it waits for you to confirm)</label>
      ${isNew ? '' : `<label class="sx-switch"><input type="checkbox" name="active"${r.active ? ' checked' : ''}> Active</label>`}</div>`,
    actions: `${isNew ? '' : `<button type="button" class="btn danger" data-del>Delete</button><a class="btn ghost" href="#/tx?recurring=${r.id}">History</a>`}<span class="grow"></span><button type="button" class="btn primary" data-ok>Save</button>`,
  });
  const q = (n) => dlg.body.querySelector(`[name=${n}]`);
  const sync = () => {
    const k = q('kind').value;
    dlg.body.querySelector('.xfer').hidden = k !== 'transfer';
    dlg.body.querySelector('.cat').hidden = k === 'transfer';
    q('category_id').innerHTML = catOptions(k === 'income' ? 'income' : 'expense', q('category_id').value || t.category_id);
  };
  q('kind').onchange = sync; sync();
  dlg.el.querySelector('[data-ok]').onclick = async () => {
    const amount = toCents(q('amount').value);
    if (!q('name').value.trim() || amount == null) return toast('Give a name and an amount', { bad: true });
    const kind = q('kind').value;
    const body = {
      name: q('name').value.trim(), freq: q('freq').value, every: Number(q('every').value) || 1, end_date: q('end_date').value || null, auto: q('auto').checked,
      template: { ...t, kind, amount, account_id: q('account_id').value, to_account_id: kind === 'transfer' ? q('to_account_id').value : null, to_amount: null,
        category_id: kind === 'transfer' ? null : q('category_id').value || null, payee: q('payee').value.trim(), splits: null },
    };
    if (isNew) body.anchor = q('next').value;
    else { body.next_date = q('next').value; body.active = q('active').checked; }
    if (await attempt(() => (isNew ? api('POST', '/recurring', body) : api('PATCH', `/recurring/${r.id}`, body)), 'Saved')) {
      dlg.close();
      await reload();
    }
  };
  const del = dlg.el.querySelector('[data-del]');
  if (del) del.onclick = async () => { if (await confirmBox(`Delete the schedule ${r.name}? Transactions it already added stay.`) && await attempt(() => api('DELETE', `/recurring/${r.id}`), 'Deleted')) { dlg.close(); await reload(); } };
  const ghost = dlg.el.querySelector('a.btn.ghost');
  if (ghost) ghost.onclick = () => dlg.close();
}
