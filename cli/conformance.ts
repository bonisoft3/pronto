// A pronto CLI binary's chart interpreter (cli/core/src/chart.rs) checked
// against XState on the program's own charts. Each case stands a chart in a
// state, scripts the answers to the guards asked, in the order they are
// asked, false once the script runs out, and delivers one event: the guards
// asked, the reductions run and the state come to rest in must be XState's.
// One case per arrow takes it; one per guarded event refuses it; one per
// event a state does not take checks it is ignored.
import { and, createActor, createMachine, SimulatedClock } from "npm:xstate@5.32.6";

type Arrow = { target?: string; guard?: string[]; reduce?: string; reenter?: boolean };
type State = { final: boolean; initial?: string; on?: Record<string, Arrow>; always?: Arrow[]; after?: Record<string, Arrow[]> };
export type Chart = { name: string; initial: string; delays?: Record<string, number | string>; states: Record<string, State> };
export type Emitted = { charts: Record<string, Chart>; configs: Record<string, Record<string, unknown>> };

type Case = { chart: string; state: string; event: string; after?: string; answers: boolean[]; arrow?: string; why: string };
type Outcome = { state: string; asked: string[]; reduced: string[] };
export type Report = { cases: number; mismatches: string[]; covered: string[]; unvisited: string[] };

const id = (state: string, key: string, index: number) => `${state}|${key}|${index}`;

function toXStateValue(dotted: string): string | Record<string, string> {
  const dot = dotted.indexOf(".");
  return dot < 0 ? dotted : { [dotted.slice(0, dot)]: dotted.slice(dot + 1) };
}

export function arrows(chart: Chart): string[] {
  return Object.entries(chart.states).flatMap(([s, st]) => [
    ...Object.keys(st.on ?? {}).map((e) => id(s, e, 0)),
    ...(st.always ?? []).map((_, i) => id(s, "always", i)),
    ...Object.entries(st.after ?? {}).flatMap(([d, list]) => list.map((_, i) => id(s, `after:${d}`, i))),
  ]);
}

/** An event that leads to `target`: entering via its compound parent, an
 * arrow on an event into the state, or one into a state whose `always`
 * alternative leads there, the alternatives before it refused. */
function entry(chart: Chart, target: string, seen: Set<string>): { state: string; event: string; answers: boolean[] } | undefined {
  for (const [p, ps] of Object.entries(chart.states)) {
    for (const [e, a] of Object.entries(ps.on ?? {})) if (a.target === target) return { state: p, event: e, answers: (a.guard ?? []).map(() => true) };
  }
  if (seen.has(target)) return undefined;
  seen.add(target);
  for (const [p, ps] of Object.entries(chart.states)) {
    if (ps.initial === target) {
      const via = entry(chart, p, seen);
      if (via) return via;
    }
  }
  for (const [x, xs] of Object.entries(chart.states)) {
    const k = (xs.always ?? []).findIndex((a) => a.target === target);
    if (k < 0 || (xs.always ?? []).slice(0, k).some((a) => !a.guard?.length)) continue;
    const via = entry(chart, x, seen);
    if (via) return { ...via, answers: [...via.answers, ...(xs.always ?? []).slice(0, k).map(() => false), ...((xs.always ?? [])[k].guard ?? []).map(() => true)] };
  }
  return undefined;
}

/** Answers that settle inside compound state `compound` from its initial child
 * into a resting child state inside `compound`. */
function settleInside(chart: Chart, compound: string): boolean[] | undefined {
  const st = chart.states[compound];
  if (!st?.initial) return [];
  const prefix = `${compound}.`;
  const visited = new Set<string>();
  const dfs = (cur: string, answers: boolean[]): boolean[] | undefined => {
    const cst = chart.states[cur];
    if (!cst) return undefined;
    if (!cst.always?.length) return answers;
    if (visited.has(cur)) return undefined;
    visited.add(cur);
    for (let i = 0; i < cst.always.length; i++) {
      const a = cst.always[i];
      if (!a.target?.startsWith(prefix)) continue;
      if (cst.always.slice(0, i).some((x) => !x.guard?.length)) break;
      const nextAns = [...answers, ...cst.always.slice(0, i).map(() => false), ...(a.guard ?? []).map(() => true)];
      const done = dfs(a.target, nextAns);
      if (done) return done;
    }
    return undefined;
  };
  return dfs(st.initial, []);
}

function cases(name: string, chart: Chart): { cases: Case[]; unreachable: string[] } {
  const out: Case[] = [];
  const unreachable: string[] = [];
  const events = [...new Set(Object.values(chart.states).flatMap((s) => Object.keys(s.on ?? {})))].sort();
  for (const [s, st] of Object.entries(chart.states)) {
    for (const [e, a] of Object.entries(st.on ?? {})) {
      const guards = a.guard ?? [];
      out.push({ chart: name, state: s, event: e, answers: guards.map(() => true), arrow: id(s, e, 0), why: `take ${s} on ${e}` });
      if (guards.length) out.push({ chart: name, state: s, event: e, answers: [false], why: `refuse ${s} on ${e}` });
    }
    // A state with `always` arrows is passed through, and a compound state is
    // entered via its children, so only resting atomic states ignore events.
    if (!st.final && !st.always && !st.initial) {
      const parent = s.includes(".") ? chart.states[s.slice(0, s.lastIndexOf("."))] : undefined;
      for (const e of events) if (!st.on?.[e] && !parent?.on?.[e]) out.push({ chart: name, state: s, event: e, answers: [], why: `${s} ignores ${e}` });
    }
    (st.always ?? []).forEach((a, i) => {
      const via = entry(chart, s, new Set());
      if (!via) return unreachable.push(`${id(s, "always", i)}: no event leads to ${s}`);
      const earlier = (st.always ?? []).slice(0, i);
      if (earlier.some((x) => !x.guard?.length)) return unreachable.push(`${id(s, "always", i)}: shadowed by an unguarded alternative`);
      const answers = [...via.answers, ...earlier.map(() => false), ...(a.guard ?? []).map(() => true)];
      out.push({ chart: name, state: via.state, event: via.event, answers, arrow: id(s, "always", i), why: `always ${i} of ${s}` });
    });
    for (const [d, list] of Object.entries(st.after ?? {})) {
      list.forEach((a, i) => {
        const via = entry(chart, s, new Set());
        if (!via) return unreachable.push(`${id(s, `after:${d}`, i)}: no event leads to ${s}`);
        const inside = settleInside(chart, s);
        if (!inside) return unreachable.push(`${id(s, `after:${d}`, i)}: compound state ${s} has no resting child`);
        const earlier = list.slice(0, i);
        if (earlier.some((x) => !x.guard?.length)) return unreachable.push(`${id(s, `after:${d}`, i)}: shadowed by an unguarded alternative`);
        const answers = [...via.answers, ...inside, ...earlier.map(() => false), ...(a.guard ?? []).map(() => true)];
        out.push({ chart: name, state: via.state, event: via.event, after: d, answers, arrow: id(s, `after:${d}`, i), why: `after:${d} ${i} of ${s}` });
      });
    }
  }
  return { cases: out, unreachable };
}

/** XState's own run of a case: the configuration the program wrote, its
 * guards answering the script, its actions recording their names. */
function xstate(config: Record<string, unknown>, c: Case, delayNames: string[]): Outcome {
  const asked: string[] = [];
  const reduced: string[] = [];
  let next = 0;
  const guardNames = new Set<string>();
  const actionNames = new Set<string>();
  // A guard list is XState's and([...]), which its JSON has no spelling for.
  const rewrite = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(rewrite);
    if (value === null || typeof value !== "object") return value;
    const o = { ...(value as Record<string, unknown>) };
    if (Array.isArray(o.guard)) { (o.guard as string[]).forEach((g) => guardNames.add(g)); o.guard = and(o.guard as string[]) }
    else if (typeof o.guard === "string") guardNames.add(o.guard);
    for (const a of [o.actions].flat()) if (typeof a === "string") actionNames.add(a);
    for (const k of Object.keys(o)) if (k !== "guard") o[k] = rewrite(o[k]);
    return o;
  };
  const clock = new SimulatedClock();
  const machine = createMachine(rewrite(config) as Parameters<typeof createMachine>[0], {
    guards: Object.fromEntries([...guardNames].map((g) => [g, () => { asked.push(g); return c.answers[next++] ?? false }])),
    actions: Object.fromEntries([...actionNames].map((a) => [a, () => { reduced.push(a) }])),
    delays: Object.fromEntries(delayNames.map((d) => [d, () => d === c.after ? 100 : 1_000_000_000])),
  });
  const actor = createActor(machine, {
    clock,
    snapshot: machine.resolveState({ value: toXStateValue(c.state), context: {} }),
  }).start();
  actor.send({ type: c.event });
  if (c.after !== undefined) {
    const ms = /^\d+$/.test(c.after) ? Number(c.after) : 100;
    clock.increment(ms);
  }
  const path = (v: unknown): string => typeof v === "string" ? v : Object.entries(v as Record<string, unknown>).map(([k, x]) => `${k}.${path(x)}`)[0];
  return { state: path(actor.getSnapshot().value), asked, reduced };
}

export async function conformance(binary: string, emitted: Emitted): Promise<Report> {
  const all: Case[] = [];
  const unvisited: string[] = [];
  for (const [name, chart] of Object.entries(emitted.charts)) {
    const built = cases(name, chart);
    all.push(...built.cases);
    unvisited.push(...built.unreachable.map((u) => `${name}: ${u}`));
  }
  const child = new Deno.Command(binary, { args: ["pronto-conformance"], stdin: "piped", stdout: "piped", stderr: "inherit" }).spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(JSON.stringify({ charts: emitted.charts, cases: all })));
  await writer.close();
  const result = await child.output();
  if (!result.success) throw new Error(`${binary} pronto-conformance exited ${result.code}`);
  const lines = new TextDecoder().decode(result.stdout).trim().split("\n").map((l) => JSON.parse(l) as Outcome & { error?: string; trace: [string, string, number, string][] });
  if (lines.length !== all.length) throw new Error(`${all.length} cases, ${lines.length} answers`);

  const mismatches: string[] = [];
  const covered = new Set<string>();
  all.forEach((c, i) => {
    const ours = lines[i];
    if (ours.error) return mismatches.push(`${c.chart}: ${c.why}: ${ours.error}`);
    for (const [s, k, n] of ours.trace) covered.add(`${c.chart}: ${id(s, k, n)}`);
    const theirs = xstate(emitted.configs[c.chart], c, Object.keys(emitted.charts[c.chart]?.delays ?? {}));
    for (const key of ["state", "asked", "reduced"] as const) {
      const a = JSON.stringify(ours[key]);
      const b = JSON.stringify(theirs[key]);
      if (a !== b) mismatches.push(`${c.chart}: ${c.why}: ${key} ${a}, XState ${b}`);
    }
  });
  const inventory = Object.entries(emitted.charts).flatMap(([n, c]) => arrows(c).map((a) => `${n}: ${a}`));
  for (const a of inventory) if (!covered.has(a) && !unvisited.some((u) => u.startsWith(a))) unvisited.push(`${a}: no case took it`);
  return { cases: all.length, mismatches, covered: [...covered].sort(), unvisited };
}
