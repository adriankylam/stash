// Importing trades: broker CSV files (CommSec, SelfWealth, Stake, Pearler, Sharesies, Raiz,
// Sharesight, Portfolio Performance and others). Columns are matched by their header names;
// anything not recognised can be picked by hand. The file is read here; only rows are sent.
import { $$, h, esc, money, dateText, toast, ICONS } from './ui.js';
import { api, attempt, base } from './app.js';
import { parseCSV, parseDate } from './parse.js';
import { FIELDS, parseNum, guessType, detectColumns, parseCommSec, rowsFromMap, low } from './investparse.js';
import { TRADE_LABEL } from './perf.js';

export { FIELDS, parseNum, guessType, detectColumns, parseCommSec, rowsFromMap };

// ---------- Page ----------
export function importPage(r, { I, tabs, afterChange, editPortfolio }) {
  const ports = I.data.portfolios.filter((p) => !p.archived);
  const el = h(`<div class="sx-page wide">
    <header class="sx-head"><h1>Import trades</h1></header>
    ${tabs('import')}
    ${ports.length ? '' : '<p class="sx-note">Make a portfolio first, then import into it. <button class="btn small" type="button" data-newp>New portfolio</button></p>'}
    <section class="sx-card"><div class="sx-form"><div class="row2">
      <label class="field">Into portfolio<select name="portfolio">${ports.map((p) => `<option value="${p.id}"${p.id === r.q.get('p') ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
      <label class="field">Dates are written<select name="order"><option value="dmy">Day first (31/12/2026)</option><option value="mdy">Month first (12/31/2026)</option></select></label></div>
      <label class="sx-switch"><input type="checkbox" name="cash" checked> Record the money of each trade in the portfolio's cash account</label>
      <p class="muted small">Untick when the bank account already has these payments (from a bank import or Up), so they don't count twice.</p></div>
    <div class="sx-drop" tabindex="0" role="button" aria-label="Choose a file">${ICONS.import}<p><b>Drop a CSV file here</b> or press to choose</p>
      <p class="muted small">Trade history or confirmations from CommSec, SelfWealth, Stake, Pearler, Sharesies, Raiz, Superhero, Sharesight, Portfolio Performance (CSV export) and most others. Columns are found by their names; you can fix any it misses.</p>
      <input type="file" hidden accept=".csv,.txt,text/csv"></div>
    <div data-step></div></section></div>`);
  const np = el.querySelector('[data-newp]'); if (np) np.onclick = () => editPortfolio(null);
  const drop = el.querySelector('.sx-drop'), input = drop.querySelector('input'), step = el.querySelector('[data-step]');
  const f = (n) => el.querySelector(`[name=${n}]`);
  drop.onclick = () => input.click();
  drop.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); } };
  drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', (e) => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) read(e.dataTransfer.files[0]); });
  input.onchange = () => { if (input.files[0]) read(input.files[0]); input.value = ''; };

  async function read(file) {
    if (!f('portfolio') || !f('portfolio').value) return toast('Make a portfolio first', { bad: true });
    const text = await file.text();
    // Portfolio Performance writes semicolons; most brokers commas.
    const first = text.split(/\r?\n/, 1)[0] || '';
    const rows = parseCSV(first.split(';').length > first.split(',').length ? text.replace(/;/g, ',') : text).filter((x) => x.length > 1 || String(x[0] || '').trim());
    if (rows.length < 2) return toast('No rows in that file', { bad: true });
    const head = rows[0].map(low);
    if (head.includes('details') && head.some((c) => c.startsWith('debit'))) return preview(parseCommSec(rows), 'CommSec statement', null);
    mapStep(rows);
  }

  function mapStep(rows) {
    const map = detectColumns(rows[0]);
    const box = h(`<div><h3>Columns</h3><p class="muted small">Found from the header row. Change any that are wrong, then preview.</p>
      <div class="sx-form"><div class="row3">${Object.keys(FIELDS).map((k) => `<label class="field">${LABEL[k]}<select data-f="${k}"><option value="">Not in file</option>${rows[0].map((c, i) => `<option value="${i}"${map[k] === i ? ' selected' : ''}>${esc(c || `Column ${i + 1}`)}</option>`).join('')}</select></label>`).join('')}</div></div>
      <div class="sx-row-actions"><span class="grow"></span><button class="btn primary" type="button" data-prev>Preview</button></div></div>`);
    step.replaceChildren(box);
    box.querySelector('[data-prev]').onclick = () => {
      const m = {};
      for (const s of $$('[data-f]', box)) if (s.value !== '') m[s.dataset.f] = Number(s.value);
      if (m.date == null) return toast('Pick the date column', { bad: true });
      if (m.ticker == null && m.name == null && m.isin == null) return toast('Pick the ticker, ISIN or name column', { bad: true });
      const port = I.port.get(f('portfolio').value);
      preview(rowsFromMap(rows, m, { order: f('order').value, currency: port && port.currency }), 'CSV', box);
    };
  }

  async function preview(all, kind, keep) {
    const skipped = all.filter((x) => x.skip);
    const rows = all.filter((x) => !x.skip);
    if (!rows.length) return toast(skipped.length ? `None of the rows could be read: ${skipped[0].skip}` : 'No trades found', { bad: true, ms: 7000 });
    const pid = f('portfolio').value;
    const res = await attempt(() => api('POST', '/invest/import', { portfolio_id: pid, rows, dry_run: true }));
    if (!res) return;
    const port = I.port.get(pid);
    const skip = new Set(res.preview.filter((p) => p.duplicate).map((p) => p.i));
    const secLabel = (id) => { const s = I.sec.get(id) || res.new_securities.find((x) => x.id === id); return s ? s.ticker || s.name : ''; };
    const box = h(`<div><h3>Check and import (${esc(kind)})</h3>
      ${res.new_securities.length ? `<p class="small">New securities: ${res.new_securities.map((s) => `<b>${esc(s.ticker || s.name)}</b>${s.feed_ticker && s.feed_ticker !== s.ticker ? ` (prices from ${esc(s.feed_ticker)})` : ''}`).join(', ')}. You can fix their tickers afterwards under Securities.</p>` : ''}
      ${skipped.length || res.problems.length ? `<p class="warn small">${skipped.length + res.problems.length} row${skipped.length + res.problems.length === 1 ? '' : 's'} left out: ${esc([...skipped.map((x) => `line ${x.line}: ${x.skip}`), ...res.problems.map((p) => `row ${p.i + 1}: ${p.error}`)].slice(0, 4).join('; '))}</p>` : ''}
      <div class="sx-table-wrap"><table class="sx-table small sx-review"><thead><tr><th></th><th>Date</th><th>Type</th><th>Security</th><th class="num">Shares</th><th class="num">Amount</th><th class="num">Fees</th><th class="num">Tax</th></tr></thead><tbody>
      ${res.preview.map((p) => `<tr class="${p.duplicate ? 'dup' : ''}"><td>${p.duplicate ? '<span class="muted small">Already in</span>' : `<input type="checkbox" data-i="${p.i}" checked aria-label="Include">`}</td><td>${esc(dateText(p.date, { year: true }))}</td><td>${esc(TRADE_LABEL[p.type])}</td><td>${esc(secLabel(p.security_id))}</td>
        <td class="num">${p.shares || ''}</td><td class="num">${esc(money(p.amount, port.currency))}</td><td class="num">${p.fees ? esc(money(p.fees, port.currency)) : ''}</td><td class="num">${p.taxes ? esc(money(p.taxes, port.currency)) : ''}</td></tr>`).join('')}</tbody></table></div>
      <div class="sx-row-actions"><span class="grow"></span>${keep ? '<button class="btn" type="button" data-back>Change columns</button>' : ''}<button class="btn primary" type="button" data-go></button></div></div>`);
    const count = () => res.preview.filter((p) => !p.duplicate && !skip.has(p.i)).length;
    const btn = box.querySelector('[data-go]');
    const label = () => { btn.textContent = `Import ${count()}`; btn.disabled = !count(); };
    label();
    for (const c of $$('[data-i]', box)) c.onchange = () => { const i = Number(c.dataset.i); if (c.checked) skip.delete(i); else skip.add(i); label(); };
    const back = box.querySelector('[data-back]'); if (back) back.onclick = () => step.replaceChildren(keep);
    btn.onclick = async () => {
      btn.disabled = true; btn.textContent = 'Importing…';
      const out = await attempt(() => api('POST', '/invest/import', { portfolio_id: pid, rows, skip: [...skip], cash: f('cash').checked }));
      if (!out) { label(); return; }
      toast(`Imported ${out.imported} trade${out.imported === 1 ? '' : 's'}${out.securities_made ? `, ${out.securities_made} new securities` : ''}`);
      step.replaceChildren(h(`<p>Done. <a href="#/invest${pid ? '?p=' + pid : ''}">See the portfolio</a> (prices for new securities load on the way).</p>`));
      await afterChange();
    };
    step.replaceChildren(box);
  }
  void base;
  return el;
}
