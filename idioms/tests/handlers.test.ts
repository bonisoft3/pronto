// The assertions below state a leaf's world and its event side by side; the
// leaf itself takes them as XState's one argument.
// deno-lint-ignore no-explicit-any
const positional = (leaf: any) => (state: any, event?: any, ...rest: any[]) => leaf({ context: state, event }, ...rest);
// A handler file is one arrow expression, not a module: evaluating its text
// yields the function, the way the terminal's compartment does.
type Update = { op: string; entity?: string; id: string; row?: Record<string, unknown> };
type Reply = { updates: Update[]; then?: { type: string; seed?: boolean } };
type Handler = (state: { items?: unknown[]; rows?: Record<string, unknown[]> }, event: Record<string, unknown>) => Reply;

const load = async (name: string): Promise<Handler> =>
  positional((0, eval)(await Deno.readTextFile(new URL(`../shell/handlers/${name}.js`, import.meta.url))));

const assertEquals = (actual: unknown, expected: unknown) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
};

const plus = Array.from({ length: 25 }, (_, i) => {
  const r = Math.floor(i / 5), c = i % 5;
  return { id: `r${r}c${c}`, on: r === 2 || c === 2 ? "yes" : "no" };
});

Deno.test("count tells its buttons apart by element id", async () => {
  const count = await load("count");
  const state = { items: [{ id: "counter", n: 4 }] };
  assertEquals(count(state, { type: "click", id: "counter", from: "inc" }).updates, [{ op: "patch", id: "counter", row: { n: 5 } }]);
  assertEquals(count(state, { type: "click", id: "counter", from: "dec" }).updates, [{ op: "patch", id: "counter", row: { n: 3 } }]);
});

// A write past the CEL bound is refused where no region hears it, so the button
// would look dead; the handler states nothing instead.
Deno.test("count stops at its bound rather than writing a refused row", async () => {
  const count = await load("count");
  assertEquals(count({ items: [{ id: "counter", n: 99 }] }, { type: "click", id: "counter", from: "inc" }).updates, []);
  assertEquals(count({ items: [{ id: "counter", n: -99 }] }, { type: "click", id: "counter", from: "dec" }).updates, []);
});

Deno.test("press on the centre of the plus flips five lights and counts one move", async () => {
  const press = await load("press");
  const { updates } = press({ rows: { light: plus, board: [{ id: "board", moves: 0, lit: 9 }] } }, { type: "click", id: "r2c2", from: "" });
  assertEquals(updates.filter((u) => u.entity === "light").map((u) => u.id).sort(), ["r1c2", "r2c1", "r2c2", "r2c3", "r3c2"]);
  assertEquals(updates.at(-1), { op: "patch", entity: "board", id: "board", row: { moves: 1 } });
});

// A fold that restated an unchanged count would wake itself forever.
Deno.test("tally writes the lit count only when it changed", async () => {
  const tally = await load("tally");
  assertEquals(tally({ rows: { light: plus, board: [{ id: "board", moves: 0, lit: 9 }] } }, { type: "mutation" }).updates, []);
  assertEquals(tally({ rows: { light: plus, board: [{ id: "board", moves: 1, lit: 5 }] } }, { type: "mutation" }).updates, [
    { op: "patch", entity: "board", id: "board", row: { lit: 9 } },
  ]);
});

Deno.test("roll asks for a draw, then turns the same draw into the same face", async () => {
  const roll = await load("roll");
  const state = { items: [{ id: "clock", n: 0, run: "paused", face: 1 }] };
  assertEquals(roll(state, { type: "click", id: "clock", from: "roll" }).then, { type: "drawn", seed: true });
  assertEquals(roll(state, { type: "drawn", seed: 3_000_000_005 }).updates, [{ op: "patch", id: "clock", row: { face: 6 } }]);
});

// The cascade board as seeded: the top-left corner (r + c <= 2) is blank.
const tiles = () => Array.from({ length: 16 }, (_, i) => {
  const r = Math.floor(i / 4), c = i % 4;
  return { id: `r${r}c${c}`, state: "hidden", blank: r + c <= 2 ? "yes" : "no", want: "no" };
});

// The fold asks; it never moves `state`, which is the tile's chart's alone.
Deno.test("spread marks the hidden tiles an open blank tile touches, and writes only want", async () => {
  const spread = await load("spread");
  const board = tiles().map((t) => t.id === "r0c0" ? { ...t, state: "open" } : t);
  const { updates } = spread({ rows: { tile: board } }, { type: "mutation" });
  assertEquals(updates.map((u) => u.id).sort(), ["r0c1", "r1c0", "r1c1"]);
  assertEquals(updates.every((u) => Object.keys(u.row ?? {}).join() === "want" && u.row?.want === "yes"), true);
  assertEquals(spread({ rows: { tile: tiles() } }, { type: "mutation" }).updates, []);
});

// Run the fold and each tile's `always` arrow (hidden -> open when wanted)
// until neither writes: the fixpoint the terminal reaches one refresh at a time.
Deno.test("opening the corner cascades to thirteen tiles and leaves a flag closed", async () => {
  const spread = await load("spread");
  const wanted = await load("wanted") as unknown as (s: { items: unknown[] }) => boolean;
  let board = tiles().map((t) => t.id === "r0c0" ? { ...t, state: "open" } : t.id === "r2c2" ? { ...t, state: "flagged" } : t);
  for (let step = 0; step < 20; step++) {
    const { updates } = spread({ rows: { tile: board } }, { type: "mutation" });
    board = board.map((t) => ({ ...t, ...(updates.find((u) => u.id === t.id)?.row ?? {}) }));
    const opening = board.filter((t) => t.state === "hidden" && wanted({ items: [t] }));
    if (updates.length === 0 && opening.length === 0) break;
    board = board.map((t) => opening.includes(t) ? { ...t, state: "open" } : t);
  }
  assertEquals(board.filter((t) => t.state === "open").length, 12);
  assertEquals(board.find((t) => t.id === "r2c2")?.state, "flagged");
  assertEquals(board.filter((t) => t.state === "hidden").map((t) => t.id).sort(), ["r2c3", "r3c2", "r3c3"]);
});

Deno.test("more ignores scrollend before the end and marks the next ten hidden entries at the end", async () => {
  const more = await load("more");
  const entries = (shownCount: number) =>
    Array.from({ length: 25 }, (_, i) => ({
      id: `e${String(i + 1).padStart(2, "0")}`,
      title: `Entry ${String(i + 1).padStart(2, "0")}`,
      shown: i < shownCount ? "yes" : "no",
    }));

  assertEquals(more({ rows: { entry: entries(10) } }, { type: "scrollend", atEnd: false }).updates, []);
  const next = more({ rows: { entry: entries(10) } }, { type: "scrollend", atEnd: true }).updates;
  assertEquals(next.length, 10);
  assertEquals(next[0], { op: "patch", entity: "entry", id: "e11", row: { shown: "yes" } });
  assertEquals(next[9], { op: "patch", entity: "entry", id: "e20", row: { shown: "yes" } });
  assertEquals(more({ rows: { entry: entries(25) } }, { type: "scrollend", atEnd: true }).updates, []);
});
