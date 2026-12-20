import assert from "node:assert/strict";

const dir = new URL("./testdata/emit/checks", import.meta.url);

async function graph(expr: string) {
	const out = await new Deno.Command("cue", {
		args: ["export", ".", "-e", expr],
		cwd: dir,
		stdout: "piped",
		stderr: "piped",
	}).output();
	assert(out.success, new TextDecoder().decode(out.stderr));
	return JSON.parse(new TextDecoder().decode(out.stdout));
}

Deno.test("isolated checks keep their build assets without a live application", async () => {
	const result = await graph(`{
    isolated: {
      deps: _besideTargets["check-isolated"].deps
      base: _besideTargets["check-isolated"].dockerfile.from.ref
      hostAfter: _besideTargets["check-isolated"].entrypoint.after
      hostEnv: _besideTargets["check-isolated"].entrypoint.env
      composeDependsOn: _besideTargets["check-isolated"].compose.depends_on
      composeEnv: _besideTargets["check-isolated"].compose.environment
    }
    default: {
      hostAfter: _besideTargets["check-plain"].entrypoint.after
      hostEnv: _besideTargets["check-plain"].entrypoint.env
      composeDependsOn: _besideTargets["check-plain"].compose.depends_on
      composeEnv: _besideTargets["check-plain"].compose.environment
    }
    defaultTestBase: _besideTargets.test.dockerfile.from.ref
    generationTestBase: besideGenerationTestBase
    generationTestDeps: besideGenerationTestDeps
    databaseNeedsApplication: besideDatabaseNeedsApplication
  }`);

	assert.deepEqual(result.isolated.deps, [":browser", ":launch:outs"]);
	assert.equal(result.isolated.base, ":browser");
	assert.deepEqual(result.isolated.hostAfter, {});
	assert.equal(result.isolated.hostEnv.APP_URL, undefined);
	assert.equal(result.isolated.hostEnv.DOOR, undefined);
	assert.equal(result.isolated.hostEnv.ORIGIN, undefined);
	assert.deepEqual(result.isolated.composeDependsOn, {});
	assert.equal(result.isolated.composeEnv.APP_URL, undefined);
	assert.equal(result.isolated.composeEnv.DOOR, undefined);
	assert.equal(result.isolated.composeEnv.ORIGIN, undefined);

	assert.equal(result.default.hostAfter.launch, "healthy");
	assert.equal(result.default.hostEnv.APP_URL.prefix, "https://");
	assert.equal(result.default.hostEnv.DOOR.prefix, "http://");
	assert.equal(
		result.default.composeDependsOn["emit-launch"].condition,
		"service_healthy",
	);
	assert.equal(result.default.composeEnv.APP_URL, "https://caddy:8443");
	assert.equal(result.databaseNeedsApplication, true);
	assert.equal(result.defaultTestBase, ":build");
	assert.equal(result.generationTestBase, ":generate");
	assert.deepEqual(result.generationTestDeps, [":generate"]);
});
