// pronto migration replay: what each migration did, read out of the catalog.
//
//   deno run --allow-read --allow-write --allow-run --allow-env \
//     ../../plugins/pronto/check-replay.ts <appDir>
//
// Fresh initdb and the migration runner build a database once. A second run
// of that runner must leave its schema, rows and ledger unchanged. Retained
// fixtures exercise upgrades and compare their catalogs through replay.sql;
// intermediate bootstrap tables have never been exposed to a reader.
//
// Compose runs this checker in the replay process after the database is
// healthy; cluster.surface.schema publishes the initdb and migration
// directories baked into the image.
//
// Findings print as {severity, path, message} JSON (SPEC.md lint format);
// exit 1 when any error is reported.

import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { exists } from "./missing.ts";
import { type Catalog, CATALOG_SQL, unrecorded } from "./sql-recorded.ts";

type Finding = { severity: "error" | "advisory"; path: string; message: string };

const here = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));

/** The scratch database the replay builds up; never the one the image seeded. */
const REPLAY_DB = "pronto_replay";

/** Where a finding about a pgroll migration sends its reader: the program. */
const declaredAt = (name: string) => `code.state.migrations.${name}`;

/**
 * The versions a migrate image holds, in the order the cluster applies them,
 * from a listing of its directory. Byte order, which is the runner's.
 */
export function pgrollMigrations(listing: string): string[] {
  return listing.split("\n").map((l) => l.trim()).filter((l) => l.endsWith(".json")).map((l) => l.replace(/\.json$/, ""))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Reader columns of tables and views. A view replacing a table still has a
 * reader contract; omitting views makes that replacement look like absence.
 *
 * `rel` is the relation's oid, and it is what makes attnum readable: attnum is
 * unique and stable within one relation and says nothing across two, so a table
 * dropped and recreated hands its successor the same numbers starting at 1.
 * Carrying the oid is what lets the comparison tell "this column moved" from
 * "this table is not the table that was here".
 */
export const CATALOG = `
  SELECT c.oid::bigint AS rel,
         c.relname AS tbl,
         c.relkind AS kind,
         a.attname AS col,
         format_type(a.atttypid, a.atttypmod) AS typ,
         a.attnum AS ordinal
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute a ON a.attrelid = c.oid
   WHERE n.nspname = 'public' AND c.relkind IN ('r','p','v','m')
     AND a.attnum > 0 AND NOT a.attisdropped
   ORDER BY c.relname, a.attnum`;

export type Column = { rel: number; tbl: string; kind: string; col: string; typ: string; ordinal: number };
type Row = Column & { step: number; mig: string };

type Replacement = { kind: "table" | "view" | "absent"; note: string };
export type UpgradeFixture = {
  name: string;
  omitInitdb: string[];
  through: string;
  seed: string;
  verify: string;
  replacements: Record<string, Replacement>;
};

export function fixtureDefinitions(value: unknown): UpgradeFixture[] {
  if (!Array.isArray(value)) throw new Error("tests/replay.json must be an array");
  const names = new Set<string>();
  for (const fixture of value) {
    if (!fixture || typeof fixture !== "object" || Object.keys(fixture).some(k => !["name", "omitInitdb", "through", "seed", "verify", "replacements"].includes(k))) {
      throw new Error("invalid retained fixture definition");
    }
    if (typeof fixture.name !== "string" || !/^[a-z0-9][a-z0-9_-]*$/.test(fixture.name) || names.has(fixture.name)) throw new Error("retained fixture needs a unique name");
    names.add(fixture.name);
    if (!Array.isArray(fixture.omitInitdb) || fixture.omitInitdb.some((n: unknown) => typeof n !== "string" || !/^\d{3}_[a-z0-9_]+\.sql$/.test(n))) throw new Error(`${fixture.name}: invalid omitted initdb steps`);
    if (typeof fixture.through !== "string" || !/^[a-z0-9_]+$/.test(fixture.through)) throw new Error(`${fixture.name}: missing prior migration`);
    for (const key of ["seed", "verify"]) {
      if (typeof fixture[key] !== "string" || !/^tests\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.sql$/.test(fixture[key])) throw new Error(`${fixture.name}: ${key} must name a SQL fixture under tests/`);
    }
    if (!fixture.replacements || typeof fixture.replacements !== "object" || Array.isArray(fixture.replacements)) throw new Error(`${fixture.name}: replacements must be an object`);
    for (const [table, declaration] of Object.entries(fixture.replacements)) {
      const r = declaration as Replacement;
      if (!/^[a-z][a-z0-9_]*$/.test(table) || !r || Object.keys(r).some(k => !["kind", "note"].includes(k)) || !["table", "view", "absent"].includes(r.kind) || typeof r.note !== "string" || !r.note.trim()) {
        throw new Error(`${fixture.name}: projection replacement ${table} needs its resulting kind and rationale`);
      }
    }
  }
  return value;
}

export function retainedUpgrades<T extends { name: string }>(fixtures: T[], fuel: string | undefined, seed: string): T[] {
  if (!fuel || fuel === "max") return fixtures;
  if (!/^\d+$/.test(fuel) || !Number.isSafeInteger(Number(fuel))) throw new Error("REPLAY_FUEL must be a nonnegative integer or max");
  const ranked = fixtures.map(({ name }) => ({
    name,
    rank: createHash("sha256").update(JSON.stringify([seed, name])).digest("hex"),
  }));
  const selected = new Set(ranked.sort((a, b) => a.rank.localeCompare(b.rank)).slice(0, Number(fuel)).map(f => f.name));
  return fixtures.filter(f => selected.has(f.name));
}

async function loadFixtures(appDir: string): Promise<UpgradeFixture[]> {
  const path = `${appDir}/tests/replay.json`;
  if (!await exists(path)) return [];
  return await Promise.all(fixtureDefinitions(JSON.parse(await Deno.readTextFile(path))).map(async f => ({
    ...f,
    seed: await Deno.readTextFile(`${appDir}/${f.seed}`),
    verify: await Deno.readTextFile(`${appDir}/${f.verify}`),
  })));
}

export function replacementFindings(before: Column[], after: Column[], replacements: Record<string, Replacement>, path: string): Finding[] {
  const found: Finding[] = [];
  for (const [table, replacement] of Object.entries(replacements)) {
    const old = before.filter(c => c.tbl === table);
    const next = after.filter(c => c.tbl === table);
    const kinds = replacement.kind === "view" ? ["v"] : ["r", "p"];
    const error = (message: string) => found.push({ severity: "error", path, message: `${table}: ${message}` });
    if (!old.length) error("declared projection replacement was absent from the retained fixture");
    if (replacement.kind === "absent") {
      if (next.length) error("retired projection still exists");
      continue;
    }
    if (!next.length || next.some(c => !kinds.includes(c.kind))) error(`replacement is not a ${replacement.kind}`);
    for (const c of old) if (!next.some(n => n.col === c.col && n.typ === c.typ)) error(`replacement lost or retyped reader column ${c.col}`);
  }
  return found;
}

export async function compareCatalogs(before: Column[], after: Column[], path: string, cwd?: string): Promise<Finding[]> {
  const scratch = await Deno.makeTempDir({ prefix: "pronto-replay-" });
  try {
    const rows: Row[] = [...before.map(c => ({ ...c, step: 0, mig: "retained" })), ...after.map(c => ({ ...c, step: 1, mig: path }))];
    await Deno.writeTextFile(`${scratch}/states.json`, JSON.stringify(rows));
    await Deno.writeTextFile(`${scratch}/steps.json`, JSON.stringify([{ step: 0, mig: "retained" }, { step: 1, mig: path }]));
    const literal = (s: string) => `'${s.replaceAll("\\", "/").replaceAll("'", "''")}'`;
    const query = `CREATE TABLE snapshot (step INTEGER, mig VARCHAR, rel BIGINT, tbl VARCHAR, kind VARCHAR, col VARCHAR, typ VARCHAR, ordinal INTEGER);
      INSERT INTO snapshot SELECT * FROM read_json(${literal(`${scratch}/states.json`)}, columns={step:'INTEGER',mig:'VARCHAR',rel:'BIGINT',tbl:'VARCHAR',kind:'VARCHAR',col:'VARCHAR',typ:'VARCHAR',ordinal:'INTEGER'});
      CREATE TABLE step AS SELECT * FROM read_json_auto(${literal(`${scratch}/steps.json`)});
      ${await Deno.readTextFile(here("replay.sql"))}`;
    const out = await run("mise", ["x", "--", "duckdb", "-json", "-c", query], { cwd });
    if (!out.ok) throw new Error(`catalog comparison failed: ${out.stderr}`);
    return out.stdout ? JSON.parse(out.stdout) : [];
  } finally {
    await Deno.remove(scratch, { recursive: true });
  }
}

// Views may depend on now(); only stored rows must stay byte-identical when
// the migration ledger says there is no work left to do.
const DATA_SNAPSHOT = `
  CREATE TEMP TABLE replay_rows (name text, rows bigint, digest text);
  DO $$ DECLARE r record; BEGIN
    FOR r IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname='public' AND c.relkind IN ('r','p','m') ORDER BY c.relname LOOP
      EXECUTE format('INSERT INTO replay_rows SELECT %L, count(*), md5(coalesce(string_agg(md5(row_to_json(t)::text), '''' ORDER BY md5(row_to_json(t)::text)), '''')) FROM public.%I t', r.relname, r.relname);
    END LOOP;
  END $$;
  SELECT coalesce(json_agg(r ORDER BY name), '[]') FROM replay_rows r;`;

// pgroll draws a spinner and colours its output, so its stderr arrives wrapped
// in escape sequences and carriage returns. A finding is read by a person, so
// what reaches one is the sentence and not the animation.
//
// Every frame is a segment, and the diagnosis is one of them — not the last,
// because pgroll draws a cleanup frame after it, and not the one carrying
// "error", because pgroll's word is "failed". Taking the last segment or
// grepping for "error" both end at the erase frame, which is empty: the finding
// then prints its prefix and stops, naming a failure it does not describe. So
// the sentence is chosen by what a diagnosis says, and the last non-empty frame
// is the fallback that still says something.
const PLAIN = /\u001b\[[0-9;]*[A-Za-z]/g;
const DIAGNOSIS = /\b(error|fail(ed|ure)?|fatal|panic|not found)\b/i;
const NU_WRAPPER = /^(Error: nu::shell::|[x×] External command failed$)/;

/** Every frame of a spinner's output, stripped and in order, empties dropped. */
export function frames(text: string): string[] {
  return text.replace(PLAIN, "").split(/[\r\n]/).map((s) => s.trim()).filter((s) => s !== "");
}

export function plain(text: string): string {
  const seen = frames(text);
  return seen.findLast((f) => DIAGNOSIS.test(f) && !NU_WRAPPER.test(f)) ?? seen.findLast((f) => DIAGNOSIS.test(f)) ?? seen.at(-1) ?? "";
}

async function run(
  cmd: string,
  args: string[],
  opts: { cwd?: string; stdin?: string; env?: Record<string, string>; clearEnv?: boolean } = {},
) {
  const proc = new Deno.Command(cmd, {
    args,
    cwd: opts.cwd,
    env: opts.env,
    clearEnv: opts.clearEnv,
    stdin: opts.stdin === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  let pipeErr: unknown;
  const writeStdin = async () => {
    if (opts.stdin === undefined) return;
    const w = proc.stdin.getWriter();
    try {
      await w.write(new TextEncoder().encode(opts.stdin));
      await w.close();
    } catch (err) {
      if (!(err instanceof Deno.errors.BrokenPipe)) throw err;
      pipeErr = err;
    }
  };
  const [, out] = await Promise.all([writeStdin(), proc.output()]);
  if (pipeErr !== undefined && out.success) throw pipeErr;
  return {
    ok: out.success,
    stdout: new TextDecoder().decode(out.stdout).trim(),
    stderr: new TextDecoder().decode(out.stderr).trim(),
  };
}

/** What the cluster publishes about its database (mecha's cluster.cue). */
export type Published = { target: string; initdb: string; pgroll?: { target: string; dir: string; baseline: string } };

/**
 * What initdb applies, in the order it applies it — read out of the image
 * rather than off the app's migrations directory, because that directory is not
 * the whole schema. The image carries mecha's tenancy floor, whose procedure the
 * app's policies call; a replay of the app's files alone stops there claiming
 * the app is broken, which is a fact about the replay. Byte order is initdb's
 * own: mecha's cluster refuses a step name under which the two would differ.
 */
const isRegularFile = async (dir: string, entry: Deno.DirEntry) =>
  entry.isFile || (entry.isSymlink && (await Deno.stat(`${dir}/${entry.name}`)).isFile);

async function steps(initdb: string): Promise<string[]> {
  const dir = resolve(initdb);
  const out: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    if (entry.name.endsWith(".sql") && await isRegularFile(dir, entry)) out.push(`${dir}/${entry.name}`);
  }
  return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

const STEP_MARKER = "__PRONTO_REPLAY_STEP__";
const basename = (path: string) => path.replaceAll("\\", "/").split("/").pop() ?? path;
const psqlPath = (path: string) => `'${path.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;
const CLUSTER_DDL_CORE =
  /\b(?:(?:CREATE|ALTER|DROP)\s+(?:ROLE|USER|GROUP|DATABASE|TABLESPACE|SUBSCRIPTION|SERVER|USER\s+MAPPING)|(?:REASSIGN|DROP)\s+OWNED\s+BY|(?:COMMENT|SECURITY\s+LABEL)\s+ON\s+(?:ROLE|USER|GROUP|DATABASE|TABLESPACE|SUBSCRIPTION)|ALTER\s+SYSTEM|PREPARE\s+TRANSACTION|(?:COMMIT|ROLLBACK)\s+PREPARED)\b|\b(?:GRANT|REVOKE)\b[^;]*\bON\s+(?:DATABASE|TABLESPACE|PARAMETER|SYSTEM)\b|\b(?:GRANT|REVOKE)\b(?![^;]*\bON\b)[^;]*\b(?:TO|FROM)\b|\bCOPY\b[^;]*\b(?:TO|FROM)\s+(?!STDIN\b|STDOUT\b)|\blo_(?:import|export)\b|\bdblink(?:_[A-Za-z0-9_]+)?\b|\bhas_(?:database|tablespace|server|foreign_data_wrapper)_privilege\b|\b(?:mxid_)?age\s*\(|\b(?:txid_current(?:_if_assigned|_snapshot)?|txid_snapshot_xip|txid_status|pg_has_role|pg_current_snapshot|pg_snapshot_xip|pg_export_snapshot|(?:query|database|table|schema)_to_xml(?:schema|_and_xmlschema)?|ts_stat|mecha\s*\.\s*txn_trace)\b|\bpg_(?:authid|auth_members|roles|user|group|shadow|database|database_size|db_role_setting|tablespace|tablespace_size|tablespace_databases|tablespace_location|shdepend|shdescription|shseclabel|subscription|subscription_rel|locks|prepared_xacts|file_settings|read_file|read_binary_file|stat_file|ls_[A-Za-z0-9_]+|logdir_ls|current_logfile|buffercache|(?:get_)?shmem_allocations|get_lock_status|get_object_address|last_committed_xact|stat_statements(?:_reset)?|identify_object(?:_as_address)?|describe_object|(?:get_)?replication_slots|replication_slot_advance|sync_replication_slots|create_(?:logical|physical)_replication_slot|copy_(?:logical|physical)_replication_slot|drop_replication_slot|logical_slot_(?:get|peek)_(?:binary_)?changes|logical_emit_message|replication_origin(?:_(?:create|drop|advance|oid|session_setup|session_reset|xact_setup|xact_reset|progress|status))?|(?:show|get)_replication_origin_status|reload_conf|rotate_logfile|terminate_backend|cancel_backend|signal_backend|log_backend_memory_contexts|backup_(?:start|stop)|create_restore_point|current_xact_id(?:_if_assigned)?|xact_status|current_wal(?:_insert|_flush)?_lsn|switch_wal|get_wal_[A-Za-z0-9_]+|walfile_name(?:_offset)?|last_wal_(?:receive|replay)_lsn|wal_replay_(?:pause|resume)|is_wal_replay_paused|is_in_recovery|control_(?:checkpoint|system|init|recovery)|notification_queue_usage|stat_reset_(?:shared|slru|replication_slot|subscription_stats)|stat_(?:activity|database|database_conflicts|bgwriter|wal|wal_receiver|checkpointer|replication|replication_slots|subscription|subscription_stats|archiver|io|slru|recovery_prefetch|ssl|gssapi|progress_[A-Za-z0-9_]+)|stat_get_(?:activity|backend|db|wal|bgwriter|archiver|io|slru|subscription|replication|numbackends|progress_info|snapshot_timestamp)[A-Za-z0-9_]*)\b/i;

const DB_LOCAL_GRANT_KINDS = new Set(["SCHEMA", "TABLE", "SEQUENCE", "FUNCTION", "PROCEDURE", "ROUTINE"]);
const SAFE_FORMAT_PREFIX =
  /^\s*(?:ALTER\s+TABLE\b|(?:CREATE|DROP)\s+(?:OR\s+REPLACE\s+)?(?:POLICY|TRIGGER|INDEX|VIEW|FUNCTION|PROCEDURE|TABLE|SEQUENCE|TYPE)\b|(?:SELECT|INSERT|UPDATE|DELETE)\b|(?:GRANT|REVOKE)\s+(?:SELECT|INSERT|UPDATE|DELETE|TRUNCATE|REFERENCES|TRIGGER|USAGE|CREATE|EXECUTE|ALL(?:\s+PRIVILEGES)?)(?:\s*,\s*(?:SELECT|INSERT|UPDATE|DELETE|TRUNCATE|REFERENCES|TRIGGER|USAGE|CREATE|EXECUTE))*\s+ON\s+(?:(?:SCHEMA|TABLE|SEQUENCE|FUNCTION|PROCEDURE|ROUTINE)\b|ALL\s+(?:TABLES|SEQUENCES|FUNCTIONS|PROCEDURES|ROUTINES)\s+IN\s+SCHEMA\b|(?!DATABASE\b|TABLESPACE\b|PARAMETER\b|SYSTEM\b|__id__\b|__raw__\b)[A-Za-z_][A-Za-z0-9_.]*(?:\s*,\s*[A-Za-z_][A-Za-z0-9_.]*)*\s+(?:TO|FROM)\b))/i;
const DYNAMIC_KIND_GRANT_SHAPE =
  /^\s*(?:GRANT|REVOKE)\s+(?:SELECT|INSERT|UPDATE|DELETE|TRUNCATE|REFERENCES|TRIGGER|USAGE|CREATE|EXECUTE|ALL(?:\s+PRIVILEGES)?)(?:\s*,\s*(?:SELECT|INSERT|UPDATE|DELETE|TRUNCATE|REFERENCES|TRIGGER|USAGE|CREATE|EXECUTE))*\s+ON\s+__raw__\s+(?:__raw__|__id__)\s+(?:TO|FROM)\s+(?:__raw__|__id__)\s*$/i;

function dollarQuoteAt(sql: string, i: number): { tag: string; end: number } | undefined {
  if (sql[i] !== "$" || (i > 0 && /[A-Za-z0-9_$\u0080-\uffff]/.test(sql[i - 1]))) return undefined;
  const tag = /^\$(?:[A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/.exec(sql.slice(i));
  if (!tag) return undefined;
  return { tag: tag[0], end: sql.indexOf(tag[0], i + tag[0].length) };
}

function splitTopLevel(sql: string, sep: "," | "UNION"): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" || ch === '"') {
      i++;
      while (i < sql.length) {
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) i += 2;
          else { i++; break; }
        } else i++;
      }
      continue;
    }
    const dq = dollarQuoteAt(sql, i);
    if (dq) {
      i = dq.end < 0 ? sql.length : dq.end + dq.tag.length;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (depth === 0) {
      if (sep === "," && ch === ",") {
        parts.push(sql.slice(start, i).trim());
        start = i + 1;
      } else if (sep === "UNION" && (i === 0 || /\s/.test(sql[i - 1]))) {
        const u = /^UNION(?:\s+ALL)?(?=\s|$)/i.exec(sql.slice(i));
        if (u) {
          parts.push(sql.slice(start, i).trim());
          i += u[0].length;
          start = i;
          continue;
        }
      }
    }
    i++;
  }
  parts.push(sql.slice(start).trim());
  return parts;
}

function topLevelKeywordIndex(sql: string, kw: "FROM"): number {
  let depth = 0;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" || ch === '"') {
      i++;
      while (i < sql.length) {
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) i += 2;
          else { i++; break; }
        } else i++;
      }
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")" && depth > 0) depth--;
    else if (depth === 0 && (i === 0 || !/[A-Za-z0-9_]/.test(sql[i - 1]))) {
      const m = new RegExp(`^${kw}\\b`, "i").exec(sql.slice(i));
      if (m) return i;
    }
    i++;
  }
  return -1;
}

function forLoopColumnMatches(
  cleaned: string,
  executeIdx: number,
  recCol: string,
  checkItem: (itemExpr: string) => boolean,
): boolean {
  const field = /^([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(recCol.trim());
  if (!field) return false;
  const [, rec, col] = field;
  const before = cleaned.slice(0, executeIdx);
  const forRe = new RegExp(`\\bFOR\\s+${rec}\\s+IN\\b([\\s\\S]*?)\\bLOOP\\b`, "gi");
  let lastFor: RegExpExecArray | null = null;
  let fm: RegExpExecArray | null;
  while ((fm = forRe.exec(before)) !== null) lastFor = fm;
  if (!lastFor) return false;
  const loopBodyStart = lastFor.index + lastFor[0].length;
  const endLoopRest = cleaned.slice(executeIdx);
  const endLoopMatch = /\bEND\s+LOOP\b/i.exec(endLoopRest);
  if (!endLoopMatch) return false;
  const loopBody = cleaned.slice(loopBodyStart, executeIdx + endLoopMatch.index);
  const mutatedRe = new RegExp(
    `(?:\\b${rec}(?:\\s*\\.\\s*${col})?\\s*:=|\\bINTO\\s+(?:STRICT\\s+)?${rec}(?:\\s*\\.\\s*${col})?\\b|(?:^|[;\\n]|\\b(?:BEGIN|THEN|ELSE|LOOP))\\s*${rec}(?:\\s*\\.\\s*${col})?\\s*=)`,
    "i",
  );
  if (mutatedRe.test(loopBody)) return false;
  const query = lastFor[1].trim();
  if (sqlHasClusterDdl(query)) return false;
  const branches = splitTopLevel(query, "UNION");
  let colIdx = -1;
  for (const branch of branches) {
    const sel = /^SELECT(?:\s+(?:DISTINCT|ALL))?\s+([\s\S]+)$/i.exec(branch);
    if (!sel) return false;
    const fromAt = topLevelKeywordIndex(sel[1], "FROM");
    const selectList = fromAt < 0 ? sel[1] : sel[1].slice(0, fromAt);
    const items = splitTopLevel(selectList, ",");
    if (colIdx < 0) {
      colIdx = items.findIndex((it) => new RegExp(`(?:^|\\s)(?:AS\\s+)?${col}$`, "i").test(it));
      if (colIdx < 0) return false;
    }
    const item = items[colIdx];
    if (!item) return false;
    const expr = item.trim().replace(/\s+AS\s+[A-Za-z_][A-Za-z0-9_]*$/i, "").trim();
    if (!checkItem(expr)) return false;
  }
  return branches.length > 0;
}

const isQuotedIdentExpr = (expr: string): boolean => {
  const s = expr.trim();
  if (/^(?:'[A-Za-z_][A-Za-z0-9_]*\.'\s*\|\|\s*)?quote_ident\s*\([^;()]*(?:\([^;()]*\)[^;()]*)*\)$/i.test(s)) return true;
  if (/^'PUBLIC'$/i.test(s)) return true;
  const caseMatch = /^CASE\s+WHEN\s+[^;]+\s+THEN\s+(.+?)\s+ELSE\s+(.+?)\s+END$/i.exec(s);
  return caseMatch !== null && isQuotedIdentExpr(caseMatch[1]) && isQuotedIdentExpr(caseMatch[2]);
};

function isProvenDbLocalKind(cleaned: string, executeIdx: number, kindArg: string | undefined): boolean {
  if (!kindArg) return false;
  const lit = /^'([A-Za-z]+)'$/.exec(kindArg.trim());
  if (lit) return DB_LOCAL_GRANT_KINDS.has(lit[1].toUpperCase());
  return forLoopColumnMatches(cleaned, executeIdx, kindArg, (expr) => {
    const kindLit = /^'([A-Za-z]+)'$/i.exec(expr);
    return kindLit !== null && DB_LOCAL_GRANT_KINDS.has(kindLit[1].toUpperCase());
  });
}

function isProvenSafeRawArg(
  cleaned: string,
  executeIdx: number,
  argExpr: string | undefined,
  slot: "ddl_relation" | "query_relation" | "type" | "ident",
): boolean {
  if (!argExpr) return false;
  const s = argExpr.trim();
  if (slot === "ident") {
    return isQuotedIdentExpr(s) || forLoopColumnMatches(cleaned, executeIdx, s, isQuotedIdentExpr);
  }
  if (slot === "query_relation") {
    return /^TG_ARGV\[\d+\]::\s*regclass$/i.test(s);
  }
  if (slot === "ddl_relation") {
    if (/^TG_ARGV\[\d+\]::\s*regclass$/i.test(s)) return true;
    if (isQuotedIdentExpr(s) && !/^'PUBLIC'$/i.test(s)) return true;
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(s)) {
      const before = cleaned.slice(0, executeIdx);
      const paramRe = new RegExp(`\\bCREATE\\s+(?:OR\\s+REPLACE\\s+)?(?:FUNCTION|PROCEDURE)\\s+[^()\\n]+\\([^)]*\\b${s}\\s+regclass\\b`, "i");
      const assignRe = new RegExp(`(?:\\b${s}\\s*:=|\\bINTO\\s+(?:STRICT\\s+)?${s}\\b)`, "i");
      return paramRe.test(before) && !assignRe.test(before);
    }
    return forLoopColumnMatches(cleaned, executeIdx, s, isQuotedIdentExpr);
  }
  if (/^format_type\s*\([^;]+\)$/i.test(s)) return true;
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(s)) {
    const before = cleaned.slice(0, executeIdx);
    const assignRe = new RegExp(`\\b${s}\\s*:=`, "i");
    const intoRe = new RegExp(`\\bSELECT\\s+format_type\\s*\\([^;]+\\)\\s+INTO\\s+(?:STRICT\\s+)?${s}\\b`, "i");
    return intoRe.test(before) && !assignRe.test(before);
  }
  return false;
}

function hasUnsafeFormatRelationIdent(normalized: string): boolean {
  const tokens: string[] = [];
  for (let i = 0; i < normalized.length;) {
    const ch = normalized[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === "'") {
      const start = i++;
      while (i < normalized.length) {
        if (normalized[i] === "'") {
          if (normalized[i + 1] === "'") i += 2;
          else { i++; break; }
        } else i++;
      }
      tokens.push(normalized.slice(start, i));
      continue;
    }
    const dq = dollarQuoteAt(normalized, i);
    if (dq) {
      const stop = dq.end < 0 ? normalized.length : dq.end + dq.tag.length;
      tokens.push(normalized.slice(i, stop));
      i = stop;
      continue;
    }
    const word = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(normalized.slice(i));
    if (word) {
      tokens.push(word[0]);
      i += word[0].length;
      continue;
    }
    tokens.push(ch);
    i++;
  }
  const FRAME_KEYWORDS = new Set(["FROM", "JOIN", "USING", "ONLY", "LATERAL", "TABLE", "UPDATE", "INTO"]);
  const CLAUSE_END = new Set([
    "WHERE", "GROUP", "HAVING", "WINDOW", "UNION", "INTERSECT", "EXCEPT",
    "ORDER", "LIMIT", "OFFSET", "FETCH", "FOR", "RETURNING", "SET", "VALUES",
  ]);
  const EXPR_FROM_FUNCS = new Set(["EXTRACT", "SUBSTRING", "TRIM", "OVERLAY"]);
  type Frame = {
    inFrom: boolean;
    expectRel: boolean;
    inDelete: boolean;
    sawFrom: boolean;
    inJoin: boolean;
    inExprFrom: boolean;
  };
  const stack: Frame[] = [{
    inFrom: false,
    expectRel: tokens[0]?.toUpperCase() === "UPDATE",
    inDelete: tokens[0]?.toUpperCase() === "DELETE",
    sawFrom: false,
    inJoin: false,
    inExprFrom: false,
  }];
  const top = () => stack[stack.length - 1];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    const u = tok.toUpperCase();
    const prev = i > 0 ? tokens[i - 1] : undefined;
    const prevU = prev?.toUpperCase() ?? "";
    const next = i + 1 < tokens.length ? tokens[i + 1] : undefined;
    const nextU = next?.toUpperCase() ?? "";
    if ((u === "PG_CATALOG" || u === "MECHA") && next === "." && tokens[i + 2] === "__id__") {
      return true;
    }
    if (tok === "(") {
      const cur = top();
      const isQuery = nextU === "SELECT" || nextU === "WITH" || nextU === "VALUES";
      const isFromGroup = !isQuery && cur.expectRel && (!prev || !/^[A-Za-z_$]/.test(prev) || FRAME_KEYWORDS.has(prevU));
      const inExprFrom = prev !== undefined && EXPR_FROM_FUNCS.has(prevU);
      cur.expectRel = false;
      stack.push({
        inFrom: isFromGroup,
        expectRel: isFromGroup,
        inDelete: false,
        sawFrom: isFromGroup,
        inJoin: false,
        inExprFrom,
      });
      continue;
    }
    if (tok === ")") {
      if (stack.length > 1) stack.pop();
      top().expectRel = false;
      continue;
    }
    const cur = top();
    if (cur.expectRel) {
      if (u === "IF" || u === "NOT" || u === "EXISTS" || u === "ONLY" || u === "LATERAL" || u === "TABLE" || tok === ".") {
        continue;
      }
      if (tok === "__id__") return true;
      if (next === ".") continue;
      cur.expectRel = false;
      continue;
    }
    if (u === "FROM" && prevU !== "DISTINCT" && !cur.inExprFrom) {
      cur.inFrom = true;
      cur.expectRel = true;
      cur.sawFrom = true;
      cur.inJoin = false;
    } else if (u === "JOIN") {
      cur.inFrom = true;
      cur.expectRel = true;
      cur.inJoin = true;
    } else if (u === "USING" && cur.inDelete && cur.sawFrom && !cur.inJoin) {
      cur.inFrom = true;
      cur.expectRel = true;
    } else if (u === "INTO" && prevU === "INSERT") {
      cur.expectRel = true;
    } else if (u === "TABLE" && prevU !== "ALTER") {
      cur.expectRel = true;
    } else if (tok === "," && cur.inFrom) {
      cur.expectRel = true;
    } else if (u === "ON" && cur.inFrom) {
      cur.expectRel = false;
    } else if (cur.inFrom && CLAUSE_END.has(u)) {
      cur.inFrom = false;
      cur.expectRel = false;
    }
  }
  return false;
}

function isSafeFormatTemplate(tpl: string, cleaned: string, executeIdx: number, formatArgsRaw: string): boolean {
  let normalized = "";
  const rawArgPositions: number[] = [];
  let seq = 1;
  for (let i = 0; i < tpl.length;) {
    if (tpl[i] === "%") {
      if (tpl[i + 1] === "%") {
        normalized += "%";
        i += 2;
        continue;
      }
      const m = /^%(?:(\d+)\$)?([sIL])(?![A-Za-z0-9_])/.exec(tpl.slice(i));
      if (!m || (i > 0 && /[A-Za-z0-9_]/.test(tpl[i - 1]))) return false;
      const pos = m[1] ? Number(m[1]) : seq;
      if (pos < 1) return false;
      seq = pos + 1;
      if (m[2] === "s") {
        rawArgPositions.push(pos);
        normalized += " __raw__ ";
      } else if (m[2] === "I") {
        normalized += " __id__ ";
      } else {
        normalized += " '__lit__' ";
      }
      i += m[0].length;
      continue;
    }
    normalized += tpl[i++];
  }
  let hasSemicolon = false;
  normalized = maskQuotedIds(scanSql(normalized, (src, idx) => {
    if (src[idx] === ";") {
      hasSemicolon = true;
      return idx + 1;
    }
    return undefined;
  }));
  if (
    hasSemicolon ||
    (normalized.match(/__raw__/g)?.length ?? 0) !== rawArgPositions.length ||
    sqlHasClusterDdl(normalized) ||
    /__(?:raw|id)__\s*\(/.test(normalized)
  ) {
    return false;
  }
  const args = formatArgsRaw.trim().startsWith(",") ? splitTopLevel(formatArgsRaw.trim().slice(1), ",") : [];
  if (SAFE_FORMAT_PREFIX.test(normalized)) {
    if (!/^\s*(?:GRANT|REVOKE)\b/i.test(normalized) && hasUnsafeFormatRelationIdent(normalized)) {
      return false;
    }
    const rawRe = /__raw__/g;
    let rm: RegExpExecArray | null;
    let rawIdx = 0;
    while ((rm = rawRe.exec(normalized)) !== null) {
      const prefix = normalized.slice(0, rm.index);
      const pos = rawArgPositions[rawIdx++];
      const isCast = /::\s*$/.test(prefix);
      const isDdlRel = /(?:\bALTER\s+TABLE(?:\s+ONLY(?:\s*\(\s*|\s+))?|\b(?:CREATE|DROP)\s+(?:OR\s+REPLACE\s+)?POLICY\b[^;]*\bON)\s*$/i.test(prefix);
      const isQueryRel = /\b(?:FROM|TABLE)(?:\s+ONLY(?:\s*\(\s*|\s+))?\s*(?:[A-Za-z_][A-Za-z0-9_]*\s*\.\s*)?$/i.test(prefix) ||
        /\bFROM\b(?:(?!\b(?:WHERE|GROUP|HAVING|WINDOW|ORDER|LIMIT|OFFSET|FETCH|FOR)\b)[\s\S])*,\s*(?:ONLY(?:\s*\(\s*|\s+))?(?:[A-Za-z_][A-Za-z0-9_]*\s*\.\s*)?$/i.test(prefix);
      if (!isCast && !isDdlRel && !isQueryRel) return false;
      const slot = isCast ? "type" : isDdlRel ? "ddl_relation" : "query_relation";
      if (pos === undefined || !isProvenSafeRawArg(cleaned, executeIdx, args[pos - 1], slot)) {
        return false;
      }
    }
    return true;
  }
  if (DYNAMIC_KIND_GRANT_SHAPE.test(normalized)) {
    const [kindPos, objPos, rolePos] = rawArgPositions;
    if (kindPos === undefined || !isProvenDbLocalKind(cleaned, executeIdx, args[kindPos - 1])) return false;
    if (objPos !== undefined && !isProvenSafeRawArg(cleaned, executeIdx, args[objPos - 1], "ident")) return false;
    if (rolePos !== undefined && !isProvenSafeRawArg(cleaned, executeIdx, args[rolePos - 1], "ident")) return false;
    return true;
  }
  return false;
}

function skipBalancedParens(sql: string, openIdx: number): number {
  let depth = 0;
  let i = openIdx;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" || ch === '"') {
      i++;
      while (i < sql.length) {
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) i += 2;
          else { i++; break; }
        } else i++;
      }
      continue;
    }
    const dq = dollarQuoteAt(sql, i);
    if (dq) {
      i = dq.end < 0 ? sql.length : dq.end + dq.tag.length;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i + 1;
    }
    i++;
  }
  return -1;
}

function readSqlLiteral(sql: string, start: number): { value: string; next: number } | undefined {
  if (sql[start] === "'") {
    const readCont = (first: { value: string; next: number }): { value: string; next: number } => {
      let value = first.value;
      let next = first.next;
      while (true) {
        let ws = next;
        let sawNewline = false;
        while (ws < sql.length) {
          if (/\s/.test(sql[ws])) {
            if (sql[ws] === "\n" || sql[ws] === "\r") sawNewline = true;
            ws++;
          } else if (sql[ws] === "-" && sql[ws + 1] === "-") {
            const nl = sql.indexOf("\n", ws + 2);
            if (nl < 0) { ws = sql.length; break; }
            sawNewline = true;
            ws = nl + 1;
          } else if (sql[ws] === "/" && sql[ws + 1] === "*") {
            let depth = 1;
            ws += 2;
            while (ws < sql.length && depth > 0) {
              if (sql[ws] === "/" && sql[ws + 1] === "*") { depth++; ws += 2; }
              else if (sql[ws] === "*" && sql[ws + 1] === "/") { depth--; ws += 2; }
              else {
                if (sql[ws] === "\n" || sql[ws] === "\r") sawNewline = true;
                ws++;
              }
            }
          } else break;
        }
        if (!sawNewline || sql[ws] !== "'") break;
        const cont = readSingle(ws);
        if (!cont) break;
        value += cont.value;
        next = cont.next;
      }
      return { value, next };
    };
    const readSingle = (at: number): { value: string; next: number } | undefined => {
      let i = at + 1;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") i += 2;
          else return { value: sql.slice(at + 1, i).replaceAll("''", "'"), next: i + 1 };
        } else i++;
      }
      return undefined;
    };
    const first = readSingle(start);
    return first ? readCont(first) : undefined;
  }
  if ((sql[start] === "U" || sql[start] === "u") && sql[start + 1] === "&" && sql[start + 2] === "'") {
    const decoded = readUnicodeToken(sql, start, "'");
    return decoded.value !== undefined ? { value: decoded.value, next: decoded.next } : undefined;
  }
  if ((sql[start] === "E" || sql[start] === "e") && sql[start + 1] === "'") {
    let i = start + 2;
    while (i < sql.length) {
      if (sql[i] === "\\") i += 2;
      else if (sql[i] === "'") {
        if (sql[i + 1] === "'") i += 2;
        else {
          const firstVal = decodeEscapeSql(sql.slice(start + 2, i));
          const contOnly = readSqlLiteral(`''${sql.slice(i + 1)}`, 0);
          return contOnly ? { value: firstVal + contOnly.value, next: i + 1 + (contOnly.next - 2) } : { value: firstVal, next: i + 1 };
        }
      } else i++;
    }
    return undefined;
  }
  const dq = dollarQuoteAt(sql, start);
  if (dq && dq.end >= 0) {
    return { value: sql.slice(start + dq.tag.length, dq.end), next: dq.end + dq.tag.length };
  }
  return undefined;
}

function hasUnsafeExecute(cleaned: string, seen = new Set<string>()): boolean {
  let i = 0;
  while (i < cleaned.length) {
    const ch = cleaned[i];
    if (ch === "'" || ch === '"') {
      i++;
      while (i < cleaned.length) {
        if (cleaned[i] === ch) {
          if (cleaned[i + 1] === ch) i += 2;
          else { i++; break; }
        } else i++;
      }
      continue;
    }
    if ((ch === "E" || ch === "e") && cleaned[i + 1] === "'" && (i === 0 || !/[A-Za-z0-9_$]/.test(cleaned[i - 1]))) {
      i += 2;
      while (i < cleaned.length) {
        if (cleaned[i] === "\\") i += 2;
        else if (cleaned[i] === "'") {
          if (cleaned[i + 1] === "'") i += 2;
          else { i++; break; }
        } else i++;
      }
      continue;
    }
    if ((ch === "E" || ch === "e") && (i === 0 || !/[\p{L}\p{N}_$]/u.test(cleaned[i - 1]))) {
      const m = /^EXECUTE(?![\p{L}\p{N}_$])/iu.exec(cleaned.slice(i));
      if (m) {
        const before = cleaned.slice(0, i).replace(/\s+$/, "");
        if (/\b(?:GRANT|REVOKE)$/i.test(before)) { i += m[0].length; continue; }
        let pos = i + m[0].length;
        while (pos < cleaned.length && /\s/.test(cleaned[pos])) pos++;
        if (/^(?:ON|FUNCTION|PROCEDURE)\b/i.test(cleaned.slice(pos))) { i = pos; continue; }
        const lit = readSqlLiteral(cleaned, pos);
        if (lit) {
          const tail = cleaned.slice(lit.next).replace(/^\s+/, "");
          if (/^(?:;|INTO\b|USING\b)/i.test(tail) && !hasClusterDdl(lit.value, seen)) { i = lit.next; continue; }
          return true;
        }
        const fmt = /^format\s*\(/i.exec(cleaned.slice(pos));
        if (fmt) {
          const openIdx = pos + fmt[0].length - 1;
          const closeIdx = skipBalancedParens(cleaned, openIdx);
          if (closeIdx > 0) {
            let argPos = openIdx + 1;
            while (argPos < closeIdx && /\s/.test(cleaned[argPos])) argPos++;
            const tpl = readSqlLiteral(cleaned, argPos);
            if (tpl) {
              const afterTpl = cleaned.slice(tpl.next, closeIdx - 1).replace(/^\s+/, "");
              const tail = cleaned.slice(closeIdx).replace(/^\s+/, "");
              if ((afterTpl === "" || afterTpl.startsWith(",")) && /^(?:;|INTO\b|USING\b)/i.test(tail) && isSafeFormatTemplate(tpl.value, cleaned, i, afterTpl)) {
                i = closeIdx;
                continue;
              }
            }
          }
        }
        return true;
      }
    }
    i++;
  }
  return false;
}

function decodeUnicodeSql(raw: string, escape = "\\"): string | undefined {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== escape) {
      out += raw[i];
      continue;
    }
    if (i + 1 >= raw.length) return undefined;
    if (raw[i + 1] === escape) {
      out += escape;
      i++;
      continue;
    }
    if (raw[i + 1] === "+") {
      const hex = raw.slice(i + 2, i + 8);
      if (!/^[0-9a-fA-F]{6}$/.test(hex)) return undefined;
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return undefined;
      out += String.fromCodePoint(cp);
      i += 7;
      continue;
    }
    const hex = raw.slice(i + 1, i + 5);
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) return undefined;
    const cp = parseInt(hex, 16);
    if (cp >= 0xd800 && cp <= 0xdfff) return undefined;
    out += String.fromCodePoint(cp);
    i += 4;
  }
  return out;
}

function readUnicodeToken(sql: string, start: number, quote: "'" | '"'): { value?: string; next: number; malformed?: boolean } {
  const skipWs = (at: number) => {
    let ws = at;
    let sawNewline = false;
    while (ws < sql.length) {
      if (sql[ws] === "\n" || sql[ws] === "\r") { sawNewline = true; ws++; }
      else if (sql[ws] === " " || sql[ws] === "\t" || sql[ws] === "\f") ws++;
      else if (sql[ws] === "-" && sql[ws + 1] === "-") {
        const nl = sql.indexOf("\n", ws + 2);
        if (nl < 0) { ws = sql.length; break; }
        sawNewline = true;
        ws = nl + 1;
      } else if (sql[ws] === "/" && sql[ws + 1] === "*") {
        let depth = 1;
        ws += 2;
        while (ws < sql.length && depth > 0) {
          if (sql[ws] === "/" && sql[ws + 1] === "*") { depth++; ws += 2; }
          else if (sql[ws] === "*" && sql[ws + 1] === "/") { depth--; ws += 2; }
          else {
            if (sql[ws] === "\n" || sql[ws] === "\r") sawNewline = true;
            ws++;
          }
        }
      } else break;
    }
    return { next: ws, sawNewline };
  };
  const readQuoted = (at: number) => {
    let i = at + 1;
    while (i < sql.length) {
      if (sql[i] === quote) {
        if (sql[i + 1] === quote) i += 2;
        else return { body: sql.slice(at + 1, i).replaceAll(quote + quote, quote), next: i + 1 };
      } else i++;
    }
    return undefined;
  };
  const first = readQuoted(start + 2);
  if (!first) return { malformed: true, next: sql.length };
  let raw = first.body;
  let next = first.next;
  if (quote === "'") {
    while (true) {
      const ws = skipWs(next);
      if (!ws.sawNewline || sql[ws.next] !== "'") break;
      const cont = readQuoted(ws.next);
      if (!cont) return { malformed: true, next: sql.length };
      raw += cont.body;
      next = cont.next;
    }
  }
  let escape = "\\";
  const after = skipWs(next);
  if (/^UESCAPE\b/i.test(sql.slice(after.next))) {
    const afterKw = skipWs(after.next + 7);
    const escTok = sql[afterKw.next] === "'" ? readQuoted(afterKw.next) : undefined;
    if (!escTok || escTok.body.length !== 1 || /^[0-9a-fA-F+\s'"]$/.test(escTok.body)) {
      return { malformed: true, next: escTok ? escTok.next : afterKw.next };
    }
    escape = escTok.body;
    next = escTok.next;
  }
  const value = decodeUnicodeSql(raw, escape);
  return value === undefined ? { malformed: true, next } : { value, next };
}

function decodeEscapeSql(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "'" && raw[i + 1] === "'") {
      out += "'";
      i++;
      continue;
    }
    if (ch !== "\\" || i + 1 >= raw.length) {
      out += ch;
      continue;
    }
    const next = raw[++i];
    switch (next) {
      case "b": out += "\b"; break;
      case "f": out += "\f"; break;
      case "n": out += "\n"; break;
      case "r": out += "\r"; break;
      case "t": out += "\t"; break;
      case "\\": out += "\\"; break;
      case "'": out += "'"; break;
      case "x": {
        const m = /^[0-9A-Fa-f]{1,2}/.exec(raw.slice(i + 1));
        if (m) { out += String.fromCharCode(parseInt(m[0], 16)); i += m[0].length; }
        else out += next;
        break;
      }
      case "u": {
        const m = /^[0-9A-Fa-f]{4}/.exec(raw.slice(i + 1));
        if (m) {
          const cp = parseInt(m[0], 16);
          out += cp <= 0x10FFFF ? String.fromCharCode(cp) : next;
          i += 4;
        } else out += next;
        break;
      }
      case "U": {
        const m = /^[0-9A-Fa-f]{8}/.exec(raw.slice(i + 1));
        if (m) {
          const cp = parseInt(m[0], 16);
          out += cp <= 0x10FFFF ? String.fromCodePoint(cp) : next;
          i += 8;
        } else out += next;
        break;
      }
      default: {
        if (/[0-7]/.test(next)) {
          const m = /^[0-7]{1,3}/.exec(raw.slice(i));
          if (m) { out += String.fromCharCode(parseInt(m[0], 8)); i += m[0].length - 1; break; }
        }
        out += next;
      }
    }
  }
  return out;
}

function scanSql(
  sql: string,
  onTopLevel?: (src: string, index: number) => number | { next: number; text: string } | undefined,
  literals?: string[],
): string {
  const out: string[] = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "-" && sql[i + 1] === "-") {
      const nl = sql.indexOf("\n", i + 2);
      i = nl < 0 ? sql.length : nl + 1;
      out.push(nl < 0 ? " " : "\n");
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      let depth = 1;
      i += 2;
      while (i < sql.length && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") { depth++; i += 2; }
        else if (sql[i] === "*" && sql[i + 1] === "/") { depth--; i += 2; }
        else i++;
      }
      out.push(" ");
      continue;
    }
    if ((ch === "U" || ch === "u") && sql[i + 1] === "&" && (sql[i + 2] === "'" || sql[i + 2] === '"') && (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1]))) {
      const quote = sql[i + 2] as "'" | '"';
      const u = readUnicodeToken(sql, i, quote);
      if (onTopLevel || u.value === undefined) {
        out.push(sql.slice(i, u.next));
      } else if (quote === '"') {
        out.push(`"${u.value.replaceAll('"', '""')}"`);
      } else {
        if (literals && u.value.length > 0) literals.push(u.value);
        out.push(`'${u.value.replaceAll("'", "''")}'`);
      }
      i = u.next;
      continue;
    }
    if ((ch === "E" || ch === "e") && sql[i + 1] === "'" && (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1]))) {
      const lit = !onTopLevel ? readSqlLiteral(sql, i) : undefined;
      if (lit) {
        if (literals && lit.value.length > 0) literals.push(lit.value);
        out.push(`'${lit.value.replaceAll("'", "''")}'`);
        i = lit.next;
        continue;
      }
      const start = i;
      i += 2;
      while (i < sql.length) {
        if (sql[i] === "\\") i += 2;
        else if (sql[i] === "'") {
          if (sql[i + 1] === "'") i += 2;
          else { i++; break; }
        } else i++;
      }
      if (onTopLevel) {
        out.push(sql.slice(start, i));
      } else {
        const end = i > start + 2 && sql[i - 1] === "'" ? i - 1 : i;
        const inner = decodeEscapeSql(sql.slice(start + 2, end));
        if (literals && inner.length > 0) literals.push(inner);
        out.push(`'${inner.replaceAll("'", "''")}'`);
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      const lit = ch === "'" && !onTopLevel ? readSqlLiteral(sql, i) : undefined;
      if (lit) {
        if (literals && lit.value.length > 0) literals.push(lit.value);
        out.push(`'${lit.value.replaceAll("'", "''")}'`);
        i = lit.next;
        continue;
      }
      const start = i;
      i++;
      while (i < sql.length) {
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) i += 2;
          else { i++; break; }
        } else i++;
      }
      if (ch === "'" && !onTopLevel) {
        const end = i > start + 1 && sql[i - 1] === "'" ? i - 1 : i;
        const inner = sql.slice(start + 1, end).replaceAll("''", "'");
        if (literals && inner.length > 0) literals.push(inner);
        out.push(`'${inner.replaceAll("'", "''")}'`);
      } else {
        out.push(sql.slice(start, i));
      }
      continue;
    }
    const dq = dollarQuoteAt(sql, i);
    if (dq) {
      const stop = dq.end < 0 ? sql.length : dq.end + dq.tag.length;
      if (onTopLevel || dq.end < 0) {
        out.push(sql.slice(i, stop));
      } else {
        const inner = sql.slice(i + dq.tag.length, dq.end);
        out.push(`${dq.tag}${scanSql(inner, undefined, literals)}${dq.tag}`);
      }
      i = stop;
      continue;
    }
    if (onTopLevel) {
      const step = onTopLevel(sql, i);
      if (step !== undefined) {
        if (typeof step === "number") {
          out.push(sql.slice(i, step));
          i = step;
        } else {
          out.push(step.text);
          i = step.next;
        }
        continue;
      }
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}

function maskQuotedIds(sql: string, maskLiterals = false): string {
  const out: string[] = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" || ch === '"') {
      const start = i++;
      while (i < sql.length) {
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) i += 2;
          else { i++; break; }
        } else i++;
      }
      if (ch === "'") {
        out.push(maskLiterals ? " '__lit__' " : sql.slice(start, i));
      } else {
        const end = i > start + 1 && sql[i - 1] === '"' ? i - 1 : i;
        const unquoted = sql.slice(start + 1, end).replaceAll('""', '"');
        const id = /^(?:pg_|dblink(?:_|$)|lo_(?:import|export)$|has_(?:database|tablespace|server|foreign_data_wrapper)_privilege$|txid_(?:current(?:_if_assigned|_snapshot)?|snapshot_xip|status)$|(?:query|database|table|schema)_to_xml(?:schema|_and_xmlschema)?$|ts_stat$|(?:mxid_)?age$|mecha$|txn_trace$)/i.test(unquoted)
          ? unquoted
          : "__qid__";
        out.push(` ${id} `);
      }
      continue;
    }
    const dq = dollarQuoteAt(sql, i);
    if (dq) {
      if (dq.end < 0) {
        out.push(sql.slice(i));
        break;
      }
      out.push(`${dq.tag}${maskQuotedIds(sql.slice(i + dq.tag.length, dq.end), maskLiterals)}${dq.tag}`);
      i = dq.end + dq.tag.length;
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}

function topLevelSql(stmt: string): string {
  const out: string[] = [];
  let depth = 0;
  let i = 0;
  while (i < stmt.length) {
    const ch = stmt[i];
    if (ch === "'" || ch === '"') {
      const start = i++;
      while (i < stmt.length) {
        if (stmt[i] === ch) {
          if (stmt[i + 1] === ch) i += 2;
          else { i++; break; }
        } else i++;
      }
      if (depth === 0) {
        const afterLanguage = /\bLANGUAGE\s*$/i.test(out.join(""));
        out.push(afterLanguage ? stmt.slice(start, i) : " __lit__ ");
      }
      continue;
    }
    const dq = dollarQuoteAt(stmt, i);
    if (dq) {
      i = dq.end < 0 ? stmt.length : dq.end + dq.tag.length;
      if (depth === 0) out.push(" ");
      continue;
    }
    if (ch === "(") { depth++; i++; continue; }
    if (ch === ")") { if (depth > 0) depth--; i++; continue; }
    if (depth === 0) out.push(ch);
    i++;
  }
  return out.join("");
}

function hasNonSqlLanguage(cleaned: string): boolean {
  for (const stmt of splitSqlStatements(cleaned)) {
    if (!/^\s*(?:DO\b|CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|PROCEDURE)\b)/i.test(stmt)) continue;
    const top = topLevelSql(stmt);
    for (const m of top.matchAll(/\bLANGUAGE\s+('(?:''|[^'])*'|"(?:""|[^"])*"|[A-Za-z_][A-Za-z0-9_]*)/gi)) {
      const raw = m[1];
      const lang = raw.startsWith("'")
        ? raw.slice(1, -1).replaceAll("''", "'")
        : raw.startsWith('"')
        ? raw.slice(1, -1).replaceAll('""', '"')
        : raw;
      if (!/^(?:sql|plpgsql)$/i.test(lang)) return true;
    }
  }
  return false;
}

function hasClusterDdl(sql: string, seen: Set<string>): boolean {
  if (seen.has(sql)) return false;
  seen.add(sql);
  const literals: string[] = [];
  const cleaned = scanSql(sql, undefined, literals);
  return /(?:^|[^A-Za-z0-9_$])[Uu]&["']/.test(cleaned) ||
    hasNonSqlLanguage(cleaned) ||
    CLUSTER_DDL_CORE.test(maskQuotedIds(cleaned, true)) ||
    hasUnsafeExecute(cleaned, seen) ||
    literals.some((lit) => hasClusterDdl(lit, seen));
}

/** Whether raw SQL touches PostgreSQL cluster-wide catalogs (ignoring SQL comments). */
export function sqlHasClusterDdl(sql: string): boolean {
  return hasClusterDdl(sql, new Set());
}

const jsonStrings = (value: unknown): string[] =>
  typeof value === "string" ? [value]
    : Array.isArray(value) ? value.flatMap(jsonStrings)
    : value && typeof value === "object" ? Object.values(value).flatMap(jsonStrings)
    : [];

/** Whether a pgroll JSON migration's decoded SQL strings touch cluster-wide catalogs. */
export function jsonHasClusterDdl(text: string): boolean {
  return jsonStrings(JSON.parse(text)).some(sqlHasClusterDdl);
}

const MONOREPO_MECHA_MIGRATORS = [
  here("../../libraries/mecha/services/migrate/migrate.nu"),
  here("../../libraries/mecha/services/migrate/migrate.sh"),
];

/** Whether `PRONTO_MIGRATE_SH` / `migrator` executes a verified mecha migration script. */
export function isMechaMigrator(
  migrator?: Migrator,
  migrateSh?: string,
  expectedDir?: string,
  trustedScripts: string[] = MONOREPO_MECHA_MIGRATORS,
): boolean {
  if (migrator?.entrypoint !== undefined) return false;
  if (migrator?.command !== undefined && expectedDir !== undefined && (migrator.command.length !== 2 || migrator.command[0] !== expectedDir)) {
    return false;
  }
  if (migrateSh === undefined) return true;
  if (!/(?:^|[\\/])migrate\.(?:nu|sh)$/.test(migrateSh) || trustedScripts.length === 0) return false;
  let actualPath: string;
  let actualDir: string;
  let actualText: string;
  try {
    actualPath = Deno.realPathSync(migrateSh);
    actualDir = Deno.realPathSync(dirname(resolve(migrateSh)));
    actualText = Deno.readTextFileSync(actualPath);
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return false;
    throw err;
  }
  return trustedScripts.some((candidate) => {
    try {
      const candidatePath = Deno.realPathSync(candidate);
      const candidateDir = Deno.realPathSync(dirname(resolve(candidate)));
      return actualPath === candidatePath && actualDir === candidateDir && Deno.readTextFileSync(candidatePath) === actualText;
    } catch (err) {
      if (err instanceof Deno.errors.NotFound) return false;
      throw err;
    }
  });
}

/** Whether SQL or psql commands can alter cluster-wide catalogs or escape the active database. */
export function touchesShared(text: string): boolean {
  const p = scanPsql(text);
  const hasInlineCopy = /\bCOPY\b[^;]*\bFROM\s+STDIN\b/i.test(maskQuotedIds(scanSql(p.sqlOnly)));
  return sqlHasClusterDdl(p.sqlOnly) || p.switchesDb || p.hasVar || p.vars.length > 0 || hasInlineCopy;
}

/** Like `touchesShared`, ignoring mecha's per-DB request/txn trace hooks in `003_rls.sql` and existence checks on `pg_roles`. */
export function initdbTouchesShared(name: string, text: string): boolean {
  let candidate = text.replace(
    /\bIF\s+(?:NOT\s+)?EXISTS\s*\(\s*SELECT\s+(?:(?:1|\*)\s+)?FROM\s+(?:pg_catalog\.)?pg_roles\s+WHERE\s+rolname\s*=\s*(?:'[^']*'|[A-Za-z_][A-Za-z0-9_]*)\s*\)/gi,
    "IF TRUE",
  );
  if (basename(name) === "003_rls.sql") {
    candidate = candidate
      .replace(/CREATE\s+OR\s+REPLACE\s+FUNCTION\s+public\.app_pre_request\s*\([\s\S]*?\$\$[\s\S]*?\$\$\s*;/gi, (fn) =>
        fn.replace(/\bpg_current_xact_id\s*\(\s*\)/gi, "NULL"))
      .replace(/CREATE\s+OR\s+REPLACE\s+FUNCTION\s+mecha\.mark_txn\s*\([\s\S]*?\$\$[\s\S]*?\$\$\s*;/gi, (fn) =>
        fn.replace(/\bpg_current_xact_id\s*\(\s*\)/gi, "NULL").replace(/\bmecha\.txn_trace\b/gi, "__mecha_trace__"))
      .replace(/CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+mecha\.txn_trace\b/gi, "CREATE TABLE IF NOT EXISTS __mecha_trace__")
      .replace(/'mecha\.txn_trace'/g, "'__mecha_trace__'");
  }
  return touchesShared(candidate);
}

function splitSqlStatements(sql: string): string[] {
  const out: string[] = [];
  let start = 0;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" || ch === '"') {
      i++;
      while (i < sql.length) {
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) i += 2;
          else { i++; break; }
        } else i++;
      }
      continue;
    }
    const dq = dollarQuoteAt(sql, i);
    if (dq) {
      i = dq.end < 0 ? sql.length : dq.end + dq.tag.length;
      continue;
    }
    if (ch === ";") {
      const stmt = sql.slice(start, i).trim();
      if (stmt) out.push(stmt);
      start = i + 1;
    }
    i++;
  }
  const tail = sql.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

const IDENT = "[A-Za-z_][A-Za-z0-9_]*";
const IDENT_LIST = `${IDENT}(?:\\s*,\\s*${IDENT})*`;
const ROLE_OPTS = "(?:\\s+(?:SUPERUSER|NOSUPERUSER|CREATEDB|NOCREATEDB|CREATEROLE|NOCREATEROLE|INHERIT|NOINHERIT|LOGIN|NOLOGIN|REPLICATION|NOREPLICATION|BYPASSRLS|NOBYPASSRLS))*";
const TABLE_PRIV = "(?:SELECT|INSERT|UPDATE|DELETE|TRUNCATE|REFERENCES|TRIGGER|USAGE|CREATE|CONNECT|TEMPORARY|TEMP|EXECUTE|ALL(?:\\s+PRIVILEGES)?)";
const PRIV_LIST = `${TABLE_PRIV}(?:\\s*,\\s*${TABLE_PRIV})*`;
const STATIC_CLUSTER_STMTS = [
  new RegExp(`^DO(?:\\s+LANGUAGE\\s+(?:plpgsql|'plpgsql'))?\\s+(\\$[A-Za-z_]*\\$)\\s*BEGIN(?:\\s*IF\\s+NOT\\s+EXISTS\\s*\\(\\s*SELECT\\s+(?:(?:1|\\*)\\s+)?FROM\\s+(?:pg_catalog\\.)?pg_roles\\s+WHERE\\s+rolname\\s*=\\s*'[^']*'\\s*\\)\\s*THEN\\s+CREATE\\s+ROLE\\s+${IDENT}${ROLE_OPTS}\\s*;\\s*END\\s+IF\\s*;)+\\s*END\\s*\\1$`, "i"),
  new RegExp(`^(?:CREATE|ALTER)\\s+ROLE\\s+${IDENT}${ROLE_OPTS}$`, "i"),
  new RegExp(`^ALTER\\s+ROLE\\s+${IDENT}\\s+SET\\s+${IDENT}(?:\\.${IDENT})?\\s*(?:=|TO)\\s*(?:'(?:''|[^'])*'|\\d+(?:\\.\\d+)?|DEFAULT|ON|OFF|TRUE|FALSE)$`, "i"),
  new RegExp(`^GRANT\\s+${IDENT_LIST}\\s+TO\\s+${IDENT_LIST}(?:\\s+WITH\\s+(?:ADMIN|INHERIT|SET)\\s+OPTION)?$`, "i"),
  new RegExp(`^(?:GRANT|REVOKE)\\s+${PRIV_LIST}\\s+ON\\s+(?:SCHEMA\\s+${IDENT}|ALL\\s+(?:TABLES|SEQUENCES|FUNCTIONS|PROCEDURES|ROUTINES)\\s+IN\\s+SCHEMA\\s+${IDENT})\\s+(?:TO|FROM)\\s+${IDENT_LIST}$`, "i"),
  new RegExp(`^ALTER\\s+DEFAULT\\s+PRIVILEGES(?:\\s+FOR\\s+ROLE\\s+${IDENT})?\\s+IN\\s+SCHEMA\\s+${IDENT}\\s+(?:GRANT|REVOKE)\\s+${PRIV_LIST}\\s+ON\\s+(?:TABLES|SEQUENCES|FUNCTIONS|PROCEDURES|ROUTINES)\\s+(?:TO|FROM)\\s+${IDENT_LIST}$`, "i"),
];

/** Whether an initdb step is anything beyond proven-safe static role/grant DDL. */
export function isDynamicClusterInitdb(sql: string): boolean {
  const psqlScan = scanPsql(sql);
  if (psqlScan.switchesDb || psqlScan.hasVar || psqlScan.vars.length > 0) return true;
  return splitSqlStatements(scanSql(psqlScan.sqlOnly)).some((stmt) => !STATIC_CLUSTER_STMTS.some((re) => re.test(stmt)));
}

const BUILTIN_PSQL_RESET = new Set(["ON_ERROR_STOP", "AUTOCOMMIT", "ON_ERROR_ROLLBACK", "QUIET"]);
const CONNECTION_PSQL_RESET = new Set(["DBNAME", "USER", "HOST", "PORT"]);
const PREDEFINED_PSQL_VARS = new Set([
  "COMP_KEYWORD_CASE", "ECHO", "ECHO_HIDDEN", "ENCODING", "ERROR", "FETCH_COUNT",
  "HIDE_TABLEAM", "HIDE_TOAST_COMPRESSION", "HISTCONTROL", "HISTFILE", "HISTSIZE",
  "IGNOREEOF", "LASTOID", "LAST_ERROR_MESSAGE", "LAST_ERROR_SQLSTATE",
  "PROMPT1", "PROMPT2", "PROMPT3", "ROW_COUNT", "SERVER_VERSION_NAME", "SERVER_VERSION_NUM",
  "SHELL_ERROR", "SHELL_EXIT_CODE", "SHOW_ALL_RESULTS", "SHOW_CONTEXT",
  "SINGLELINE", "SINGLESTEP", "SQLSTATE", "VERBOSITY", "VERSION", "VERSION_NAME", "VERSION_NUM",
]);

const PSQL_VAR_REF = /:(?:\{\?([A-Za-z_][A-Za-z0-9_]*)\}|'([A-Za-z_][A-Za-z0-9_]*)'|"([A-Za-z_][A-Za-z0-9_]*)"|([A-Za-z_][A-Za-z0-9_]*))/g;
const isIsolatedVar = (name: string) => PREDEFINED_PSQL_VARS.has(name) || BUILTIN_PSQL_RESET.has(name);
const hasPredefinedVarRef = (text: string) => {
  for (const m of text.matchAll(PSQL_VAR_REF)) {
    if (isIsolatedVar(m[1] ?? m[2] ?? m[3] ?? m[4])) return true;
  }
  return false;
};

/**
 * Inspects top-level `psql` meta-commands and variable references outside SQL
 * comments and quoted literals, collecting unquoted local variables to `\unset`
 * between steps and isolating scripts that touch predefined variables or other client state.
 */
export function scanBootstrapPsql(sql: string): { vars: string[]; hasVar: boolean; isolated: boolean; switchesDb: boolean } {
  const { vars, hasVar, isolated, switchesDb } = scanPsql(sql);
  return { vars, hasVar, isolated, switchesDb };
}

function scanPsql(sql: string): { vars: string[]; hasVar: boolean; isolated: boolean; switchesDb: boolean; sqlOnly: string } {
  const vars: string[] = [];
  const seen = new Set<string>();
  let hasVar = false;
  let isolated = false;
  let switchesDb = false;
  const sqlOnly = scanSql(sql, (src, idx) => {
    if (src[idx] === ":") {
      if (src[idx + 1] === ":") return idx + 2;
      const ref = new RegExp(`^${PSQL_VAR_REF.source}`).exec(src.slice(idx));
      if (!ref) return undefined;
      hasVar = true;
      if (isIsolatedVar(ref[1] ?? ref[2] ?? ref[3] ?? ref[4])) isolated = true;
      return idx + ref[0].length;
    }
    if (src[idx] !== "\\") return undefined;
    const cmd = /^\\(!|\.|[A-Za-z_]+)/.exec(src.slice(idx));
    if (!cmd) {
      isolated = true;
      switchesDb = true;
      return { next: idx + 1, text: " " };
    }
    const name = cmd[1];
    const nl = src.indexOf("\n", idx + cmd[0].length);
    const lineEnd = nl < 0 ? src.length : nl;
    const rest = src.slice(idx + cmd[0].length, lineEnd);
    if (PSQL_VAR_REF.test(rest)) hasVar = true;
    PSQL_VAR_REF.lastIndex = 0;
    if (/[\\`]/.test(rest)) {
      isolated = true;
      switchesDb = true;
    } else if (hasPredefinedVarRef(rest)) {
      isolated = true;
    }
    if (name === "set" || name === "getenv" || name === "unset") {
      const arg = /^[ \t]+([A-Za-z_][A-Za-z0-9_]*)(?=[ \t\r\n]|$)/.exec(rest);
      if (!arg || (name === "unset" && /['"`]/.test(rest))) {
        isolated = true;
      } else {
        const varName = arg[1];
        if (PREDEFINED_PSQL_VARS.has(varName)) {
          isolated = true;
        } else if (!BUILTIN_PSQL_RESET.has(varName) && !CONNECTION_PSQL_RESET.has(varName)) {
          isolated = true;
          if (name !== "unset" && !seen.has(varName)) {
            seen.add(varName);
            vars.push(varName);
          }
        }
      }
      return { next: lineEnd, text: " " };
    }
    if (name === "c" || name === "connect") {
      isolated = true;
      switchesDb = true;
      return { next: lineEnd, text: " " };
    }
    if (name === "echo" || name === "qecho") {
      return { next: lineEnd, text: " " };
    }
    isolated = true;
    if (
      ["i", "include", "ir", "include_relative", "gexec", "!", "copy", "lo_import", "lo_export", "w", "o", "s", "cd", "l", "list", "du", "dg", "db", "drds", "des", "ddp"].includes(name) ||
      ((name === "g" || name === "gx") && rest.trim() !== "")
    ) {
      switchesDb = true;
    }
    return { next: lineEnd, text: " " };
  });
  if (/\bCOPY\b[^;]*\bFROM\s+STDIN\b/i.test(maskQuotedIds(sqlOnly))) isolated = true;
  return { vars, hasVar, isolated, switchesDb, sqlOnly };
}

const REPLAY_CONCURRENCY = 4;

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<PromiseSettledResult<R>[]> {
  const results = new Array<PromiseSettledResult<R>>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      try {
        results[idx] = { status: "fulfilled", value: await fn(items[idx], idx) };
      } catch (reason) {
        results[idx] = { status: "rejected", reason };
      }
    }
  }));
  return results;
}

/**
 * Single-session psql script applying `scripts` except `omitted` basenames.
 * Each step echoes its index in `scripts` before `\i` so a failure names the
 * exact script without spawning one `psql` per file; between steps, psql
 * reconnects and restores client flags so server and client state never leak.
 */
export function bootstrapScript(
  scripts: string[],
  omitted: string[] = [],
  session?: { db: string; user: string; host?: string; port?: string; unsets?: string[]; marker?: string },
): string {
  for (const name of omitted) {
    if (!scripts.some((s) => basename(s) === name)) throw new Error(`retained fixture omits unknown initdb step ${name}`);
  }
  const omit = new Set(omitted);
  const marker = session?.marker ?? STEP_MARKER;
  const steps = scripts.flatMap((script, index) =>
    omit.has(basename(script)) ? [] : [[`\\echo ${marker}${index}`, `\\i ${psqlPath(script)}`]]
  );
  if (steps.length === 0) return "";
  const reconnect = session
    ? `\\c ${psqlPath(session.db)} ${psqlPath(session.user)}${session.host ? ` ${psqlPath(session.host)}` : ""}${session.port ? ` ${psqlPath(session.port)}` : ""}`
    : "\\c -";
  const unsets = (session?.unsets ?? []).map((v) => `\\unset ${v}`);
  const reset = [
    "\\set QUIET 1",
    ...unsets,
    reconnect,
    "\\set ON_ERROR_STOP 1",
    "\\set AUTOCOMMIT on",
    "\\set ON_ERROR_ROLLBACK off",
    "\\echo",
  ].join("\n");
  return `${steps.map((step) => step.join("\n")).join(`\n${reset}\n`)}\n`;
}

/** Last step marker `psql` printed before stopping on error, resolved in `scripts`. */
export function failedBootstrapStep(stdout: string, scripts: string[], marker = STEP_MARKER): string | undefined {
  const escaped = marker.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const last = [...stdout.matchAll(new RegExp(`^${escaped}(\\d+)\\r?$`, "gm"))].at(-1);
  if (!last) return undefined;
  const idx = Number(last[1]);
  return idx >= 0 && idx < scripts.length ? scripts[idx] : undefined;
}

/**
 * Where a finding belongs: the app's own copy when it has one, so a person is
 * sent to the file they can edit, and the image's path otherwise — a step that
 * came from mecha is not the app's to fix.
 */
export async function locate(appDir: string, scriptPath: string, migrations?: string[]): Promise<string> {
  const name = basename(scriptPath);
  const owned = migrations?.find((m) => basename(m) === name) ?? `.pronto/database/migrations/${name}`;
  // Absence is the answer this asks for. A dangling link is still the app's
  // file, and a directory that cannot be read is raised: either, reported as
  // the image's, would send a person to a file that is not the one at fault.
  return (await exists(`${appDir}/${owned}`)) ? owned : `the database image's ${name}`;
}

const PG_CONN_ENV = new Set([
  "DATABASE_URL", "PGHOST", "PGHOSTADDR", "PGPORT", "PGDATABASE", "PGUSER", "PGPASSWORD",
  "PGPASSFILE", "PGCHANNELBINDING", "PGSERVICE", "PGSERVICEFILE", "PGREALM", "PGOPTIONS",
  "PGAPPNAME", "PGSSLMODE", "PGREQUIRESSL", "PGSSLCOMPRESSION", "PGSSLCERT", "PGSSLKEY",
  "PGSSLROOTCERT", "PGSSLCRL", "PGSSLCRLDIR", "PGSSLSNI", "PGREQUIREPEER", "PGREQUIREAUTH",
  "PGSSLMINPROTOCOLVERSION", "PGSSLMAXPROTOCOLVERSION", "PGGSSENCMODE", "PGKRBSRVNAME",
  "PGGSSLIB", "PGGSSDELEGATION", "PGCONNECT_TIMEOUT", "PGCLIENTENCODING",
  "PGTARGETSESSIONATTRS", "PGLOADBALANCEHOSTS", "PGDATA", "PGLOCALEDIR", "PGSYSCONFDIR",
  "PGTTY", "PGTZ", "PGDATESTYLE", "PGGEQO",
]);

/** Strips libpq/pg_ctl connection overrides without dropping application vars such as PGRST_JWT_SECRET. */
export function stripPgEnv(base: Record<string, string>, caseInsensitive = Deno.build.os === "windows"): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (!PG_CONN_ENV.has(caseInsensitive ? k.toUpperCase() : k)) out[k] = v;
  }
  return out;
}

async function withIsolatedCluster<T>(
  workDir: string,
  initdbDir: string,
  env: Record<string, string>,
  fn: (isolatedEnv: Record<string, string>) => Promise<T>,
): Promise<T> {
  const user = env.POSTGRES_USER ?? "postgres";
  const db = env.POSTGRES_DB ?? "postgres";
  const initArgs = env.POSTGRES_INITDB_ARGS ?? "--no-sync --encoding=UTF8 --auth=trust --locale-provider=icu --icu-locale=und --locale=C";
  const pgdata = `${workDir}/pg-replay-${Deno.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const extraArgs = env.PRONTO_REPLAY_PG_ARGS ? JSON.parse(env.PRONTO_REPLAY_PG_ARGS) as string[] : [];
  const pgArgs = extraArgs[0] === "postgres" ? extraArgs.slice(1) : extraArgs;
  const baseConfLines = [
    "",
    "timezone = 'UTC'",
    "log_timezone = 'UTC'",
    "jit = off",
    "fsync = off",
    "synchronous_commit = off",
    "full_page_writes = off",
    "listen_addresses = '127.0.0.1'",
    ...(Deno.build.os === "windows" ? [] : ["unix_socket_directories = ''"]),
  ];
  const runtimeConfLines: string[] = [];
  const remainingOpts: string[] = [];
  for (let i = 0; i < pgArgs.length; i++) {
    if (pgArgs[i] === "-c" && i + 1 < pgArgs.length) {
      const eq = pgArgs[++i].indexOf("=");
      if (eq > 0) {
        const k = pgArgs[i].slice(0, eq).trim();
        const v = pgArgs[i].slice(eq + 1).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_.]*$/.test(k)) throw new Error(`invalid postgres setting ${k}`);
        runtimeConfLines.push(`${k} = '${v.replaceAll("'", "''")}'`);
        continue;
      }
      remainingOpts.push("-c", pgArgs[i]);
      continue;
    }
    remainingOpts.push(pgArgs[i]);
  }
  const cleanBase = stripPgEnv(env);
  const ctlEnv: Record<string, string> = { ...cleanBase, PGCLIENTENCODING: "UTF8" };
  const isolatedEnv: Record<string, string> = {
    ...cleanBase,
    PGHOST: "127.0.0.1",
    PGCLIENTENCODING: "UTF8",
    PGPASSWORD: env.POSTGRES_PASSWORD ?? "",
  };

  let initialized = false;
  let started = false;
  let port = 0;
  let result!: T;
  let mainErr: unknown;
  let hasMainErr = false;
  let stopErr: string | undefined;
  let removeErr: string | undefined;
  const startPg = async (logPath: string, extraOpts: string[]) => {
    for (let attempt = 0; attempt < 5; attempt++) {
      const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
      const candidate = (listener.addr as Deno.NetAddr).port;
      listener.close();
      const opts = [`-p ${candidate}`, ...extraOpts].join(" ");
      const startOut = await run("pg_ctl", ["start", "-D", pgdata, "-l", logPath, "-o", opts, "-w"], { env: ctlEnv, clearEnv: true });
      if (startOut.ok) {
        started = true;
        return candidate;
      }
      let log = "";
      try {
        log = await Deno.readTextFile(logPath);
      } catch (err) {
        if (!(err instanceof Deno.errors.NotFound)) {
          log = `[unreadable ${basename(logPath)}: ${err instanceof Error ? err.message : String(err)}]`;
        }
      }
      const status = await run("pg_ctl", ["status", "-D", pgdata], { env: ctlEnv, clearEnv: true });
      if (attempt < 4 && !status.ok && /could not bind|Address already in use|is already in use/i.test(`${startOut.stderr}\n${log}`)) {
        continue;
      }
      throw new Error(`isolated replay start failed: ${startOut.stderr || startOut.stdout}${log ? `\n${log}` : ""}`);
    }
    throw new Error("isolated replay start failed after port retries");
  };
  try {
    const initOut = await run("pg_ctl", ["initdb", "-D", pgdata, "-s", "-o", `-U ${user} ${initArgs}`], { env: ctlEnv, clearEnv: true });
    if (!initOut.ok) throw new Error(`isolated replay initdb failed: ${initOut.stderr || initOut.stdout}`);
    initialized = true;
    await Deno.writeTextFile(`${pgdata}/postgresql.conf`, `${baseConfLines.join("\n")}\n`, { append: true });
    port = await startPg(`${pgdata}/init.log`, ["-c wal_level=logical"]);
    isolatedEnv.PGPORT = String(port);
    const quotedDb = `"${db.replaceAll('"', '""')}"`;
    if (db !== "postgres") {
      const mkdb = await run("psql", ["-X", "-h", "127.0.0.1", "-p", String(port), "-U", user, "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-q", "-c", `CREATE DATABASE ${quotedDb}`], { env: isolatedEnv, clearEnv: true });
      if (!mkdb.ok) throw new Error(`isolated replay create database failed: ${mkdb.stderr || mkdb.stdout}`);
    }
    const cfg = await run("psql", ["-X", "-h", "127.0.0.1", "-p", String(port), "-U", user, "-d", db, "-v", "ON_ERROR_STOP=1", "-q", "-c", `ALTER DATABASE ${quotedDb} SET pgroll.no_inferred_migrations = 'TRUE'`], { env: isolatedEnv, clearEnv: true });
    if (!cfg.ok) throw new Error(`isolated replay configure database failed: ${cfg.stderr || cfg.stdout}`);
    const resolvedInitdb = resolve(initdbDir);
    if (await exists(resolvedInitdb)) {
      const initFiles: string[] = [];
      for await (const entry of Deno.readDir(resolvedInitdb)) {
        if (await isRegularFile(resolvedInitdb, entry)) initFiles.push(`${resolvedInitdb}/${entry.name}`);
      }
      initFiles.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const file of initFiles) {
        if (file.endsWith(".sql")) {
          const applied = await run("psql", ["-X", "-h", "127.0.0.1", "-p", String(port), "-U", user, "-d", db, "-v", "ON_ERROR_STOP=1", "-q", "-f", file], { env: isolatedEnv, clearEnv: true });
          if (!applied.ok) throw new Error(`isolated replay initdb ${basename(file)} failed: ${applied.stderr || applied.stdout}`);
        } else if (file.endsWith("role_passwords.sh")) {
          const elec = env.ELECTRIC_PASSWORD ?? "";
          const auth = env.AUTHENTICATOR_PASSWORD ?? "";
          if (!elec || !auth) throw new Error("isolated replay initdb requires ELECTRIC_PASSWORD and AUTHENTICATOR_PASSWORD");
          const applied = await run(
            "psql",
            ["-X", "-h", "127.0.0.1", "-p", String(port), "-U", user, "-d", db, "-v", "ON_ERROR_STOP=1", "-q", `--set=electric=${elec}`, `--set=authenticator=${auth}`],
            { stdin: "ALTER ROLE electric PASSWORD :'electric';\nALTER ROLE authenticator PASSWORD :'authenticator';\n", env: isolatedEnv, clearEnv: true },
          );
          if (!applied.ok) throw new Error(`isolated replay role_passwords failed: ${applied.stderr || applied.stdout}`);
        }
      }
    }
    const stopInit = await run("pg_ctl", ["stop", "-D", pgdata, "-m", "fast", "-w"], { env: ctlEnv, clearEnv: true });
    if (!stopInit.ok) throw new Error(`stop isolated replay init server failed: ${stopInit.stderr || stopInit.stdout}`);
    started = false;
    if (runtimeConfLines.length > 0) {
      await Deno.writeTextFile(`${pgdata}/postgresql.conf`, `${runtimeConfLines.join("\n")}\n`, { append: true });
    }
    port = await startPg(`${pgdata}/server.log`, remainingOpts);
    isolatedEnv.PGPORT = String(port);
    result = await fn(isolatedEnv);
  } catch (err) {
    hasMainErr = true;
    mainErr = err;
  } finally {
    let running = false;
    if (initialized) {
      try {
        const statusBefore = await run("pg_ctl", ["status", "-D", pgdata], { env: ctlEnv, clearEnv: true });
        const hasPid = await exists(`${pgdata}/postmaster.pid`);
        if (started || statusBefore.ok || hasPid) {
          const stopOut = await run("pg_ctl", ["stop", "-D", pgdata, "-m", "immediate", "-w"], { env: ctlEnv, clearEnv: true });
          const statusAfter = await run("pg_ctl", ["status", "-D", pgdata], { env: ctlEnv, clearEnv: true });
          const pidAfter = await exists(`${pgdata}/postmaster.pid`);
          if (statusAfter.ok || pidAfter) {
            running = true;
            stopErr = `isolated replay postgres still running after stop: ${stopOut.stderr || stopOut.stdout || statusAfter.stdout}`;
          } else if (!stopOut.ok && (started || statusBefore.ok)) {
            running = true;
            stopErr = `stop isolated replay postgres: ${stopOut.stderr || stopOut.stdout}`;
          }
        }
      } catch (err) {
        running = true;
        stopErr = err instanceof Error ? err.message : String(err);
      }
    }
    if (!running) {
      try {
        await Deno.remove(pgdata, { recursive: true });
      } catch (err) {
        if (!(err instanceof Deno.errors.NotFound)) removeErr = err instanceof Error ? err.message : String(err);
      }
    }
  }
  const cleanupErrs = [
    ...(stopErr ? [stopErr] : []),
    ...(removeErr ? [`remove ${pgdata}: ${removeErr}`] : []),
  ];
  if (hasMainErr) {
    if (cleanupErrs.length > 0) {
      const orig = mainErr instanceof Error ? mainErr.message : String(mainErr);
      throw new Error(`${orig}; cleanup failed: ${cleanupErrs.join("; ")}`);
    }
    throw mainErr;
  }
  if (cleanupErrs.length > 0) throw new Error(cleanupErrs.join("; "));
  return result;
}

export async function main(appDir: string): Promise<number> {
  const facts = JSON.parse(await Deno.readTextFile(`${appDir}/.pronto/cluster.json`)) as { server: boolean; schema?: Published; migrations?: string[]; actors?: string; rowMachines?: Record<string, unknown> };
  if (!facts.server || facts.schema === undefined) {
    throw new Error("this app's every entity is a browser tier: it has no schema to replay");
  }
  const fixtures = await loadFixtures(appDir);
  const env = Deno.env.toObject();
  const isolatedDir = env.PRONTO_REPLAY_ISOLATED_DIR;
  const runReplay = (replayEnv: Record<string, string>, isolated: boolean) =>
    replayDatabase({ appDir, published: facts.schema!, env: replayEnv, fixtures, migrations: facts.migrations, actors: facts.actors, rowMachines: facts.rowMachines, clearEnv: isolated });
  const found = isolatedDir ? await withIsolatedCluster(isolatedDir, env.PRONTO_REPLAY_INITDB ?? facts.schema.initdb, env, (isoEnv) => runReplay(isoEnv, true)) : await runReplay(env, false);
  console.log(JSON.stringify(found, null, 2));
  return found.some((f) => f.severity === "error") ? 1 : 0;
}

/** Each SQL text a row machine's author wrote: a guard, a `raw` expression,
 * a `rawWhere` or a lock's `when`, named by the machine and its path. */
export function authoredSql(machines: Record<string, unknown>): { where: string; sql: string }[] {
  const out: { where: string; sql: string }[] = [];
  const walk = (node: unknown, path: string) => {
    if (Array.isArray(node)) return node.forEach((n, i) => walk(n, `${path}[${i}]`));
    if (node === null || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      const at = `${path}.${key}`;
      const texts = typeof value === "string" ? [value] : Array.isArray(value) && value.every((v) => typeof v === "string") ? value : [];
      if (["guard", "raw", "rawWhere", "when"].includes(key) && texts.length > 0) {
        texts.forEach((sql, i) => out.push({ where: texts.length > 1 ? `${at}[${i}]` : at, sql }));
      } else walk(value, at);
    }
  };
  for (const [name, machine] of Object.entries(machines)) walk(machine, `machine ${name}`);
  return out;
}

export type Migrator = { entrypoint?: string[]; command?: string[]; env?: Record<string, string> };
/** Replays the app's schema from a fresh database: its bootstrap, its
 * migrations run and run again, and its retained-data fixtures. `actors` is
 * the machines' migration (services/database/migrations/<actors>), whose SQL
 * reads time and randomness only as recorded input (sql-recorded.ts), judged
 * against the catalog of the database it just bootstrapped. `rowMachines` are
 * the program's row machines, whose guards and expressions are held to the
 * same rule, their time read through machine_clock(). */
export async function replayDatabase({ appDir, published, env, migrator, fixtures: upgrades = [], migrations, actors, rowMachines, clearEnv = false }: {
  appDir: string; published: Published; env: Record<string, string>; migrator?: Migrator; fixtures?: UpgradeFixture[]; migrations?: string[]; actors?: string;
  rowMachines?: Record<string, unknown>; clearEnv?: boolean;
}): Promise<Finding[]> {
  const settings = ["POSTGRES_USER", "POSTGRES_PASSWORD", "POSTGRES_DB", "POSTGRES_INITDB_ARGS"];
  const missing = settings.filter((k) => env[k] === undefined);
  if (missing.length > 0) {
    throw new Error(`${published.target} declares no ${missing.join(", ")}: the replay reads the database's settings from its entrypoint environment`);
  }

  const user = env.POSTGRES_USER;
  const pgEnv: Record<string, string> = clearEnv
    ? { ...env, PGPASSWORD: env.POSTGRES_PASSWORD }
    : { ...Deno.env.toObject(), ...env, PGPASSWORD: env.POSTGRES_PASSWORD };
  const psql = (db: string, sql: string, extra: string[] = []) =>
    run("psql", [...(clearEnv && !extra.includes("-X") ? ["-X"] : []), "-h", "127.0.0.1", "-U", user, "-d", db, "-v", "ON_ERROR_STOP=1", "-q", ...extra], { stdin: sql, env: pgEnv, clearEnv });
  const created: string[] = [];
  let finished = false;
  const finish = (findings: Finding[]) => {
    finished = true;
    return findings;
  };
  let dropResults: PromiseSettledResult<{ db: string; dropped: { ok: boolean; stderr: string } }>[] = [];
  let replayResult: Finding[] = [];
  let replayErr: unknown;
  let hasReplayErr = false;

  const execute = async (): Promise<Finding[]> => {
    // Waited for over TCP, and that is the whole point: while initdb applies
    // the scripts baked into the image it runs a temporary server bound to a
    // unix socket alone, which answers pg_isready and then goes away to be
    // restarted. Asking on 127.0.0.1 skips that one and waits for the server
    // that stays.
    const ready = () => run("pg_isready", ["-h", "127.0.0.1", "-U", user], { env: pgEnv, clearEnv });
    for (let i = 0; i < 480; i++) {
      if ((await ready()).ok) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    const live = await ready();
    if (!live.ok) throw new Error(`${published.target} never became ready: ${live.stderr || live.stdout}`);

    const scripts = await steps(env.PRONTO_REPLAY_INITDB ?? published.initdb);
    if (scripts.length === 0) throw new Error("the database image carries no initdb scripts to replay");
    const findings: Finding[] = [];
    const must = async (result: ReturnType<typeof run>, what: string) => {
      const out = await result;
      if (!out.ok) throw new Error(`${what}: ${out.stderr || out.stdout}`);
      return out.stdout;
    };
    const sql = (db: string, query: string) => must(psql(db, `SET pgroll.no_inferred_migrations = 'true'; ${query}`, ["-X", "-t", "-A"]), `query ${db}`);
    const catalog = async (db: string): Promise<Column[]> => JSON.parse(await sql(db, `SELECT coalesce(json_agg(t), '[]') FROM (${CATALOG}) t`));
    const scriptTexts = new Map<string, string>();
    const readScript = async (script: string) => {
      let text = scriptTexts.get(script);
      if (text === undefined) {
        text = await Deno.readTextFile(script);
        scriptTexts.set(script, text);
      }
      return text;
    };
    const serialize = () => {
      let tail = Promise.resolve();
      return async <T>(fn: () => Promise<T>): Promise<T> => {
        const prev = tail;
        let release!: () => void;
        tail = new Promise<void>((r) => { release = r; });
        await prev;
        try {
          return await fn();
        } finally {
          release();
        }
      };
    };
    let hasStartupRc = false;
    if (!clearEnv) {
      const sysconfDir = await must(run("pg_config", ["--sysconfdir"], { env: pgEnv, clearEnv }), "pg_config --sysconfdir");
      const rcDirMatches = async (dir: string | undefined, pattern: RegExp) => {
        if (!dir) return false;
        try {
          for await (const entry of Deno.readDir(dir)) {
            if ((entry.isFile || entry.isSymlink) && pattern.test(entry.name)) return true;
          }
        } catch (err) {
          if (!(err instanceof Deno.errors.NotFound)) throw err;
        }
        return false;
      };
      const escapedPsqlrc = pgEnv.PSQLRC
        ? basename(pgEnv.PSQLRC).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        : undefined;
      hasStartupRc =
        (escapedPsqlrc !== undefined &&
          (await exists(pgEnv.PSQLRC!) || await rcDirMatches(dirname(pgEnv.PSQLRC!), new RegExp(`^${escapedPsqlrc}(?:-\\d+(?:\\.\\d+)*)?$`)))) ||
        await rcDirMatches(pgEnv.HOME, /^\.psqlrc(?:-\d+(?:\.\d+)*)?$/) ||
        await rcDirMatches(pgEnv.APPDATA ? `${pgEnv.APPDATA}/postgresql` : undefined, /^psqlrc(?:-\d+(?:\.\d+)*)?(?:\.conf)?$/i) ||
        await rcDirMatches(sysconfDir, /^psqlrc(?:-\d+(?:\.\d+)*)?$/);
    }
    const clusterLock = serialize();
    const bootstrap = async (db: string, omitted: string[], target: Finding[]) => {
      for (const name of omitted) {
        if (!scripts.some((s) => basename(s) === name)) throw new Error(`retained fixture omits unknown initdb step ${name}`);
      }
      const omit = new Set(omitted);
      type Batch = { kind: "batched"; scripts: string[]; unsets: string[] } | { kind: "single"; script: string; sql: string };
      const batches: Batch[] = [];
      let currentScripts: string[] = [];
      let currentUnsets: string[] = [];
      let seenVars = new Set<string>();
      const flushBatch = () => {
        if (currentScripts.length === 0) return;
        batches.push({ kind: "batched", scripts: currentScripts, unsets: currentUnsets });
        currentScripts = [];
        currentUnsets = [];
        seenVars = new Set<string>();
      };
      for (const script of scripts) {
        if (omit.has(basename(script))) continue;
        const text = await readScript(script);
        const scan = scanBootstrapPsql(text);
        if (hasStartupRc || scan.isolated) {
          flushBatch();
          batches.push({ kind: "single", script, sql: text });
          continue;
        }
        currentScripts.push(script);
        for (const v of scan.vars) {
          if (!seenVars.has(v)) { seenVars.add(v); currentUnsets.push(v); }
        }
      }
      flushBatch();
      await sql("postgres", `CREATE DATABASE ${db}`);
      created.push(db);
      for (const batch of batches) {
        if (batch.kind === "single") {
          const applied = await psql(db, batch.sql);
          if (!applied.ok) {
            target.push({ severity: "error", path: await locate(appDir, batch.script, migrations), message: `${db}: bootstrap failed: ${plain(applied.stderr)}` });
            return false;
          }
          continue;
        }
        const marker = `${STEP_MARKER}${crypto.randomUUID().replaceAll("-", "")}_`;
        const applied = await psql(db, bootstrapScript(batch.scripts, [], { db, user, host: "127.0.0.1", port: pgEnv.PGPORT, unsets: batch.unsets, marker }));
        if (!applied.ok) {
          const failed = failedBootstrapStep(applied.stdout, batch.scripts, marker);
          if (failed === undefined) {
            throw new Error(`${db}: bootstrap failed before any step marker: ${plain(applied.stderr || applied.stdout)}`);
          }
          target.push({ severity: "error", path: await locate(appDir, failed, migrations), message: `${db}: bootstrap failed: ${plain(applied.stderr)}` });
          return false;
        }
      }
      return true;
    };
    if (!await bootstrap(REPLAY_DB, [], findings)) return finish(findings);
    if (actors !== undefined || rowMachines !== undefined) {
      const catalog = JSON.parse(await sql(REPLAY_DB, CATALOG_SQL)) as Catalog;
      if (actors !== undefined) {
        const path = migrations?.find((m) => (m.replaceAll("\\", "/").split("/").pop() ?? m) === actors) ?? `.pronto/database/migrations/${actors}`;
        for (const read of await unrecorded(await Deno.readTextFile(`${appDir}/${path}`), catalog)) {
          findings.push({ severity: "error", path, message: `${read}: a machine reads time and randomness only through its clock and draw` });
        }
      }
      for (const { where, sql: fragment } of authoredSql(rowMachines ?? {})) {
        let reads: string[];
        try {
          reads = await unrecorded(`SELECT ${fragment};`, catalog);
        } catch (err) {
          reads = [`is SQL Postgres's parser cannot read (${(err as Error).message.slice(0, 80)})`];
        }
        // Time, not randomness: an action mints its rows' ids. A cast reads
        // the clock only into a type whose input takes 'now'; an interval's
        // input reads the session's style, never its time.
        const clock = /the transaction's clock|casts to (timestamptz|timestamp|date|time|timetz), |calls (pg_catalog\.)?(clock_timestamp|statement_timestamp|timeofday)\(\)|cannot read/;
        // A date or time column compared with 'now' reads it through a cast
        // the text never spells, so the clock's literals are refused as text.
        const literal = /'\s*(now|today|tomorrow|yesterday)\s*'/i.exec(fragment);
        const found = reads.filter((r) => clock.test(r));
        if (literal && found.length === 0) found.push(`compares with '${literal[1]}', which a date or time reads as the transaction's clock`);
        for (const read of found) {
          findings.push({ severity: "error", path: "program.cue", message: `${where} ${read.replace(/^SelectStmt: /, "")}: a row machine reads time only through machine_clock()` });
        }
      }
    }
    if (!published.pgroll) {
      if (upgrades.length) throw new Error("retained fixtures require a migration runner");
      return finish(findings);
    }
    const { dir: rawDir, baseline } = published.pgroll;
    const dir = env.PRONTO_REPLAY_PGROLL_DIR ?? rawDir;
    const entries: string[] = [];
    for await (const entry of Deno.readDir(dir)) {
      if (await isRegularFile(dir, entry)) entries.push(entry.name);
    }
    const declared = pgrollMigrations(entries.join("\n"));
    for (const { through } of upgrades) {
      if (!declared.includes(through)) throw new Error(`retained fixture names unknown migration ${through}`);
    }
    const fixtures = retainedUpgrades(upgrades, env.REPLAY_FUEL, env.BATTERY_SEED || env.GITHUB_SHA || "");
    if (upgrades.length) console.error(`replay: ${fixtures.length}/${upgrades.length} retained upgrades`, fixtures.map(f => f.name));
    const entrypoint = migrator?.entrypoint ?? (env.PRONTO_MIGRATE_SH ? [env.PRONTO_MIGRATE_SH.endsWith(".nu") ? "nu" : "bash", env.PRONTO_MIGRATE_SH] : ["/migrate.sh"]);
    const command = migrator?.command ?? [dir, baseline];
    if (!Array.isArray(entrypoint) || !Array.isArray(command) || !entrypoint.length) throw new Error("migration runner must have an executable entrypoint");
    const trustedMigrators = [...MONOREPO_MECHA_MIGRATORS];
    if (
      migrator?.entrypoint === undefined &&
      env.PRONTO_MIGRATE_SH !== undefined &&
      !isMechaMigrator(migrator, env.PRONTO_MIGRATE_SH, dir, trustedMigrators)
    ) {
      try {
        const miseMecha = await run("mise", ["where", "github:bonisoft3/mecha"], { cwd: appDir, env: pgEnv, clearEnv });
        const mechaRoot = miseMecha.ok ? miseMecha.stdout.trim() : "";
        if (mechaRoot) {
          trustedMigrators.push(`${mechaRoot}/services/migrate/migrate.nu`, `${mechaRoot}/services/migrate/migrate.sh`);
        }
      } catch (err) {
        if (!(err instanceof Deno.errors.NotFound)) throw err;
      }
    }
    const customMigrator = !isMechaMigrator(migrator, env.PRONTO_MIGRATE_SH, dir, trustedMigrators);
    let serializeWhole = false;
    let preBootstrapCluster = false;
    if (fixtures.length > 0) {
      const clusterInitdbSteps = new Set<string>();
      let hasDynamicInitdbCluster = false;
      for (const script of scripts) {
        const text = await readScript(script);
        if (initdbTouchesShared(script, text)) {
          clusterInitdbSteps.add(basename(script));
          if (isDynamicClusterInitdb(text)) hasDynamicInitdbCluster = true;
        }
      }
      let hasClusterMigration = false;
      const entryResults = await mapLimit(entries, REPLAY_CONCURRENCY, async (name) => {
        if (name.endsWith(".json")) {
          const stem = name.replace(/\.json$/, "");
          if (declared.includes(stem)) {
            let hasCluster: boolean;
            try {
              hasCluster = jsonHasClusterDdl(await Deno.readTextFile(`${dir}/${name}`));
            } catch (err) {
              throw new Error(`${dir}/${name}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
            }
            if (hasCluster) hasClusterMigration = true;
          }
        } else if (name === "roles.sql" || name === "databases.sql" || (name.endsWith(".sql") && touchesShared(await Deno.readTextFile(`${dir}/${name}`)))) {
          hasClusterMigration = true;
        }
      });
      for (const res of entryResults) if (res.status === "rejected") throw res.reason;
      serializeWhole = hasStartupRc || customMigrator || hasDynamicInitdbCluster || hasClusterMigration ||
        fixtures.some((f) =>
          f.omitInitdb.some((s) => clusterInitdbSteps.has(s)) ||
          touchesShared(f.seed) ||
          touchesShared(f.verify)
        );
      preBootstrapCluster = !serializeWhole && clusterInitdbSteps.size > 0;
    }
    const migrate = async (db: string, through?: string) => {
      const port = pgEnv.PGPORT ?? "5432";
      const url = `postgres://${encodeURIComponent(user)}:${encodeURIComponent(env.POSTGRES_PASSWORD)}@127.0.0.1:${port}/${db}?sslmode=disable`;
      const runEnv = { ...pgEnv, ...migrator?.env, DATABASE_URL: url };
      if (through !== undefined) {
        if (!command.includes(dir)) throw new Error("migration runner command does not expose its migration directory");
        const subset = await Deno.makeTempDir({ prefix: "pronto-replay-migrations-" });
        try {
          for (const n of declared.filter(n => n <= through)) {
            await Deno.copyFile(`${dir}/${n}.json`, `${subset}/${n}.json`);
          }
          const argv = [...entrypoint, ...command.map((arg: string) => arg === dir ? subset : arg)];
          return await run(argv[0], argv.slice(1), { env: runEnv, clearEnv });
        } finally {
          await Deno.remove(subset, { recursive: true });
        }
      }
      const argv = [...entrypoint, ...command];
      return await run(argv[0], argv.slice(1), { env: runEnv, clearEnv });
    };
    const ledger = (db: string) => sql(db, "SELECT coalesce(json_agg(m ORDER BY name), '[]') FROM pgroll.migrations m WHERE schema = 'public'");
    const snapshot = async (db: string) => {
      const schema = await must(run("pg_dump", ["-h", "127.0.0.1", "-U", user, "-d", db, "--schema-only", "--schema=public"], { env: pgEnv, clearEnv }), "dump schema");
      return JSON.stringify({
        schema: schema.split("\n").filter(l => !/^\\(?:un)?restrict /.test(l)).join("\n"),
        catalog: await catalog(db),
        rows: await sql(db, DATA_SNAPSHOT),
        ledger: await ledger(db),
      });
    };
    const completed = async (db: string, target: Finding[]) => {
      const seen = JSON.parse(await ledger(db)) as { name: string; migration_type: string; done: boolean }[];
      for (const name of declared) if (!seen.some(m => m.name === name && m.migration_type === "pgroll" && m.done)) {
        target.push({ severity: "error", path: declaredAt(name), message: `${db}: migration runner did not complete this migration` });
      }
    };
    const runAndRepeat = async (db: string, path: string, target: Finding[]) => {
      const first = await migrate(db);
      if (!first.ok) {
        target.push({ severity: "error", path, message: `migration runner failed: ${plain(first.stderr || first.stdout)}` });
        return false;
      }
      await completed(db, target);
      const before = await snapshot(db);
      const second = await migrate(db);
      if (!second.ok) target.push({ severity: "error", path, message: `migration runner failed on restart: ${plain(second.stderr || second.stdout)}` });
      else if (before !== await snapshot(db)) target.push({ severity: "error", path, message: "migration runner changed the schema, stored rows or ledger on restart" });
      return true;
    };
    const freshFindings: Finding[] = [];
    const allFixtureFindings = fixtures.map((): Finding[] => []);
    const fixtureBooted = new Array<boolean>(fixtures.length).fill(false);
    if (preBootstrapCluster) {
      for (const [i, fixture] of fixtures.entries()) {
        fixtureBooted[i] = await bootstrap(`${REPLAY_DB}_${i}`, fixture.omitInitdb, allFixtureFindings[i]);
      }
    }
    const runFixture = async (i: number, fixture: UpgradeFixture, fixtureFindings: Finding[]): Promise<void> => {
      const db = `${REPLAY_DB}_${i}`;
      const path = `tests/replay.json:${fixture.name}`;
      const dbPhase = async () => {
        const bootOk = preBootstrapCluster
          ? fixtureBooted[i]
          : serializeWhole
          ? await bootstrap(db, fixture.omitInitdb, fixtureFindings)
          : await clusterLock(() => bootstrap(db, fixture.omitInitdb, fixtureFindings));
        if (!bootOk) return undefined;
        await must(migrate(db, fixture.through), `${path}: prepare prior migration ledger`);
        await sql(db, fixture.seed);
        const before = await catalog(db);
        if (!await runAndRepeat(db, path, fixtureFindings)) return undefined;
        const after = await catalog(db);
        const verified = await sql(db, fixture.verify);
        if (verified !== "t") fixtureFindings.push({ severity: "error", path, message: "retained-data verification must return one true boolean" });
        return { before, after };
      };
      const catalogs = serializeWhole ? await clusterLock(dbPhase) : await dbPhase();
      if (!catalogs) return;
      const { before, after } = catalogs;
      fixtureFindings.push(...replacementFindings(before, after, fixture.replacements, path));
      // Only named, asserted projection replacements leave the strict
      // identity comparison. Every other drop/recreate remains an error.
      const replaced = new Set(Object.keys(fixture.replacements));
      fixtureFindings.push(...await compareCatalogs(before.filter(c => !replaced.has(c.tbl)), after.filter(c => !replaced.has(c.tbl)), path, appDir));
    };
    if (serializeWhole) {
      const freshOk = await runAndRepeat(REPLAY_DB, "code.state.migrations", freshFindings);
      findings.push(...freshFindings);
      if (!freshOk) return finish(findings);
      for (const [i, fixture] of fixtures.entries()) {
        await runFixture(i, fixture, allFixtureFindings[i]);
        findings.push(...allFixtureFindings[i]);
      }
    } else {
      const tasks: (() => Promise<boolean | void>)[] = [
        () => runAndRepeat(REPLAY_DB, "code.state.migrations", freshFindings),
        ...fixtures.map((fixture, i) => () => runFixture(i, fixture, allFixtureFindings[i])),
      ];
      const [freshResult, ...fixtureResults] = await mapLimit(tasks, REPLAY_CONCURRENCY, (task) => task());
      const errMsg = (reason: unknown) => reason instanceof Error ? reason.message : String(reason);
      const errors: string[] = [];
      if (freshResult.status === "rejected") errors.push(`code.state.migrations: ${errMsg(freshResult.reason)}`);
      findings.push(...freshFindings);
      for (const [i, r] of fixtureResults.entries()) {
        findings.push(...allFixtureFindings[i]);
        if (r.status === "rejected") {
          if (freshResult.status === "fulfilled" && !freshResult.value) {
            findings.push({ severity: "error", path: `tests/replay.json:${fixtures[i].name}`, message: errMsg(r.reason) });
          } else {
            errors.push(`tests/replay.json:${fixtures[i].name}: ${errMsg(r.reason)}`);
          }
        }
      }
      if (errors.length > 0) {
        const reported = findings.filter((f) => f.severity === "error").map((f) => `${f.path}: ${f.message}`);
        throw new Error([...reported, ...errors].join("; "));
      }
      if (!(freshResult as PromiseFulfilledResult<boolean>).value) return finish(findings);
    }
    if (!fixtures.length) findings.push({ severity: "advisory", path: "tests/replay.json", message: "fresh bootstrap and migration restart checked; no retained-data upgrades ran" });
    return finish(findings);
  };

  try {
    replayResult = await execute();
  } catch (err) {
    hasReplayErr = true;
    replayErr = err;
  } finally {
    dropResults = await mapLimit(created, REPLAY_CONCURRENCY, async (db) => ({
      db,
      dropped: await psql("postgres", `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`, ["-X"]),
    }));
  }
  const cleanupErrors = dropResults.flatMap((res) => {
    if (res.status === "rejected") return [res.reason instanceof Error ? res.reason.message : String(res.reason)];
    if (!res.value.dropped.ok) return [`could not drop replay database ${res.value.db}: ${res.value.dropped.stderr}`];
    return [];
  });
  if (hasReplayErr) {
    if (cleanupErrors.length > 0) {
      const orig = replayErr instanceof Error ? replayErr.message : String(replayErr);
      throw new Error(`${orig}; cleanup failed: ${cleanupErrors.join("; ")}`);
    }
    throw replayErr;
  }
  if (cleanupErrors.length > 0 && finished) {
    const reported = replayResult.filter((f) => f.severity === "error").map((f) => `${f.path}: ${f.message}`);
    throw new Error([...reported, ...cleanupErrors].join("; "));
  }
  return replayResult;
}

if (import.meta.main) {
  Deno.exit(await main(Deno.args[0] ?? "."));
}
