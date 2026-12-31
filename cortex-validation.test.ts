import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { cue, paymentProgram } from "./effects-fixtures.ts";

Deno.test("one backend function cannot span multiple source migrations", async () => {
  const program = paymentProgram({ entity: `
    Alpha: {table: "alpha", durability: "server", fields: [{name: "id", type: "string", pk: true}, {name: "status", type: "string"}]}
    Beta: {table: "beta", durability: "server", fields: [{name: "id", type: "string", pk: true}, {name: "status", type: "string"}]}` }) + `
app: state: cortex: {
  AlphaMachine: {config: {id: "alpha", initial: "idle", meta: {host: "mecha", entity: "Alpha", field: "status", function: "advance_jobs", migration: "019_jobs.sql", watch: ["Alpha"]}, invoke: {src: "facts"}, states: {idle: {}}}, setup: {actors: {facts: {via: "query", event: "facts", select: "SELECT id AS key, 'facts' AS event, '{}'::jsonb AS payload FROM alpha"}}, guards: {}, actions: {}}}
  BetaMachine: {config: {id: "beta", initial: "idle", meta: {host: "mecha", entity: "Beta", field: "status", function: "advance_jobs", migration: "020_jobs.sql", watch: ["Beta"]}, invoke: {src: "facts"}, states: {idle: {}}}, setup: {actors: {facts: {via: "query", event: "facts", select: "SELECT id AS key, 'facts' AS event, '{}'::jsonb AS payload FROM beta"}}, guards: {}, actions: {}}}
}`;
  const result = await cue(["export", "-", "-e", "app"], program);
  assertEquals(result.success, false);
  assertStringIncludes(result.stderr, "Cortex function advance_jobs spans migrations");
  const sameGroup = await cue(["export", "-", "-e", "app"], program.replace('migration: "020_jobs.sql"', 'migration: "019_jobs.sql"'));
  assertEquals(sameGroup.success, true, sameGroup.stderr);
});

Deno.test("backend query emits a source migration and rejects browser actors", async () => {
  const { emitFiles } = await import("./effects-fixtures.ts");
  const { compileCortexSources } = await import("./cortex-sources.ts");
  const program = paymentProgram() + `
app: state: cortex: PaymentFlow: {
  config: {id: "payment_flow", initial: "idle", meta: {host: "mecha", entity: "Payment", field: "failure", function: "advance_payment", migration: "019_payment.sql", watch: ["Payment"]}, invoke: {src: "facts"}, states: {idle: {on: {facts: {}}}}}
  setup: {actors: {facts: {via: "query", event: "facts", select: "SELECT id AS key, 'facts' AS event, '{}'::jsonb AS payload FROM payment"}}, guards: {}, actions: {}}
}`;
  for (const host of ["mech", "omnishell"]) {
    const invalid = await cue(["export", "-", "-e", "app"], program.replace('host: "mecha"', `host: "${host}"`));
    assertEquals(invalid.success, false, `query chart with host ${host} must not silently omit its migration`);
  }
  const inferred = await emitFiles(program.replace('host: "mecha", ', ""));
  assertEquals(".pronto/database/migrations/019_payment.sql" in inferred, true);
  const files = await emitFiles(program) as unknown as Record<string, { format: string; data: { charts: Parameters<typeof compileCortexSources>[0]; entities: Parameters<typeof compileCortexSources>[1] }; text: string }>;
  const source = files[".pronto/database/migrations/019_payment.sql"];
  assertEquals(source.format, "cortex-sql");
  assertStringIncludes(compileCortexSources(source.data.charts, source.data.entities), "advance_payment");
  assertStringIncludes(files[".pronto/database/migrations/010_machines.sql"].text, "@PRONTO_XSTATE");
  const lifecycle = await emitFiles(program + '\napp: state: mecha: rows: Audit: {entity: "Payment", on: insert: actions: [{assign: {failure: ""}}]}') as unknown as Record<string, { data: { machines: Record<string, { on?: unknown; states?: unknown }> } }>;
  assertEquals(lifecycle[".pronto/check-inputs.json"].data.machines.Audit.states, undefined);
  assertEquals(typeof lifecycle[".pronto/check-inputs.json"].data.machines.Audit.on, "object");
  const rejected = await cue(["export", "-", "-e", "app"], program.replace('via: "query", event: "facts", select:', 'via: "observe", event: "facts", select:'));
  assertEquals(rejected.success, false);
});

Deno.test("raw baselines replace machine and Cortex emissions without duplicating their names", async () => {
  const { emitFiles } = await import("./effects-fixtures.ts");
  const program = paymentProgram() + `
app: state: cortex: PaymentFlow: {
  config: {id: "payment_flow", initial: "idle", meta: {host: "mecha", entity: "Payment", field: "failure", function: "advance_payment", migration: "019_payment.sql", watch: ["Payment"]}, invoke: {src: "facts"}, states: {idle: {on: {facts: {}}}}}
  setup: {actors: {facts: {via: "query", event: "facts", select: "SELECT id AS key, 'facts' AS event, '{}'::jsonb AS payload FROM payment"}}, guards: {}, actions: {}}
}
app: state: rawMigrations: [
  {name: "003_rls.sql", src: "baseline/003_rls.sql"},
  {name: "004_types.sql", src: "baseline/004_types.sql"},
  {name: "005_create_tables.sql", src: "baseline/005_create_tables.sql"},
  {name: "010_machines.sql", src: "baseline/010_machines.sql"},
  {name: "019_payment.sql", src: "baseline/019_payment.sql"},
]
`;
  const files = await emitFiles(program) as unknown as Record<string, { src?: string; text?: string; data?: unknown }>;
  // Raw baselines are applied from src directly without emitting duplicate copies in .pronto/database/migrations/.
  for (const name of ["003_rls.sql", "004_types.sql", "005_create_tables.sql", "010_machines.sql", "019_payment.sql"]) {
    assertEquals(files[`.pronto/database/migrations/${name}`], undefined);
  }
  const listed = await cue(["export", "-", "-e", "_cluster.state.migrations", "--out", "json"], program);
  assertEquals(listed.success, true, listed.stderr);
  const names = JSON.parse(listed.stdout) as string[];
  for (const src of ["baseline/003_rls.sql", "baseline/004_types.sql", "baseline/005_create_tables.sql", "baseline/010_machines.sql", "baseline/019_payment.sql"]) assertEquals(names.filter((path) => path === src).length, 1);
  const duplicate = await cue(["export", "-", "-e", "app.state", "--out", "json"], program.replace('{name: "019_payment.sql", src: "baseline/019_payment.sql"}', '{name: "010_machines.sql", src: "other/010_machines.sql"}'));
  assertEquals(duplicate.success, false);
  assertStringIncludes(duplicate.stderr, "UniqueItems");
});

Deno.test("a row machine's tags reach check-inputs.json, and the empty string is a state", async () => {
  const { emitFiles } = await import("./effects-fixtures.ts");
  const program = paymentProgram() + `
app: state: mecha: rows: Gate: {entity: "Payment", field: "failure", initial: "", states: {
  "": {on: {go: "rest"}}
  rest: {tags: ["settled"], on: {again: "rest"}}
}}
`;
  const gate = (await emitFiles(program))[".pronto/check-inputs.json"].data.machines.Gate;
  assertEquals(gate.initial, "");
  assertEquals(gate.states.rest.tags, ["settled"]);
});
