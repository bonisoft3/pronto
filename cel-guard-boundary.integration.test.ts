import assert from "node:assert/strict";
import {
	type Observation,
	type Recorded,
	type Stimulus,
	type Trace,
} from "../../libraries/mecha/packages/machine-test/cases.ts";
import {
	exerciseGuard,
	type GuardDeclaration,
	type GuardEvidence,
} from "../../libraries/mecha/packages/machine-test/guard-battery.ts";
import { generateGuard } from "./app-guard-generator.ts";
import type { TestDatabase } from "../../libraries/mecha/packages/machine-test/database.ts";
import { startNative } from "../../libraries/mecha/packages/machine-test/native.ts";
import {
	queryNativeZ3,
	verifyNativeZ3,
} from "../../libraries/mecha/packages/machine-test/native-execution-planner.ts";
import { resolveNativeZ3 } from "../../libraries/mecha/packages/machine-test/solver-execution-planner.ts";
import { ForkableDatabase } from "../../libraries/mecha/packages/machine-test/snapshot.ts";
import { parseCel } from "./cel.ts";
import { guardBoundary } from "./cel-guard-boundary.ts";
import { sqlCheck } from "./cel-emit.ts";
import { compileCortexRecipe, installCortexTraceSql } from "./cortex-machine.ts";
import { DATABASE } from "./mecha-fixtures.ts";

const guard = parseCel("this.amount > 0 && this.amount <= this.balance");
const phase = "open";
const observeBalance = (balance: number): Observation => ({ phase, state: { balance }, timers: [] });
const event = (event: string, amount: number): Stimulus => ({ kind: "event", event, payload: { amount } });
const withdrawalTrace = [{ state: phase, key: "withdraw", index: 0, from: phase, to: phase }];

function schema(condition: string) {
	const transition = compileCortexRecipe({
		field: "phase",
		state: phase,
		mode: "dispatch",
		states: { open: { entry: [], exit: [] } },
		transitions: [{
			event: "withdraw",
			target: phase,
			guard: condition,
			actions: ["NEW.balance := balance - amount;"],
		}],
	}, { trace: true });
	return `${installCortexTraceSql()}
    CREATE TABLE account(id int PRIMARY KEY, phase text NOT NULL, balance int NOT NULL, amount int NOT NULL);
    INSERT INTO account VALUES (1,'open',0,0);
    CREATE FUNCTION withdraw() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE balance int := OLD.balance; amount int := NEW.amount;
      cortex_event text := 'withdraw'; cortex_payload jsonb := to_jsonb(amount); cortex_changed int := 1;
    BEGIN ${transition} END $$;
    CREATE TRIGGER withdraw BEFORE UPDATE OF amount ON account FOR EACH ROW EXECUTE FUNCTION withdraw();`;
}

function account(db: TestDatabase) {
	const observe = async () => {
		const { rows: [row] } = await db.use((c) =>
			c.query<{ balance: number; phase: string }>("SELECT balance,phase FROM account WHERE id=1")
		);
		return { phase: row.phase, state: { balance: row.balance }, timers: [] };
	};
	return {
		observe,
		async step(input: Stimulus) {
			if (input.kind !== "event" || !["deposit", "withdraw"].includes(input.event)) {
				throw Error(
					"unknown account command",
				);
			}
			const { amount } = input.payload as { amount: number };
			const sql = input.event === "deposit" ? "balance=balance+$1" : "amount=$1";
			const result = await db.use((c) =>
				c.query(`UPDATE account SET ${sql} WHERE id=1 RETURNING id`, [amount])
			);
			const { rows: trace } = await db.use((c) =>
				c.query<Trace>(
					'DELETE FROM machine_test.cortex_trace RETURNING state,key,index,state AS "from",target AS "to"',
				)
			);
			return {
				kind: result.rows.length ? "accepted" as const : "rejected" as const,
				trace,
				observation: await observe(),
			};
		},
	};
}

Deno.test("generate adjacent withdrawal commands from a reached balance and replay their CEL expectations on both SQL hosts", async () => {
	const z3 = await resolveNativeZ3({ environment: "MECHA_Z3_EXECUTABLE", version: "4.15.4" });
	await verifyNativeZ3(z3);
	const sql = sqlCheck(guard, null);
	const identity = { machine: "account", code: sql };
	const deposit: Recorded = {
		stimulus: event("deposit", 37),
		outcome: { kind: "accepted", trace: [], observation: observeBalance(37) },
	};
	const local = await ForkableDatabase.create();
	try {
		await local.use((c) => c.exec(schema(sql)));
		const prefix = await local.fork();
		let balance: number;
		try {
			const reached = await account(prefix).step(deposit.stimulus);
			assert.deepEqual(reached, deposit.outcome);
			balance = reached.observation.state.balance;
		} finally {
			await prefix.close();
		}
		const solve: Parameters<typeof guardBoundary>[4] = (script, symbols) =>
			queryNativeZ3(z3.path, script, symbols);
		assert.deepEqual(await guardBoundary(guard, { balance }, "amount", -1, solve), {
			accepted: 1,
			rejected: 0,
		});
		assert.equal(await guardBoundary(guard, { balance: 0 }, "amount", 1, solve), null);
		assert.equal(await guardBoundary(guard, { balance: 2147483647 }, "amount", 1, solve), null);
		const pair = await guardBoundary(guard, { balance }, "amount", 1, solve);
		assert.deepEqual(pair, { accepted: 37, rejected: 38 });
		assert.ok(pair);
		const declaration: GuardDeclaration = {
			id: "withdrawal",
			machine: identity.machine,
			phase,
			event: "withdraw",
			index: 0,
			field: "amount",
			cel: "this.amount > 0 && this.amount <= this.balance",
			direction: 1,
			prefix: [deposit.stimulus],
		};
		function verify(root: TestDatabase, recorded?: GuardEvidence) {
			return exerciseGuard(
				declaration,
				identity.code,
				async () => {
					const fork = await root.fork();
					return { ...account(fork), close: () => fork.close() };
				},
				(g, row, stored) => generateGuard(g, row, solve, stored),
				recorded,
			);
		}
		const evidence = await verify(local);
		const [accepted, rejected] = evidence.cases.map((c) => c.steps[1].outcome);
		assert.deepEqual(accepted, { kind: "accepted", trace: withdrawalTrace, observation: observeBalance(0) });
		assert.deepEqual(rejected, { kind: "rejected", trace: [], observation: observeBalance(37) });
		const stored = JSON.parse(JSON.stringify(evidence));
		await verify(local, stored);
		const corrupt = structuredClone(stored);
		corrupt.cases[1].steps[1].stimulus.payload.amount = 39;
		await assert.rejects(() => verify(local, corrupt), /disagree with the declared CEL/);

		const native = await startNative(DATABASE);
		try {
			await native.database.use((c) => c.exec(schema(sql)));
			await verify(native.database, stored);
			// Both engines can agree on the same off-by-one defect.
			for (const host of [local, native.database]) {
				await host.use((c) =>
					c.exec(
						"DROP TABLE account; DROP FUNCTION withdraw();" +
							schema(sqlCheck(parseCel("this.amount > 0 && this.amount < this.balance"), null)),
					)
				);
				await assert.rejects(() => verify(host), /expected branch/);
				await assert.rejects(() => verify(host, stored), /replay diverged at step 1/);
			}
		} finally {
			await native.close();
		}
	} finally {
		await local.close();
	}
});
