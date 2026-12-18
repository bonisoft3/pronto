import assert from "node:assert/strict";
import { run, type StreamEvent, withStreamVerifier } from "./stream-verifier.ts";

type Message = {
  headers: { operation?: string; txids?: number[]; control?: string };
  value?: { id: string };
};

Deno.test("Docker Electric delivers PostgreSQL's committed row changes in order", async () => {
  const project = `ledger-${crypto.randomUUID()}`;
  const compose = (...args: string[]) =>
    run("docker", [
      "compose",
      "-f",
      "compose.stream.yaml",
      "-p",
      project,
      ...args,
    ]);
  const sql = (query: string) =>
    compose(
      "exec",
      "-T",
      "db",
      "psql",
      "-U",
      "postgres",
      "-qtAX",
      "-v",
      "ON_ERROR_STOP=1",
      "-c",
      query,
    );
  await withStreamVerifier(async (verify) => {
    try {
      await compose("up", "-d", "--wait", "--wait-timeout", "90");
      await sql(
        "CREATE TABLE ledger_item (id integer PRIMARY KEY, n integer NOT NULL); ALTER TABLE ledger_item REPLICA IDENTITY FULL",
      );
      const address = await compose("port", "electric", "3000");
      const shape = new URL(
        `http://${address}/v1/shape?table=ledger_item&offset=-1`,
      );
      const page = async (): Promise<Message[]> => {
        const response = await fetch(shape, {
          signal: AbortSignal.timeout(10000),
        });
        if (!response.ok) {
          throw new Error(
            `Electric ${response.status}: ${await response.text()}`,
          );
        }
        const handle = response.headers.get("electric-handle");
        const offset = response.headers.get("electric-offset");
        assert.ok(handle && offset, "Electric omitted its cursor");
        shape.searchParams.set("handle", handle);
        shape.searchParams.set("offset", offset);
        return response.json();
      };
      assert.ok((await page()).every((m) => !m.headers.operation));
      await sql(
        "SELECT pg_create_logical_replication_slot('ledger_diff', 'test_decoding')",
      );
      await sql("BEGIN; INSERT INTO ledger_item VALUES (1, 0), (2, 0); COMMIT");
      await sql("BEGIN; UPDATE ledger_item SET n=99; ROLLBACK");
      await sql("UPDATE ledger_item SET n=1 WHERE id=1");
      await sql("DELETE FROM ledger_item WHERE id=2");
      const decoded = await sql(
        `SELECT json_build_object('txid', xid::text::bigint,
        'op', lower(split_part(data, ': ', 2)), 'pk', substring(data from 'id\\[integer\\]:([0-9]+)'))
      FROM pg_logical_slot_get_changes('ledger_diff', NULL, NULL) WHERE data LIKE 'table public.ledger_item: %'`,
      );
      const commits: StreamEvent[] = decoded.split("\n").map((line) => JSON.parse(line));
      assert.deepEqual(commits.map(({ op, pk }) => [op, pk]), [
        ["insert", "1"],
        ["insert", "2"],
        ["update", "1"],
        ["delete", "2"],
      ]);
      assert.equal(commits[0].txid, commits[1].txid);

      const deliveries: StreamEvent[] = [];
      const deadline = Date.now() + 30000;
      while (true) {
        assert.ok(
          Date.now() < deadline,
          "Electric did not reach the committed delete",
        );
        const messages = await page();
        for (const { headers, value } of messages) {
          if (!headers.operation) continue;
          assert.ok(
            value && headers.txids?.length === 1,
            "row change lacks a single transaction ID",
          );
          deliveries.push({
            txid: headers.txids[0],
            op: headers.operation,
            pk: String(value.id),
          });
        }
        if (
          deliveries.some((event) => event.op === "delete") &&
          messages.some((m) => m.headers.control === "up-to-date")
        ) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      assert.match(
        await verify(commits, deliveries),
        /^STREAM_PASS committed=4$/m,
      );
      await assert.rejects(
        verify(commits, deliveries.slice(1)),
        /shape stream differs from committed changes/,
      );
    } finally {
      await compose("down", "--volumes");
    }
  });
});
