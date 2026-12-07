import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.11";
import {
	coverReducer,
	reducerGraph,
	replay,
} from "../../libraries/mecha/packages/machine-test/cases.ts";
import { coverAppReducer } from "../../libraries/mecha/packages/machine-test/app.ts";
import { ReducerSession } from "../../libraries/mecha/packages/machine-test/reducer-session.ts";
import { executeMecha } from "../omnishell/test/mecha-local.ts";
import { compileMechaReducer } from "./mecha-reducer.ts";
import { nestedFixture, terminal, timerFixture } from "./mecha-fixtures.ts";

Deno.test("a Postman tour covers real reducer arrows and replays concrete cases", async () => {
	const { spec, rules } = await timerFixture();
	spec.states.running.after!.turn = [spec.states.running.after!.turn[1]];
	const { source } = await compileMechaReducer(spec, rules, terminal);
	const root = await ReducerSession.initialize(
		spec,
		(input) => executeMecha(source, spec.fuel, input),
		{ turn_ms: 10 },
	);
	try {
		const report = await coverReducer(spec, root, {
			code: "fixture",
			actors: ["owner"],
		});
		assertEquals(report.failures, []);
		assertEquals(report.gaps, []);
		assertEquals(report.covered.length, 6);
		assert(
			report.cases.some((test) =>
				test.steps.some((step) => step.stimulus.kind === "timer")
			),
		);
		for (const test of report.cases) {
			const session = await root.fork();
			try {
				await replay(test, session, { machine: spec.name, code: "fixture" });
			} finally {
				await session.close();
			}
		}
		assertEquals((await root.observe()).phase, "running");
	} finally {
		await root.close();
	}
});

Deno.test("an unselected guarded timer candidate is a named gap, even when its event fired", async () => {
	const { spec, compiled } = await timerFixture();
	const root = await ReducerSession.initialize(
		spec,
		(input) => executeMecha(compiled.source, spec.fuel, input),
		{ turn_ms: 10 },
	);
	try {
		const report = await coverReducer(spec, root, {
			code: "fixture",
			actors: ["owner"],
		});
		assertEquals(report.failures, []);
		assert(
			report.gaps.some((gap) => gap.arrow === '["running","after:turn",0]'),
		);
		assert(report.covered.includes('["running","after:turn",1]'));
	} finally {
		await root.close();
	}
});

Deno.test("automatic and inherited transitions are observed with their declaring state's identity", async () => {
	const { spec, compiled } = await nestedFixture();
	const root = await ReducerSession.fromState(
		spec,
		(input) => executeMecha(compiled.source, spec.fuel, input),
		{ phase: "waiting", lifts: 0, timeouts: 0 },
	);
	try {
		const session = await root.fork();
		try {
			await session.step({
				kind: "event",
				event: "start",
				payload: {},
				actor: "owner",
			});
			const outcome = await session.step({
				kind: "event",
				event: "lift",
				payload: {},
				actor: "owner",
			});
			assert(
				outcome.trace.some((t) => t.state === "racing" && t.key === "lift"),
			);
			const graph = reducerGraph(spec);
			assert(
				graph.edges.some((e) =>
					e.action.state === "racing" && e.from === "racing.open"
				),
			);
		} finally {
			await session.close();
		}
	} finally {
		await root.close();
	}
});

Deno.test("a broken action fails generated execution and retains the failing stimulus", async () => {
	const { spec, rules } = await timerFixture();
	const { source } = await compileMechaReducer(
		spec,
		rules.replace(
			"invariant: () => true",
			"invariant: state => state.count === 0",
		),
		terminal,
	);
	const root = await ReducerSession.initialize(
		spec,
		(input) => executeMecha(source, spec.fuel, input),
		{ turn_ms: 10 },
	);
	try {
		const report = await coverReducer(spec, root, {
			code: "fixture",
			actors: ["owner"],
		});
		assert(
			report.failures.some((failure) =>
				failure.error.includes("state invariant failed")
			),
		);
		assert(report.gaps.length > 0);
	} finally {
		await root.close();
	}
});

Deno.test("app discovery retains initializer witnesses and refuses replay under another code identity", async () => {
	const { spec, rules } = await timerFixture();
	spec.states.running.after!.turn = [spec.states.running.after!.turn[1]];
	const { source } = await compileMechaReducer(spec, rules, terminal);
	const execute = (input: unknown) => executeMecha(source, spec.fuel, input);
	const report = await coverAppReducer(
		spec,
		{ source, engine: { sha256: "fixture" } },
		execute,
		{ roots: [{ payload: { turn_ms: 10 }, seats: ["owner"] }] },
	);
	assertEquals(report.errors, []);
	assertEquals(report.gaps, []);
	const root = await ReducerSession.initialize(
		spec,
		execute,
		report.roots[0].witness.payload,
		{ viewers: ["owner"] },
	);
	try {
		const test = report.roots[0].coverage.cases[0];
		await assertRejects(
			() => replay(test, root, { machine: spec.name, code: "another" }),
			Error,
			"code identity",
		);
		await replay(test, root, { machine: spec.name, code: "fixture" });
	} finally {
		await root.close();
	}
});

Deno.test("initializer crashes and fuel exhaustion surface as setup errors rather than rejected roots", async () => {
	const { spec, rules } = await timerFixture();
	const target =
		'initial: ({input}) => ({phase: "running", count: 0, turn_ms: input.turn_ms, expired_at: 0})';
	assert(rules.includes(target));
	const { source } = await compileMechaReducer(
		spec,
		rules
			.replace(
				target,
				'initial: ({input}) => { if (input.turn_ms === 1) { while (true) {} } return {phase: "running", count: 0, turn_ms: input.turn_ms, expired_at: 0}; }',
			)
			.replace("invariant: () => true", "invariant: state => state.turn_ms !== 2"),
		terminal,
	);
	const report = await coverAppReducer(
		spec,
		{ source, engine: { sha256: "fixture" } },
		(input) => executeMecha(source, 500, input),
		{
			roots: [
				{ payload: { turn_ms: 1 }, seats: ["owner"] },
				{ payload: { turn_ms: 2 }, seats: ["owner"] },
				{ payload: { turn_ms: 10 }, seats: ["owner"] },
			],
		},
	);
	assertEquals(report.rejectedRoots.length, 1);
	assertEquals(report.roots.length, 1);
	assert(report.errors.some((error) => error.includes("fuel limit exceeded")));
});
