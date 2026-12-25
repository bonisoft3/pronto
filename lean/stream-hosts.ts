import { PGlite } from "@electric-sql/pglite";
import { createCluster } from "../../../libraries/mecha/packages/mecha-browser/cluster.ts";
import { observe } from "../bundle/recording-observer.ts";
import { run, type StreamEvent } from "./stream-verifier.ts";

export interface StreamHost {
  sql(statement: string): Promise<unknown>;
  shape(params: URLSearchParams): Promise<Response>;
  commits(): Promise<StreamEvent[]>;
}
type Exercise = (host: StreamHost) => Promise<void>;

const schema = `CREATE TABLE ledger_item (
  id integer PRIMARY KEY, n integer NOT NULL, scope_id text NOT NULL DEFAULT 'public:'
)`;

export async function deno(exercise: Exercise) {
  const db = await PGlite.create();
  try {
    const rls = new URL("../../../libraries/mecha/services/database/rls/rls.sql", import.meta.url);
    const cluster = await createCluster({
      db, tables: ["ledger_item"],
      sql: [await Deno.readTextFile(rls), "CREATE TABLE app_user (id uuid PRIMARY KEY, handle text NOT NULL)", schema],
      log: console.error, fail: (error) => { throw error; },
    });
    try {
      await observe(db, ["ledger_item"]);
      let after = 0;
      await exercise({
        sql: (statement) => db.exec(statement),
        shape: (params) => cluster.handle(new Request(`http://cluster.local/electric/v1/shape?${params}`)),
        commits: async () => {
          const { rows } = await db.query<StreamEvent & { seq: number }>(`SELECT seq::float8,
            (xid % 4294967296)::float8 AS txid, lower(change->>'op') AS op,
            coalesce(change->>'after', change->>'before')::jsonb->>'id' AS pk
            FROM pronto_recording.events WHERE seq > $1 ORDER BY seq`, [after]);
          after = rows.at(-1)?.seq ?? after;
          return rows.map(({ txid, op, pk }) => ({ txid, op, pk }));
        },
      });
    } finally {
      await cluster.stop();
    }
  } finally {
    await db.close();
  }
}

export async function docker(exercise: Exercise) {
  const project = `ledger-${crypto.randomUUID()}`;
  const compose = (...args: string[]) =>
    run("docker", ["compose", "-f", "compose.stream.yaml", "-p", project, ...args]);
  const sql = (statement: string) =>
    compose("exec", "-T", "db", "psql", "-U", "postgres", "-qtAX", "-v", "ON_ERROR_STOP=1", "-c", statement);
  try {
    await compose("up", "-d", "--wait", "--wait-timeout", "90");
    await sql(schema);
    await sql("ALTER TABLE ledger_item REPLICA IDENTITY FULL");
    await sql("SELECT pg_create_logical_replication_slot('ledger_diff', 'test_decoding')");
    const address = await compose("port", "electric", "3000");
    await exercise({
      sql,
      shape: (params) => fetch(`http://${address}/v1/shape?${params}`, { signal: AbortSignal.timeout(10000) }),
      commits: async () => {
        const decoded = await sql(`SELECT json_build_object('txid', xid::text::bigint,
          'op', lower(split_part(data, ': ', 2)), 'pk', substring(data from 'id\\[integer\\]:([0-9]+)'))
          FROM pg_logical_slot_get_changes('ledger_diff', NULL, NULL) WHERE data LIKE 'table public.ledger_item: %'`);
        return decoded ? decoded.split("\n").map(line => JSON.parse(line)) : [];
      },
    });
  } finally {
    await compose("down", "--volumes");
  }
}
