import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { cue, emitFiles, paymentProgram } from "./effects-fixtures.ts";

const lifecycle = `
app: state: mecha: rows: PaymentRules: {
  entity: "Payment"
  guards: positive: {
    src: "shell/validations/positive.js"
    note: "payments have positive totals"
    edges: []
    module: {statements: "", completion: "({ context, event }) => event.row.total > 0"}
  }
  on: {
    insert: guard: "positive"
    update: {guard: ["positive"], actions: {raise: {notify: "payments", payload: "NEW.id::text"}}}
  }
}
`;

Deno.test("lifecycle guards derive the entity's operation-specific predicates", async () => {
  const result = await cue(["export", "-", "-e", "app.state.entities.Payment.validations", "--out", "json"], paymentProgram() + lifecycle);
  assertEquals(result.success, true, result.stderr);
  const guards = JSON.parse(result.stdout);
  assertEquals(guards.positive.machine, "PaymentRules");
  assertEquals(guards.positive.on, ["insert", "update"]);
});

Deno.test("the lifecycle interpreter checks guards before relational actions", async () => {
  const files = await emitFiles(paymentProgram() + lifecycle);
  const extensions = files[".pronto/database/migrations/000_extensions.sql"].text;
  const predicates = files[".pronto/database/migrations/009_validations.sql"].text;
  const machines = files[".pronto/database/migrations/010_machines.sql"].text;
  assertEquals(extensions, "-- no extensions required\n");
  assertStringIncludes(predicates, "CREATE EXTENSION IF NOT EXISTS plv8;");
  assertEquals(predicates.includes("-- tier: container"), false);
  assertStringIncludes(predicates, "DROP TRIGGER IF EXISTS payment_validate");
  assertEquals(predicates.includes("CREATE TRIGGER payment_validate"), false);
  const update = machines.slice(machines.indexOf('CREATE OR REPLACE FUNCTION "trg_payment_PaymentRules_reducer"'));
  assertStringIncludes(update, "payment_validation_positive");
  assertEquals(update.indexOf("payment_validation_positive") < update.indexOf("pg_notify"), true);
  assertStringIncludes(update, "AFTER INSERT OR UPDATE OR DELETE");
});

Deno.test("lifecycle shorthand and explicit actions normalize to the same SQL", async () => {
  const action = '{raise: {notify: "payments", payload: "updated"}}';
  const program = (value: string) => paymentProgram() + `
app: state: mecha: rows: PaymentRules: {entity: "Payment", on: update: ${value}}
`;
  const sql = async (value: string) => (await emitFiles(program(value)))[".pronto/database/migrations/010_machines.sql"].text;
  const single = await sql(action);
  assertStringIncludes(single, "pg_notify('payments', 'updated')");
  for (const form of [`[${action}]`, `{actions: ${action}}`, `{actions: [${action}]}`]) {
    assertEquals(await sql(form), single);
  }
  for (const invalid of [`{actions: {}, reject: "mixed"}`, `[{raise: {notify: "payments"}}]`]) {
    for (const expr of ["app", "out"]) {
      const result = await cue(["export", "-", "-e", expr], program(invalid));
      assertEquals(result.success, false, `${expr}: ${invalid}`);
    }
  }
});

Deno.test("guarded deletes validate the actions inside the transition", async () => {
  for (const [raise, issue] of [
    ['{notify: "payments", payload: "NEW.id::text"}', "references NEW in delete action"],
    ['{stream: "missing"}', "references undeclared duckstream: missing"],
  ]) {
    const program = paymentProgram() + lifecycle + `
app: state: mecha: rows: PaymentRules: on: delete: {guard: "positive", actions: {raise: ${raise}}}
`;
    const result = await cue(["export", "-", "-e", "app"], program);
    assertEquals(result.success, false);
    assertStringIncludes(result.stderr, issue);
  }
});

Deno.test("lifecycle guards refuse missing ownership, unsafe timing and unused declarations", async () => {
  for (const program of [
    paymentProgram() + lifecycle.replace('insert: guard: "positive"', 'insert: guard: "missing"'),
    paymentProgram() + lifecycle + '\napp: state: mecha: rows: PaymentRules: timing: "BEFORE"',
    paymentProgram() + lifecycle.replaceAll('guard: "positive"', 'actions: {}').replace('guard: ["positive"], ', ''),
    paymentProgram() + '\napp: state: entities: Payment: validations: orphan: {src: "predicate.js", note: "unowned"}',
    paymentProgram() + lifecycle + '\napp: state: mecha: rows: PaymentRules: on: insert: actions: assign: total: 1',
  ]) {
    const result = await cue(["export", "-", "-e", "out", "--out", "json"], program);
    assertEquals(result.success, false, program);
  }
});

Deno.test("browser lifecycle guards inherit durability and emit no SQL interpreter", async () => {
  const program = paymentProgram({ entity: 'Draft: {table: "draft", durability: "tab", fields: [{name: "id", type: "uuid", pk: true}]}' }) + lifecycle.replace('entity: "Payment"', 'entity: "Draft"').replace(', actions: {raise: {notify: "payments", payload: "NEW.id::text"}}', '');
  const files = await emitFiles(program);
  assertEquals(files[".pronto/database/migrations/010_machines.sql"].text.includes("PaymentRules"), false);
  const projected = await cue(["export", "-", "-e", "app.state.mecha.rows.PaymentRules.level", "--out", "json"], program);
  assertEquals(projected.success, true, projected.stderr);
  assertEquals(JSON.parse(projected.stdout), "ephemeral");
});

Deno.test("guard ordering follows trigger names and each transition's declared order", async () => {
  const second = '{src: "shell/validations/second.js", note: "second predicate", edges: [], module: {statements: "", completion: "() => false"}}';
  const program = paymentProgram() + lifecycle.replace('insert: guard: "positive"', 'insert: guard: ["second", "positive"]') + `
app: state: mecha: rows: PaymentRules: guards: second: ${second}
app: state: mecha: rows: PaymentRules_A: {
  entity: "Payment"
  guards: other: ${second}
  on: insert: guard: "other"
}
`;
  const result = await cue(["export", "-", "-e", "app.state.entities.Payment.validations", "--out", "json"], program);
  assertEquals(result.success, true, result.stderr);
  const guards = JSON.parse(result.stdout);
  // PostgreSQL sorts the whole trigger name: the suffix puts PaymentRules_A
  // before PaymentRules, even though the shorter machine name sorts first.
  assertEquals(guards.other.order.insert[0] < guards.second.order.insert[0], true);
  assertEquals(guards.second.order.insert[1], 0);
  assertEquals(guards.positive.order.insert[1], 1);
  const files = await emitFiles(program);
  const sql = files[".pronto/database/migrations/010_machines.sql"].text;
  const branch = sql.slice(sql.indexOf('CREATE OR REPLACE FUNCTION "trg_payment_PaymentRules_reducer"'));
  assertEquals(branch.indexOf("payment_validation_second") < branch.indexOf("payment_validation_positive"), true);
});

// Flags, functions and validations all default to 009; mecha refuses two initdb steps on one prefix.
// Either may move, so the one a retained database applied first keeps its name and bytes.
const functions = (program: string) => program.replace("    effects: charge: {", `    functions: round: {rules: "rules/round.js", fuel: 10000, note: "a provider's round"}\n    effects: charge: {`);
const steps = (placed: string) => `\napp: state: steps: {${placed}, note: "no payment row is written below 020"}\n`;
const cluster = (code: string) => cue(["export", "-", "-e", "_cluster.surface.targets.database.dockerfile.copy", "--out", "json"], code);

Deno.test("validations beside database functions or flags run where the program places them", async () => {
  const flags = `\napp: flagDefinitions: flags: banner: {state: "ENABLED", variants: {red: true, blue: false}, defaultVariant: "red"}\n`;
  for (const [code, named] of [
    [functions(paymentProgram() + lifecycle), "database functions and validations"],
    [functions(paymentProgram()) + flags, "flags and database functions"],
    [paymentProgram() + lifecycle + flags, "flags and validations"],
    [functions(paymentProgram() + lifecycle) + flags, "flags and database functions and validations"],
    [functions(paymentProgram() + lifecycle) + flags + steps('flags: "020"'), "database functions and validations"],
  ]) {
    const unplaced = await cue(["export", "-", "-e", "out", "--out", "json"], code);
    assertEquals(unplaced.success, false, code);
    assertStringIncludes(unplaced.stderr, `${named} all default to step 009`);
  }
  for (const [placed, validations, fns] of [['validations: "020"', "020", "009"], ['functions: "020"', "009", "020"]]) {
    const code = functions(paymentProgram() + lifecycle) + steps(placed);
    const files = await emitFiles(code);
    assertStringIncludes(files[`.pronto/database/migrations/${validations}_validations.sql`].text, "payment_validation_positive");
    assertEquals(files[`.pronto/database/migrations/${fns}_functions.sql`].data, { functions: { round: { rules: "rules/round.js", fuel: 10000, note: "a provider's round" } } });
    const copied = await cluster(code);
    assertEquals(copied.success, true, copied.stderr);
  }
  const allThree = functions(paymentProgram() + lifecycle) + flags + steps('flags: "020", validations: "021"');
  const files = await emitFiles(allThree);
  assertStringIncludes(files[".pronto/database/migrations/020_flags.sql"].text, "pronto_client_flags");
  assertStringIncludes(files[".pronto/database/migrations/021_validations.sql"].text, "payment_validation_positive");
  assertEquals(files[".pronto/database/migrations/009_functions.sql"].data, { functions: { round: { rules: "rules/round.js", fuel: 10000, note: "a provider's round" } } });
  assertEquals((files[".pronto/cluster.json"].data as unknown as { steps: { flags: string } }).steps.flags, "020_flags.sql");
  const copied = await cluster(allThree);
  assertEquals(copied.success, true, copied.stderr);
});

// An applied script may never change, so a raw entry holding it replaces the generated one.
Deno.test("a raw migration named as the validations step holds it", async () => {
  const code = paymentProgram() + lifecycle + `\napp: state: rawMigrations: [{name: "009_validations.sql", src: "baseline/009_validations.sql"}]\n`;
  assertEquals((await emitFiles(code))[".pronto/database/migrations/009_validations.sql"], undefined);
  const copied = await cluster(code);
  assertEquals(copied.success, true, copied.stderr);
});

// A raw entry left at a step's old digits would run beside the regenerated step, which overwrites its predicates.
Deno.test("a raw validations, functions or flags migration off its placed step is refused", async () => {
  const raw = (name: string) => `\napp: state: rawMigrations: [{name: "${name}", src: "baseline/${name}"}]\n`;
  const flags = `\napp: flagDefinitions: flags: banner: {state: "ENABLED", variants: {red: true, blue: false}, defaultVariant: "red"}\n`;
  for (const code of [
    paymentProgram() + lifecycle + raw("009_validations.sql") + steps('validations: "020"'),
    functions(paymentProgram()) + raw("009_functions.sql") + steps('functions: "020"'),
    paymentProgram() + flags + raw("009_flags.sql") + steps('flags: "020"'),
  ]) {
    const out = await cue(["export", "-", "-e", "out", "--out", "json"], code);
    assertEquals(out.success, false, code);
    assertStringIncludes(out.stderr, "names a step at other digits");
  }
  const heldFlags = await cue(["export", "-", "-e", "out", "--out", "json"], paymentProgram() + flags + raw("020_flags.sql") + steps('flags: "020"'));
  assertEquals(heldFlags.success, false);
  assertStringIncludes(heldFlags.stderr, "cannot replace the generated flags step");
  const authoredFlagsWithoutFlagDefs = await cue(["export", "-", "-e", "out", "--out", "json"], paymentProgram() + raw("020_flags.sql"));
  assertEquals(authoredFlagsWithoutFlagDefs.success, true, authoredFlagsWithoutFlagDefs.stderr);
});

Deno.test("an app's own raw migration that merely ends in a step's suffix is its own", async () => {
  const out = await cue(["export", "-", "-e", "out", "--out", "json"], paymentProgram() + lifecycle + `\napp: state: rawMigrations: [{name: "015_util_functions.sql", src: "sql/015_util_functions.sql"}]\n`);
  assertEquals(out.success, true, out.stderr);
});

Deno.test("a create effect honors rawWhere when present and omits WHERE otherwise", async () => {
  const audit = 'Audit: {table: "audit", durability: "server", fields: [{name: "id", type: "uuid", pk: true}, {name: "note", type: "string"}]}';
  const program = paymentProgram({ entity: audit }) + `
app: state: mecha: rows: PaymentRules: {
  entity: "Payment"
  on: insert: actions: [
    {effect: {op: "create", table: "audit", rawWhere: "NEW.total > 10", values: {id: {raw: "gen_random_uuid()"}, note: "large"}}}
    {effect: {op: "create", table: "audit", values: {id: {raw: "gen_random_uuid()"}, note: "always"}}}
  ]
}
`;
  const files = await emitFiles(program);
  const sql = files[".pronto/database/migrations/010_machines.sql"].text;
  assertStringIncludes(sql, `INSERT INTO "audit" ("id", "note") SELECT gen_random_uuid(), 'large' WHERE NEW.total > 10;`);
  assertStringIncludes(sql, `INSERT INTO "audit" ("id", "note") VALUES (gen_random_uuid(), 'always');`);
});

// Dropped, the condition let the write happen when the author said it should not.
Deno.test("upsert and accumulate effects honor rawWhere when present and keep VALUES otherwise", async () => {
  const values = 'key: ["id"], values: {id: {raw: "NEW.id"}, n: 1}';
  const custom = 'updateValues: {n: {raw: "tally.n + 2"}}';
  const effects = [`op: "upsert", ${values}`, `op: "upsert", ${values}, ${custom}`, `op: "accumulate", ${values}`, `op: "accumulate", ${values}, ${custom}`];
  const program = paymentProgram() + `
app: state: mecha: rows: PaymentRules: {
  entity: "Payment"
  on: insert: actions: [${effects.flatMap((e) => [`{effect: {table: "tally", ${e}}}`, `{effect: {table: "tally", rawWhere: "NEW.total > 10", ${e}}}`]).join(", ")}]
}
`;
  const sql = (await emitFiles(program))[".pronto/database/migrations/010_machines.sql"].text;
  const sets = [`"n" = EXCLUDED."n"`, `"n" = tally.n + 2`, `"n" = "tally"."n" + EXCLUDED."n"`, `"n" = tally.n + 2`];
  assertEquals(
    sql.split("\n").filter((l) => l.includes('INSERT INTO "tally"')).map((l) => l.trim()),
    sets.flatMap((set) => ["VALUES (NEW.id, 1)", "SELECT NEW.id, 1 WHERE NEW.total > 10"].map((row) => `INSERT INTO "tally" ("id", "n") ${row} ON CONFLICT ("id") DO UPDATE SET ${set};`)),
  );
});

// An option its op never reads would vanish from the SQL without a word.
Deno.test("an effect option its op does not read is refused", async () => {
  const options: Record<string, string> = {
    key: 'key: ["id"]',
    where: "where: {n: 1}",
    lock: `lock: {key: "'k'", when: "true"}, rawWhere: "true"`,
    "lock without rawWhere": `lock: {key: "'k'", when: "true"}`,
    accumulate: 'accumulate: ["n"]',
    updateValues: "updateValues: {n: 2}",
    "accumulate beside updateValues": 'accumulate: ["n"], updateValues: {n: 2}',
  };
  const read: Record<string, string[]> = {
    create: [],
    ensure: ["key", "lock"],
    upsert: ["key", "updateValues"],
    accumulate: ["key", "accumulate", "updateValues"],
    update: ["key", "where"],
    delete: ["key", "where"],
  };
  for (const [op, reads] of Object.entries(read)) {
    for (const [name, option] of Object.entries(options)) {
      const res = await cue(["export", "-", "-e", "app"], paymentProgram() + `
app: state: mecha: rows: PaymentRules: {entity: "Payment", on: insert: actions: [{effect: {op: "${op}", table: "tally", values: {id: {raw: "NEW.id"}, n: 1}, ${option}}}]}
`);
      assertEquals(res.success, reads.includes(name), `${op} with ${name}: ${res.stderr}`);
      if (!res.success) assertStringIncludes(res.stderr, `is not read by ${op}`, `${op} with ${name}`);
    }
  }
});

Deno.test("lifecycle guards accept kebab-case names containing limit", async () => {
  const program = paymentProgram() + `
app: state: mecha: rows: PaymentRules: {
  entity: "Payment"
  guards: {
    limit: {
      src: "shell/validations/limit.js"
      note: "positive"
      edges: []
      module: {statements: "", completion: "({ event }) => event.row.total > 0"}
    }
    "within-limit": {
      src: "shell/validations/within-limit.js"
      note: "below ceiling"
      edges: []
      module: {statements: "", completion: "({ event }) => event.row.total < 100"}
    }
  }
  on: insert: guard: ["limit", "within-limit"]
}
`;
  const files = await emitFiles(program);
  assertStringIncludes(files[".pronto/database/migrations/009_validations.sql"].text, "CREATE OR REPLACE FUNCTION payment_validation_limit(");
  assertStringIncludes(files[".pronto/database/migrations/009_validations.sql"].text, "CREATE OR REPLACE FUNCTION payment_validation_within_limit(");
  assertStringIncludes(files[".pronto/database/migrations/010_machines.sql"].text, "payment_validation_limit(");
  assertStringIncludes(files[".pronto/database/migrations/010_machines.sql"].text, "payment_validation_within_limit(");
  assertEquals((await cluster(program)).success, true);
});
