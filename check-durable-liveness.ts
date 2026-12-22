export type DurableNode = {
  initial?: string;
  final?: boolean;
  type?: string;
  tags?: string[];
  states?: Record<string, DurableNode>;
  on?: Record<string, unknown>;
  after?: Record<string, unknown>;
  always?: unknown;
  invoke?: { src?: string; onDone?: unknown; onError?: unknown } | { src?: string; onDone?: unknown; onError?: unknown }[];
  meta?: { host?: string; screen?: string };
};

export type DurableActor = { via?: string; event?: string };

export type DurableLivenessInputs = {
  cortex?: Record<string, DurableNode>;
  cortexImplementations?: Record<string, { actors?: Record<string, DurableActor> }>;
  machines?: Record<string, { entity?: string; field?: string; initial?: string; on?: Record<string, unknown>; states?: Record<string, DurableNode> }>;
};

export type DurableLivenessObligation = {
  id: string;
  path: string;
  property: "durable-state-liveness";
  status: "satisfied" | "violation";
  reason: string;
  evidence: string[];
  oracleClass: "policy";
  coverageRoute: "derived";
  authority: string;
  assumptions: string[];
};

const list = <T>(v: T | T[] | undefined): T[] => v === undefined ? [] : Array.isArray(v) ? v : [v];
const rec = (x: unknown): Record<string, unknown> | undefined =>
  x !== null && typeof x === "object" && !Array.isArray(x) ? x as Record<string, unknown> : undefined;

const targetsOf = (transition: unknown): string[] => {
  const out: string[] = [];
  for (const item of list(transition)) {
    if (typeof item === "string") out.push(item);
    else {
      const obj = rec(item);
      if (obj && typeof obj.target === "string") out.push(obj.target);
    }
  }
  return out;
};

const isFinal = (node: DurableNode): boolean => node.type === "final" || node.final === true;
const isSettled = (node: DurableNode): boolean => Array.isArray(node.tags) && node.tags.includes("settled");
const hasInvoke = (node: DurableNode): boolean => list(node.invoke).length > 0;

function checkMachine(
  path: string,
  rootOn: Record<string, unknown> | undefined,
  initial: string | undefined,
  states: Record<string, DurableNode>,
  queryEvents: Set<string>,
): DurableLivenessObligation[] {
  const stateNames = Object.keys(states);
  if (!stateNames.length) return [];

  const selfOwnedTargets = (name: string): string[] => {
    const node = states[name];
    if (!node) return [];
    const targets = new Set<string>();
    for (const inv of list(node.invoke)) {
      for (const t of targetsOf(inv.onDone)) targets.add(t);
      for (const t of targetsOf(inv.onError)) targets.add(t);
    }
    for (const transition of Object.values(rec(node.after) ?? {})) {
      for (const t of targetsOf(transition)) targets.add(t);
    }
    for (const t of targetsOf(node.always)) targets.add(t);
    targets.delete(name);
    return [...targets];
  };

  const afterLeavingTargets = (name: string): string[] => {
    const node = states[name];
    if (!node) return [];
    const targets = new Set<string>();
    for (const transition of Object.values(rec(node.after) ?? {})) {
      for (const t of targetsOf(transition)) targets.add(t);
    }
    targets.delete(name);
    return [...targets];
  };

  const allLeavingTargets = (name: string): string[] => {
    const node = states[name];
    if (!node) return [];
    const targets = new Set<string>(selfOwnedTargets(name));
    for (const transition of Object.values(rec(node.on) ?? {})) {
      for (const t of targetsOf(transition)) targets.add(t);
    }
    for (const transition of Object.values(rec(rootOn) ?? {})) {
      for (const t of targetsOf(transition)) targets.add(t);
    }
    targets.delete(name);
    return [...targets];
  };

  const listensToQuery = (name: string): boolean => {
    if (!queryEvents.size) return false;
    const node = states[name];
    const keys = [...Object.keys(rec(node?.on) ?? {}), ...Object.keys(rec(rootOn) ?? {})];
    return keys.some((key) =>
      key === "*" ||
      queryEvents.has(key) ||
      (key.endsWith(".*") && [...queryEvents].some((ev) => ev.startsWith(key.slice(0, -1))))
    );
  };

  // Reachable states from initial (all states if initial is omitted).
  const reachable = new Set<string>();
  const queue: string[] = initial !== undefined && Object.hasOwn(states, initial) ? [initial] : [...stateNames];
  while (queue.length) {
    const current = queue.shift()!;
    if (reachable.has(current) || !Object.hasOwn(states, current)) continue;
    reachable.add(current);
    for (const next of allLeavingTargets(current)) {
      if (!reachable.has(next)) queue.push(next);
    }
  }

  // Backward reachability over self-owned arrows from final or settled states.
  const predecessors = new Map<string, string[]>();
  const settled = new Set<string>();
  for (const name of stateNames) {
    const node = states[name];
    if (isFinal(node) || isSettled(node)) settled.add(name);
    for (const next of selfOwnedTargets(name)) {
      const list = predecessors.get(next) ?? [];
      list.push(name);
      predecessors.set(next, list);
    }
  }
  const canSelfSettle = new Set<string>(settled);
  const backQueue = [...settled];
  while (backQueue.length) {
    const target = backQueue.shift()!;
    for (const prev of predecessors.get(target) ?? []) {
      if (!canSelfSettle.has(prev)) {
        canSelfSettle.add(prev);
        backQueue.push(prev);
      }
    }
  }

  const obligations: DurableLivenessObligation[] = [];
  const add = (key: string, status: "satisfied" | "violation", reason: string, evidence: string[]) => {
    obligations.push({
      id: `durable-state-liveness:${path}:${key}`,
      path,
      property: "durable-state-liveness",
      status,
      reason,
      evidence,
      oracleClass: "policy",
      coverageRoute: "derived",
      authority: "Durable row machine liveness contract",
      assumptions: ["Control graph check only; timer firing and guard satisfiability depend on the host ticker and SQL state."],
    });
  };

  for (const name of reachable) {
    const node = states[name];
    if (isFinal(node)) continue;
    const afterEntries = Object.keys(rec(node.after) ?? {});
    const afterLeaves = afterLeavingTargets(name);
    const leaves = allLeavingTargets(name);
    if (leaves.length === 0 && isSettled(node) && afterEntries.length === 0) {
      add(name, "satisfied", "Settled durable state rests here by declaration.", [name]);
    } else if (leaves.length === 0) {
      add(name, "violation", 'Non-final durable state has no transition leaving it; tag a resting state with tags: ["settled"].', [name]);
    } else if (afterEntries.length > 0 && !hasInvoke(node) && afterLeaves.length === 0) {
      add(name, "violation", "Timer transitions on this durable state only self-loop and cannot leave the state.", [name, ...afterEntries]);
    } else if (!hasInvoke(node) && !isSettled(node) && listensToQuery(name)) {
      if (afterLeaves.length === 0 || !canSelfSettle.has(name)) {
        add(
          name,
          "violation",
          'Durable state waits on a via:"query" source without a self-owned timeout path to a final or settled state; add an after: escape or tag resting states with tags: ["settled"].',
          [name, ...queryEvents],
        );
      } else {
        add(name, "satisfied", "Passive query-wait state has a self-owned timeout path to a final or settled state.", [name, ...afterLeaves]);
      }
    } else {
      add(name, "satisfied", "Durable non-final state satisfies liveness constraints.", [name]);
    }
  }

  return obligations;
}

export function evaluateDurableLiveness(inputs: DurableLivenessInputs): DurableLivenessObligation[] {
  const obligations: DurableLivenessObligation[] = [];
  const cortexNames = new Set<string>();

  for (const [name, chart] of Object.entries(inputs.cortex ?? {})) {
    if (chart.meta?.host !== "mecha") continue;
    cortexNames.add(name);
    const actors = inputs.cortexImplementations?.[name]?.actors ?? {};
    const queryEvents = new Set<string>();
    for (const actor of Object.values(actors)) {
      if (actor.via === "query" && typeof actor.event === "string" && actor.event.length > 0) {
        queryEvents.add(actor.event);
      }
    }
    obligations.push(
      ...checkMachine(
        `.pronto/check-inputs.json#cortex.${name}`,
        chart.on,
        chart.initial,
        chart.states ?? {},
        queryEvents,
      ),
    );
  }

  for (const [name, machine] of Object.entries(inputs.machines ?? {})) {
    if (cortexNames.has(name)) continue;
    const states = machine.states;
    if (!states || Object.keys(states).length === 0) continue;
    obligations.push(
      ...checkMachine(
        `.pronto/check-inputs.json#machines.${name}`,
        machine.on,
        machine.initial,
        states,
        new Set<string>(),
      ),
    );
  }

  return obligations;
}
