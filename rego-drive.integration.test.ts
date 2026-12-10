import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.11";
import { PGlite } from "npm:@electric-sql/pglite@0.5.17";
import { compileAuthorization } from "./rego.ts";

Deno.test("an app's Rego policy grants Drive access through current group membership", async () => {
	const cwd = new URL("testdata/rego-drive/", import.meta.url).pathname;
	await compileAuthorization(cwd);
	const cue = await new Deno.Command("cue", {
		cwd,
		args: ["export", ".", "-e", "migration", "--out", "text"],
	}).output();
	if (!cue.success) throw new Error(new TextDecoder().decode(cue.stderr));
	const db = new PGlite();
	const as = (uid: string, sql: string) =>
		db.transaction(async (tx) => {
			await tx.exec("SET LOCAL ROLE app_user");
			await tx.query("SELECT set_config('test.uid',$1,true)", [uid]);
			return (await tx.query(sql)).rows;
		});
	try {
		await db.exec(`
      CREATE ROLE app_user;
      CREATE ROLE anon;
      CREATE FUNCTION auth_uid() RETURNS text LANGUAGE sql STABLE AS $$ SELECT current_setting('test.uid',true) $$;
      CREATE TABLE document(id int PRIMARY KEY,owner_id text,title text);
      CREATE TABLE member(group_id int,user_id text);
      CREATE TABLE grant_row(document_id int,group_id int,role text);
      GRANT SELECT ON document,member,grant_row TO app_user;
      GRANT UPDATE(title), DELETE ON document TO app_user;
      ALTER TABLE document ENABLE ROW LEVEL SECURITY;
      CREATE POLICY document_app_user_write ON document FOR ALL TO app_user USING(true);
      CREATE POLICY document_app_user_all ON document FOR ALL TO app_user USING(true);
      INSERT INTO document VALUES (1,'owner','original');
      INSERT INTO grant_row VALUES (1,10,'writer'),(1,11,'reader');
      INSERT INTO member VALUES (10,'writer'),(11,'reader');
    `);
		const sql = new TextDecoder().decode(cue.stdout);
		await db.exec(sql);
		// Native public_access.sql can recreate this permissive grant after pgroll.
		await db.exec("CREATE POLICY document_app_user_update ON document FOR UPDATE TO app_user USING(true) WITH CHECK(true)");
		const hit = [{ id: 1 }];
		for (const uid of ["owner", "reader", "writer"]) {
			assertEquals(await as(uid, "SELECT id FROM document"), hit);
		}
		assertEquals(await as("outsider", "SELECT id FROM document"), []);
		assertEquals(
			await as("reader", "UPDATE document SET title='edit' RETURNING id"),
			[],
		);
		assertEquals(
			await as("writer", "UPDATE document SET title='edit' RETURNING id"),
			hit,
		);
		assertEquals(await as("writer", "DELETE FROM document RETURNING id"), []);
		await assertRejects(
			() => as("writer", "UPDATE document SET owner_id='writer'"),
			Error,
			"permission denied",
		);
		await db.exec("ALTER POLICY document_app_user_update ON document USING(false) WITH CHECK(false)");
		assertEquals(await as("writer", "UPDATE document SET title='retained' RETURNING id"), hit);
		await db.exec("DROP POLICY document_app_user_update ON document");
		await db.exec("DELETE FROM member WHERE user_id='writer'");
		assertEquals(await as("writer", "SELECT id FROM document"), []);
		await db.exec(
			"CREATE POLICY accidental ON document FOR SELECT TO PUBLIC USING(true)",
		);
		await assertRejects(
			() => db.transaction((tx) => tx.exec(sql)),
			Error,
			"conflicting access authority",
		);
	} finally {
		await db.close();
	}
});
