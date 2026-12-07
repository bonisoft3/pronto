import { assert, assertEquals, assertRejects } from "jsr:@std/assert@1.0.11";
import { emitFiles, paymentProgram } from "./effects-fixtures.ts";
import { ForkableDatabase } from "../../libraries/mecha/packages/machine-test/snapshot.ts";
import {
	coverReducer,
	replay,
} from "../../libraries/mecha/packages/machine-test/cases.ts";
import {
	rowClockSql,
	rowGraph,
	type RowMachine,
	RowSession,
} from "../../libraries/mecha/packages/machine-test/row-session.ts";

Deno.test("a row chart tour uses generated PostgreSQL triggers and refuses missing execution", async () => {
	const files = await emitFiles(
		paymentProgram({
			machine:
				`pending: on: pay: {target: "active", actions: effect: {op: "create", table: "audit", values: {event: "paid"}}}
    pending: after: "25": [{target: "expired", guard: "FALSE"}, {target: "expired"}]
    expired: type: "final"
    active: on: {refund: "pending", finish: "settled"}
    settled: type: "final"`,
		}).replace(/    effects: charge: \{[\s\S]*?\n    \}\n  \}/, "  }"),
	);
	const inputs = files[".pronto/check-inputs.json"].data as {
		machines: Record<string, RowMachine>;
	};
	const graph = rowGraph(inputs.machines.PaymentMachine);
	assertEquals(graph.unsupported, []);
	const db = await ForkableDatabase.create();
	const root = new RowSession(
		db,
		graph.spec,
		"payment",
		"status",
		{ id: "00000000-0000-0000-0000-000000000001" },
		"service",
		["audit"],
	);
	try {
		await db.use(async (d) =>
			d.exec(`CREATE ROLE service BYPASSRLS;
      CREATE TABLE audit(event text NOT NULL, large bigint DEFAULT 9007199254740993);
      CREATE TABLE payment(id uuid PRIMARY KEY, status text NOT NULL, total numeric, failure text);
      GRANT SELECT,UPDATE ON payment TO service;
      ${await Deno.readTextFile(
				new URL(
					"../../libraries/mecha/services/ticker/schedule.sql",
					import.meta.url,
				),
			)}
      ${files["services/database/migrations/010_machines.sql"].text}
      GRANT SELECT,INSERT,UPDATE ON public.machine_timer_tick TO service;
      ${rowClockSql(1000)}
      INSERT INTO payment(id,status,total,failure) VALUES ('00000000-0000-0000-0000-000000000001','pending',10,'');`)
		);
		const report = await coverReducer(graph.spec, root, { code: "fixture" });
		assertEquals(report.failures, []);
		assertEquals(report.gaps.map((gap) => gap.arrow), [
			'["pending","after:25",0]',
		]);
		assert(report.covered.includes('["pending","after:25",1]'));
		assertEquals(report.covered.length, 4);
		assert(
			report.cases.some((test) =>
				test.steps.some((step) =>
					(step.outcome.observation.rows as { audit: unknown[] }).audit.length >
						0
				)
			),
		);
		assert(
			report.cases.some((test) =>
				test.steps.some((step) =>
					JSON.stringify(step.outcome.observation.rows).includes(
						"9007199254740993",
					)
				)
			),
		);
		assertEquals((await root.observe()).rows, { audit: [] });
		for (const test of report.cases) {
			const session = await root.fork();
			try {
				await replay(test, session, {
					machine: graph.spec.name,
					code: "fixture",
				});
			} finally {
				await session.close();
			}
		}
		await db.use((d) =>
			d.exec('ALTER TABLE payment DISABLE TRIGGER "trg_payment_status_machine"')
		);
		await assertRejects(
			() =>
				root.step({ kind: "event", event: "pay", payload: { candidate: 0 } }),
			Error,
			"trigger is not enabled",
		);
	} finally {
		await root.close();
	}
});
