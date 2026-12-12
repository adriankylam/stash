// Reports: a period, then money in and out, categories by month, net worth, payees and tags.
import { h, esc, money, monthText, barChart, lineChart, ICONS, wireTips } from './ui.js';
import { S, L, api, base, today, catName } from './app.js';
import { addMonth, monthsBetween } from './dates.js';
import { netWorthSeries } from './views.js';

const PERIODS = [
  ['12m', 'Last 12 months'], ['ytd', 'This year'], ['fy', 'This financial year'], ['lfy', 'Last financial year'], ['ly', 'Last year'], ['6m', 'Last 6 months'], ['3m', 'Last 3 months'], ['custom', 'Pick months'],
];

function range(p, q) {
  const m = today().slice(0, 7);
  const y = Number(m.slice(0, 4)), mo = Number(m.slice(5, 7));
  const fyStart = mo >= 7 ? y : y - 1; // Australian financial year: 1 July to 30 June
  switch (p) {
    case 'ytd': return [`${y}-01`, m];
    case 'ly': return [`${y - 1}-01`, `${y - 1}-12`];
    case 'fy': return [`${fyStart}-07`, m];
    case 'lfy': return [`${fyStart - 1}-07`, `${fyStart}-06`];
    case '6m': return [addMonth(m, -5), m];
    case '3m': return [addMonth(m, -2), m];
    case 'custom': {
      const f = /^\d{4}-\d{2}$/.test(q.get('from') || '') ? q.get('from') : addMonth(m, -11);
      const t = /^\d{4}-\d{2}$/.test(q.get('to') || '') ? q.get('to') : m;
      return f <= t ? [f, t] : [t, f];
    }
    default: return [addMonth(m, -11), m];
  }
}

export async function reports(r) {
  const p = r.q.get('p') || '12m';
  const [from, to] = range(p, r.q);
  const months = monthsBetween(from, to);
  const data = await api('GET', `/reports?from=${from}&to=${to}`);
  const lastDay = (m) => `${m}-${String(new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 0)).getUTCDate()).padStart(2, '0')}`;

  // Spending per top-level category per month (refunds to a spending category lower it).
  const topOf = (id) => { const c = L.cat.get(id); return c && c.parent_id ? c.parent_id : id || ''; };
  const spend = new Map(), earn = new Map();
  let inTotal = 0, outTotal = 0;
  const inByMonth = new Map(), outByMonth = new Map();
  for (const x of data.month_totals) {
    const c = L.cat.get(x.category_id);
    const refund = x.kind === 'income' && c && c.kind === 'expense';
    if (x.kind === 'expense' || refund) {
      const v = x.kind === 'expense' ? x.amount : -x.amount;
      const k = topOf(x.category_id);
      if (!spend.has(k)) spend.set(k, new Map());
      spend.get(k).set(x.month, (spend.get(k).get(x.month) || 0) + v);
      outTotal += v; outByMonth.set(x.month, (outByMonth.get(x.month) || 0) + v);
    } else {
      const k = topOf(x.category_id);
      earn.set(k, (earn.get(k) || 0) + x.amount);
      inTotal += x.amount; inByMonth.set(x.month, (inByMonth.get(x.month) || 0) + x.amount);
    }
  }
  const sum = (m) => [...m.values()].reduce((a, b) => a + b, 0);
  const cats = [...spend].map(([id, m]) => ({ id, total: sum(m), m })).filter((c) => c.total !== 0).sort((a, b) => b.total - a.total);
  const maxCell = Math.max(1, ...cats.flatMap((c) => [...c.m.values()]));
  const saved = inTotal - outTotal;

  const el = h(`<div class="sx-page wide">
    <header class="sx-head"><h1>Reports</h1>
      <form class="sx-filters inline"><select name="p" aria-label="Period">${PERIODS.map(([k, v]) => `<option value="${k}"${k === p ? ' selected' : ''}>${v}</option>`).join('')}</select>
      <span class="custom"${p === 'custom' ? '' : ' hidden'}><input type="month" name="from" value="${from}" aria-label="From"><input type="month" name="to" value="${to}" aria-label="To"></span></form></header>
    <p class="muted">${esc(monthText(from))} to ${esc(monthText(to))} · in ${esc(base())}</p>
    <section class="sx-tiles">
      <div class="sx-tile"><span class="sx-tile-label">Money in</span><strong>${esc(money(inTotal, base(), { whole: true }))}</strong><span class="muted small">${esc(money(inTotal / months.length, base(), { whole: true }))} a month</span></div>
      <div class="sx-tile"><span class="sx-tile-label">Money out</span><strong>${esc(money(outTotal, base(), { whole: true }))}</strong><span class="muted small">${esc(money(outTotal / months.length, base(), { whole: true }))} a month</span></div>
      <div class="sx-tile"><span class="sx-tile-label">${saved >= 0 ? 'Saved' : 'Overspent'}</span><strong>${esc(money(Math.abs(saved), base(), { whole: true }))}</strong><span class="muted small">${inTotal ? `${Math.round((saved / inTotal) * 100)}% of income` : ''}</span></div>
    </section>
    <section class="sx-card"><h2>Money in and out</h2><div data-flow></div></section>
    <section class="sx-card"><h2>Spending by category</h2>
      <div class="sx-table-wrap"><table class="sx-table sx-heat"><thead><tr><th>Category</th>${months.map((m) => `<th class="num">${esc(monthText(m, { short: true, year: months.length > 12 || from.slice(0, 4) !== to.slice(0, 4) }))}</th>`).join('')}<th class="num">Total</th><th class="num">Share</th></tr></thead>
      <tbody>${cats.map((c) => `<tr><th scope="row"><a href="#/tx?${c.id ? 'category=' + c.id + L.catKids(c.id) : 'uncategorised=1'}&from=${from}-01&to=${lastDay(to)}">${esc(c.id ? catName(c.id) : 'No category')}</a></th>
        ${months.map((m) => { const v = c.m.get(m) || 0; return `<td class="num" style="--a:${Math.max(0, Math.min(1, v / maxCell)).toFixed(2)}" data-tip="${esc(`<b>${esc(c.id ? catName(c.id) : 'No category')}, ${esc(monthText(m))}</b><div>${esc(money(v, base()))}</div>`)}">${v ? esc(money(v, base(), { whole: true })) : ''}</td>`; }).join('')}
        <td class="num"><b>${esc(money(c.total, base(), { whole: true }))}</b></td><td class="num">${outTotal ? Math.round((c.total / outTotal) * 100) : 0}%</td></tr>`).join('')}</tbody>
      <tfoot><tr><th>Total</th>${months.map((m) => `<td class="num">${esc(money(outByMonth.get(m) || 0, base(), { whole: true }))}</td>`).join('')}<td class="num"><b>${esc(money(outTotal, base(), { whole: true }))}</b></td><td></td></tr></tfoot></table></div></section>
    <div class="sx-grid">
      <section class="sx-card"><h2>Income by category</h2><ul class="sx-rows">${[...earn].sort((a, b) => b[1] - a[1]).map(([id, v]) => `<li><a href="#/tx?${id ? 'category=' + id : 'uncategorised=1'}&kind=income&from=${from}-01&to=${lastDay(to)}"><span>${esc(id ? catName(id) : 'No category')}</span><span class="num">${esc(money(v, base(), { whole: true }))}</span></a></li>`).join('') || '<li class="muted">No income in this period.</li>'}</ul></section>
      <section class="sx-card span2"><h2>Net worth</h2><div data-nw></div></section>
      <section class="sx-card"><h2>Top payees</h2><div data-payees><p class="muted">Loading…</p></div></section>
      <section class="sx-card"><h2>Tags</h2><div data-tags><p class="muted">Loading…</p></div></section>
    </div></div>`);
  wireTips(el.querySelector('.sx-heat'));
  const form = el.querySelector('form');
  form.addEventListener('change', () => {
    const fd = new FormData(form);
    const n = new URLSearchParams({ p: fd.get('p') });
    if (fd.get('p') === 'custom') { n.set('from', fd.get('from') || from); n.set('to', fd.get('to') || to); }
    location.hash = '#/reports?' + n;
  });
  el.querySelector('[data-flow]').append(barChart({ width: 1100, height: 220,
    labels: months.map((m) => ({ short: monthText(m, { short: true, year: false }), full: monthText(m) })),
    series: [{ name: 'Money in', cls: 's1', values: months.map((m) => inByMonth.get(m) || 0) }, { name: 'Money out', cls: 's2', values: months.map((m) => outByMonth.get(m) || 0) }],
  }));
  el.querySelector('[data-nw]').append(lineChart({ points: netWorthSeries(months), width: 760 }));

  // Payees and tags read transactions, so at most 13 months.
  const dFrom = months.length > 13 ? `${addMonth(to, -12)}-01` : `${from}-01`;
  const note = months.length > 13 ? `<p class="muted small">The last 13 months of this period.</p>` : '';
  api('GET', `/reports/payees?from=${dFrom}&to=${lastDay(to)}`).then((res) => {
    const list = res.payees.filter((x) => x.kind === 'expense').slice(0, 15);
    el.querySelector('[data-payees]').innerHTML = list.length ? `${note}<ul class="sx-rows">${list.map((x) => `<li><a href="#/tx?payee=${encodeURIComponent(x.payee)}&from=${dFrom}&to=${lastDay(to)}"><span>${esc(x.payee || '(no payee)')} <span class="muted small">${x.count}×</span></span><span class="num">${esc(money(x.amount, base(), { whole: true }))}</span></a></li>`).join('')}</ul>` : '<p class="muted">No spending in this period.</p>';
  }).catch((e) => { el.querySelector('[data-payees]').textContent = e.message; });
  api('GET', `/reports/tags?from=${dFrom}&to=${lastDay(to)}`).then((res) => {
    el.querySelector('[data-tags]').innerHTML = res.tags.length ? `${note}<ul class="sx-rows">${res.tags.slice(0, 20).map((x) => `<li><a href="#/tx?tag=${encodeURIComponent(x.tag)}&from=${dFrom}&to=${lastDay(to)}"><span>${ICONS.tag}${esc(x.tag)} <span class="muted small">${x.kind === 'income' ? 'in' : 'out'} · ${x.count}×</span></span><span class="num">${esc(money(x.amount, base(), { whole: true }))}</span></a></li>`).join('')}</ul>` : '<p class="muted">No tagged transactions in this period.</p>';
  }).catch((e) => { el.querySelector('[data-tags]').textContent = e.message; });
  void S;
  return el;
}
