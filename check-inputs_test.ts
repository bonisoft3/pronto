import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { declarations, engineSql, verification, verificationFiles } from "./verification-files.ts";
import { strict as assert } from "node:assert";
import { fileURLToPath } from "node:url";
import { readCheckInputs } from "./check-inputs.ts";
import { identitiesOf } from "./identity.ts";
import { typeTable } from "./type-table.ts";

const inputs = { version: 1 as const, types: typeTable(), entities: {}, reducers: {}, hatches: {}, rawMigrations: [], duckstreams: {} };

Deno.test("checker inputs require generation and reject unsupported or malformed output", async () => {
  const app = await Deno.makeTempDir();
  try {
    await assert.rejects(() => readCheckInputs(app), Deno.errors.NotFound);
    await Deno.mkdir(`${app}/.pronto`);
    for (const value of [null, {}, { ...inputs, version: 2 }, { ...inputs, types: null }, { ...inputs, types: {} }, { ...inputs, entities: [] }, { ...inputs, hatches: null }, { ...inputs, reducers: [] }, { ...inputs, rawMigrations: {} }, { ...inputs, duckstreams: [] }]) {
      await Deno.writeTextFile(`${app}/.pronto/check-inputs.json`, JSON.stringify(value));
      await assert.rejects(() => readCheckInputs(app), { message: /regenerate the application/ });
    }
    await Deno.writeTextFile(`${app}/.pronto/check-inputs.json`, "{");
    await assert.rejects(() => readCheckInputs(app), SyntaxError);
    await Deno.writeTextFile(`${app}/.pronto/check-inputs.json`, JSON.stringify(inputs));
    assert.deepEqual(await readCheckInputs(app), inputs);
  } finally {
    await Deno.remove(app, { recursive: true });
  }
});

Deno.test("identity and SQL checks read generation without permission to evaluate CUE", async () => {
  const app = await Deno.makeTempDir();
  const run = async (checker: string, args: string[]) => {
    const output = await new Deno.Command(Deno.execPath(), {
      args: ["run", "--no-config", "--allow-read", fileURLToPath(new URL(checker, import.meta.url)), ...args],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert.deepEqual(output.success, true, new TextDecoder().decode(output.stderr));
    return JSON.parse(new TextDecoder().decode(output.stdout));
  };
  try {
    await Deno.mkdir(`${app}/.pronto`);
    const row = { name: "Row", table: "row", id: "0xc75ee275aaa2d971", fields: [{ name: "id", type: "text", ordinal: 1 }] };
    await Deno.writeTextFile(`${app}/identity.json`, JSON.stringify(identitiesOf([row])));
    await Deno.writeTextFile(`${app}/.pronto/check-inputs.json`, JSON.stringify({
      ...inputs,
      entities: { Row: row },
      hatches: { trusted: { kind: "sql", files: ["trusted.sql"], note: "external schema" } },
    }));
    await Deno.writeTextFile(`${app}/trusted.sql`, "invalid SQL withheld by the declared hatch");
    await Deno.writeTextFile(`${app}/ir.html`, "");
    assert.deepEqual(await run("identity.ts", ["check", app]), []);
    assert.deepEqual(await run("check-sql.ts", [app]), []);
    await Deno.writeTextFile(`${app}/.pronto/check-inputs.json`, JSON.stringify({
      ...inputs, entities: { Row: { ...row, fields: [] } },
    }));
    const changed = await new Deno.Command(Deno.execPath(), {
      args: ["run", "--no-config", "--allow-read", fileURLToPath(new URL("identity.ts", import.meta.url)), "check", app],
      stdout: "piped", stderr: "piped",
    }).output();
    assert.deepEqual(changed.code, 1);
    assert.match(JSON.parse(new TextDecoder().decode(changed.stdout))[0].message, /lost ordinal 1/);
    await Deno.writeTextFile(`${app}/.pronto/check-inputs.json`, JSON.stringify({
      ...inputs, hatches: { trusted: { kind: "sql", files: ["trusted.sql"], note: "external schema" } },
    }));
    await Deno.remove(`${app}/trusted.sql`);
    const output = await new Deno.Command(Deno.execPath(), {
      args: ["run", "--no-config", "--allow-read", fileURLToPath(new URL("check-sql.ts", import.meta.url)), app],
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert.deepEqual(output.code, 1);
    assert.deepEqual(JSON.parse(new TextDecoder().decode(output.stdout))[0].message, "hatch withholds trusted.sql, which the app does not have");
  } finally {
    await Deno.remove(app, { recursive: true });
  }
});

Deno.test("one Mecha namespace keeps reducer and row-machine contracts distinct", async () => {
  const { cue, paymentProgram } = await import("./effects-fixtures.ts");
  const program = paymentProgram() + `
app: state: mecha: reducers: counter: {
  rules: "machines/counter.js"
  machine: {
    config: {initial: "ready", states: ready: {}}
    setup: {
      version: 1
      types: {
        context: {type: "object", fields: {}}
        view: {type: "object", fields: {}}
        events: {}
      }
    }
  }
}
`;
  const result = await cue(["export", "-", "-e", 'out[".pronto/check-inputs.json"].data', "--out", "json"], program);
  assert.equal(result.success, true, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.deepEqual(Object.keys(data.reducers), ["counter"]);
  assert.deepEqual(Object.keys(data.machines), ["PaymentMachine"]);
  assert.equal(data.reducers.counter.name, "counter");
  assert.equal(data.machines.PaymentMachine.entity, "Payment");
  const parent = await cue(["export", "-", "-e", "app"], program + `
app: state: cortex: root: {
  config: {id: "root", initial: "active", states: active: {meta: screen: "board", invoke: src: "counter"}}
  setup: actors: counter: {machine: "counter", via: "local", handler: "machines/counter.js"}
}
`);
  assert.equal(parent.success, false);
  assert.match(parent.stderr, /counter has no initializer/);
  for (const extra of [
    "app: state: hybrids: {}",
    "app: state: machines: {}",
    'app: state: mecha: reducers: counter: entity: "Payment"',
    'app: state: mecha: reducers: counter: level: "external"',
    'app: state: mecha: reducers: counter: unknown: true',
    'app: state: mecha: reducers: neither: {}',
    'app: state: mecha: counter: {}',
  ]) {
    const invalid = await cue(["export", "-", "-e", "app"], program + extra);
    assert.equal(invalid.success, false, extra);
  }
  for (const [source, required] of [
    [program.replace('rules: "machines/counter.js"', ""), "rules"],
    [program.replace('initial: "ready", states: ready: {}', ""), "initial"],
  ]) {
    const invalid = await cue(["export", "-", "-e", "app"], source);
    assert.equal(invalid.success, false, required);
    assert.match(invalid.stderr, new RegExp(required));
  }
});

Deno.test("collectFlagFindings exempts only the declared generated flag bootstrap step", async () => {
  const { collectFlagFindings, generatedFlagMigrationPath } = await import("./check-sql.ts");
  const app = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${app}/.pronto/database/migrations`, { recursive: true });
    assert.equal(await generatedFlagMigrationPath(app, undefined), null);
    assert.equal(await generatedFlagMigrationPath(app, ["banner"]), ".pronto/database/migrations/009_flags.sql");
    const m009 = ".pronto/database/migrations/009_flags.sql";
    const m020 = ".pronto/database/migrations/020_flags.sql";
    const m025 = ".pronto/database/migrations/025_flags.sql";
    for (const rel of [m009, m020, m025]) {
      await Deno.writeTextFile(`${app}/${rel}`, "SELECT pronto_flags.value('undeclared');\n");
    }
    // Without flagDefinitions (flags === undefined), even 009_flags.sql and 025_flags.sql are checked.
    assert.deepEqual(
      (await collectFlagFindings(app, [m009, m025], undefined)).map((f) => f.path),
      [m009, m025],
    );
    // With default placement (009_flags.sql), only 009_flags.sql is exempted; 025_flags.sql is still checked.
    assert.deepEqual(
      (await collectFlagFindings(app, [m009, m025], ["banner"])).map((f) => f.path),
      [m025],
    );
    // With placed flags (020_flags.sql), only 020_flags.sql is exempted; 009_flags.sql and 025_flags.sql are checked.
    await Deno.writeTextFile(`${app}/.pronto/cluster.json`, JSON.stringify({ steps: { flags: "020_flags.sql" } }));
    assert.equal(await generatedFlagMigrationPath(app, undefined), null);
    assert.equal(await generatedFlagMigrationPath(app, ["banner"]), m020);
    assert.deepEqual(
      (await collectFlagFindings(app, [m009, m020, m025], ["banner"])).map((f) => f.path),
      [m009, m025],
    );
  } finally {
    await Deno.remove(app, { recursive: true });
  }
});

Deno.test("handler contracts emit into .pronto/check-inputs.json and never into .pronto/shell/", async () => {
  const { cue, paymentProgram } = await import("./effects-fixtures.ts");
  const program = paymentProgram().replace(
    "handlers: {}",
    `handlers: {
      note: {
        of: "board"
        src: "shell/handlers/note.js"
        note: "records a note"
        reads: ["payment"]
        writes: ["payment.failure"]
        requires: "event.type == 'mark'"
        ensures: {
          "keeps total": "after.payment.size() == before.payment.size()"
        }
        examples: [{
          state: {rows: {payment: [{id: "p1", status: "pending", total: "1.00", failure: ""}]}}
          event: {type: "mark"}
          expect: "result.updates.size() == 0"
        }, {
          state: {rows: {payment: []}}
          event: {type: "throw"}
          throws: "boom"
        }]
      }
      plain: {
        of: "board"
        src: "shell/handlers/plain.js"
        note: "no contract"
      }
    }`,
  );
  const result = await cue(["export", "-", "-e", "out", "--out", "json"], program);
  assert.equal(result.success, true, result.stderr);
  const files = JSON.parse(result.stdout) as Record<string, { data?: Record<string, unknown> }>;
  const checkInputs = files[".pronto/check-inputs.json"].data!;
  assert.deepEqual(Object.keys(checkInputs.handlers as Record<string, unknown>), ["shell/handlers/note.js"]);
  const contract = (checkInputs.handlers as Record<string, Record<string, unknown>>)["shell/handlers/note.js"];
  assert.deepEqual(contract.reads, ["payment"]);
  assert.deepEqual(contract.writes, ["payment.failure"]);
  assert.equal(contract.requires, "event.type == 'mark'");
  for (const [path, file] of Object.entries(files)) {
    if (!path.startsWith(".pronto/shell/")) continue;
    const serialized = JSON.stringify(file);
    assert.equal(serialized.includes("ensures"), false, `${path} leaked ensures`);
    assert.equal(serialized.includes("keeps total"), false, `${path} leaked example/ensures`);
  }
});

Deno.test("state invariants emit into .pronto/check-inputs.json, never into production bundles, and reject malformed declarations", async () => {
  const { cue, paymentProgram } = await import("./effects-fixtures.ts");
  const program = paymentProgram() + `
app: state: invariants: "no-orphan-sentinel": {
  sql: "SELECT id FROM public.payment WHERE status = 'bad'"
  note: "never persists bad status"
}
`;
  const result = await cue(["export", "-", "-e", "out", "--out", "json"], program);
  assert.equal(result.success, true, result.stderr);
  const files = JSON.parse(result.stdout) as Record<string, unknown>;
  const checkInputs = (files[".pronto/check-inputs.json"] as { data: Record<string, unknown> }).data;
  assert.deepEqual(checkInputs.invariants, {
    "no-orphan-sentinel": {
      sql: "SELECT id FROM public.payment WHERE status = 'bad'",
      note: "never persists bad status",
    },
  });
  for (const [path, file] of Object.entries(files)) {
    if (!path.startsWith(".pronto/shell/") && !path.startsWith(".pronto/database/")) continue;
    const serialized = JSON.stringify(file);
    assert.equal(serialized.includes("no-orphan-sentinel"), false, `${path} leaked invariant`);
  }
  for (const invalid of [
    `app: state: invariants: "BadName": { sql: "SELECT 1", note: "ok" }`,
    `app: state: invariants: "empty-sql": { sql: "", note: "ok" }`,
    `app: state: invariants: "empty-note": { sql: "SELECT 1", note: "" }`,
  ]) {
    const bad = await cue(["export", "-", "-e", "app"], paymentProgram() + invalid);
    assert.equal(bad.success, false, invalid);
  }

  const app = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${app}/.pronto`);
    for (const badInvariants of [
      [],
      "not-an-object",
      { bad: null },
      { bad: { sql: "", note: "ok" } },
      { bad: { sql: "SELECT 1", note: "" } },
    ]) {
      await Deno.writeTextFile(
        `${app}/.pronto/check-inputs.json`,
        JSON.stringify({ ...inputs, invariants: badInvariants }),
      );
      await assert.rejects(() => readCheckInputs(app), { message: /regenerate the application/ });
    }
  } finally {
    await Deno.remove(app, { recursive: true });
  }
});

Deno.test("effect contracts and scenarios emit into .pronto/check-inputs.json and never leak into runtime manifests", async () => {
  const { cue, paymentProgram } = await import("./effects-fixtures.ts");
  const program = paymentProgram({
    effect: `
      ensures: { "valid envelope": "has(result.done) || has(result.failed) || has(result.retry)" }
      examples: [{
        input: { amount: 100, currency: "brl" }
        answers: [{ status: 200, body: { id: "ok" } }]
        expect: "result.done.id == 'ok'"
      }]
    `,
  }).replace('origin: "https://api.acquirer.example", ', "") + `
app: capabilities: hatches: "pay-sim": { kind: "container", note: "payment simulator" }
app: state: bridges: acquirer: { container: "pay-sim", port: 8080, simulator: true, simulatorSrc: "sim.ts" }
_cluster: surface: targets: "pay-sim": { activate: "", dockerfile: { from: name: "alpine:3.22" }, compose: {} }
app: meta: tiers: {
  dev: effects: charge: sink: bridge: "acquirer"
  sandbox: effects: charge: sink: origin: "https://api.acquirer.example"
  production: sandbox
}
app: state: effectScenarios: "pay-flow": {
  steps: [
    { effect: "charge", input: { amount: 100, currency: "brl" }, expect: "has(result.done)" },
    { bridge: "acquirer", method: "GET", path: "/_simulator/health", expect: "status == 200" },
  ]
  expect: "size(steps) == 2"
}
`;
  const result = await cue(["export", "-", "-e", "out", "--out", "json"], program);
  assert.equal(result.success, true, result.stderr);
  const files = JSON.parse(result.stdout) as Record<string, { data?: Record<string, unknown> }>;
  const checkInputs = files[".pronto/check-inputs.json"].data!;
  const charge = (checkInputs.effects as Record<string, Record<string, unknown>>).charge;
  assert.deepEqual(charge.ensures, { "valid envelope": "has(result.done) || has(result.failed) || has(result.retry)" });
  assert.equal(Array.isArray(charge.examples), true);
  assert.deepEqual(checkInputs.bridges, { acquirer: { simulatorSrc: "sim.ts", port: 8080 } });
  assert.deepEqual(checkInputs.effectBridges, { charge: "acquirer" });
  assert.equal("pay-flow" in (checkInputs.effectScenarios as Record<string, unknown>), true);
  for (const [path, file] of Object.entries(files)) {
    if (!path.startsWith(".pronto/shell/") && !path.startsWith(".pronto/airlock/")) continue;
    const serialized = JSON.stringify(file);
    assert.equal(serialized.includes("valid envelope"), false, `${path} leaked ensures`);
    assert.equal(serialized.includes("pay-flow"), false, `${path} leaked effectScenarios`);
    assert.equal(serialized.includes("simulatorSrc"), false, `${path} leaked simulatorSrc`);
  }
});

Deno.test("verification files isolate edits, preserve SQL order and reject incomplete generations", async () => {
  const app = await Deno.makeTempDir();
  try {
    const source = "CREATE OR REPLACE FUNCTION hybrid_play.engine_text(input text) AS $$ 'ação' $$;";
    const engine = { bytes: new TextEncoder().encode(source).length, sha256: createHash("sha256").update(source).digest("hex") };
    const script = "SET lock_timeout = '5s';\n" + source + "\nREVOKE ALL;";
    assert.throws(() => engineSql(script, "play", { ...engine, bytes: 0 }), /invalid engine metadata/);
    assert.equal(engineSql(script, "play", engine), source);
    assert.throws(() => engineSql(script + script, "play", engine), /ambiguous/);
    assert.throws(() => engineSql(script.replace("ação", "açao"), "play", engine), /digest mismatch/);
    assert.throws(() => engineSql(script, "missing", engine), /missing/);

    const compiled = { play: { source: "first", engine } };
    const data = {
      ...inputs, reducers: { play: { name: "play" } }, reducerCases: { play: { move: [{}] } },
      machines: { play: { name: "play" }, Play: { name: "Play" }, "../outside": { name: "../outside" } },
      cortex: { second: { id: "second" }, first: { id: "first" } },
      cortexImplementations: { second: {}, first: {} },
    };
    const { shared, files } = verificationFiles(data, compiled, ["board"]);
    assert.equal(shared.version, 2);
    for (const key of ["reducers", "reducerCases", "machines", "cortex", "cortexImplementations"]) assert(!(key in shared));
    const next = verificationFiles(data, { play: { source: "edited", engine } }, ["board"]);
    assert.deepEqual([...files.keys()].filter(path => files.get(path) !== next.files.get(path)), [".pronto/verification/reducer/play.json"]);
    assert.equal(new Set([...files.keys()].map(p => p.toLowerCase())).size, files.size);
    for (const [path, body] of files) {
      assert(!path.includes(".."));
      await Deno.mkdir(dirname(app + "/" + path), { recursive: true });
      await Deno.writeTextFile(app + "/" + path, body);
    }
    for (const key of ["reducers", "machines", "reducerCases", "cortex", "cortexImplementations"]) {
      await Deno.writeTextFile(app + "/.pronto/check-inputs.json", JSON.stringify({ ...shared, [key]: {} }));
      await assert.rejects(() => readCheckInputs(app), /invalid checker inputs/);
      await assert.rejects(() => declarations(app), /invalid checker inputs/);
    }
    await Deno.writeTextFile(app + "/.pronto/check-inputs.json", JSON.stringify(shared));
    const catalog = await verification(app);
    assert.deepEqual((await catalog.reducer("play")).cases, data.reducerCases.play);
    const joined = await declarations(app);
    assert.deepEqual(joined.machines, data.machines);
    assert.deepEqual(Object.keys(joined.cortex), ["second", "first"]);
    const path = app + "/.pronto/verification/reducer/play.json";
    await Deno.remove(path);
    assert.deepEqual(await readCheckInputs(app), shared);
    assert.deepEqual(await catalog.rows(), data.machines);
    await assert.rejects(() => declarations(app), Deno.errors.NotFound);
    await Deno.writeTextFile(path, JSON.stringify({ version: 1, kind: "row", name: "play" }));
    await assert.rejects(() => catalog.reducer("play"), /invalid verification file/);
    const alias = ".pronto/verification/screen/~" + createHash("sha256").update("board").digest("hex") + ".json";
    for (const manifest of [null, { version: 1, entries: [null] },
      { version: 1, entries: [{ kind: "screen", name: "board", path: alias }] }]) {
      await Deno.writeTextFile(app + "/.pronto/verification/index.json", JSON.stringify(manifest));
      await assert.rejects(() => verification(app), /invalid/);
    }
  } finally {
    await Deno.remove(app, { recursive: true });
  }
});
