import { declarations } from "./verification-files.ts";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { emitCortexCoverageSql } from "./cortex-coverage.ts";

Deno.test("Cortex coverage requires versioned inputs and effects", async () => {
	const app = await Deno.makeTempDir();
	try {
		await Deno.mkdir(`${app}/.pronto`);
		for (const input of [
			{ version: 1, machines: [] },
			{ version: 2, machines: {} },
			{ version: 2, reducerCases: {} },
			{ version: 3, machines: {} },
		]) {
			await Deno.writeTextFile(
				`${app}/.pronto/check-inputs.json`,
				JSON.stringify({ ...input, effects: {}, entities: {} }),
			);
			await assert.rejects(() => emitCortexCoverageSql(app, app), /invalid checker inputs/);
		}
		await Deno.writeTextFile(
			`${app}/.pronto/check-inputs.json`,
			JSON.stringify({ version: 1, machines: {}, entities: {} }),
		);
		await assert.rejects(
			() => emitCortexCoverageSql(app, app),
			/Cortex coverage requires effects in \.pronto\/check-inputs\.json/,
		);
		await Deno.writeTextFile(
			`${app}/.pronto/check-inputs.json`,
			JSON.stringify({ version: 1, machines: {}, entities: {}, effects: {} }),
		);
		assert.deepEqual(await emitCortexCoverageSql(app, app), {
			sql: "",
			productionSql: "",
			traces: [],
			cells: [],
			compatibility: "",
		});
	} finally {
		await Deno.remove(app, { recursive: true });
	}
});

Deno.test("Cortex coverage emission preserves production SQL and exports exact arrow identities", async () => {
	const root = fileURLToPath(new URL("../../", import.meta.url));
	const emitted = await emitCortexCoverageSql(
		`${root}/apps/snapcards`,
		fileURLToPath(new URL("./", import.meta.url)),
	);
	const input = await declarations(`${root}/apps/snapcards`);
	const machines = Object.values(
		input.machines as Record<string, {
			name: string;
			entity: string;
			cortex?: unknown;
		}>,
	).filter((machine) =>
		machine.cortex && input.entities[machine.entity]?.server
	).map((machine) => machine.name);
	assert.deepEqual(
		[...new Set(emitted.traces.map((trace) => trace.machine))],
		machines,
	);
	assert.deepEqual(
		[...new Set(emitted.cells.map((cell) => JSON.parse(cell.key)[0]))],
		machines,
	);
	assert.equal(new Set(emitted.traces.map((trace) => trace.machine)).size, 5);
	assert.ok(emitted.sql.includes("machine_test.cortex_trace"));
	assert.ok(emitted.sql.includes("machine_test.cortex_read("));
	assert.ok(emitted.cells.length > 0);
	assert.equal(
		new Set(emitted.cells.map((cell) => JSON.parse(cell.key)[0])).size,
		5,
	);
	assert.equal(
		new Set(emitted.cells.map((cell) => cell.key)).size,
		emitted.cells.length,
	);
	assert.equal(emitted.compatibility.includes("@PRONTO_XSTATE"), false);
	assert.equal(
		emitted.productionSql.includes("machine_test.cortex_read"),
		false,
	);
	assert.equal(
		emitted.productionSql.includes("machine_test.cortex_trace"),
		false,
	);
	assert.ok(emitted.traces.some((trace) => trace.key === "invoke:error"));
	for (const trace of emitted.traces) {
		assert.equal(Number.isInteger(trace.index), true);
		assert.equal(trace.field.length > 0, true);
	}
});
