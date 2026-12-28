import assert from "node:assert/strict";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkSqlApp, type SqlAppReport } from "../../../libraries/mecha/packages/machine-test/check-sql.ts";
import type { AfterReplayStep, Stimulus } from "../../../libraries/mecha/packages/machine-test/cases.ts";
import { parseReportJson } from "../../../libraries/mecha/packages/machine-test/history.ts";
import type { TestDatabase } from "../../../libraries/mecha/packages/machine-test/database.ts";
import { NativeDatabase } from "../../../libraries/mecha/packages/machine-test/native.ts";
import { ForkableDatabase } from "../../../libraries/mecha/packages/machine-test/snapshot.ts";
import { RowSession } from "../../../libraries/mecha/packages/machine-test/row-session.ts";
import { SqlSession } from "../../../libraries/mecha/packages/machine-test/sql-session.ts";
import { type Drain, drainSql } from "../../../libraries/mecha/packages/mecha-browser/drain-sql.ts";
import { createShapes } from "../../../libraries/mecha/packages/mecha-browser/shapes.ts";
import { observe, table } from "../bundle/recording-observer.ts";
import { openShape } from "./shape-reader.ts";
import { run, type StreamEvent, type VerifyStream, withStreamVerifier } from "./stream-verifier.ts";
import { declarations } from "../verification-files.ts";

const pronto = fileURLToPath(new URL("../", import.meta.url));
const omnishell = resolve(pronto, "../omnishell");
type RequestShape = (params: URLSearchParams) => Promise<Response>;
type Entity = { table: string; access: { scope: string }; fields: { name: string; type: string; pk?: boolean }[] };
type ShapeHost = (db: TestDatabase, name: string, resources: AsyncDisposableStack) => Promise<RequestShape>;

async function denoShape(db: TestDatabase, name: string): Promise<RequestShape> {
	assert.ok(db instanceof ForkableDatabase);
	const raw = await db.use((pg) => Promise.resolve(pg));
	const shapes = await createShapes({
		db: raw,
		tables: [name],
		serialize: (work) => db.use(work),
		fail: (error) => {
			throw error;
		},
	});
	return (params) =>
		shapes.serve(
			new Request(`http://cluster.local/electric/v1/shape?${params}`),
			() => Promise.resolve(["public:"]),
		);
}

async function dockerShape(
	db: TestDatabase,
	network: string,
	resources: AsyncDisposableStack,
): Promise<RequestShape> {
	assert.ok(db instanceof NativeDatabase);
	const compose = JSON.parse(
		await run("docker", ["compose", "-f", "compose.stream.yaml", "config", "--format", "json"]),
	);
	const image = compose.services.electric.image;
	const url = db.connectionUrl("machine-db", 5432);
	url.searchParams.set("sslmode", "disable");
	const container = await run("docker", [
		"run",
		"-d",
		"--network",
		network,
		"-p",
		"127.0.0.1::3000",
		"-e",
		"DATABASE_URL",
		"-e",
		"ELECTRIC_INSECURE=true",
		image,
	], { DATABASE_URL: url.href });
	resources.defer(async () => {
		await run("docker", ["rm", "-fv", container]);
	});
	const address = await run("docker", ["port", container, "3000/tcp"]);
	const base = `http://${address}`;
	const deadline = Date.now() + 60000;
	while (true) {
		try {
			const res = await fetch(base + "/v1/health", { signal: AbortSignal.timeout(3000) });
			await res.body?.cancel();
			// 202 is Electric still starting, when it can refuse a shape with a 503.
			if (res.status === 200) break;
		} catch (error) {
			if (!(error instanceof TypeError || error instanceof Deno.errors.Http)) throw error;
		}
		if (Date.now() >= deadline) throw new Error("Electric did not become healthy");
		await new Promise((done) => setTimeout(done, 200));
	}
	return (params) => fetch(`${base}/v1/shape?${params}`, { signal: AbortSignal.timeout(10000) });
}

type RunHost = (
	options: { native: boolean; nativeNetwork?: string },
	open: ShapeHost,
) => Promise<void>;

const hosts = {
	Deno: (exercise: RunHost) => exercise({ native: false }, denoShape),
	Docker: async (exercise: RunHost) => {
		const network = await run("docker", ["network", "create", `witness-${crypto.randomUUID()}`]);
		try {
			await exercise(
				{ native: true, nativeNetwork: network },
				(db, _name, resources) => dockerShape(db, network, resources),
			);
		} finally {
			await run("docker", ["network", "rm", network]);
		}
	},
};

export type Pipeline = { from: string; to: string; watermark?: string };
type Projection = { pipeline: Pipeline; drains: Drain[] };
type Checkpoint = {
	stimulus: Stimulus;
	outcome: string;
	phase: string;
	commits: { tx?: number; op: string; pk: string; before: unknown; after: unknown }[];
	deliveries: { tx?: number; op: string; pk: string; fields: Record<string, string> }[];
};
async function checkpoints(
	db: TestDatabase,
	request: RequestShape,
	entity: Entity,
	verify: VerifyStream,
	steps: Checkpoint[],
	projection?: Projection,
): Promise<AfterReplayStep> {
	async function settle() {
		if (!projection?.drains.length) return;
		await db.use((pg) =>
			pg.transaction(async (tx) => {
				await tx.exec(`SET LOCAL ROLE service; SELECT set_config('request.jwt.claims', '{"role":"service"}', true)`);
				for (const drain of projection.drains) await tx.exec(drainSql(drain));
			})
		);
	}
	await settle();
	await db.use((pg) => observe(pg, [...new Set([entity.table, ...(projection ? [projection.pipeline.from] : [])])]));
	const keys = entity.fields.filter((f) => f.pk);
	assert.equal(keys.length, 1, "shape replay requires one primary-key column");
	const primaryKey = keys[0].name;
	const shape = await openShape(entity.table, primaryKey, request);
	const txs = new Map<number, number>();
	const watermark = projection?.pipeline.watermark;
	const marks = new Map<string, string>();
	if (watermark) {
		for (
			const { value } of shape.snapshot.toSorted((a, b) =>
				String(a.value?.[primaryKey]).localeCompare(String(b.value?.[primaryKey]))
			)
		) {
			if (value?.[watermark] != null) marks.set(String(value[watermark]), `root:${value[primaryKey]}`);
		}
	}
	function fields(row: Record<string, string> | null) {
		if (!row || !watermark || row[watermark] == null) return row;
		const mark = marks.get(String(row[watermark]));
		assert.ok(mark, `unobserved source watermark ${row[watermark]}`);
		return { ...row, [watermark]: mark };
	}
	return async ({ stimulus, outcome }) => {
		if (projection) {
			const source = await db.use((pg) =>
				pg.query<{ xid: string }>(
					"SELECT DISTINCT xid::text FROM pronto_recording.events WHERE change->>'table' = $1 ORDER BY 1",
					[projection.pipeline.from],
				)
			);
			source.rows.forEach(({ xid }, i) => marks.set(xid, `step:${steps.length}:${i}`));
			if (source.rows.length) await settle();
		}
		const commits =
			(await db.use((pg) =>
				pg.query<StreamEvent & { before: Record<string, string> | null; after: Record<string, string> | null }>(
					`SELECT (xid % 4294967296)::float8 AS txid,
                  lower(change->>'op') AS op, coalesce(change->>'after',change->>'before')::jsonb->>($2::text) AS pk,
                  (SELECT jsonb_object_agg(key,value) FROM jsonb_each_text((change->>'before')::jsonb) WHERE key = ANY($1)) AS before,
                  (SELECT jsonb_object_agg(key,value) FROM jsonb_each_text((change->>'after')::jsonb) WHERE key = ANY($1)) AS after
                  FROM pronto_recording.events WHERE change->>'table' = $3 ORDER BY seq`,
					[entity.fields.map((f) => f.name), primaryKey, entity.table],
				)
			)).rows;
		const changes = await shape.changes(commits.length);
		if (commits.length || changes.length) await verify(commits, changes.map((c) => c.event));
		for (const { txid } of commits) if (!txs.has(txid)) txs.set(txid, txs.size + 1);
		const deliveries = changes.map(({ event, value }) => {
			const values = Object.fromEntries(
				entity.fields.filter((f) => Object.hasOwn(value, f.name)).map(
					(f) => {
						const v = value[f.name];
						if (f.type === "bool" && v != null) {
							assert.ok(["t", "true", "f", "false"].includes(v), "invalid shape boolean");
							return [f.name, String(v === "t" || v === "true")];
						}
						return [f.name, v];
					},
				),
			);
			return { tx: txs.get(event.txid), op: event.op, pk: event.pk, fields: fields(values)! };
		});
		steps.push({
			stimulus,
			outcome: outcome.kind,
			phase: outcome.observation.phase,
			commits: commits.map(({ txid, ...row }) => ({
				...row,
				tx: txs.get(txid),
				before: fields(row.before),
				after: fields(row.after),
			})),
			deliveries,
		});
		await db.use((pg) => pg.exec("DELETE FROM pronto_recording.events"));
	};
}

export type Selection = { machine: string; root: number; witness: number; through?: number; relation: string };
export async function debugWitness(app: string, report: SqlAppReport, selection: Selection, verify: VerifyStream) {
	const { machine, root, witness, relation } = selection;
	table(relation);
	const inputs = await declarations(app);
	const entity = Object.values(inputs.entities as Record<string, Entity>).find((e) => e.table === relation);
	assert.equal(entity?.access.scope, "public", "select a public-scope projection");
	const shell = JSON.parse(await Deno.readTextFile(resolve(app, ".pronto/shell/index.json")));
	const cluster = JSON.parse(await Deno.readTextFile(resolve(app, ".pronto/cluster.json")));
	const machineEntity = inputs.machines[machine]?.entity;
	const source = inputs.entities[machineEntity]?.table ?? machineEntity;
	const pipeline = ((shell.pipelines ?? []) as Pipeline[]).find((p) => p.from === source && p.to === relation);
	const projection = pipeline &&
		{ pipeline, drains: ((cluster.drains ?? []) as Drain[]).filter((d) => d.on.includes(source)) };
	const selected = structuredClone(report);
	const matches = [...selected.reports, ...selected.rowReports].filter((r) => r.machine === machine);
	assert.equal(matches.length, 1, `expected one report for ${machine}`);
	const machineReport = matches[0], selectedRoot = machineReport.roots[root];
	const test = selectedRoot?.coverage.cases[witness];
	assert.ok(test, `unknown root ${root} or witness ${witness}`);
	const through = selection.through ?? test.steps.length;
	assert.ok(Number.isSafeInteger(through) && through >= 0 && through <= test.steps.length, "invalid prefix");
	test.steps = test.steps.slice(0, through);
	selectedRoot.coverage.cases = [test];
	machineReport.roots.splice(root + 1);
	machineReport.roots.splice(0, root);
	const results: { tier: string; steps: Checkpoint[] }[] = [];
	const failures: Error[] = [];
	for (const [tier, start] of Object.entries(hosts)) {
		const steps: Checkpoint[] = [];
		let runs = 0;
		try {
			await start(async (options, open) => {
				const checked = await checkSqlApp(resolve(app), pronto, omnishell, {}, {
					...options,
					replay: selected,
					witness: {
						machine,
						observeReplay: async (session, resources) => {
							runs++;
							assert.ok(session instanceof SqlSession || session instanceof RowSession);
							const request = await open(session.db, relation, resources);
							return checkpoints(session.db, request, entity, verify, steps, projection);
						},
					},
				});
				const result = [...checked.reports, ...checked.rowReports][0];
				assert.deepEqual(result.errors, []);
				assert.deepEqual(result.roots.flatMap((r) => r.coverage.failures), []);
				assert.equal(runs, 1, "witness did not run exactly once");
				if (results.length) assert.deepEqual(steps, results[0].steps, "host delivery divergence");
				results.push({ tier, steps });
			});
		} catch (cause) {
			failures.push(new Error(`${tier} ${machine} root ${root} witness ${witness}`, { cause }));
		}
	}
	if (failures.length) throw new AggregateError(failures, "machine witness replay failed");
	return results;
}

if (import.meta.main) {
	const [app, file, machine, root, witness, relation, prefix] = Deno.args;
	if (!relation || Deno.args.length > 7 || (prefix !== undefined && !/^--through=(0|[1-9]\d*)$/.test(prefix))) {
		throw new Error("expected APP REPORT MACHINE ROOT_INDEX CASE_INDEX PUBLIC_TABLE [--through=N]");
	}
	const report = parseReportJson<SqlAppReport>(await Deno.readTextFile(file));
	await withStreamVerifier(async (verify) => {
		console.log(
			JSON.stringify(
				await debugWitness(app, report, {
					machine,
					root: Number(root),
					witness: Number(witness),
					relation,
					through: prefix ? Number(prefix.slice(10)) : undefined,
				}, verify),
				null,
				2,
			),
		);
	});
}
