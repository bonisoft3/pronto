import { withBrowser } from "../../omnishell/interpreter/smoke-browser.js";
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { PUBLIC_WHERE } from "../../../libraries/mecha/packages/client/src/public-where.ts";
import type { SqlAppReport } from "../../../libraries/mecha/packages/machine-test/check-sql.ts";
import { parseReportJson } from "../../../libraries/mecha/packages/machine-test/history.ts";
import { openShape } from "./shape-reader.ts";
import { type CountHistory, type VerifyStream, withStreamVerifier } from "./stream-verifier.ts";
import { declarations } from "../verification-files.ts";

type Command = {
	event: string;
	phase: string;
	active: boolean;
	retractedAt: string | null;
	fault?: "drop-committed-reply";
};
type Row = Record<string, string | number | null>;
type CountFold = {
	name: string;
	from: string;
	to: string;
	key: string;
	projects: string;
	watermark: string;
	dedupe: string[];
	retracted: string;
	evidence: { column: string; worth: string };
};

async function exercise(
	base: string,
	fold: CountFold,
	phase: string,
	pk: string,
	owner: string,
	group: string,
	commands: Command[],
	config: Record<string, unknown>,
	verify: VerifyStream,
) {
	const request = async (path: string, token?: string, method = "GET", body?: Row) => {
		const response = await fetch(new URL(path, base), {
			method,
			headers: {
				"content-type": "application/json",
				Prefer: "return=representation",
				...(token && { Authorization: `Bearer ${token}` }),
			},
			body: body && JSON.stringify(body),
			signal: AbortSignal.timeout(10000),
		});
		const text = await response.text();
		assert.ok(response.ok, `${method} ${path} returned ${response.status}: ${text}`);
		return JSON.parse(text);
	};
	const { token, user } = await request("/auth/guest", undefined, "POST", {});
	const resource = (table: string) => `/crud/${table}?${fold.key}=eq.${encodeURIComponent(group)}`;
	const source = () => request(resource(fold.from), token) as Promise<Row[]>;
	const sink = () => request(resource(fold.to), token) as Promise<Row[]>;
	let baseline: Row;
	const readyBy = Date.now() + 30000;
	while (true) {
		const [peer] = await sink();
		if (peer) {
			baseline = peer;
			assert.equal(Number(peer[fold.projects]), 1, "the fixture must have one other active reader");
			break;
		}
		assert.ok(Date.now() < readyBy, "peer fixture never projected");
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	assert.deepEqual(await source(), [], "expected a fresh reader");
	const shape = await openShape(fold.to, fold.key, (params) => {
		params.set("where", PUBLIC_WHERE);
		return fetch(new URL(`/electric/v1/shape?${params}`, base), {
			headers: { Authorization: `Bearer ${token}` },
			signal: AbortSignal.timeout(10000),
		});
	});
	// CRUD can read the peer before Electric has advanced to its commit.
	const atBaseline = (value?: Record<string, string>) =>
		value?.[fold.key] === group &&
		String(value.txid) === String(baseline.txid) && Number(value[fold.projects]) === 1;
	if (!shape.snapshot.some((m) => atBaseline(m.value))) {
		assert.ok((await shape.changes(1)).some((c) => atBaseline(c.value)), "shape did not reach the seeded projection");
	}
	const audit = async (filter: string): Promise<Row[]> =>
		await request(`/crud/fold_commits?pk=eq.${group}&order=seq.asc&${filter}`, token);
	const [seed] = await audit(`xid=eq.${baseline.txid}`);
	assert.ok(seed, "seed projection missing from commit history");
	let cursor = Number(seed.seq);
	let lastWatermark = BigInt(baseline[fold.watermark]!);
	const byWatermark = new Map<bigint, CountHistory["steps"][number]>();
	const receipts: { event: string; phase: string; fault?: string; count: number; evidence: number }[] = [];
	const model: CountHistory = { initial: [{ reader: "fixture-peer", group }], steps: [] };
	let id: string | undefined;
	const upstream = globalThis.fetch;
	let armed = false;
	let droppedKey: string | undefined;
	const traffic: string[] = [];
	const intercept: typeof fetch = async (input, init) => {
		const res = await upstream(input, init);
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.pathname === `/crud/${fold.from}`) {
			const method = init?.method ?? "GET";
			traffic.push(method + url.search);
			if (armed && method === "POST" && res.ok) {
				const [row] = await res.json();
				droppedKey = row[pk];
				armed = false;
				throw new TypeError("injected loss of committed response");
			}
		}
		return res;
	};
	await withBrowser(
		{ fetch: intercept, storage: { "pronto-token": { token, user } } },
		async (createStore: typeof import("../../omnishell/interpreter/data-sync.js").createStore) => {
			const store = createStore(base, config);
			try {
				for (const command of commands) {
					traffic.length = 0;
					armed = command.fault === "drop-committed-reply";
					await store.upsertBy(fold.from, {
						[fold.key]: group,
						[fold.retracted]: command.retractedAt,
					});
					const clientRequests = [...traffic];
					const rows = await source();
					assert.equal(rows.length, 1);
					const written = rows[0];
					assert.ok(written.txid != null);
					id ??= String(written[pk]);
					assert.equal(written[pk], id);
					if (command.fault) {
						assert.equal(droppedKey, id, "fault did not consume the committed insert");
						assert.equal(clientRequests.filter((r) => !r.startsWith("GET")).join(","), "POST");
						assert.ok(
							clientRequests.some((r) =>
								r.startsWith("GET?") && new URLSearchParams(r.slice(4)).get(pk) === `eq.${id}`
							),
							"no reconciliation read by insert key",
						);
					}
					assert.equal(rows[0][owner], user.id);
					assert.equal(rows[0][phase], command.phase);
					assert.equal(rows[0][fold.retracted] === null, command.active);
					// Writes settle one at a time here, so the write's own read saw exactly
					// the other readers the model holds (CountFold.others).
					assert.equal(
						Number(written[fold.evidence.column]),
						model.initial.filter((p) => p.group === group && p.reader !== user.id).length,
						`${fold.evidence.column} is not the write's read of the other readers`,
					);
					const deadline = Date.now() + 30000;
					let result: Row;
					while (true) {
						[result] = await sink();
						if (
							result && BigInt(result[fold.watermark]!) === BigInt(written.txid)
						) break;
						assert.ok(
							Date.now() < deadline,
							`${fold.name} failed to settle after ${command.event}: expected source tx ${written.txid}, got ${
								JSON.stringify(result)
							}`,
						);
						await new Promise((resolve) => setTimeout(resolve, 100));
					}
					const afterCursor = () => audit(`seq=gt.${cursor}`);
					let commits = await afterCursor();
					const changes = await shape.changes(commits.length);
					// A worker may commit again while the shape is catching up. Close
					// the checkpoint against a fresh, unbounded read of the journal.
					for (;;) {
						commits = await afterCursor();
						if (commits.length <= changes.length) break;
						assert.ok(Date.now() < deadline, "shape never caught up with the sink history");
						changes.push(...await shape.changes(commits.length - changes.length));
					}
					assert.equal(commits.length, changes.length, "different numbers of sink commits and shape deliveries");
					assert.ok(
						changes.some((c) => String(c.value.txid) === String(result.txid)),
						"shape omitted the settled sink write",
					);
					cursor = Number(commits.at(-1)!.seq);
					const step = {
						reader: user.id,
						group,
						active: command.active,
						settled: Number(result[fold.projects]),
						delivered: [] as number[],
					};
					model.steps.push(step);
					byWatermark.set(BigInt(written.txid), step);
					for (const c of changes) {
						const watermark = BigInt(c.value[fold.watermark]);
						assert.ok(watermark >= lastWatermark, "public projection regressed to an older source write");
						lastWatermark = watermark;
						const intent = byWatermark.get(watermark);
						if (intent) intent.delivered.push(Number(c.value[fold.projects]));
						else {
							assert.equal(watermark, BigInt(baseline[fold.watermark]!), "unrecognized source watermark");
							assert.equal(Number(c.value[fold.projects]), 1);
						}
					}
					await verify(
						commits.map((row) => ({
							txid: Number(BigInt(row.xid!) % 4294967296n),
							op: String(row.op),
							pk: String(row.pk),
						})),
						changes.map((c) => c.event),
						model,
					);
					receipts.push({
						event: command.event,
						fault: command.fault,
						phase: command.phase,
						count: Number(result[fold.projects]),
						evidence: Number(written[fold.evidence.column]),
					});
				}
			} finally {
				await store.close();
			}
		},
	);
	return { receipts, model };
}

const [app, file, name, ...hosts] = Deno.args;
assert.ok(hosts.length, "expected APP SQL_REPORT COUNT_FOLD RELEASE_URL...");
const report = parseReportJson<SqlAppReport>(await Deno.readTextFile(file));
const shell = JSON.parse(await Deno.readTextFile(resolve(app, ".pronto/shell/index.json")));
const inputs = await declarations(app);
const fold: CountFold = shell.pipelines.find((p: CountFold) => p.name === name);
assert.ok(fold?.watermark && fold.retracted && fold.evidence, "select a counted retraction fold");
const machine = report.rowReports.find((r) => inputs.entities[inputs.machines[r.machine].entity].table === fold.from);
assert.ok(machine);
const entity = inputs.entities[inputs.machines[machine.machine].entity];
const owner = entity.access.owner;
assert.deepEqual(new Set(fold.dedupe), new Set([owner, fold.key]));
const phase = inputs.machines[machine.machine].field;
const pk = entity.fields.filter((f: { pk: boolean }) => f.pk);
assert.equal(pk.length, 1);
const cases = machine.roots.flatMap((r) => r.coverage.cases);
const histories = cases.filter((c) => c.steps.every((s) => s.outcome.kind === "accepted")).map((c) => ({
	group: JSON.parse(String(c.initial.state))[fold.key],
	commands: c.steps.map((s) => {
		const when = JSON.parse(String(s.outcome.observation.state))[fold.retracted];
		return {
			event: s.stimulus.event,
			phase: s.outcome.observation.phase,
			active: when === null,
			retractedAt: when === null ? null : new Date(when).toISOString().replace("Z", "000Z"),
		};
	}),
}));
const history = histories.find((h) => h.commands[0]?.active && h.commands.some((c) => !c.active));
assert.ok(history, "the battery must exercise activation and withdrawal in order");
// Duplicate delivery at the write boundary must keep the original natural key.
let plan = {
	version: 1,
	databaseCode: report.databaseCode,
	fold: name,
	group: history.group,
	commands: [{ ...history.commands[0], fault: "drop-committed-reply" as const }, ...history.commands],
};
if (hosts[0] === "--record-plan") {
	assert.equal(hosts.length, 2);
	await Deno.writeTextFile(hosts[1], JSON.stringify(plan, null, 2) + "\n");
	Deno.exit(0);
}
if (hosts[0] === "--replay-plan") {
	const saved = JSON.parse(await Deno.readTextFile(hosts[1]));
	assert.deepEqual(saved, plan, "recorded fold history no longer matches its battery witness");
	plan = saved;
	hosts.splice(0, 2);
	assert.ok(hosts.length, "expected a release URL");
}
const schema = JSON.parse(await Deno.readTextFile(resolve(app, `.pronto/shell/schema/${fold.from}.json`)));
const config = { ...shell, tables: [fold.from], schema: { [fold.from]: schema }, pipelines: [] };
await withStreamVerifier(async (verify) => {
	let reference;
	const runs: CountHistory[] = [];
	for (const host of hosts) {
		const { receipts, model } = await exercise(host, fold, phase, pk[0].name, owner, plan.group, plan.commands, config, verify);
		if (reference) assert.deepEqual(receipts, reference);
		reference = receipts;
		runs.push(model);
		console.log(host, JSON.stringify(receipts));
	}
	const trace = Deno.env.get("PRONTO_FAVORITE_TRACE");
	if (trace) {
		await Deno.writeTextFile(trace, JSON.stringify({ machine: inputs.machines[machine.machine], plan, runs }));
	}
});
