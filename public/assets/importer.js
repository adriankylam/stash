// Import: bank files (CSV, OFX/QFX, QIF), Firefly III exports and Stash backups.
// Files are read here in the page; only the transactions are sent.
import { $, $$, h, esc, money, dateText, toast, ICONS } from './ui.js';
import { S, L, api, attempt, reload, go, base, today, catName, acctOptions } from './app.js';
import { parseCSV, detectPreset, applyLayout, parseOFX, parseQIF, parseFirefly, sniff, PRESETS, isHeader } from './parse.js';

const CHUNK = 500;

export async function importer() {
  const el = h(`<div class="sx-page wide">
    <header class="sx-head"><h1>Import</h1></header>
    <div class="sx-drop" tabindex="0" role="button" aria-label="Choose a file">
      ${ICONS.import}<p><b>Drop a file here</b> or press to choose</p>
      <p class="muted small">CSV from any bank (CommBank, NAB, ANZ, Westpac, ING, Up, Macquarie and others), OFX or QFX, QIF, a Firefly III transactions export, or a Stash download to restore. The file is read in your browser.</p>
      <input type="file" hidden accept=".csv,.txt,.ofx,.qfx,.qif,.json,text/csv,application/json">
    </div>
    <div data-step></div>
    ${S.data.up.configured ? '<p class="muted small">Up Bank syncs by itself: see <a href="#/settings">Settings</a>.</p>' : '<p class="muted small">Bank with Up? You can <a href="#/settings">sync it directly</a> instead of importing files.</p>'}
  </div>`);
  const drop = el.querySelector('.sx-drop');
  const input = drop.querySelector('input');
  drop.onclick = () => input.click();
  drop.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } };
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) read(e.dataTransfer.files[0]); });
  input.onchange = () => { if (input.files[0]) read(input.files[0]); input.value = ''; };
  const step = el.querySelector('[data-step]');

  async function read(file) {
    if (file.size > 30 * 1024 * 1024) return toast('That file is over 30 MB', { bad: true });
    const text = await file.text();
    const kind = sniff(file.name, text);
    step.replaceChildren();
    if (kind === 'stash') return restoreStep(step, text);
    if (kind === 'firefly') return fireflyStep(step, text, file.name);
    if (kind === 'ofx') {
      const o = parseOFX(text);
      if (!o.rows.length) return toast('No transactions found in that file', { bad: true });
      const guess = o.account && S.data.accounts.find((a) => a.number && o.account.endsWith(a.number.replace(/\D/g, '').slice(-4)));
      return reviewStep(step, { rows: o.rows, problems: [], name: file.name, account: guess && guess.id });
    }
    if (kind === 'qif') return qifStep(step, text, file.name);
    return csvStep(step, text, file.name);
  }
  return el;
}

function accountPicker(selected) {
  return `<label class="field">Into account<select name="account">${acctOptions(selected, { none: S.data.accounts.length ? 'Pick the account' : 'Add an account first' })}</select></label>`;
}

// ---------- CSV: pick or check the column layout ----------
function csvStep(box, text, name) {
  const rows = parseCSV(text);
  if (!rows.length) return toast('That file is empty', { bad: true });
  const found = detectPreset(rows, S.data.presets);
  let layout = found ? { ...found } : { header: isHeader(rows[0]), order: 'dmy', date: 0, amount: 1, description: 2 };
  delete layout.detect;
  const width = Math.max(...rows.slice(0, 20).map((r) => r.length));
  const el = h(`<section class="sx-card"><h2>${esc(name)}</h2>
    <p>${found ? `This looks like a <b>${esc(found.name)}</b> file.` : "Stash doesn't know this layout yet: pick the columns below."} Check the preview, then continue.</p>
    <div class="sx-form sx-layout">
      <div class="row3"><label class="field">Layout<select name="preset"><option value="">Pick columns myself</option>${PRESETS.map((p) => `<option value="${p.id}"${found && found.id === p.id ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}${S.data.presets.map((p) => `<option value="saved:${p.id}"${found && found.id === p.id ? ' selected' : ''}>${esc(p.name)} (yours)</option>`).join('')}</select></label>
        <label class="field">Dates are<select name="order"><option value="dmy">day/month/year</option><option value="mdy">month/day/year</option><option value="ymd">year-month-day</option></select></label>
        <label class="sx-switch"><input type="checkbox" name="header"> First row is headings</label></div>
      <div class="row3" data-cols></div>
      <label class="sx-switch"><input type="checkbox" name="split"> Money out and money in are in separate columns</label>
      <label class="sx-switch"><input type="checkbox" name="flip"> Flip the sign (spending shows as positive in this file)</label>
    </div>
    <div class="sx-table-wrap"><table class="sx-table small" data-preview></table></div>
    <p data-problems class="muted small"></p>
    <div class="sx-row-actions">${accountPicker(null)}<span class="grow"></span><button type="button" class="btn" data-save-layout>Save layout</button><button type="button" class="btn primary" data-next>Continue</button></div>
  </section>`);
  box.append(el);
  const q = (n) => el.querySelector(`[name=${n}]`);
  const headers = () => (layout.header ? rows[0] : rows[0].map((_, i) => `Column ${i + 1}`));
  const colIdx = (v) => (v === undefined || v === null || v === '' ? -1 : typeof v === 'number' || /^\d+$/.test(String(v)) ? Number(v) : headers().map((x) => x.toLowerCase()).indexOf(String(v).toLowerCase()));
  const colSel = (key, label, optional) => `<label class="field">${label}<select data-col="${key}">${optional ? '<option value="">(none)</option>' : ''}${Array.from({ length: width }, (_, i) => `<option value="${i}"${colIdx(layout[key]) === i ? ' selected' : ''}>${esc(headers()[i] || `Column ${i + 1}`)}</option>`).join('')}</select></label>`;
  const draw = () => {
    q('order').value = layout.order || 'dmy';
    q('header').checked = !!layout.header;
    const split = layout.amount === undefined || layout.amount === null || layout.amount === '';
    q('split').checked = split;
    q('flip').checked = !!layout.flip;
    el.querySelector('[data-cols]').innerHTML = colSel('date', 'Date') + (split ? colSel('debit', 'Money out', true) + colSel('credit', 'Money in', true) : colSel('amount', 'Amount'))
      + colSel('description', 'Description', true) + colSel('payee', 'Payee', true) + colSel('category', 'Category', true) + colSel('id', 'Bank id', true);
    const res = applyLayout(rows, layout);
    const sample = res.rows.slice(0, 8);
    el.querySelector('[data-preview]').innerHTML = `<thead><tr><th>Date</th><th>Payee</th><th>Description</th><th class="num">Amount</th></tr></thead><tbody>${sample.map((r) => `<tr><td>${esc(dateText(r.date, { year: true }))}</td><td>${esc(r.payee)}</td><td class="muted">${esc(r.description)}</td><td class="num ${r.amount > 0 ? 'pos' : ''}">${esc(money(r.amount, base()))}</td></tr>`).join('')}</tbody>`;
    el.querySelector('[data-problems]').textContent = `${res.rows.length} transactions read${res.problems.length ? `, ${res.problems.length} rows skipped (first: line ${res.problems[0].line}, ${res.problems[0].error})` : ''}.`;
    layout._res = res;
  };
  // Keep column choices as numbers once edited by hand.
  const toNumbers = () => { for (const k of ['date', 'amount', 'debit', 'credit', 'description', 'payee', 'category', 'id']) { const i = colIdx(layout[k]); layout[k] = i >= 0 ? i : undefined; } };
  el.addEventListener('change', (e) => {
    const t = e.target;
    if (t.name === 'preset') {
      if (!t.value) return;
      const saved = t.value.startsWith('saved:') && S.data.presets.find((p) => `saved:${p.id}` === t.value);
      const p = saved ? { ...saved.config } : { ...PRESETS.find((x) => x.id === t.value) };
      delete p.detect; layout = p;
    } else if (t.dataset.col) { toNumbers(); layout[t.dataset.col] = t.value === '' ? undefined : Number(t.value); el.querySelector('[name=preset]').value = ''; }
    else if (t.name === 'order') layout.order = t.value;
    else if (t.name === 'header') { toNumbers(); layout.header = t.checked; }
    else if (t.name === 'flip') layout.flip = t.checked;
    else if (t.name === 'split') { toNumbers(); if (t.checked) { layout.debit = layout.amount; layout.credit = undefined; layout.amount = undefined; } else { layout.amount = layout.debit ?? layout.credit ?? 1; layout.debit = layout.credit = undefined; } }
    else return;
    draw();
  });
  el.querySelector('[data-save-layout]').onclick = async () => {
    const n = prompt('Name this layout (for example the bank)', found ? found.name : ''); // eslint-disable-line no-alert
    if (!n) return;
    toNumbers();
    const config = { ...layout, signature: layout.header ? rows[0].join('|').toLowerCase() : null };
    delete config._res;
    if (await attempt(() => api('POST', '/presets', { name: n, config }), 'Layout saved')) await reload({ render: false });
  };
  el.querySelector('[data-next]').onclick = () => {
    const res = layout._res;
    if (!res.rows.length) return toast('No transactions read with this layout', { bad: true });
    const account = q('account').value;
    if (!account) return toast('Pick the account first', { bad: true });
    el.remove();
    reviewStep(box, { rows: res.rows, problems: res.problems, name, account, locked: true });
  };
  draw();
}

function qifStep(box, text, name) {
  const el = h(`<section class="sx-card"><h2>${esc(name)}</h2><div class="sx-form"><label class="field">Dates are<select name="order"><option value="dmy">day/month/year</option><option value="mdy">month/day/year</option></select></label></div><div class="sx-row-actions"><span class="grow"></span><button type="button" class="btn primary">Continue</button></div></section>`);
  box.append(el);
  el.querySelector('button').onclick = () => {
    const res = parseQIF(text, el.querySelector('[name=order]').value);
    if (!res.rows.length) return toast('No transactions found in that file', { bad: true });
    el.remove();
    reviewStep(box, { rows: res.rows, problems: [], name });
  };
}

// ---------- Review: what's new, what's already here ----------
async function reviewStep(box, { rows, problems, name, account }) {
  const el = h(`<section class="sx-card"><h2>${esc(name)}</h2>
    <div class="sx-row-actions">${accountPicker(account)}<label class="sx-switch"><input type="checkbox" name="rules" checked> Run my rules</label><span class="grow"></span><button type="button" class="btn" data-check>Check</button></div>
    <div data-out><p class="muted">${rows.length} transactions from ${esc(dateText(rows.map((r) => r.date).sort()[0], { year: true }))} to ${esc(dateText(rows.map((r) => r.date).sort().pop(), { year: true }))}. Pick the account, then Check.</p></div></section>`);
  box.append(el);
  const out = el.querySelector('[data-out]');
  const check = async () => {
    const acct = el.querySelector('[name=account]').value;
    if (!acct) return toast('Pick the account first', { bad: true });
    out.innerHTML = '<p class="muted">Checking…</p>';
    const previews = [];
    let would = 0, dups = 0, maybe = 0;
    for (let i = 0; i < rows.length; i += CHUNK) {
      const r = await attempt(() => api('POST', '/import', { account_id: acct, rows: rows.slice(i, i + CHUNK), dry_run: true, rules: el.querySelector('[name=rules]').checked, source: 'file' }));
      if (!r) { out.innerHTML = ''; return; }
      previews.push(...r.preview.map((p) => ({ ...p, i: p.i + i })));
      would += r.would_add; dups += r.duplicates; maybe += r.maybe;
    }
    const a = L.acct.get(acct);
    const skip = new Set();
    out.innerHTML = `<p><b>${would}</b> new${dups ? `, ${dups} already in Stash (skipped)` : ''}${maybe ? `, <b>${maybe}</b> look like ones you added by hand (skipped unless you tick them)` : ''}.</p>
      <div class="sx-table-wrap"><table class="sx-table small sx-review"><thead><tr><th><span class="sr">Include</span></th><th>Date</th><th>Payee</th><th>Category</th><th class="num">Amount</th><th></th></tr></thead><tbody>
      ${previews.map((p) => `<tr class="${p.duplicate ? 'dup' : p.maybe ? 'maybe' : ''}"><td>${p.duplicate ? '' : `<input type="checkbox" data-i="${p.i}" ${p.maybe ? '' : 'checked'} aria-label="Include">`}</td>
        <td>${esc(dateText(p.date, { year: true }))}</td><td>${esc(p.payee)}${p.description ? `<div class="muted small">${esc(p.description)}</div>` : ''}${p.maybe ? `<div class="small warn">Like “${esc(p.maybe.payee)}” on ${esc(dateText(p.maybe.date))}</div>` : ''}${p.duplicate ? '<div class="small muted">Already imported</div>' : ''}</td>
        <td>${p.kind === 'transfer' ? `To ${esc(L.acct.get(p.to_account_id)?.name || '')}` : p.category_id ? esc(catName(p.category_id)) : '<span class="muted">None</span>'}${p.bill_id ? ` <span class="billtag">${esc(L.bill.get(p.bill_id)?.name || '')}</span>` : ''}</td>
        <td class="num ${p.kind === 'income' ? 'pos' : ''}">${p.kind === 'income' ? '+' : '−'}${esc(money(p.amount, a.currency))}</td>
        <td>${p.duplicate || p.category_id ? '' : `<button type="button" class="btn ghost small" data-rule="${p.i}">Make a rule</button>`}</td></tr>`).join('')}</tbody></table></div>
      <div class="sx-row-actions"><span class="grow"></span><button type="button" class="btn primary" data-go>Import ${would}</button></div>`;
    for (const p of previews) if (p.maybe && !p.duplicate) skip.add(p.i);
    out.addEventListener('change', (e) => {
      const i = Number(e.target.dataset.i);
      if (Number.isNaN(i)) return;
      if (e.target.checked) skip.delete(i); else skip.add(i);
      out.querySelector('[data-go]').textContent = `Import ${previews.filter((p) => !p.duplicate && !skip.has(p.i)).length}`;
    });
    out.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-rule]');
      if (!b) return;
      const p = previews.find((x) => x.i === Number(b.dataset.rule));
      const words = (p.payee || p.description).replace(/\d{3,}.*/, '').trim();
      const { editRule } = await import('./setup.js');
      editRule(null, { name: words, active: 1, match_all: 1, stop: 0, conditions: [{ field: 'text', op: 'contains', value: words }], actions: [{ type: 'category', value: '' }] });
    });
    out.querySelector('[data-go]').onclick = async (e) => {
      e.currentTarget.disabled = true;
      let added = 0;
      for (let i = 0; i < rows.length; i += CHUNK) {
        const chunkSkip = [...skip].filter((x) => x >= i && x < i + CHUNK).map((x) => x - i);
        const include = previews.some((p) => p.maybe && !skip.has(p.i) && p.i >= i && p.i < i + CHUNK);
        const r = await attempt(() => api('POST', '/import', { account_id: acct, rows: rows.slice(i, i + CHUNK), skip: chunkSkip, include_maybe: include, rules: el.querySelector('[name=rules]').checked, source: 'file' }));
        if (!r) { e.currentTarget.disabled = false; return; }
        added += r.added;
      }
      toast(`Imported ${added} transaction${added === 1 ? '' : 's'}`);
      await reload({ render: false });
      go(`#/account/${acct}`);
    };
  };
  el.querySelector('[data-check]').onclick = check;
  if (account) check();
  void problems;
}

// ---------- Firefly III ----------
async function fireflyStep(box, text, name) {
  const f = parseFirefly(text);
  if (f.error) return toast(f.error, { bad: true });
  const el = h(`<section class="sx-card"><h2>Firefly III: ${esc(name)}</h2>
    <p>${f.transactions.length} transactions and ${f.accounts.length} accounts (${esc(f.accounts.map((a) => a.name).join(', '))}). Accounts and categories with the same name as yours are used; others are made. Sending the same file again skips what's already in.</p>
    <label class="sx-switch"><input type="checkbox" name="rules"> Run my rules too</label>
    <p data-prog class="muted"></p>
    <div class="sx-row-actions"><span class="grow"></span><button type="button" class="btn primary">Import from Firefly III</button></div></section>`);
  box.append(el);
  el.querySelector('button').onclick = async (e) => {
    e.currentTarget.disabled = true;
    let added = 0, skipped = 0, problems = 0;
    for (let i = 0; i < f.transactions.length || i === 0; i += CHUNK) {
      el.querySelector('[data-prog]').textContent = `Sending ${Math.min(i + CHUNK, f.transactions.length)} of ${f.transactions.length}…`;
      const r = await attempt(() => api('POST', '/import/ledger', { accounts: i === 0 ? f.accounts : [], transactions: f.transactions.slice(i, i + CHUNK), rules: el.querySelector('[name=rules]').checked, source: 'firefly' }));
      if (!r) { e.currentTarget.disabled = false; return; }
      added += r.added; skipped += r.skipped; problems += r.problem_count;
      if (!f.transactions.length) break;
    }
    el.querySelector('[data-prog]').textContent = `Done: ${added} added, ${skipped} already here${problems ? `, ${problems} could not be read` : ''}.`;
    await reload({ render: false });
    toast('Firefly III import finished');
  };
}

// ---------- Restore a Stash download ----------
async function restoreStep(box, text) {
  let dump;
  try { dump = JSON.parse(text); } catch { return toast("That file isn't valid JSON", { bad: true }); }
  const el = h(`<section class="sx-card"><h2>Restore a Stash download</h2>
    <p>From ${esc(dump.exported_at || 'an unknown date')}: ${(dump.accounts || []).length} accounts, ${(dump.transactions || []).length} transactions.</p>
    ${S.data.totals.transactions ? '<p class="bad">Restore only works into an empty Stash. Use Settings, Delete everything, first.</p>' : ''}
    <p data-prog class="muted"></p><div class="sx-row-actions"><span class="grow"></span><button type="button" class="btn primary"${S.data.totals.transactions ? ' disabled' : ''}>Restore</button></div></section>`);
  box.append(el);
  el.querySelector('button').onclick = async (e) => {
    e.currentTarget.disabled = true;
    const { tables } = await api('GET', '/export/tables');
    for (const t of tables.filter((x) => x !== 'files')) {
      const rows = dump[t] || [];
      for (let i = 0; i < rows.length || i === 0; i += CHUNK) {
        el.querySelector('[data-prog]').textContent = `Restoring ${t}…`;
        const r = await attempt(() => api('POST', '/restore', { table: t, rows: rows.slice(i, i + CHUNK), settings: t === 'accounts' && i === 0 ? dump.settings : undefined }));
        if (!r) return;
        if (!rows.length) break;
      }
    }
    el.querySelector('[data-prog]').textContent = 'Restored.';
    await reload({ render: false });
    go('#/');
  };
}
