import { assertEquals } from "jsr:@std/assert@1.0.11";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { driveProgram, wholeEntities } from "./drive-access-fixture.ts";
import { emitFiles } from "./effects-fixtures.ts";
import { compileDrive } from "./drive/compile.ts";
import { opaCommand } from "./rego.ts";

Deno.test("the shipped Drive predicates and role order match the policy", async () => {
	const source = new URL("./drive/", import.meta.url).pathname;
	const dir = await Deno.makeTempDir();
	try {
		const auth = join(dir, "authorization");
		await Deno.mkdir(auth);
		for (const name of ["policy.cue", "drive.rego", "drive_test.rego"]) {
			await Deno.copyFile(
				join(source, "authorization", name),
				join(auth, name),
			);
		}
		const check = await opaCommand(source, ["test", auth]).output();
		if (!check.success) {
			throw new Error(
				new TextDecoder().decode(check.stderr) +
					new TextDecoder().decode(check.stdout),
			);
		}
		await compileDrive(dir);
		for (const artifact of ["roles.json", "authorization/drive.json"]) {
			assertEquals(
				await Deno.readTextFile(join(dir, artifact)),
				await Deno.readTextFile(join(source, artifact)),
				artifact,
			);
		}
	} finally {
		await Deno.remove(dir, { recursive: true });
	}
});

Deno.test("the Drive fixture retains its released policy migration checksums", async () => {
	const files = await emitFiles(driveProgram());
	const sql = files[".pronto/database/migrations/006_policies.sql"].text;
	assertEquals(
		createHash("sha256").update(sql).digest("hex"),
		"74a6095117ff2e618870df70d56ad7a68d1d2b3e7a4dd396c4b20c502efdcce2",
	);
	// A kept edge directory refuses a release whose applied script changed.
	assertEquals(
		createHash("sha256").update(files[".pronto/database/migrations/806_read_reach.sql"].text).digest("hex"),
		"b91779b71d17577080c6cb668d5f4cb86cd261ad150f24c6c159f360c399055f",
	);
	const wholes = await emitFiles(driveProgram(wholeEntities));
	assertEquals(
		createHash("sha256").update(wholes[".pronto/database/migrations/806_read_reach.sql"].text).digest("hex"),
		"df0d963cf56dd8e178420ca87691262335bda12a4845688460977d86c611fdb3",
	);
});
