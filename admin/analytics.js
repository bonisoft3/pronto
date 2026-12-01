import * as duckdb from 'npm:@duckdb/duckdb-wasm@1.33.1-dev57.0';

import { chart } from './charts.js';

const quote = (value) => "'" + value.replaceAll("'", "''") + "'";
async function json(url) {
  const response = await fetch(url);
  if (!response.ok) { const error = new Error(`Analytics request failed (${response.status}). Refresh to verify access again.`); error.status = response.status; throw error; }
  return response.json();
}
function table(id, columns, rows) {
  const target = typeof id === 'string' ? document.getElementById(id) : id;
  target.replaceChildren();
  if (!rows.length) { target.textContent = 'No events in this window.'; return; }
  const wrap = document.createElement('div');
  wrap.className = 'table-wrap';
  const table = document.createElement('table');
  const head = table.createTHead().insertRow();
  for (const label of columns) { const th = document.createElement('th'); th.textContent = label; head.append(th); }
  const body = table.createTBody();
  for (const row of rows) { const tr = body.insertRow(); for (const value of row) tr.insertCell().textContent = String(value ?? '—'); }
  wrap.append(table);
  target.append(wrap);
}
export async function showAnalytics(asOf, onReady) {
  const started = performance.now();
  const end = new Date(asOf);
  if (!Number.isFinite(end.getTime())) throw new Error('Invalid analytics server time.');
  const start = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate() - 6));
  const files = [];
  for (let date = new Date(start); date <= end; date.setUTCDate(date.getUTCDate() + 1)) {
    let cursor = null;
    const seen = new Set();
    do {
      const params = new URLSearchParams({ partition: date.toISOString().slice(0, 10) });
      if (cursor) params.set('cursor', cursor);
      const result = await json(`/admin/events?${params}`);
      files.push(...result.objects);
      cursor = result.cursor;
      if (cursor && seen.has(cursor)) throw new Error('Event listing repeated a cursor.');
      seen.add(cursor);
      if (files.length > 2000 || files.reduce((n, f) => n + f.size, 0) > 256 * 1024 * 1024) throw new Error('This window exceeds the browser scan limit (2,000 files or 256 MiB).');
    } while (cursor);
  }
  const config = await json('/admin/queries.json');
  const worker = new Worker(new URL('./duckdb-browser-eh.worker.js', import.meta.url));
  const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), worker);
  let connection;
  let wasmURL;
  let timeline, daily, pages, funnelEntries;
  try {
    const wasm = await fetch(new URL('./duckdb-eh.wasm.gz', import.meta.url));
    if (!wasm.ok) throw new Error(`Cannot load analytics engine: ${wasm.status}`);
    const decoded = await new Response(wasm.body.pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    wasmURL = URL.createObjectURL(new Blob([decoded], { type: 'application/wasm' }));
    await db.instantiate(wasmURL);
    await db.open({ query: { castBigIntToDouble: true }, filesystem: { reliableHeadRequests: false, allowFullHTTPReads: true, forceFullHTTPReads: false } });
    connection = await db.connect();
    await connection.query('SET autoinstall_known_extensions=false; SET autoload_known_extensions=false;');
    for (const name of ['json', 'icu', 'parquet']) {
      const response = await fetch(new URL(`./${name}.duckdb_extension.wasm`, import.meta.url));
      if (!response.ok) throw new Error(`Cannot load ${name} extension: ${response.status}`);
      await db.registerFileBuffer(`${name}.duckdb_extension.wasm`, new Uint8Array(await response.arrayBuffer()));
      await connection.query(`LOAD '${name}.duckdb_extension.wasm'`);
    }
    await connection.query("SET TimeZone='UTC'; CREATE SCHEMA lake");
    for (let i = 0; i < files.length; i++) {
      const url = new URL('/admin/events/object', location.origin);
      url.searchParams.set('key', files[i].key);
      await db.registerFileURL(`event-${i}.parquet`, url.href, duckdb.DuckDBDataProtocol.HTTP, true);
    }
    const source = files.length ? `read_parquet([${files.map((_, i) => quote(`event-${i}.parquet`)).join(',')}], hive_partitioning=false, union_by_name=true)` : null;
    if (source) await connection.query(`CREATE VIEW lake.events AS SELECT message_id::VARCHAR AS message_id, type::VARCHAR AS type, name::VARCHAR AS name, anonymous_id::VARCHAR AS anonymous_id, user_id::VARCHAR AS user_id, "at"::TIMESTAMPTZ AS "at", properties::JSON AS properties, received_at::TIMESTAMPTZ AS received_at FROM ${source} WHERE "at" >= TIMESTAMPTZ ${quote(start.toISOString())} AND "at" <= TIMESTAMPTZ ${quote(end.toISOString())} AND received_at >= TIMESTAMPTZ ${quote(start.toISOString())} AND received_at <= TIMESTAMPTZ ${quote(end.toISOString())}`);
    else await connection.query(`CREATE TABLE lake.events (${config.columns})`);
    await connection.query(`CREATE TEMP TABLE events_dedup AS ${config.dedup.trim().replace(/;$/, '')}`);
    const rows = async (sql) => (await connection.query(sql)).toArray().map((row) => Object.values(row.toJSON()));
    table('totals', ['Pageviews', 'Visitors', 'Events'], await rows("SELECT count(*) FILTER (WHERE type='page'), count(DISTINCT anonymous_id), count(*) FROM events_dedup"));
    timeline = await rows("SELECT strftime(\"at\", '%Y-%m-%d') AS day, count(*) FROM events_dedup WHERE type='page' GROUP BY day ORDER BY day");
    table('timeline', ['UTC date', 'Pageviews'], timeline);
    daily = new Map(timeline);
    pages = await rows("SELECT coalesce(properties->>'path',name) AS path, count(*), count(DISTINCT anonymous_id) FROM events_dedup WHERE type='page' GROUP BY path ORDER BY count(*) DESC, path");
    table('pages', ['Page', 'Pageviews', 'Visitors'], pages);
    const funnels = document.getElementById('funnels'); funnels.replaceChildren();
    if (!Object.keys(config.funnels).length) funnels.textContent = 'No funnels declared.';
    funnelEntries = [];
    for (const [name, sql] of Object.entries(config.funnels)) {
      const heading = document.createElement('h3'); heading.textContent = name;
      const target = document.createElement('div'); funnels.append(heading, target);
      const result = await connection.query(sql);
      const stages = result.toArray().map(row => row.toJSON());
      table(target, result.schema.fields.map((field) => field.name), stages.map(Object.values));
      funnelEntries.push({ name, target, stages });
    }
  } finally {
    if (connection) await connection.close();
    await db.terminate();
    worker.terminate();
    if (wasmURL) URL.revokeObjectURL(wasmURL);
  }
  const days = Array.from({ length: 7 }, (_, i) => new Date(start.getTime() + i * 86400000).toISOString().slice(0, 10));
  document.getElementById('range').textContent = `${start.toISOString().slice(0, 10)} – ${end.toISOString()} (UTC)`;
  document.getElementById('measurement').textContent = '';
  onReady?.();
  if (timeline.length) await chart(document.getElementById('timeline'), 'Daily pageviews', 'timeline', days, days.map(day => daily.get(day) ?? 0));
  if (pages.length) await chart(document.getElementById('pages'), 'Top ten pages by pageviews', 'bars', pages.slice(0, 10).map(row => String(row[0] ?? '—')), pages.slice(0, 10).map(row => row[1]));
  for (const { name, target, stages } of funnelEntries) {
    if (stages.some(row => Number(row.entrants) > 0)) await chart(target, `${name} funnel entrants`, 'bars', stages.map(row => row.stage), stages.map(row => row.entrants));
  }
  document.getElementById('measurement').textContent = `${files.length} files · ${(files.reduce((n, f) => n + f.size, 0) / 1048576).toFixed(2)} MiB listed · ${((performance.now() - started) / 1000).toFixed(2)} seconds. Counts deduplicate deliveries within these storage partitions.`;
}
