import { assertEquals } from "jsr:@std/assert@1.0.11";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { driveProgram } from "./drive-access-fixture.ts";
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

Deno.test("the Drive fixture retains its released policy migration checksum", async () => {
	const files = await emitFiles(driveProgram());
	const sql = files[".pronto/database/migrations/006_policies.sql"].text;
	assertEquals(
		createHash("sha256").update(sql).digest("hex"),
		"74a6095117ff2e618870df70d56ad7a68d1d2b3e7a4dd396c4b20c502efdcce2",
	);
});
