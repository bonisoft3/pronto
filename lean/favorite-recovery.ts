import assert from "node:assert/strict";

const [trace, base, container] = Deno.args;
const { plan: { group } } = JSON.parse(await Deno.readTextFile(trace));

async function worker(...args: string[]) {
	const result = await new Deno.Command("docker", { args: [...args, container] }).output();
	assert.ok(result.success, new TextDecoder().decode(result.stderr));
}

async function recover() {
	async function request(path: string, token?: string, method = "GET", body?: object) {
		const response = await fetch(new URL(path, base), {
			method,
			headers: {
				"content-type": "application/json",
				Prefer: "return=representation",
				...(token && { Authorization: `Bearer ${token}` }),
			},
			body: body && JSON.stringify(body),
			signal: AbortSignal.timeout(15000),
		});
		const text = await response.text();
		assert.ok(response.ok, `${path} ${response.status} ${text}`);
		return JSON.parse(text);
	}

	const readers = await Promise.all([0, 1].map(async () => ({
		...await request("/auth/guest", undefined, "POST", {}),
		id: crypto.randomUUID(),
	})));
	assert.notEqual(readers[0].user.id, readers[1].user.id);
	const sink = async () => (await request(`/crud/article_stats?article_id=eq.${group}`, readers[0].token))[0];
	const baseline = await sink();
	assert.equal(Number(baseline.favorite_count), 1);
	await worker("kill", "--signal=STOP");
	for (const active of [true, false]) {
		const writes = await Promise.all(readers.map(async ({ id, token, user }) => {
			const [row] = active
				? await request("/crud/favorite", token, "POST", { id, article_id: group, deleted_at: null })
				: await request(`/crud/favorite?id=eq.${id}`, token, "PATCH", { deleted_at: new Date().toISOString().replace("Z", "000Z") });
			assert.equal(row.user_id, user.id);
			assert.equal(row.phase, active ? "active" : "withdrawn");
			return BigInt(row.txid);
		}));
		if (active) {
			assert.deepEqual(await sink(), baseline, "projection advanced while suspended");
			await worker("kill");
			await worker("start");
		}
		const deadline = Date.now() + 45000;
		const latest = writes.reduce((a, b) => a > b ? a : b);
		for (;;) {
			const row = await sink();
			if (BigInt(row.counted_txid) === latest && Number(row.favorite_count) === (active ? 3 : 1)) break;
			assert.ok(Date.now() < deadline, `expected recovery through ${latest}, got ${JSON.stringify(row)}`);
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	}
	console.log(base, "concurrent readers 1 → 3 → 1", "with worker crash");
}
await recover();
