import {
	deepStrictEqual as assertEquals,
	ok as assert,
} from "node:assert/strict";
import {
	createDeliveryMachine,
	createEffectMachine,
} from "../../libraries/mecha/packages/machine-test/effect-machine.ts";
import { defineDenoSuite } from "../../libraries/mecha/packages/machine-test/battery-deno.ts";
import { compileMechaReducer, type MechaReducerMachine } from "./mecha-reducer.ts";
import { instrument } from "@bonisoft3/omnishell/instrument.ts";
import ses from "@bonisoft3/omnishell/interpreter/vendor/ses.umd.min.js" with {
	type: "text",
};
import { mechaExecutor } from "@bonisoft3/omnishell/test/mecha-local.ts";
import type { MechaCompiler } from "../../libraries/mecha/packages/machine-test/effect-machine.ts";

// The compiler an app hands the effect machines (snapcards' tests/mecha-compiler.ts),
// built here because only a test may reach pronto's sibling trees.
const mechaCompiler: MechaCompiler<MechaReducerMachine> = async (spec, rules) => {
	const reduced = await compileMechaReducer(spec, rules, { instrument, ses });
	const run = await mechaExecutor(reduced.source, spec.fuel);
	const hash = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(reduced.source),
	);
	return {
		code: Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join(""),
		execute: async (input: unknown) => await run(input),
	};
};

const testCase = defineDenoSuite({ id: "mecha/effect-delivery-framework", host: "reducer", origin: "authored" });

testCase("delivery faults are compiled Mecha arrows and forks remain isolated", async () => {
	const root = await createDeliveryMachine(mechaCompiler, "webhook");
	try {
		const branch = await root.fork();
		try {
			const fault = await root.drop();
			assertEquals(fault.trace, [{
				state: "active",
				key: "drop",
				index: 0,
				from: "active",
				to: "active",
			}]);
			assertEquals((await root.observe()).phase, "active");
			assertEquals((await branch.observe()).state, {
				phase: "active",
				passed: 0,
				dropped: 0,
				duplicated: 0,
				held: 0,
				released: 0,
				pending: 0,
			});
			assert(/^[a-f0-9]{64}$/.test(root.code));
			assertEquals(branch.code, root.code);
		} finally {
			await branch.close();
		}
	} finally {
		await root.close();
	}
});

testCase("a healed delivery channel accepts only repeated passes after its queue drains", async () => {
	const delivery = await createDeliveryMachine(mechaCompiler, "request");
	try {
		await delivery.hold();
		await delivery.heal();
		assertEquals((await delivery.release()).kind, "accepted");
		assertEquals((await delivery.pass()).kind, "accepted");
		const rejected = await delivery.step({
			kind: "event",
			event: "duplicate",
			payload: {},
		});
		assertEquals(rejected.kind, "rejected");
		assertEquals((await delivery.observe()).state, {
			phase: "healed",
			passed: 1,
			dropped: 0,
			duplicated: 0,
			held: 1,
			released: 1,
			pending: 0,
		});
	} finally {
		await delivery.close();
	}
});

testCase("holding records only a count while the harness owns queued deliveries", async () => {
	const delivery = await createDeliveryMachine(mechaCompiler, "response");
	try {
		await delivery.hold();
		await delivery.hold();
		assertEquals((await delivery.observe()).state, {
			phase: "holding",
			passed: 0,
			dropped: 0,
			duplicated: 0,
			held: 2,
			released: 0,
			pending: 2,
		});
		const released = await delivery.release();
		assertEquals(released.trace[0].key, "release");
		assertEquals((await delivery.observe()).phase, "holding");
	} finally {
		await delivery.close();
	}
});

testCase("compiler cache eviction leaves active sessions and their forks usable", async () => {
	const root = await createDeliveryMachine(mechaCompiler, "request");
	try {
		const empty = { type: "object" as const, fields: {} };
		const state = {
			type: "object" as const,
			fields: {
				phase: { type: "string" as const, maxLength: 5, values: ["ready"] },
			},
		};
		for (let index = 0; index < 33; index++) {
			const machine = await createEffectMachine(
				mechaCompiler,
				{
					name: `eviction_${index}`,
					version: 1,
					fuel: 1000,
					initial: "ready",
					initialize: { reduce: "initial", input: empty },
					state,
					view: state,
					events: { pass: { tier: "mecha", payload: empty } },
					states: { ready: { final: false, on: { pass: {} } } },
				},
				'return {initial: () => ({phase:"ready"}), invariant: () => true, project: state => state};',
			);
			await machine.close();
		}
		const branch = await root.fork();
		try {
			assertEquals((await root.drop()).kind, "accepted");
			assertEquals(
				(await branch.step({ kind: "event", event: "pass", payload: {} })).kind,
				"accepted",
			);
			assertEquals(branch.code, root.code);
		} finally {
			await branch.close();
		}
	} finally {
		await root.close();
	}
});
