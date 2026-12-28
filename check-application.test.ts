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

Deno.test("screen and machine batteries keep their respective lock owners", async () => {
	const { screen, machine, custom } = await graph("_batteries");
	assert.match(screen.flags, /path join test deno[.]lock\) --frozen$/);
	assert.equal(screen.warm.tree, "omnishell");
	assert.equal(screen.warm.lock, "test/deno.lock");
	assert.deepEqual(machine.configs, [
		"$mecha packages machine-test deno.json",
		"$omnishell test deno.json",
	]);
	for (const battery of [machine, custom]) {
		assert.equal(
			battery.flags,
			`--no-config --import-map ${battery.imports} --lock tests/deno.lock --frozen`,
		);
		for (const config of battery.configs) {
			assert(battery.imports.includes(`[${config}]`));
		}
	}
});

Deno.test("broad application inputs exclude checkout bindings and test reports", async () => {
	const inputs = await graph(`[for name in ["generate", "test"] {
		[for _, entry in _besideTargets[name].srcs.defaultExclude if entry != null {entry.glob}]
	}]`);
	for (const globs of inputs) {
		assert(globs.includes("bayt.local.json"));
		for (const report of [
			"batteries/**",
			"mecha-*.json",
			"screen-guard-boundaries*.json",
		]) {
			assert(globs.includes(`.pronto/development/${report}`));
		}
	}
});

Deno.test("compiled screen checks track emitted routes and guard fixtures", async () => {
	const checks = await graph(`{for name in ["machines", "battery", "screenGuardBoundaries"] {
		(name): _batteryLoop.surface.checks[name].unit
	}}`);
	for (const name of ["machines", "battery", "screenGuardBoundaries"]) {
		const unit = checks[name];
		assert.equal(unit.deps, false);
		assert(unit.srcs.includes(".pronto/shell/**"));
		assert(unit.srcs.includes(".pronto/check-inputs.json"));
		assert.equal(unit.srcs.includes("shell/**"), name !== "battery");
		if (name === "battery") {
			assert(unit.srcs.includes("shell/screens/board.html"));
			assert(unit.srcs.includes("shell/handlers/submit.js"));
			assert(!unit.srcs.includes(".pronto/verification/**"));
		}
		assert.equal(unit.srcs.includes("tests/mecha-corpus.json"), name === "screenGuardBoundaries");
		assert.equal(unit.srcs.includes("tests/machine-scenarios.json"), name === "screenGuardBoundaries");
	}
});

Deno.test("test suites fingerprint their own inputs without build edges or Docker stages", async () => {
	const { checks, targets, docker, serverRule } = await graph(`{
		checks: _testSuites.checks
		serverRule: (_loop & {surface: checks: server: _testSuites.checks.server}).surface.sayYaml.say.integrate.rulemap.server.cmds[0]
		targets: _testSuites.targets
		docker: [for k, _ in _suiteRender.docker.dockerfiles {k}]
	}`);
	assert.deepEqual(docker, []);
	assert.deepEqual(checks.reducer.unit, {
		target: "test-reducer",
		files: ["tests/reducer.ts"],
		env: ["BATTERY_REPORT_DIR"],
		seeded: true,
	});
	assert.deepEqual(targets.test.srcs.env, [
		"BATTERY_REPORT_DIR",
		"MISE_ENV",
	]);
	const dir = await Deno.makeTempDir();
	try {
		await Deno.writeTextFile(
			`${dir}/bayt-task.nu`,
			"export def --wrapped main [target, --generate, ...args] { [$target $generate $args $env.GITHUB_SHA?] | to json -r }",
		);
		assert.equal(serverRule.use, "mise:github:bonisoft3/bayt//stacks/sayt/bayt-task.nu");
		for (const name of ["reducer", "sql", "server"]) {
			const cmd = name === "server"
				? `use bayt-task.nu; ${serverRule.do}`
				: checks[name].cmds[0];
			const selectors = ["--filter", "a b", "--generate", "--help"];
			const result = await new Deno.Command("nu", {
				args: [
					"--no-config-file",
					"-c",
					`${cmd} --filter 'a b' --generate --help`,
				],
				cwd: dir,
				env: { BATTERY_SEED: "pr-1", GITHUB_SHA: "revision" },
			}).output();
			assert(result.success, new TextDecoder().decode(result.stderr));
			assert.deepEqual(JSON.parse(new TextDecoder().decode(result.stdout)), [
				`${checks[name].verb}-${name}`,
				false,
				name === "sql" ? [] : selectors,
				name === "sql" ? "revision" : null,
			]);
		}
	} finally {
		await Deno.remove(dir, { recursive: true });
	}
	assert.equal(checks.server.verb, "integrate");
	assert.equal(checks.server.unit, undefined);
	const server = targets["integrate-server"];
	assert.equal(server.cache.test, true);
	assert.deepEqual(server.srcs.env, ["BATTERY_SEED", "GITHUB_SHA", "PORT"]);
	const reducer = targets["test-reducer"];
	assert.deepEqual(reducer.deps, []);
	assert.deepEqual(reducer.taskfile, {});
	assert.deepEqual(reducer.srcs.globs, [
		".mise.toml",
		"mise.lock",
		"[m]ise.local.toml",
		"tests/reducer.ts",
		"tests/shared.ts",
		".pronto/verification/reducer/**",
		".pronto/shell/**",
		"messages/**",
		"shell/screens/board.css",
		"shell/screens/board.html",
	]);
	assert.deepEqual(reducer.srcs.env, [
		"BATTERY_SEED",
		"GITHUB_SHA",
		"BATTERY_REPORT_DIR",
	]);
	assert.match(reducer.cmd.builtin.do, /SAYT_TASK_ARGS/);
	const sql = targets["test-sql"];
	assert.equal(checks.sql.unit.seeded, false);
	assert.deepEqual(sql.srcs.env, ["MISE_ENV", "BATTERY_REPORT_DIR"]);
	assert.equal(sql.cmd.builtin.do, "nu probe.nu sql");
});
