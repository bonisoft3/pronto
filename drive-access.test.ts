import { assert, assertEquals, assertRejects, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { cue, emitFiles, paymentProgram } from "./effects-fixtures.ts";
import { driveEntities, driveProgram, wholeEntities } from "./drive-access-fixture.ts";

Deno.test("a shared entity's policies ask its role, and its reach is one table of edges", async () => {
  const files = await emitFiles(driveProgram());
  const policies = files[".pronto/database/migrations/006_policies.sql"].text;
  const tables = files[".pronto/database/migrations/005_create_tables.sql"].text;
  // The role, and the two refusals a policy cannot make.
  assertStringIncludes(policies, "CREATE OR REPLACE FUNCTION company_role(row_id uuid) RETURNS text");
  assertStringIncludes(policies, "m.group_id = r.id::text || ':admins'");
  assertStringIncludes(policies, "CREATE TRIGGER company_owner_guard BEFORE UPDATE OR DELETE ON company");
  assertStringIncludes(policies, "WITH CHECK (company_role(company.id) IN ('owner', 'writer'))");
  // A composition has its parent's role, the grant table among them unless
  // the parent keeps its grants to its owner.
  assertStringIncludes(policies, "expense_type_app_user_insert ON expense_type FOR INSERT TO app_user WITH CHECK (company_role(expense_type.company_id) IN ('owner', 'writer'))");
  assertStringIncludes(policies, "company_grant_app_user_insert ON company_grant FOR INSERT TO app_user WITH CHECK (company_role(company_grant.company_id) IN ('owner', 'writer'))");
  assertStringIncludes(policies, "advance_grant_app_user_insert ON advance_grant FOR INSERT TO app_user WITH CHECK (advance_role(advance_grant.advance_id) = 'owner')");
  // Handed to another owner, the previous one is left its writer.
  assertStringIncludes(policies, "CREATE TRIGGER company_handover AFTER UPDATE ON company");
  assertStringIncludes(policies, "DELETE FROM company_grant WHERE company_id = NEW.id AND user_id IN (OLD.owner_id, NEW.owner_id);");
  assertStringIncludes(policies, "INSERT INTO company_grant (id, company_id, user_id, role) VALUES (gen_random_uuid(), NEW.id, OLD.owner_id, 'writer');");
  // A group named by a column: the column, on the table and under it.
  assertStringIncludes(tables, `"group_finance" TEXT GENERATED ALWAYS AS ("company_id"::text || '':finance'') STORED`);
  // A grant row names a user or a group: one column each.
  assertStringIncludes(tables, `CHECK (num_nonnulls("user_id", "group_id") = 1)`);
  assertStringIncludes(policies, "s.advance_id = r.id AND (s.user_id = auth_uid() OR EXISTS (SELECT 1 FROM group_member m WHERE m.group_id = s.group_id AND m.user_id = auth_uid())) AND s.role = 'writer')");
  // Who a row reaches: its owner, the groups it names and its grants, each an
  // edge, and the one question a shape asks stated for the row and what is under it.
  assertStringIncludes(policies, "CREATE TABLE IF NOT EXISTS advance_reach (");
  assertStringIncludes(policies, "SELECT 'user:' || r.owner_id::text FROM advance r WHERE r.id = rid AND r.owner_id IS NOT NULL");
  assertStringIncludes(policies, "SELECT r.company_id::text || ':finance' FROM advance r WHERE r.id = rid AND r.company_id IS NOT NULL");
  assertStringIncludes(policies, "SELECT s.group_id FROM advance_grant s WHERE s.advance_id = rid AND s.group_id IS NOT NULL");
  assertStringIncludes(policies, "CREATE TRIGGER advance_reach_grant AFTER INSERT OR UPDATE OR DELETE ON advance_grant");
  assertStringIncludes(policies, "INSERT INTO mecha.reach VALUES ('public.advance', 'id', 'public.advance_reach', 'public.group_member', 'group_id', 'user_id')");
  assertStringIncludes(policies, "INSERT INTO mecha.reach VALUES ('public.advance_grant', 'advance_id', 'public.advance_reach', 'public.group_member', 'group_id', 'user_id')");
  assertStringIncludes(policies, "INSERT INTO mecha.reach VALUES ('public.expense_type', 'company_id', 'public.company_reach', 'public.group_member', 'group_id', 'user_id')");
  // A grant holds one of the two roles, and the role's helper is not an RPC.
  assertStringIncludes(tables, `CHECK ("role" IN (''reader'', ''writer''))`);
  assertStringIncludes(policies, "AND s.role = 'reader')");
  assertStringIncludes(policies, "REVOKE ALL ON FUNCTION advance_role(uuid) FROM PUBLIC;");
  assertStringIncludes(policies, "advance: only the owner files a row under another finance");
  // Filed only into a company the writer reads.
  assertStringIncludes(policies, "WITH CHECK (advance.owner_id = auth_uid() AND (advance.company_id IS NULL OR company_role(advance.company_id) IS NOT NULL))");
  // A composition is moved or deleted by the role that writes its parent, and
  // follows its parent into another group.
  assertStringIncludes(policies, "CREATE TRIGGER expense_type_write_guard BEFORE UPDATE OR DELETE ON expense_type");
  assertStringIncludes(policies, "CREATE TRIGGER advance_grant_regroup AFTER UPDATE ON advance");
  // And into another owner's scope, when its parent is handed over.
  assertStringIncludes(policies, "CREATE TRIGGER expense_type_rescope AFTER UPDATE ON company");
  // The membership list is floored by its member, and no policy admits a write.
  assertStringIncludes(tables, `"scope_id" TEXT GENERATED ALWAYS AS (''user:'' || "user_id") STORED NOT NULL`);
  assertStringIncludes(policies, "CALL rls_protect('group_member');");
  assert(!/group_member_app_user_(insert|update|delete|all)/.test(policies));
});

Deno.test("a group grant with no membership list, or an unknown column, is refused by name", async () => {
  const without = driveEntities.slice(driveEntities.indexOf("      Company: {"));
  await assertRejects(() => emitFiles(driveProgram(without)), Error, "shared with a group, and no entity is the membership list");
  await assertRejects(() => emitFiles(driveProgram(driveEntities.replace(`of: "company_id"`, `of: "firm_id"`))), Error, "group finance is of firm_id, which is no field of it");
  await assertRejects(() => emitFiles(driveProgram(driveEntities.replace(`{group: "finance", of: "company_id", role: "reader"}`, `{group: "admins", role: "reader"}`))), Error, "group admins: named over advance by Advance and over company by Company");
  // A grant table that names groups has the column, and leaves it and the user's empty on the other's row.
  await assertRejects(() => emitFiles(driveProgram(driveEntities.replace(`user: "user_id", group: "group_id", role: "role"`, `user: "user_id", group: "team_id", role: "role"`))), Error, "the grant table advance_grant has no field team_id to name a group");
  await assertRejects(() => emitFiles(driveProgram(driveEntities.replace(`{name: "user_id", type: "uuid", required: false}`, `{name: "user_id", type: "uuid"}`))), Error, "a grant in advance_grant names a user or a group, so user_id is required: false");
  await assertRejects(() => emitFiles(driveProgram(driveEntities.replace(`user: "user_id", group: "group_id", role: "role"`, `user: "user_id", group: "group_id", role: "level"`))), Error, "the grant table advance_grant has no field level to hold a role");
  // The policy compares a role with a name, and a group is one column of its row.
  await assertRejects(() => emitFiles(driveProgram(driveEntities.replace(`{name: "user_id", type: "uuid"}, {name: "role", type: "string"}]`, `{name: "user_id", type: "uuid"}, {name: "role", type: "int32"}]`))), Error, "the grant table company_grant holds a role in role, which is a string and not int32");
  await assertRejects(() => emitFiles(driveProgram(driveEntities.replace(`{group: "finance", of: "company_id", role: "reader"}`, `{group: "finance", of: "company_id", role: "reader"}, {group: "finance", of: "company_id", role: "writer"}`))), Error, "group finance is named twice");
  // The grant table is the entity's own composition, with a role it must hold.
  await assertRejects(() => emitFiles(driveProgram(driveEntities.replace(`access: {scope: "folder", parent: "Advance", on: "advance_id"}`, `access: {scope: "private", owner: "user_id"}`))), Error, "entity Advance: its grant table advance_grant is an entity with access");
  await assertRejects(() => emitFiles(driveProgram(driveEntities.replace(`{name: "user_id", type: "uuid"}, {name: "role", type: "string"}]`, `{name: "user_id", type: "uuid"}, {name: "role", type: "string", required: false}]`))), Error, "a grant in company_grant holds a role, so role is required");
  // A group is filed under by a reference, and a shared row's key is id.
  await assertRejects(() => emitFiles(driveProgram(driveEntities.replace(`{name: "company_id", type: "uuid", ref: "company"}, {name: "amount", type: "int32"}`, `{name: "company_id", type: "uuid"}, {name: "amount", type: "int32"}`))), Error, "group finance is of company_id, which references no private or public entity");
  // The previous owner's grant is written from the row alone.
  await assertRejects(() => emitFiles(driveProgram(driveEntities.replace(`{name: "user_id", type: "uuid"}, {name: "role", type: "string"}]`, `{name: "user_id", type: "uuid"}, {name: "role", type: "string"}, {name: "note", type: "string"}]`))), Error, "a row handed to another owner grants the previous one in company_grant, which cannot fill note: give it a default");
});

Deno.test("a guard's edge from the origin emits with the program, and reads the reader's memberships", async () => {
  const files = await emitFiles(driveProgram() + `
app: state: mecha: rows: AdvanceRules: {
  entity: "Advance"
  guards: payer: {
    src: "shell/validations/payer.js"
    via: ["_origin"]
    note: "finance changes an advance"
    edges: [{table: "group_member", key: "user_id", from: "$origin"}]
    module: {statements: "", completion: "({ context, event }) => context.rows.group_member.length > 0"}
  }
  on: update: guard: "payer"
}
`);
  const machines = files[".pronto/database/migrations/010_machines.sql"].text;
  assertStringIncludes(machines, `FROM group_member r WHERE r."user_id" = sender`);
  // A service's token names a subject too: the origin is a reader's alone.
  // Read through nullif: once a request's transaction has set the claims
  // LOCAL, the setting reads back as '' for the rest of the session, and
  // ''::json raised in the edge airlock's lane, which moves rows outside any
  // request (snapcards generation stalled on 2026-11-14).
  assertStringIncludes(machines, "pg_trigger_depth() = 1 AND nullif(current_setting('request.jwt.claims', true), '')::json->>'role' = 'app_user'");
});

// A handover restamps what is under the row, and a guard that refuses every
// edit of a finished child would refuse the handover with it.
Deno.test("a composition's guard does not judge the scope its parent hands down", async () => {
  const files = await emitFiles(driveProgram() + `
app: state: mecha: rows: GrantRules: {
  entity: "AdvanceGrant"
  guards: never: {
    src: "shell/validations/never.js"
    note: "a grant is not edited"
    edges: []
    module: {statements: "", completion: "() => false"}
  }
  on: update: guard: "never"
}
`);
  const machines = files[".pronto/database/migrations/010_machines.sql"].text;
  assertStringIncludes(machines, "to_jsonb(NEW) - ARRAY['txid', 'scope_id', 'group_finance'] = to_jsonb(OLD) - ARRAY['txid', 'scope_id', 'group_finance']");
});

// Regression: two groups named by one column wrote it twice into the
// trigger's column list, which Postgres refuses.
Deno.test("a column that names several groups is watched once", async () => {
  const twice = driveEntities.replace(`groups: [{group: "finance", of: "company_id", role: "reader"}]`, `groups: [{group: "finance", of: "company_id", role: "reader"}, {group: "audit", of: "company_id", role: "reader"}]`);
  assert(twice !== driveEntities);
  const policies = (await emitFiles(driveProgram(twice)))[".pronto/database/migrations/006_policies.sql"].text;
  assertStringIncludes(policies, "CREATE TRIGGER advance_reach_row AFTER INSERT OR UPDATE OF owner_id, company_id ON advance");
  assertStringIncludes(policies, "SELECT r.company_id::text || ':audit' FROM advance r");
});

// Regression: only a group's column was the owner's to change, so a writer
// could move a row under another whole's key and share it with that key's
// readers, writersCanShare or not.
Deno.test("only the owner moves a row to another whole's key, guarded once", async () => {
  const guard = (sql: string, column: string) => sql.split(`IF NEW.${column} IS DISTINCT FROM OLD.${column} THEN`).length - 1;
  const grouped = (await emitFiles(driveProgram(wholeEntities)))[".pronto/database/migrations/006_policies.sql"].text;
  assertEquals(guard(grouped, "company_id"), 1);
  const ungrouped = wholeEntities.replace(`
          groups: [{group: "finance", of: "company_id", role: "reader"}]`, "");
  assert(ungrouped !== wholeEntities);
  const policies = (await emitFiles(driveProgram(ungrouped)))[".pronto/database/migrations/006_policies.sql"].text;
  assertEquals(guard(policies, "company_id"), 1);
  assertStringIncludes(policies, "advance: only the owner files a row under another company_id");
});

Deno.test("a whole reads its admitted keys before the reach, and names fields that exist", async () => {
  const policies = (await emitFiles(driveProgram(wholeEntities)))[".pronto/database/migrations/006_policies.sql"].text;
  assertStringIncludes(policies, "CREATE INDEX IF NOT EXISTS advance_whole_company_id ON advance (company_id);");
  assertStringIncludes(policies, "CREATE OR REPLACE FUNCTION advance_whole_company_id() RETURNS SETOF advance.company_id%TYPE");
  assertStringIncludes(policies, "SELECT DISTINCT company_admin.company_id FROM company_admin, (SELECT public.auth_uid() AS id) AS pronto_actor WHERE company_admin.user_id = pronto_actor.id");
  assertStringIncludes(policies, "USING ((advance.company_id IN (SELECT advance_whole_company_id()) OR advance.owner_id = auth_uid() OR advance.id IN (SELECT x.row_id FROM advance_reach x)));");
  await assertRejects(() => emitFiles(driveProgram(wholeEntities.replace("wholes: company_id:", "wholes: firm_id:"))), Error, "entity Advance: read whole by firm_id, which is no field of it");
  await assertRejects(() => emitFiles(driveProgram(wholeEntities.replace(`column: "company_id", admit`, `column: "firm_id", admit`))), Error, "its whole by company_id is admitted from company_admin.firm_id, which is no entity's field");
  assertStringIncludes(policies, "COMMENT ON FUNCTION advance_whole_company_id() IS 'public.advance.company_id';");
  const long = "c".repeat(50);
  await assertRejects(() => emitFiles(driveProgram(wholeEntities.replaceAll("company_id", long))), Error, `past PostgreSQL's 63 bytes`);
  const ungranted = wholeEntities.replace(`access: {scope: "private", owner: "owner_id", shared: {via: "advance_grant", on: "advance_id", user: "user_id", group: "group_id", role: "role", writersCanShare: false},
          groups: [{group: "finance", of: "company_id", role: "reader"}]`, `access: {scope: "private", owner: "owner_id"`)
    .replace(/      AdvanceGrant: \{[\s\S]*?\n      \}/, "");
  await assertRejects(() => emitFiles(driveProgram(ungranted)), Error, "entity Advance: read whole by a key, so it is shared or shared with groups");
});

Deno.test("shared entities and folder children emit correlated EXISTS policies in 806_read_reach.sql and native reconcile", async () => {
  const files = await emitFiles(driveProgram());
  const readReach = files[".pronto/database/migrations/806_read_reach.sql"]?.text;
  assert(readReach, "expected 806_read_reach.sql");
  for (const expected of [
    "DROP POLICY IF EXISTS company_app_user_select ON company;\nCREATE POLICY company_app_user_select ON company FOR SELECT TO app_user USING (company.owner_id = auth_uid() OR EXISTS (SELECT 1 FROM company_reach pronto_reach WHERE pronto_reach.row_id = company.id));",
    "CREATE INDEX IF NOT EXISTS company_grant_company_id ON company_grant (company_id);",
    "DROP POLICY IF EXISTS company_grant_app_user_select ON company_grant;\nCREATE POLICY company_grant_app_user_select ON company_grant FOR SELECT TO app_user USING (EXISTS (SELECT 1 FROM company_reach pronto_reach WHERE pronto_reach.row_id = company_grant.company_id));",
    "CREATE INDEX IF NOT EXISTS expense_type_company_id ON expense_type (company_id);",
    "DROP POLICY IF EXISTS expense_type_app_user_select ON expense_type;\nCREATE POLICY expense_type_app_user_select ON expense_type FOR SELECT TO app_user USING (EXISTS (SELECT 1 FROM company_reach pronto_reach WHERE pronto_reach.row_id = expense_type.company_id));",
    "DROP POLICY IF EXISTS advance_app_user_select ON advance;\nCREATE POLICY advance_app_user_select ON advance FOR SELECT TO app_user USING (advance.owner_id = auth_uid() OR EXISTS (SELECT 1 FROM advance_reach pronto_reach WHERE pronto_reach.row_id = advance.id));",
    "CREATE INDEX IF NOT EXISTS advance_grant_advance_id ON advance_grant (advance_id);",
    "DROP POLICY IF EXISTS advance_grant_app_user_select ON advance_grant;\nCREATE POLICY advance_grant_app_user_select ON advance_grant FOR SELECT TO app_user USING (EXISTS (SELECT 1 FROM advance_reach pronto_reach WHERE pronto_reach.row_id = advance_grant.advance_id));",
  ]) {
    assertStringIncludes(readReach, expected);
  }
  assertEquals(readReach.includes("IN (SELECT x.row_id"), false);

  const wholeFiles = await emitFiles(driveProgram(wholeEntities));
  const wholeReach = wholeFiles[".pronto/database/migrations/806_read_reach.sql"]?.text ?? "";
  assertStringIncludes(
    wholeReach,
    "USING ((advance.company_id IN (SELECT advance_whole_company_id()) OR advance.owner_id = auth_uid() OR EXISTS (SELECT 1 FROM advance_reach pronto_reach WHERE pronto_reach.row_id = advance.id)));",
  );

  // Explicit btree indexes or leading unique indexes suppress duplicate child key indexes.
  for (const indexedEntities of [
    driveEntities.replace(
      `access: {scope: "folder", parent: "Advance", on: "advance_id"}`,
      `access: {scope: "folder", parent: "Advance", on: "advance_id"}\n        indexes: [{on: "advance_id"}]`,
    ),
    driveEntities.replace(
      `access: {scope: "folder", parent: "Advance", on: "advance_id"}`,
      `access: {scope: "folder", parent: "Advance", on: "advance_id"}\n        uniques: [{name: "advance_grant_adv_user", cols: ["advance_id", "user_id"]}]`,
    ),
  ]) {
    const indexed = await emitFiles(driveProgram(indexedEntities));
    assertEquals(indexed[".pronto/database/migrations/806_read_reach.sql"].text.includes("advance_grant_advance_id ON"), false);
  }

  // Regression: reach alias must never shadow outer tables named `x` or `pronto_reach`.
  const xChild = await emitFiles(driveProgram(driveEntities + `
      XRow: {
        table: "x"
        durability: "server"
        access: {scope: "folder", parent: "Advance", on: "row_id"}
        fields: [{name: "id", type: "uuid", pk: true}, {name: "row_id", type: "uuid", ref: "advance"}]
      }`));
  assertStringIncludes(
    xChild[".pronto/database/migrations/806_read_reach.sql"].text,
    "EXISTS (SELECT 1 FROM advance_reach pronto_reach WHERE pronto_reach.row_id = x.row_id)",
  );
  const prontoReachChild = await emitFiles(driveProgram(driveEntities + `
      ProntoReachRow: {
        table: "pronto_reach"
        durability: "server"
        access: {scope: "folder", parent: "Advance", on: "advance_id"}
        fields: [{name: "id", type: "uuid", pk: true}, {name: "advance_id", type: "uuid", ref: "advance"}]
      }`));
  assertStringIncludes(
    prontoReachChild[".pronto/database/migrations/806_read_reach.sql"].text,
    "EXISTS (SELECT 1 FROM advance_reach pronto_reach_row WHERE pronto_reach_row.row_id = pronto_reach.advance_id)",
  );

  // Non-shared programs emit neither 806_read_reach.sql nor reconcile.read_reach.
  const plain = await emitFiles(paymentProgram());
  assertEquals(plain[".pronto/database/migrations/806_read_reach.sql"], undefined);
  const plainCluster = await cue(["export", "-", "-e", "{migrations: _cluster.state.migrations, reconcile: _cluster.state.reconcile}", "--out", "json"], paymentProgram());
  assert(plainCluster.success, plainCluster.stderr);
  const parsedPlain = JSON.parse(plainCluster.stdout);
  assertEquals(parsedPlain.migrations.includes(".pronto/database/migrations/806_read_reach.sql"), false);
  assertEquals("read_reach" in parsedPlain.reconcile, false);

  // Native clusters list 806_read_reach.sql, reconcile read_reach, and copy /pgroll/read_reach.sql even when extended.
  const extended = driveProgram() + `
_cluster: surface: targets: sidecar: {
  cmd: "builtin": null
  activate: ""
  entrypoint: {shell: "nu", do: "sleep 1"}
  dockerfile: from: name: "alpine:3.22"
}
`;
  const cluster = await cue(["export", "-", "-e", "{migrations: _cluster.state.migrations, read_reach: _cluster.state.reconcile.read_reach, epilogue: _cluster.surface.targets.migrate.dockerfile.epilogue}", "--out", "json"], extended);
  assert(cluster.success, cluster.stderr);
  const parsedCluster = JSON.parse(cluster.stdout);
  assertEquals(parsedCluster.migrations.includes(".pronto/database/migrations/806_read_reach.sql"), true);
  assertEquals(parsedCluster.read_reach, readReach.trimEnd());
  assertEquals(
    parsedCluster.epilogue.some((line: string) => line.startsWith("COPY <<'RECONCILE' /pgroll/read_reach.sql\n")),
    true,
  );
});

Deno.test("read reach is a step of its own beside field behaviour", async () => {
  // At 799 beside 799_field_behavior.sql, a program with both refused its
  // cluster: mecha keys every initdb step by its three digits.
  const behaved = driveProgram(driveEntities.replace(`{name: "name", type: "string"}]`, `{name: "name", type: "string", required: false, outputOnly: true}]`));
  const files = await emitFiles(behaved);
  assert(files[".pronto/database/migrations/799_field_behavior.sql"], "expected 799_field_behavior.sql");
  assert(files[".pronto/database/migrations/806_read_reach.sql"], "expected 806_read_reach.sql");
  const targets = await cue(["export", "-", "-e", "_cluster.surface.targets", "--out", "json"], behaved);
  assert(targets.success, targets.stderr);
});

// A program with declared migrations and a container target of its own: the migrate step's
// epilogue must still read read_reach as a concrete string.
Deno.test("the migrate step's epilogue stays concrete beside declared migrations and a container target", async () => {
  const program = driveProgram() +
    `\napp: state: migrations: {"20261210_add": operations: [{sql: {onComplete: true, up: "SELECT 1;"}}]}\n` +
    `app: capabilities: hatches: vendor: {kind: "container", note: "a container beside the cluster"}\n` +
    `_cluster: surface: targets: vendor: {activate: "", dockerfile: {from: name: "alpine:3.22"}, compose: {}}\n`;
  const epilogue = await cue(["export", "-", "-e", "_cluster.surface.targets.migrate.dockerfile.epilogue", "--out", "json"], program);
  assert(epilogue.success, epilogue.stderr);
  assertStringIncludes(epilogue.stdout, "company_app_user_select");
});
