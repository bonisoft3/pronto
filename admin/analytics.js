import { chart } from './charts.js';

const DAY = 86400000;
// Tables stop at a fixed count however long the window or busy the app; the
// timeline's chart keeps every day.
const TIMELINE_ROWS = 14;
const CONVERSION_ROWS = 30;

/** `note` says what the table leaves out. */
function table(id, columns, rows, { empty = 'No events in this window.', note = '' } = {}) {
  const target = typeof id === 'string' ? document.getElementById(id) : id;
  target.replaceChildren();
  if (!rows.length) { target.textContent = empty; return; }
  const wrap = document.createElement('div');
  wrap.className = 'table-wrap';
  const table = document.createElement('table');
  const head = table.createTHead().insertRow();
  for (const label of columns) { const th = document.createElement('th'); th.textContent = label; head.append(th); }
  const body = table.createTBody();
  for (const row of rows) { const tr = body.insertRow(); for (const value of row) tr.insertCell().textContent = String(value ?? '—'); }
  wrap.append(table);
  target.append(wrap);
  if (note) { const p = document.createElement('p'); p.className = 'note'; p.textContent = note; target.append(p); }
}

/** The last `limit` rows, and how many came before them. */
const latest = (rows, limit) => ({ shown: rows.slice(-limit), hidden: Math.max(0, rows.length - limit) });

async function refused(response, what) {
  const detail = (response.headers.get('content-type') ?? '').startsWith('application/json') ? (await response.json()).error : await response.text();
  const error = new Error(`${what} request failed (${response.status})${detail ? `: ${detail}` : ''}.`);
  error.status = response.status;
  return error;
}

/** The conversion ledger's counts for the same UTC days, drawn. */
async function showConversions(from, to) {
  const response = await fetch('/auth/admin/conversions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ from, to }) });
  if (!response.ok) throw await refused(response, 'Conversions');
  const { rows } = await response.json();
  const totals = new Map();
  for (const row of rows) {
    const key = [row.name, row.destination, row.status].join('\u0000');
    totals.set(key, (totals.get(key) ?? 0) + row.count);
  }
  const empty = 'No conversions in this window.';
  table('conversion-totals', ['Conversion', 'Destination', 'Outcome', 'Count'], [...totals].map(([key, count]) => [...key.split('\u0000'), count]), { empty });
  const days = latest(rows, CONVERSION_ROWS);
  table('conversion-days', ['UTC date', 'Conversion', 'Destination', 'Outcome', 'Count'], days.shown.map(row => [row.day, row.name, row.destination, row.status, row.count]), { empty, note: days.hidden ? `+${days.hidden} more rows` : '' });
  document.getElementById('conversions').hidden = false;
}

/** The query Worker's results for the last `days` UTC days, drawn. Throws
 * with `status` when the server refuses. */
export async function showAnalytics(days, onReady) {
  const started = performance.now();
  const response = await fetch('/admin/analytics', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ days }) });
  if (!response.ok) throw await refused(response, 'Analytics');
  const result = await response.json();
  const start = new Date(result.window.from);
  const end = new Date(result.window.to);
  table('totals', ['Pageviews', 'Visitors', 'Events'], [[result.totals.pageviews, result.totals.visitors, result.totals.events]]);
  const timeline = latest(result.timeline, TIMELINE_ROWS);
  table('timeline', ['UTC date', 'Pageviews'], timeline.shown.map(row => [row.day, row.pageviews]), { note: timeline.hidden ? `+${timeline.hidden} earlier days in the chart` : '' });
  table('pages', ['Page', 'Pageviews', 'Visitors'], result.pages.map(row => [row.path, row.pageviews, row.visitors]), { note: result.pages.length < result.pagesTotal ? `Top ${result.pages.length} of ${result.pagesTotal} pages` : '' });
  const funnels = document.getElementById('funnels'); funnels.replaceChildren();
  if (!Object.keys(result.funnels).length) funnels.textContent = 'No funnels declared.';
  const funnelEntries = [];
  for (const [name, { columns, rows }] of Object.entries(result.funnels)) {
    const heading = document.createElement('h3'); heading.textContent = name;
    const target = document.createElement('div'); funnels.append(heading, target);
    table(target, columns, rows);
    funnelEntries.push({ name, target, stages: rows.map(row => Object.fromEntries(columns.map((column, i) => [column, row[i]]))) });
  }
  await showConversions(result.window.from.slice(0, 10), result.window.to.slice(0, 10));
  document.getElementById('range').textContent = `${start.toISOString().slice(0, 10)} – ${end.toISOString()} (UTC)`;
  document.getElementById('measurement').textContent = '';
  onReady?.();
  const daily = new Map(result.timeline.map(row => [row.day, row.pageviews]));
  const dates = Array.from({ length: Math.floor((end - start) / DAY) + 1 }, (_, i) => new Date(start.getTime() + i * DAY).toISOString().slice(0, 10));
  if (result.timeline.length) await chart(document.getElementById('timeline'), 'Daily pageviews', 'timeline', dates, dates.map(day => daily.get(day) ?? 0));
  if (result.pages.length) await chart(document.getElementById('pages'), 'Top pages by pageviews', 'bars', result.pages.map(row => String(row.path ?? '—')), result.pages.map(row => row.pageviews));
  for (const { name, target, stages } of funnelEntries) {
    if (stages.some(row => Number(row.entrants) > 0)) await chart(target, `${name} funnel entrants`, 'bars', stages.map(row => String(row.stage)), stages.map(row => Number(row.entrants)));
  }
  const { objects, cached, bytes, listMilliseconds, fetchMilliseconds } = result.scanned;
  const total = performance.now() - started;
  const seconds = milliseconds => (milliseconds / 1000).toFixed(2);
  // A deployed Worker's clock stands still while the engine computes, so the
  // query's time is what the server's I/O leaves of the whole.
  document.getElementById('measurement').textContent = `${objects} files (${cached} cached) · ${(bytes / 1048576).toFixed(2)} MiB read on the server · list ${seconds(listMilliseconds)} s · fetch ${seconds(fetchMilliseconds)} s · query, transfer and drawing ${seconds(total - listMilliseconds - fetchMilliseconds)} s · ${seconds(total)} seconds in all. Counts deduplicate deliveries within these storage partitions.`;
}
