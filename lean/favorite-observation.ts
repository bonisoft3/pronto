import { othersFor } from "../../omnishell/interpreter/data-sync.js";

const shell = JSON.parse(await Deno.readTextFile("apps/realworld/.pronto/shell/index.json"));
const fold = shell.pipelines.find((p: { name: string }) => p.name === "favorite-recount");
const [before, after, mine, pair] = JSON.parse(Deno.args[0]);
const worth = (row: Record<string, unknown>) => Number(row[fold.retracted] == null);
const compare = (a: string, b: string) => Number(BigInt(a) - BigInt(b));

// Cross-table delivery has no common order. Preserve order within the sink.
function shown(sink: Record<string, number>, source: typeof mine, receipt: typeof pair) {
	return othersFor(fold, sink, source, receipt, compare) + (source ? worth(source) : 0);
}

console.log(JSON.stringify({
	sourceFirst: [shown(before, mine, pair), shown(after, mine, pair)],
	sinkFirst: [shown(after, undefined, pair), shown(after, mine, pair)],
	// Before the pair arrives, only the write's own read of the others stands.
	unpaired: [shown(before, mine, undefined), shown(after, mine, undefined)],
}));
