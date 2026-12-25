import { replayBattery } from "./battery-replay.ts";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { checkSqlApp, type SqlAppReport } from "../../../libraries/mecha/packages/machine-test/check-sql.ts";
import { readRootWitnesses } from "../../../libraries/mecha/packages/machine-test/app.ts";
import { parseReportJson, reportJson } from "../../../libraries/mecha/packages/machine-test/history.ts";
import { debugWitness } from "./machine-replay.ts";
import { withStreamVerifier } from "./stream-verifier.ts";

Deno.test("Apex Run's generated presence witness publishes the racer until the lease expires", async () => {
	const path = (s: string) => fileURLToPath(new URL(s, import.meta.url));
	const app = path("../../../apps/apexrun/");
	const generated = await checkSqlApp(app, path("../"), path("../../omnishell"), await readRootWitnesses(app), {
		seed: "replay-demo",
	});
	const report = parseReportJson<SqlAppReport>(reportJson(generated));
	const selection = {
		machine: "apexrun_presence",
		root: 0,
		witness: 0,
		relation: "apexrun_presence_public",
		through: 4,
	};
	await withStreamVerifier(async (verify) => {
		const results = await debugWitness(app, report, selection, verify);
		assert.deepEqual(results.map((result) => result.tier), ["Deno", "Docker"]);
		for (const { steps } of results) {
			assert.equal(steps.length, selection.through);
			assert.deepEqual(steps.map((s) => s.phase), ["hidden", "hidden", "visible", "visible"]);
			assert.deepEqual(steps.map((s) => s.deliveries.map((d) => [d.op, d.fields.name])), [[], [], [[
				"insert",
				"a",
			]], [["delete", "a"]]]);
			assert.deepEqual(steps.map((s) => s.commits.map((c) => c.op)), [[], [], ["insert"], ["delete"]]);
		}
		const machine = report.reports.find((r) => r.machine === selection.machine)!;
		machine.roots[0].coverage.cases[0].steps[2].outcome.observation.phase = "hidden";
		await assert.rejects(debugWitness(app, report, selection, verify), (error: AggregateError) => {
			assert.equal(error.errors.length, 2);
			for (const failure of error.errors) assert.match(failure.cause.message, /replay diverged at step 2/);
			return true;
		});
	});
});

Deno.test("RealWorld's battery publishes the favorite count and index on both tiers", async () => {
	const app = fileURLToPath(new URL("../../../apps/realworld/", import.meta.url));
	await withStreamVerifier(async (verify) => {
		const receipts = await replayBattery(app, verify);
		assert.deepEqual(receipts.map((r) => r.relation).sort(), ["article_stats", "favorite_index"]);
		for (const { relation, tiers } of receipts) {
			assert.deepEqual(tiers.map((r) => r.tier), ["Deno", "Docker"]);
			for (const { steps } of tiers) {
				assert.deepEqual(steps.map((s) => s.phase), ["active", "withdrawn"]);
				if (relation === "article_stats") {
					assert.deepEqual(
						steps.flatMap((s) => s.commits.map((c) => c.before && (c.before as Record<string, string>).favorite_count)),
						["0", "1"],
					);
				}
				const field = relation === "article_stats" ? "favorite_count" : "active";
				assert.deepEqual(
					steps.map((s) => s.deliveries.map((d) => d.fields[field])),
					relation === "article_stats" ? [["1"], ["0"]] : [["true"], ["false"]],
				);
			}
		}
	});
});
