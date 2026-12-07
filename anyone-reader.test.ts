import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { cue as run, emitFiles } from "./effects-fixtures.ts";
import { driveProgram } from "./drive-access-fixture.ts";

// An entity anyone reads and its owner writes: a comment section. Regression:
// the one way to let visitors add rows was `public` with `write: true`, under
// which every visitor edited and deleted every row.
const here = new URL(".", import.meta.url);
const note = {
  name: "Note", table: "note", durability: "live",
  access: { scope: "private", owner: "who_id", anyone: "reader" },
  fields: [
    { name: "id", type: "string", pk: true },
    { name: "who_id", type: "uuid", default: "auth_uid()" },
    { name: "body", type: "string" },
  ],
};

async function cue(expr: string): Promise<string> {
  const out = await new Deno.Command("cue", {
    args: ["export", ".", "-e", expr, "--out", "text"], cwd: here, stdout: "piped", stderr: "piped",
  }).output();
  assert(out.success, new TextDecoder().decode(out.stderr));
  return new TextDecoder().decode(out.stdout);
}

const table = (e: unknown) => cue(`(#tableSql & {e: ${JSON.stringify(e)}, columns: {}, entities: {}, rls: true}).out`);
const policies = (e: unknown, authRequired = false) =>
  cue(`(#policySql & {e: ${JSON.stringify(e)}, entities: {}, authRequired: ${authRequired}}).out`);

Deno.test("a row anyone reads is in the scope every subject holds, and is written by its owner", async () => {
  assert.match(await table(note), /"scope_id" TEXT GENERATED ALWAYS AS \(''public:''\)/);
  const sql = await policies(note);
  assert.match(sql, /note_app_user_select ON note FOR SELECT TO app_user USING \(true\)/);
  assert.match(sql, /note_anon_select ON note FOR SELECT TO anon USING \(true\)/);
  assert.match(sql, /FOR INSERT TO app_user WITH CHECK \(note\.who_id = auth_uid\(\)\)/);
  assert.match(sql, /FOR UPDATE TO app_user USING \(note\.who_id = auth_uid\(\)\)/);
  assert.match(sql, /FOR DELETE TO app_user USING \(note\.who_id = auth_uid\(\)\)/);
  assert.doesNotMatch(sql, /FOR ALL TO app_user/);
  assert.doesNotMatch(await policies(note, true), /TO anon/);
});

Deno.test("an owned entity without it keeps its owner's scope and its owner's read", async () => {
  const owned = { ...note, access: { scope: "private", owner: "who_id" } };
  assert.match(await table(owned), /AS \(''user:'' \|\| "who_id"\)/);
  assert.match(await policies(owned), /FOR SELECT TO app_user USING \(note\.who_id = auth_uid\(\)\)/);
});

Deno.test("anyone holds no role but reader", async () => {
  await assert.rejects(() => policies({ ...note, access: { ...note.access, anyone: "writer" } }), /conflicting values/);
});

Deno.test("every visitor reads a note, and only its author changes it", async () => {
  const floor = await Deno.readTextFile(new URL("../../libraries/mecha/services/database/rls/rls.sql", here));
  const ana = "11111111-1111-4111-8111-111111111111";
  const bea = "22222222-2222-4222-8222-222222222222";
  const db = await PGlite.create();
  try {
    await db.exec(`CREATE ROLE anon NOLOGIN; CREATE ROLE app_user NOLOGIN; CREATE ROLE service NOLOGIN BYPASSRLS;
      ${floor}
      ${await table(note)}
      GRANT USAGE ON SCHEMA public TO anon, app_user, service;
      GRANT SELECT ON note TO anon;
      GRANT SELECT, INSERT, UPDATE, DELETE ON note TO app_user, service;
      ${await policies(note)}`);
    // A statement as PostgREST runs it: the role, the claims, and the scopes
    // the pre-request hook derives from them, for one transaction.
    const as = (sub: string | null) => async (sql: string) => {
      await db.exec(`BEGIN; SET LOCAL ROLE ${sub === null ? "anon" : "app_user"};
        SELECT set_config('request.jwt.claims', '${JSON.stringify(sub === null ? {} : { sub })}', true);
        SELECT set_config('app.scopes', array_to_string(subject_scopes(${sub === null ? "NULL" : `'${sub}'`}), ','), true);`);
      try {
        const rows = (await db.query(sql)).rows;
        await db.exec("COMMIT");
        return rows;
      } catch (err) {
        await db.exec("ROLLBACK");
        throw err;
      }
    };
    const read = (sub: string | null) => as(sub)("SELECT id, who_id, body FROM note ORDER BY id");

    assert.deepEqual(await as(ana)("INSERT INTO note (id, body) VALUES ('n1', 'heron') RETURNING who_id"), [{ who_id: ana }]);
    const expected = [{ id: "n1", who_id: ana, body: "heron" }];
    assert.deepEqual(await read(bea), expected);
    assert.deepEqual(await read(null), expected);

    // In another's name, and with no one's.
    await assert.rejects(() => as(bea)(`INSERT INTO note (id, who_id, body) VALUES ('n2', '${ana}', 'forged')`), /row-level security/);
    await assert.rejects(() => as(null)("INSERT INTO note (id, body) VALUES ('n3', 'nobody')"), /permission denied|row-level security|null value/);

    // Another's edit and delete find no row of theirs.
    assert.deepEqual(await as(bea)("UPDATE note SET body = 'defaced' WHERE id = 'n1' RETURNING id"), []);
    assert.deepEqual(await as(bea)("DELETE FROM note WHERE id = 'n1' RETURNING id"), []);
    assert.deepEqual(await read(null), expected);
    // Nor does its author hand it to another.
    await assert.rejects(() => as(ana)(`UPDATE note SET who_id = '${bea}' WHERE id = 'n1'`), /row-level security/);

    assert.deepEqual(await as(ana)("UPDATE note SET body = 'egret' WHERE id = 'n1' RETURNING body"), [{ body: "egret" }]);
    assert.deepEqual(await as(ana)("DELETE FROM note WHERE id = 'n1' RETURNING id"), [{ id: "n1" }]);
    assert.deepEqual(await read(bea), []);
  } finally {
    await db.close();
  }
});

// A program whose one screen reads the notes.
const program = (access: string, more = "") =>
  driveProgram(`
      Note: {
        table: "note"
        durability: "live"
        access: ${access}
        fields: [{name: "id", type: "uuid", pk: true}, {name: "who_id", type: "uuid", default: "auth_uid()"}, {name: "body", type: "string"}]
      }${more}`).replace(`table: "payment", kind: "live"`, `table: "note", kind: "live"`);
const shell = async (access: string) => {
  const files = await emitFiles(program(access));
  const index = files[".pronto/shell/index.json"].data;
  return { ...index, routes: index.routeOrder.map((screen: string) => files[`.pronto/shell/routes/${screen}.json`].data) };
};

Deno.test("the terminal is told a table anyone reads is public, with the owner it states on an insert", async () => {
  const open = await shell(`{scope: "private", owner: "who_id", anyone: "reader"}`);
  assert.deepEqual(open.access.note, { scope: "public", owner: "who_id" });
  assert.equal(open.routes[0].access, undefined);
  const owned = await shell(`{scope: "private", owner: "who_id"}`);
  assert.deepEqual(owned.access.note, { scope: "private", owner: "who_id" });
  assert.equal(owned.routes[0].access, "private");
});

Deno.test("what anyone reads names no narrower reach", async () => {
  const refused = async (code: string) => {
    const res = await run(["export", "-", "-e", "out", "--out", "json"], code);
    assert(!res.success);
    return res.stderr;
  };
  assert.match(
    await refused(program(`{scope: "private", owner: "who_id", anyone: "reader", groups: [{group: "fans", role: "reader"}]}`)),
    /entity Note: anyone reads it, so it names no grant table and no group/,
  );
  assert.match(
    await refused(program(`{scope: "private", owner: "who_id", anyone: "reader"}`, `
      Reply: {
        table: "reply"
        durability: "live"
        access: {scope: "folder", parent: "Note", on: "note_id"}
        fields: [{name: "id", type: "uuid", pk: true}, {name: "note_id", type: "uuid", ref: "note"}]
      }`)),
    /entity Reply: its parent Note is read by anyone/,
  );
});

Deno.test("a row filed under a row anyone reads is filed by any reader of it", async () => {
  const review = {
    name: "Review", table: "review", durability: "live",
    access: { scope: "private", owner: "who_id", groups: [{ group: "fans", of: "note_id", role: "reader" }] },
    fields: [{ name: "id", type: "uuid", pk: true }, { name: "who_id", type: "uuid" }, { name: "note_id", type: "uuid", ref: "note" }],
  };
  const member = { name: "Member", table: "member", durability: "server", access: { scope: "group", group: "group_id", user: "user_id" },
    fields: [{ name: "id", type: "uuid", pk: true }, { name: "group_id", type: "string" }, { name: "user_id", type: "uuid" }] };
  const insert = async (parent: unknown) =>
    (await cue(`(#policySql & {e: #Entity & ${JSON.stringify(review)}, entities: {Note: #Entity & ${JSON.stringify(parent)}, Member: #Entity & ${JSON.stringify(member)}}}).out`))
      .split("\n").find((l) => l.startsWith("CREATE POLICY review_app_user_insert"))!;
  assert.doesNotMatch(await insert({ ...note, fields: [{ name: "id", type: "uuid", pk: true }, ...note.fields.slice(1)] }), /FROM note/);
  assert.match(await insert({ ...note, access: { scope: "private", owner: "who_id" } }), /x\.who_id = auth_uid\(\)/);
});
