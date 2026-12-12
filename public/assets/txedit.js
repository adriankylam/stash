// The add / edit transaction dialog.
import { $, $$, h, esc, money, toast, dialog, toCents, centsText, confirmBox, ICONS } from './ui.js';
import { S, L, api, attempt, reload, base, today, catOptions, acctOptions, catName } from './app.js';

let lastAccount = null;

export async function editTxn(id, preset = {}) {
  let t;
  if (id) {
    t = await attempt(() => api('GET', `/transactions/${id}`));
    if (!t) return;
  } else {
    const open = S.data.accounts.filter((a) => !a.archived);
    const acct = preset.account_id || lastAccount || (open.find((a) => a.kind === 'bank' || a.kind === 'credit') || open[0] || {}).id;
    if (!acct) { toast('Add an account first', { bad: true }); return; }
    t = { kind: 'expense', date: today(), account_id: acct, amount: null, payee: '', description: '', notes: '', tags: [], category_id: null, splits: null, ...preset };
  }
  const isNew = !id;
  const body = h(`<div class="sx-form sx-txform">
    <div class="sx-seg" role="radiogroup" aria-label="Type">${['expense', 'income', 'transfer'].map((k) => `<button type="button" role="radio" data-kind="${k}" aria-checked="${t.kind === k}">${k === 'expense' ? 'Money out' : k === 'income' ? 'Money in' : 'Transfer'}</button>`).join('')}</div>
    <div class="row2">
      <label class="field">Amount<input name="amount" inputmode="decimal" autocomplete="off" required value="${esc(centsText(t.amount))}" placeholder="0.00"></label>
      <label class="field">Date<input type="date" name="date" required value="${esc(t.date)}"></label>
    </div>
    <div class="row2">
      <label class="field"><span data-from-label>Account</span><select name="account_id">${acctOptions(t.account_id)}</select></label>
      <label class="field xfer">To account<select name="to_account_id">${acctOptions(t.to_account_id, { none: 'Pick one' })}</select></label>
    </div>
    <label class="field xfer-amt" hidden>Amount received<input name="to_amount" inputmode="decimal" value="${esc(centsText(t.to_amount))}"></label>
    <label class="field">Payee<input name="payee" list="sx-payees" autocomplete="off" maxlength="200" value="${esc(t.payee)}"></label>
    <datalist id="sx-payees"></datalist>
    <div class="nocat">
      <div class="sx-cat-row"><label class="field grow">Category<select name="category_id"></select></label>
      <button type="button" class="btn small" data-split>${ICONS.split}<span>Split</span></button></div>
      <div class="sx-splits" hidden><div data-rows></div><div class="sx-split-foot"><button type="button" class="btn small" data-add-split>${ICONS.plus}<span>Add a line</span></button><span data-left class="muted small"></span><button type="button" class="btn ghost small" data-unsplit>Don't split</button></div></div>
    </div>
    <label class="field">Description<input name="description" maxlength="500" value="${esc(t.description)}"></label>
    <label class="field">Tags<input name="tags" value="${esc(t.tags.join(', '))}" placeholder="holiday, work" autocomplete="off"></label>
    <details class="sx-more-fields"${t.notes || t.bill_id || t.goal_id || t.pending || t.reconciled ? ' open' : ''}><summary>More</summary>
      <label class="field">Notes<textarea name="notes" rows="3">${esc(t.notes)}</textarea></label>
      <div class="row2">
        <label class="field">Bill<select name="bill_id"><option value="">None</option>${S.data.bills.map((b) => `<option value="${b.id}"${t.bill_id === b.id ? ' selected' : ''}>${esc(b.name)}</option>`).join('')}</select></label>
        <label class="field">Goal<select name="goal_id"><option value="">None</option>${S.data.goals.filter((g) => !g.archived || g.id === t.goal_id).map((g) => `<option value="${g.id}"${t.goal_id === g.id ? ' selected' : ''}>${esc(g.name)}</option>`).join('')}</select></label>
      </div>
      <label class="sx-switch"><input type="checkbox" name="pending"${t.pending ? ' checked' : ''}> Pending (not cleared by the bank yet)</label>
      <label class="sx-switch"><input type="checkbox" name="reconciled"${t.reconciled ? ' checked' : ''}> Reconciled with a statement</label>
      ${isNew ? '' : `<div class="sx-files"><h3>Receipts and files</h3><ul data-files>${(t.file_list || []).map(fileLi).join('')}</ul><label class="btn small">${ICONS.clip}<span>Attach a file</span><input type="file" hidden data-file></label></div>
      <p class="muted small">${esc([t.source && `From ${t.source === 'up' ? 'Up' : t.source === 'recurring' ? 'a recurring schedule' : t.source === 'firefly' ? 'Firefly III' : t.source === 'invest' ? 'a trade' : 'an import'}`, t.external_id && 'bank id ' + t.external_id].filter(Boolean).join(' · '))}</p>`}
    </details>
  </div>`);
  if (t.source === 'invest') {
    // The money side of a trade: change it from the trade.
    body.prepend(h(`<p class="sx-note">This is the money side of a trade. Change the amount, date or accounts by editing the trade in <a href="#/invest/trades">Investments</a>.</p>`));
    for (const n of ['amount', 'date', 'account_id', 'to_account_id', 'to_amount']) { const e = body.querySelector(`[name=${n}]`); if (e) e.disabled = true; }
    for (const b of body.querySelectorAll('[data-kind]')) b.disabled = true;
  }
  const dlg = dialog({
    title: isNew ? 'Add a transaction' : 'Edit transaction',
    body,
    actions: `${isNew ? '' : `<button type="button" class="btn danger" data-del>${ICONS.trash}<span>Delete</span></button><button type="button" class="btn" data-dup>Copy</button>`}<span class="grow"></span><button type="button" class="btn" data-cancel>Cancel</button><button type="submit" class="btn primary" data-save>Save</button>`,
  });
  const f = (n) => body.querySelector(`[name=${n}]`);
  let kind = t.kind;
  let splits = t.splits ? t.splits.map((s) => ({ ...s })) : null;

  const curOf = (id) => (L.acct.get(id) || {}).currency || base();
  const refresh = () => {
    $$('[data-kind]', body).forEach((b) => b.setAttribute('aria-checked', String(b.dataset.kind === kind)));
    body.querySelector('.xfer').hidden = kind !== 'transfer';
    body.querySelector('.nocat').hidden = kind === 'transfer';
    body.querySelector('[data-from-label]').textContent = kind === 'transfer' ? 'From account' : 'Account';
    const diffCur = kind === 'transfer' && f('to_account_id').value && curOf(f('to_account_id').value) !== curOf(f('account_id').value);
    body.querySelector('.xfer-amt').hidden = !diffCur;
    const sel = f('category_id');
    const cur = sel.value || t.category_id;
    sel.innerHTML = catOptions(kind === 'income' ? 'income' : 'expense', cur);
    // A refund can go to an expense category: show both lists for money in.
    if (kind === 'income') sel.innerHTML += `<optgroup label="Refund to a spending category">${catOptions('expense', cur, { none: null })}</optgroup>`;
    body.querySelector('.sx-splits').hidden = !splits;
    body.querySelector('.sx-cat-row').hidden = !!splits;
    if (splits) drawSplits();
  };
  body.addEventListener('click', (e) => {
    const k = e.target.closest('[data-kind]');
    if (k) { kind = k.dataset.kind; refresh(); }
  });
  f('to_account_id').onchange = refresh;
  f('account_id').onchange = refresh;

  // Splits
  const drawSplits = () => {
    const rows = body.querySelector('[data-rows]');
    rows.innerHTML = splits.map((s, i) => `<div class="sx-split" data-i="${i}"><select aria-label="Category">${catOptions(kind === 'income' ? null : 'expense', s.category_id)}</select><input aria-label="Amount" inputmode="decimal" value="${esc(centsText(s.amount))}"><input aria-label="Note" placeholder="Note" value="${esc(s.note || '')}"><button type="button" class="icon-btn small" aria-label="Remove line">${ICONS.trash}</button></div>`).join('');
    left();
  };
  const left = () => {
    const total = toCents(f('amount').value) || 0;
    const sum = splits.reduce((a, s) => a + (s.amount || 0), 0);
    body.querySelector('[data-left]').textContent = sum === total ? 'Adds up' : `${money(total - sum, curOf(f('account_id').value))} ${total - sum > 0 ? 'left' : 'too much'}`;
  };
  body.querySelector('[data-rows]').addEventListener('input', (e) => {
    const row = e.target.closest('.sx-split');
    const i = Number(row.dataset.i);
    const [sel, amt, note] = row.querySelectorAll('select, input');
    splits[i] = { category_id: sel.value || null, amount: toCents(amt.value) || 0, note: note.value };
    left();
  });
  body.querySelector('[data-rows]').addEventListener('change', (e) => { const row = e.target.closest('.sx-split'); if (row && e.target.tagName === 'SELECT') splits[Number(row.dataset.i)].category_id = e.target.value || null; });
  body.querySelector('[data-rows]').addEventListener('click', (e) => {
    if (!e.target.closest('.icon-btn')) return;
    splits.splice(Number(e.target.closest('.sx-split').dataset.i), 1);
    if (splits.length < 2) { const only = splits[0]; splits = null; if (only) f('category_id').value = only.category_id || ''; }
    refresh();
  });
  body.querySelector('[data-split]').onclick = () => {
    const total = toCents(f('amount').value) || 0;
    splits = [{ category_id: f('category_id').value || null, amount: total, note: '' }, { category_id: null, amount: 0, note: '' }];
    refresh();
  };
  body.querySelector('[data-add-split]').onclick = () => {
    const total = toCents(f('amount').value) || 0;
    const sum = splits.reduce((a, s) => a + (s.amount || 0), 0);
    splits.push({ category_id: null, amount: Math.max(0, total - sum), note: '' });
    drawSplits();
  };
  body.querySelector('[data-unsplit]').onclick = () => { const first = splits[0]; splits = null; refresh(); if (first) f('category_id').value = first.category_id || ''; };
  f('amount').addEventListener('input', () => { if (splits) left(); });

  // Payee suggestions; picking a known payee fills its usual category.
  let payeeTimer = null, known = [];
  f('payee').addEventListener('input', () => {
    clearTimeout(payeeTimer);
    const q = f('payee').value.trim();
    payeeTimer = setTimeout(async () => {
      if (!q) return;
      known = await api('GET', '/payees?q=' + encodeURIComponent(q)).catch(() => []);
      body.querySelector('#sx-payees').innerHTML = known.map((p) => `<option value="${esc(p.name)}"></option>`).join('');
    }, 150);
  });
  f('payee').addEventListener('change', () => {
    const p = known.find((x) => x.name.toLowerCase() === f('payee').value.trim().toLowerCase());
    if (p && p.category_id && !f('category_id').value && !splits && L.cat.get(p.category_id)?.kind === (kind === 'income' ? 'income' : 'expense')) f('category_id').value = p.category_id;
  });

  // Files
  const fileInput = body.querySelector('[data-file]');
  if (fileInput) {
    fileInput.onchange = async () => {
      const file = fileInput.files[0];
      if (!file) return;
      if (file.size > 10 * 1024 * 1024) return toast('Files can be up to 10 MB', { bad: true });
      const r = await attempt(() => api('POST', `/files?txn=${encodeURIComponent(id)}`, file, { headers: { 'content-type': file.type || 'application/octet-stream', 'x-filename': encodeURIComponent(file.name) } }), 'Attached');
      if (r) body.querySelector('[data-files]').insertAdjacentHTML('beforeend', fileLi(r));
      fileInput.value = '';
    };
    body.querySelector('[data-files]').addEventListener('click', async (e) => {
      const b = e.target.closest('[data-del-file]');
      if (!b) return;
      if (await attempt(() => api('DELETE', `/files/${b.dataset.delFile}`))) b.closest('li').remove();
    });
  }

  const collect = () => {
    const amount = toCents(f('amount').value);
    if (amount == null || amount < 0) { toast('Enter the amount, like 12.50', { bad: true }); f('amount').focus(); return null; }
    const out = {
      kind, amount, date: f('date').value, account_id: f('account_id').value, payee: f('payee').value.trim(),
      description: f('description').value.trim(), notes: f('notes').value, tags: f('tags').value.split(',').map((x) => x.trim()).filter(Boolean),
      bill_id: f('bill_id').value || null, goal_id: f('goal_id').value || null, pending: f('pending').checked, reconciled: f('reconciled').checked,
    };
    if (kind === 'transfer') {
      out.to_account_id = f('to_account_id').value || null;
      if (!out.to_account_id) { toast('Pick the account the money goes to', { bad: true }); return null; }
      out.to_amount = body.querySelector('.xfer-amt').hidden ? amount : toCents(f('to_amount').value);
      out.category_id = null; out.splits = null;
    } else if (splits) {
      out.splits = splits.map((s) => ({ category_id: s.category_id, amount: s.amount, note: s.note }));
      if (out.splits.reduce((a, s) => a + s.amount, 0) !== amount) { toast('The split lines must add up to the amount', { bad: true }); return null; }
      out.category_id = null;
    } else { out.category_id = f('category_id').value || null; out.splits = null; }
    return out;
  };

  dlg.el.querySelector('[data-cancel]').onclick = () => dlg.close();
  dlg.el.querySelector('[data-save]').onclick = async () => {
    const out = collect();
    if (!out) return;
    const r = await attempt(() => (isNew ? api('POST', '/transactions', out) : api('PATCH', `/transactions/${id}`, out)));
    if (!r) return;
    lastAccount = out.account_id;
    dlg.close();
    toast(isNew ? `Added${r.category_id && !out.category_id ? ` to ${catName(r.category_id)}` : ''}` : 'Saved');
    await reload();
  };
  const del = dlg.el.querySelector('[data-del]');
  if (del) del.onclick = async () => {
    if (!(await confirmBox('Delete this transaction?'))) return;
    if (await attempt(() => api('DELETE', `/transactions/${id}`), 'Deleted')) { dlg.close(); await reload(); }
  };
  const dup = dlg.el.querySelector('[data-dup]');
  if (dup) dup.onclick = () => {
    const out = collect();
    if (!out) return;
    dlg.close();
    editTxn(null, { ...out, date: today(), pending: false, reconciled: false });
  };
  refresh();
  if (isNew) f('amount').focus();
}

const fileLi = (x) => `<li><a href="/api/v1/files/${encodeURIComponent(x.key)}" target="_blank" rel="noopener">${esc(x.name)}</a> <span class="muted small">${Math.max(1, Math.round(x.size / 1024))} KB</span> <button type="button" class="btn ghost small" data-del-file="${esc(x.key)}">Remove</button></li>`;
