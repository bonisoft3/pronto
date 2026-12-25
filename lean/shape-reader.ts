import assert from "node:assert/strict";
import type { StreamEvent } from "./stream-verifier.ts";
type Message = {
	headers: { operation?: string; txids?: number[]; control?: string };
	value?: Record<string, string>;
};

export async function openShape(
	table: string,
	primaryKey: string,
	shape: (params: URLSearchParams) => Promise<Response>,
) {
	const cursor = new URLSearchParams({ table, offset: "-1", replica: "full" });
	async function page(): Promise<Message[]> {
		const response = await shape(cursor);
		if (!response.ok) throw new Error(`Shape returned ${response.status}: ${await response.text()}`);
		const handle = response.headers.get("electric-handle"), offset = response.headers.get("electric-offset");
		assert.ok(handle && offset, "shape omitted its cursor");
		cursor.set("handle", handle);
		cursor.set("offset", offset);
		return response.json();
	}
	// Electric splits a large snapshot across responses and marks its end.
	const snapshot: Message[] = [];
	for (let done = false; !done;) {
		const messages = await page();
		snapshot.push(...messages);
		done = messages.some((m) => m.headers.control === "up-to-date");
	}
	return {
		snapshot,
		changes: async (expected: number) => {
			const changes: { event: StreamEvent; value: Record<string, string> }[] = [];
			const deadline = Date.now() + 30000;
			while (true) {
				assert.ok(Date.now() < deadline, `shape ${table} delivered ${changes.length} of ${expected} changes`);
				const messages = await page();
				for (const { headers, value } of messages) {
					if (!headers.operation) continue;
					assert.ok(
						value?.[primaryKey] != null && headers.txids?.length === 1,
						"row change lacks its key or transaction ID",
					);
					changes.push({
						event: { txid: headers.txids[0], op: headers.operation, pk: String(value[primaryKey]) },
						value,
					});
				}
				if (changes.length >= expected && messages.some((m) => m.headers.control === "up-to-date")) return changes;
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
		},
	};
}
