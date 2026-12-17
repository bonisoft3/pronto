// The program the external-effect tests compile, and the cue calls they share.

import { parse } from "jsr:@std/yaml@1.0.5";

type WorkflowEnv = Record<string, string>;
type WorkflowStep = { name?: string; run?: string; uses?: string; env?: WorkflowEnv };

export function cloudflareJob(workflow: string) {
  const cd = parse(workflow) as { jobs: { cloudflare: { env?: WorkflowEnv; steps: WorkflowStep[] } } };
  return cd.jobs.cloudflare;
}

// The identity table a program with an auth plane (capabilities.auth or a
// server entity) declares, since the auth service writes its rows
// (#App._authUserRefusal).
export const APP_USER =
  `AppUser: {table: "app_user", durability: "live", access: {scope: "internal"}, fields: [{name: "id", type: "uuid", pk: true}, {name: "handle", type: "string", unique: true}]}`;

// A program around one Payment machine whose `charging` state invokes `charge`;
// `effect`, `entity` and `vendored` are spliced into the effect, the entities
// and the vendored units, `machine` replaces the machine's states.
// The k8s deployment a program naming k8s in meta.targets declares, since a
// k8s deployment states the domain its verify checks.
export const K8S_DEPLOYMENT = `\napp: meta: deployments: k8s: {target: "k8s", tier: "production", domain: "app.example"}\n`;

export function paymentProgram({ effect = "", machine = "", entity = "", vendored = "" } = {}): string {
  return `
package test

import "github.com/bonisoft3/pronto"

app: pronto.#App & {
  meta: {
    name: "test-effects"
    description: "test"
    ir: sha256: ""
    targets: []
    clocks: []
    decisions: {}
    tests: {}
  }
  state: {
    entities: {
      Payment: {
        table: "payment"
        durability: "server"
        fields: [
          {name: "id", type: "uuid", pk: true},
          {name: "status", type: "string"},
          {name: "total", type: "decimal", precision: 12, scale: 2},
          {name: "failure", type: "string"},
        ]
      }
      ${APP_USER}
      ${entity}
    }
    mecha: rows: PaymentMachine: {
      name: "PaymentMachine"
      entity: "Payment"
      field: "status"
      initial: "pending"
      states: {
        ${machine || `
        pending: on: pay: "charging"
        charging: invoke: {
          src: "charge"
          onDone: "settled"
          onError: {target: "failed", actions: [{assign: {failure: {raw: "outcome->>'kind'"}}}]}
        }
        settled: type: "final"
        failed: on: retry: "pending"`}
      }
    }
    effects: charge: {
      input: {amount: "NEW.total", currency: "BRL"}
      sink: {origin: "https://api.acquirer.example", idempotent: true}
      note: "the acquirer deduplicates on Idempotency-Key"
      ${effect}
    }
  }
  capabilities: {hatches: {}, vendored: {${vendored}}}
  surface: {
    screens: board: {
      title: "Board"
      route: "/"
      markup: "<main></main>"
      reads: [{table: "payment", kind: "live", nested: false, lists: [], route: "whole", clauses: [], embeds: [], orders: []}]
      forms: []
      states: []
    }
    handlers: {}
    design: {
      colors: {
        primary: *"#111111" | string, secondary: *"#555555" | string, accent: *"#0055aa" | string, danger: *"#aa0000" | string,
        neutral: *"#fafafa" | string, surface: *"#ffffff" | string, border: *"#dddddd" | string, "surface-muted": *"#efefef" | string
      }
      dark: {
        primary: *"#f5f5f5" | string, secondary: *"#aaaaaa" | string, accent: *"#66aaff" | string, danger: *"#ff6666" | string,
        neutral: *"#111111" | string, surface: *"#1a1a1a" | string, border: *"#333333" | string, "surface-muted": *"#242424" | string
      }
      shell: nav: *"topbar" | "tabbar" | "sidebar" | "dock" | "custom" | "none"
    }
    flows: {}
  }
}

_terminal: (pronto.#DefaultTerminal & {code: app}).out
_cluster: (pronto.#DefaultCluster & {code: app, statics: []}).out
_loop: (pronto.#DefaultLoop & {code: app, terminal: _terminal, cluster: _cluster}).out
_build: (pronto.#DefaultBuild & {code: app, loop: _loop, cluster: _cluster, terminal: _terminal}).out
out: (pronto.#emit & {
  code:     app
  cluster:  _cluster
  terminal: _terminal
  loop:     _loop
  build:    _build
}).files
`;
}

// A read, around the same machine: its `pricing` state invokes `rate`, a GET
// whose answer moves the row, counting its entries in `pricings`.
const PRICING = `
        pending: on: pay: "pricing"
        pricing: invoke: {
          src: "rate"
          onDone: {target: "settled", actions: [{assign: {failure: {raw: "outcome->'data'->>'usd'"}}}]}
          onError: {target: "failed", actions: [{assign: {failure: {raw: "outcome->>'kind'"}}}]}
        }
        settled: type: "final"
        failed: on: retry: "pending"`;

export const RATE = `rate: {
      input: {currency: "NEW.failure", day: "2026-11-16"}
      sink: {origin: "https://rates.example", credential: {scheme: "Bearer", secret: "RATES_KEY"}}
      request: {method: "GET", path: "/rates/{currency}{?day}"}
      count: "pricings"
      incarnation: "lineage"
      cacheControl: "max-age=3600"
      got: {retry: {limit: 1}, timeout: {request: 3000}}
    }`;

/** The payment program with its write replaced by the read `rate`, the count
 * column it names, and auth, which a read needs; `rate`, `count` and `auth`
 * change them. */
export function readProgram({ rate = RATE, count = `{name: "pricings", type: "int32"},\n          {name: "lineage", type: "uuid"},`, auth = true } = {}): string {
  const program = paymentProgram({ machine: PRICING })
    .replace(`{name: "failure", type: "string"},`, `{name: "failure", type: "string"},\n          ${count}`)
    .replace(/    effects: charge: \{[\s\S]*?\n    \}\n/, `    effects: {\n    ${rate}\n    }\n`);
  return auth ? program.replace("capabilities: {hatches: {},", "capabilities: {auth: {required: false, service: \"/auth\"}, hatches: {},") : program;
}

/** The read program with the signal `vendor`, whose event enters the read's
 * state, counting its moves in `count`, a field of its own beside the read's. */
export function signalledReadProgram(count = "nudges"): string {
  return readProgram({ count: `{name: "pricings", type: "int32"},\n          {name: "lineage", type: "uuid"},\n          {name: "nudges", type: "int32"},` })
    .replace("    effects: {", `    signals: vendor: {machine: "PaymentMachine", event: "pay", id: {path: true}, count: "${count}"}\n    effects: {`);
}

/** Two rows whose moves a ':' between the parts would spell alike: a text key,
 * a state `b:pricing` beside `pricing`, each invoking a read a signal's event
 * enters, and `pricing`'s entry writing the row `a` into `b:pricing`. */
export function collidingSignalProgram(): string {
  return signalledReadProgram()
    .replace(`{name: "id", type: "uuid", pk: true}`, `{name: "id", type: "string", pk: true}`)
    .replace(`pending: on: pay: "pricing"`, `pending: on: {pay: "pricing", other: "b:pricing"}
        "b:pricing": invoke: {src: "rate-other", onDone: "settled", onError: "failed"}`)
    .replace(`pricing: invoke: {`, `pricing: entry: [{effect: {table: "payment", op: "update", values: {status: "b:pricing"}, where: {id: "a"}}}]
        pricing: invoke: {`)
    .replace(`signals: vendor: {`, `signals: other: {machine: "PaymentMachine", event: "other", id: {path: true}, count: "nudges"}\n    signals: vendor: {`)
    .replace("    effects: {", `    effects: {\n    ${RATE.replace("rate: {", `"rate-other": {`)}`);
}

/** Two machines on one entity, each with a read's state `pricing` a signal's
 * event enters, and the first's `pricing` assigning the second's field into
 * its own. */
export function twoMachineSignalProgram(): string {
  return readProgram({ count: `{name: "pricings", type: "int32"},\n          {name: "lineage", type: "uuid"},\n          {name: "nudges", type: "int32"},\n          {name: "zstatus", type: "string"},\n          {name: "zpricings", type: "int32"},\n          {name: "zlineage", type: "uuid"},` })
    .replace(`pricing: invoke: {`, `pricing: entry: [{assign: {zstatus: "pricing"}}]\n        pricing: invoke: {`)
    .replace("    mecha: rows: PaymentMachine: {", `    mecha: rows: PhaseMachine: {name: "PhaseMachine", entity: "Payment", field: "zstatus", initial: "idle", states: {idle: on: phase: "pricing", pricing: invoke: {src: "rate-other", onDone: "idle", onError: "idle"}}}\n    mecha: rows: PaymentMachine: {`)
    .replace("    effects: {", `    signals: {\n      vendor: {machine: "PaymentMachine", event: "pay", id: {path: true}, count: "nudges"}\n      phase: {machine: "PhaseMachine", event: "phase", id: {path: true}, count: "nudges"}\n    }\n    effects: {\n    ${RATE.replace("rate: {", `"rate-other": {`).replace(`count: "pricings"`, `count: "zpricings"`).replace(`incarnation: "lineage"`, `incarnation: "zlineage"`)}`);
}

/** The sink of `rate` its tiers place: the bridge `rates` on the dev tier's
 * stand-ins, the vendor's origin elsewhere. */
const RATE_SIMULATED = `sink: credential: {scheme: "Bearer", secret: "RATES_KEY"}`;
const RATE_TIERS = `app: meta: tiers: {
  dev: effects: rate: sink: bridge: "rates"
  sandbox: effects: rate: sink: origin: "https://rates.example"
  production: effects: rate: sink: origin: "https://rates.example"
}
`;

/** The read program with `rate`'s sink replaced by `sink`, its tiers placing
 * the default one, and the bridge `rates`, declared as `bridge`, over the
 * container hatch `vendor`. */
export function bridgedReadProgram({ sink, bridge = `{container: "vendor", port: 3000, simulator: dockerfile: from: name: "alpine:3.22"}` }: { sink?: string; bridge?: string } = {}): string {
  return readProgram({ rate: RATE.replace(/sink: \{.*\}\}/, sink ?? RATE_SIMULATED) }) +
    `\napp: capabilities: hatches: vendor: {kind: "container", note: "the vendor's API, played locally"}\napp: state: bridges: rates: ${bridge}\n` +
    `_cluster: surface: targets: vendor: {activate: "", dockerfile: {from: name: "alpine:3.22"}, compose: {}}\n` +
    (sink === undefined ? RATE_TIERS : "");
}

export async function cue(args: string[], code: string): Promise<{ success: boolean; stdout: string; stderr: string }> {
  const child = new Deno.Command("cue", { args, stdin: "piped", stdout: "piped", stderr: "piped" }).spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(code));
  await writer.close();
  const res = await child.output();
  return { success: res.success, stdout: new TextDecoder().decode(res.stdout), stderr: new TextDecoder().decode(res.stderr) };
}

export async function emitFiles(code: string): Promise<Record<string, { text: string; data?: any }>> {
  const res = await cue(["export", "-", "-e", "out", "--out", "json"], code);
  if (!res.success) throw new Error(res.stderr);
  return JSON.parse(res.stdout);
}


/** The base URL each effect's daprd endpoint dials, by effect, in the
 * deployment `env` names, dev where it names none, as the launched stack
 * runs: config.json as mecha's render.ts writes it. By URL,
 * so pronto's own type check, which holds no mecha, never resolves it. */
export async function renderedEndpoints(files: Record<string, { data?: any }>, env: Record<string, string> = {}): Promise<Record<string, string>> {
  const { deploymentNamed, endpoints, parseConfig } = await import(new URL("../../libraries/mecha/services/airlock/config.ts", import.meta.url).href);
  const { expand } = await import(new URL("../../libraries/mecha/services/airlock/expand.ts", import.meta.url).href);
  const deployment = deploymentNamed(parseConfig(JSON.stringify(files["config.json"].data), "config.json"), env.PRONTO_DEPLOYMENT ?? "dev");
  const rendered = endpoints(expand({ effects: deployment.effects }, env).effects) as Record<string, string>;
  return Object.fromEntries(Object.entries(rendered).map(([f, text]) => [f.replace(/\.yaml$/, ""), JSON.parse(text).spec.baseUrl]));
}

/** Where the edge's dispatcher calls each effect in the cloudflare deployment
 * `name`, its references expanded from `env` (mecha-edge's edgeTarget over
 * config.json, each bridge it reaches bound), or "not deployed" where the
 * object settles it undispatched (notDeployed). By URL, as above. */
export async function edgeTargets(files: Record<string, { data?: any }>, name = "cloudflare", env: Record<string, string> = {}): Promise<Record<string, unknown>> {
  const { deploymentNamed, notDeployed, parseConfig } = await import(new URL("../../libraries/mecha/services/airlock/config.ts", import.meta.url).href);
  const { edgeTarget } = await import(new URL("../../libraries/mecha/packages/mecha-edge/src/deployment.ts", import.meta.url).href);
  const deployment = deploymentNamed(parseConfig(JSON.stringify(files["config.json"].data), "config.json"), name, "cloudflare");
  const bridges = Object.fromEntries(Object.values(deployment.effects as Record<string, { bridge?: string } | null>).flatMap((s) =>
    s !== null && s.bridge !== undefined ? [[s.bridge, { binding: `BRIDGE_${s.bridge.toUpperCase().replaceAll("-", "_")}`, isolate: false }]] : []
  ));
  return Object.fromEntries(Object.keys(deployment.effects).map((effect) => [
    effect,
    notDeployed(deployment, effect, "failed") === null ? edgeTarget(deployment, effect, bridges, env) : "not deployed",
  ]));
}

/** Kubernetes' command/args expansion (k8s.io/kubernetes expansion.Expand):
 * reduces $$ to $ and refuses unescaped $(VAR) references in verbatim scripts,
 * so Docker-run k8s Job tests execute what kubelet hands the container. */
export function expandK8sCommand(command: string[]): string[] {
  return command.map((s) => {
    let out = "";
    for (let i = 0; i < s.length; i++) {
      if (s[i] === "$" && i + 1 < s.length) {
        if (s[i + 1] === "$") {
          out += "$";
          i++;
          continue;
        }
        if (s[i + 1] === "(") {
          const end = s.indexOf(")", i + 2);
          if (end !== -1) throw new Error(`unescaped Kubernetes reference in command: ${s.slice(i, end + 1)}`);
        }
      }
      out += s[i];
    }
    return out;
  });
}

export async function payerMigrations(): Promise<{ predicates: string; machines: string }> {
  const program = paymentProgram({ machine: "pending: {}" })
    .replace(/\n {4}effects: charge: \{[\s\S]*?\n {4}}\n/, "\n") + `
app: state: mecha: rows: PaymentRules: {
  entity: "Payment"
  guards: payer: {
    src: "shell/validations/payer.js"
    note: "a payer sends its own payments; the service sends any"
    edges: [{table: "member", key: "user_id", from: "$origin"}]
    module: {
      statements: ""
      completion: "({ context, event }) => event._origin === undefined ? context.rows.member.length === 0 : event._origin === 'user:' + event.row.sent_by && context.rows.member.some(m => m.group_id === 'payers')"
    }
  }
  on: insert: guard: "payer"
}
`;
  const emitted = await cue(["export", "-", "-e", '{predicates: out[".pronto/database/migrations/009_validations.sql"].text, machines: out[".pronto/database/migrations/010_machines.sql"].text}', "--out", "json"], program);
  if (!emitted.success) throw new Error(emitted.stderr);
  return JSON.parse(emitted.stdout);
}
