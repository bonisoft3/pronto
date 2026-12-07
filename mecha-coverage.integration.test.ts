import { installEngines } from "../../libraries/mecha/packages/mecha-edge/src/machines.ts";
import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.11";
import {
	coverReducer,
	replay,
} from "../../libraries/mecha/packages/machine-test/cases.ts";
import type { TestDatabase } from "../../libraries/mecha/packages/machine-test/database.ts";
import { startNative } from "../../libraries/mecha/packages/machine-test/native.ts";
import { ForkableDatabase } from "../../libraries/mecha/packages/machine-test/snapshot.ts";
import {
	SqlSession,
	traceSql,
} from "../../libraries/mecha/packages/machine-test/sql-session.ts";
import { workerdFactory } from "../../libraries/mecha/packages/machine-test/workerd.ts";
import { mechaExecutor } from "../omnishell/test/mecha-local.ts";
import { browserTier } from "../../libraries/mecha/packages/mecha-browser/fence.ts";
import { compileMechaReducer, mechaProtocol } from "./mecha-reducer.ts";
import { compileMechaPorts } from "./mecha-ports.ts";
import {
	DATABASE,
	ROOT,
	surface,
	terminal,
	timerFixture,
	uuid,
} from "./mecha-fixtures.ts";

Deno.test("Postman cases execute and replay through generated SQL commands and ticker delivery", async () => {
	const { spec, rules } = await timerFixture();
	spec.states.running.after!.turn = [spec.states.running.after!.turn[1]];
	const compiled = await compileMechaReducer(spec, rules, terminal);
	const refused = await compileMechaReducer(
		{
			...spec,
			mecha: {
				locks: "",
				transitions: [{
					phase: "running",
					event: "nudge",
					requires: [{ sql: "false", reason: "held" }],
					sql: "",
				}],
			},
		},
		rules,
		terminal,
	);
	const broken = await compileMechaReducer(
		{
			...spec,
			mecha: {
				locks: "",
				transitions: [{
					phase: "running",
					event: "nudge",
					sql:
						"INSERT INTO public.proof_effect VALUES (1); RAISE EXCEPTION 'injected SQL failure';",
				}],
			},
		},
		rules,
		terminal,
	);
	const proveCommit = async (base: TestDatabase) => {
		for (
			const [migration, failure] of [[refused.sql, false], [
				broken.sql,
				true,
			]] as const
		) {
			const branch = await base.fork();
			const session = new SqlSession(branch, spec, uuid(1), { owner: uuid(2) });
			try {
				await branch.use((d) =>
					d.exec(
						"CREATE TABLE proof_effect(id integer);" + browserTier(migration),
					)
				);
				const before = await session.observe();
				const step = () =>
					session.step({
						kind: "event",
						event: "nudge",
						payload: {},
						actor: "owner",
					});
				if (failure) await assertRejects(step, Error, "injected SQL failure");
				else {
					const outcome = await step();
					assertEquals(outcome.kind, "rejected");
					assertEquals(outcome.reason, "held");
					assertEquals(outcome.trace, []);
				}
				assertEquals(await session.observe(), before);
				assertEquals(
					(await branch.use((d) => d.query("SELECT * FROM proof_effect"))).rows,
					[],
				);
			} finally {
				await session.close();
			}
		}
	};
	const factory = await workerdFactory(
		new URL(
			"../../libraries/mecha/packages/pglite-workerd/dist/",
			import.meta.url,
		),
		{
			[spec.name]: await mechaExecutor(compiled.source, spec.fuel),
		},
	);
	const db = await ForkableDatabase.create({}, factory);
	const root = new SqlSession(db, spec, uuid(1), { owner: uuid(2) });
	try {
		const timers = await Deno.readTextFile(
			new URL("libraries/mecha/services/ticker/schedule.sql", ROOT),
		) + "\n" +
			await Deno.readTextFile(
				new URL("libraries/mecha/services/ticker/machine-timers.sql", ROOT),
			);
		await db.use((d) =>
			d.exec(
				`CREATE ROLE anon; CREATE ROLE app_user; CREATE ROLE service BYPASSRLS;
      CREATE FUNCTION public.auth_uid() RETURNS uuid LANGUAGE sql AS $$SELECT (current_setting('request.jwt.claims', true)::jsonb->>'sub')::uuid$$;
      ${timers}
      GRANT SELECT,INSERT,UPDATE ON public.machine_timer_tick TO service;
      ${surface(spec.name)}
      ${browserTier(compiled.sql)}
      ${browserTier(compileMechaPorts({ [spec.name]: spec }))}`,
			)
		);
		await db.use((d) => installEngines(d, { [spec.name]: { protocol: mechaProtocol(spec) } }));
		await db.use((d) =>
			d.exec(`
      ${traceSql(spec.name)}
      SELECT hybrid_${spec.name}.spawn('${
				uuid(1)
			}', '{"turn_ms":10}', '{"owner":"${uuid(2)}"}');`)
		);
		assertEquals(
			(await db.use((d) =>
				d.query(
					"SELECT has_function_privilege('app_user', $1, 'EXECUTE') AS allowed",
					[`hybrid_${spec.name}.engine(jsonb)`],
				)
			)).rows,
			[{ allowed: false }],
		);
		const report = await coverReducer(spec, root, {
			code: compiled.engine,
			actors: ["owner"],
		});
		assertEquals(report.failures, []);
		assertEquals(report.gaps, []);
		assertEquals(report.covered.length, 6);
		for (const test of report.cases) {
			const session = await root.fork();
			try {
				await replay(test, session, {
					machine: spec.name,
					code: compiled.engine,
				});
			} finally {
				await session.close();
			}
		}
		assertEquals((await root.observe()).state, {
			phase: "running",
			count: 0,
			turn_ms: 10,
			expired_at: 0,
		});
		await proveCommit(db);
		const host = await startNative(DATABASE);
		const native = host.database;
		const nativeRoot = new SqlSession(native, spec, uuid(1), {
			owner: uuid(2),
		});
		try {
			await native.use((d) =>
				d.exec(
					`CREATE ROLE anon; CREATE ROLE app_user; CREATE ROLE service BYPASSRLS;
          CREATE FUNCTION public.auth_uid() RETURNS uuid LANGUAGE sql AS $$SELECT (current_setting('request.jwt.claims', true)::jsonb->>'sub')::uuid$$;
          ${timers}
      GRANT SELECT,INSERT,UPDATE ON public.machine_timer_tick TO service;
          ${surface(spec.name)}
          ${compiled.sql}
          ${compileMechaPorts({ [spec.name]: spec })}
          ${traceSql(spec.name)}
          SELECT hybrid_${spec.name}.spawn('${
						uuid(1)
					}', '{"turn_ms":10}', '{"owner":"${uuid(2)}"}');`,
				)
			);
			for (const test of report.cases) {
				const session = await nativeRoot.fork();
				try {
					await replay(test, session, {
						machine: spec.name,
						code: compiled.engine,
					});
				} finally {
					await session.close();
				}
			}
			await proveCommit(native);
		} finally {
			await host.close();
		}
	} finally {
		await root.close();
	}
});
