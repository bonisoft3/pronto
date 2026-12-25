import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readRootWitnesses } from "../../../libraries/mecha/packages/machine-test/app.ts";
import { checkSqlApp, type SqlAppReport } from "../../../libraries/mecha/packages/machine-test/check-sql.ts";
import { parseReportJson } from "../../../libraries/mecha/packages/machine-test/history.ts";
import { batterySeed } from "../../../libraries/mecha/packages/machine-test/seed.ts";
import { debugWitness, type Pipeline } from "./machine-replay.ts";
import { type VerifyStream, withStreamVerifier } from "./stream-verifier.ts";
import { declarations } from "../verification-files.ts";

export async function replayBattery(app: string, verify: VerifyStream, recorded?: SqlAppReport) {
	const pronto = fileURLToPath(new URL("../", import.meta.url));
	const report = recorded ??
		await checkSqlApp(resolve(app), pronto, resolve(pronto, "../omnishell"), await readRootWitnesses(app), {
			seed: batterySeed().seed,
		});
	const inputs = await declarations(app);
	const shell = JSON.parse(await Deno.readTextFile(resolve(app, ".pronto/shell/index.json")));
	const entities = Object.values(inputs.entities) as { table: string; access?: { scope: string } }[];
	const receipts = [];
	for (const { machine, roots, errors } of [...report.rowReports, ...report.reports]) {
		assert.deepEqual(errors, [], machine);
		const entity = inputs.machines[machine]?.entity;
		const source = inputs.entities[entity]?.table ?? entity;
		const targets = new Set<string>([
			source,
			...(shell.pipelines ?? []).filter((p: Pipeline) => p.from === source).map((p: Pipeline) => p.to),
		]);
		if (inputs.reducers[machine]?.public) targets.add(`${machine}_public`);
		for (const { table: relation } of entities.filter((e) => targets.has(e.table) && e.access?.scope === "public")) {
			let deliveries = 0;
			for (const [root, { coverage }] of roots.entries()) {
				assert.deepEqual(coverage.failures, [], machine);
				for (const witness of coverage.cases.keys()) {
					const selection = { machine, relation, root, witness };
					const tiers = await debugWitness(app, report, selection, verify);
					deliveries += tiers[0].steps.reduce((n, step) => n + step.deliveries.length, 0);
					receipts.push({ ...selection, tiers });
				}
			}
			assert.ok(deliveries, `no deliveries exercised for ${machine} on ${relation}`);
		}
	}
	assert.ok(receipts.length, "no machine witnesses with public projections");
	return receipts;
}

if (import.meta.main) {
	const [app, file] = Deno.args;
	assert.ok(app && Deno.args.length <= 2, "expected APP [SQL_COVERAGE_REPORT]");
	const report = file ? parseReportJson<SqlAppReport>(await Deno.readTextFile(file)) : undefined;
	await withStreamVerifier(async (verify) =>
		console.log(JSON.stringify(await replayBattery(app, verify, report), null, 2))
	);
}
