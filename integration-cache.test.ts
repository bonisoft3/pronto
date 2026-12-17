import { strict as assert } from "node:assert";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { integrate } from "./integration-cache.ts";

const graph = {
  version: 1, app: "shop",
  machines: {
    cart: { files: ["cart.sql"], dependsOn: ["shipping"] },
    shipping: { files: ["shipping.sql"], dependsOn: [] },
    stock: { files: ["stock.sql"], dependsOn: [] },
    chat: { files: ["chat.js"], dependsOn: [] },
  },
  contacts: { shipping: ["machine:dispatch"], dispatch: ["table:items"], stock: ["table:items"] },
  checks: { buy: ["cart"], send: ["shipping"], talk: ["chat"], combined: ["stock", "chat"] },
};
const targets = ["ci-buy", "ci-send", "ci-talk", "ci-combined", "ci-unmapped"];
const manifest = ".pronto/integration-cache.json";

function checkout(root: string) {
  Deno.mkdirSync(join(root, ".pronto"), { recursive: true });
  Deno.writeTextFileSync(join(root, manifest), JSON.stringify(graph));
  for (const m of Object.values(graph.machines)) for (const file of m.files) Deno.writeTextFileSync(join(root, file), "v1");
}

Deno.test("workers share verdicts by bytes and follow machine and table edges to a fixed point", async () => {
  const dir = Deno.makeTempDirSync();
  try {
    const store = join(dir, "cache");
    Deno.mkdirSync(store);
    const first = join(dir, "first"), second = join(dir, "second");
    checkout(first);
    checkout(second);
    const batches: string[][] = [];
    const run = (root: string, context = "linux") => integrate(root, targets, store, context, (batch) => {
      batches.push(batch);
      return Promise.resolve(0);
    });
    await run(first);
    await run(second);
    Deno.writeTextFileSync(join(second, "stock.sql"), "v2");
    await run(second);
    Deno.writeTextFileSync(join(second, "cart.sql"), "v2");
    await run(second);
    Deno.writeTextFileSync(join(second, "new-helper.ts"), "v1");
    await run(second);
    await run(second, "another platform revision");
    Deno.removeSync(join(second, "chat.js"));
    await run(second);
    assert.deepEqual(batches, [targets, ["ci-unmapped"], ["ci-buy", "ci-send", "ci-combined", "ci-unmapped"],
      ["ci-buy", "ci-unmapped"], targets, targets, targets]);
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("failed or moving inputs publish nothing; corrupt entries and unknown dependencies never skip", async () => {
  const dir = Deno.makeTempDirSync();
  try {
    const root = join(dir, "app"), store = join(dir, "cache");
    checkout(root);
    Deno.mkdirSync(store);
    const run = (action: () => number) => integrate(root, ["ci-buy"], store, "one", () => Promise.resolve(action()));
    assert.equal(await run(() => 7), 7);
    await run(() => { Deno.writeTextFileSync(join(root, "cart.sql"), "v2"); return 0; });
    assert.deepEqual([...Deno.readDirSync(store)], []);
    await run(() => 0);
    await run(() => assert.fail("warm run"));
    const [record] = [...Deno.readDirSync(store)];
    Deno.writeTextFileSync(join(store, record.name), "passed");
    assert.equal(await run(() => 8), 8);
    Deno.writeTextFileSync(join(root, manifest), JSON.stringify({ ...graph, checks: { buy: ["missing"] } }));
    await run(() => 0);
    assert.equal(await run(() => 9), 9);
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});

Deno.test("the emitted Sayt command preserves the batch, CLI overrides and exit code", async () => {
  const exported = await new Deno.Command("cue", {
    cwd: new URL("./testdata/emit", import.meta.url),
    args: ["export", "app-user.cue", "optional.cue", "reducer-rows.cue", "integration-cache.cue", "-e", "{cmd: integrationCommand, graph: integrationGraph}"],
  }).output();
  const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes).trim();
  assert.equal(exported.code, 0, decode(exported.stderr));
  const fixture = JSON.parse(decode(exported.stdout));
  const dir = Deno.makeTempDirSync();
  try {
    const app = join(dir, "app"), cache = join(dir, "cache");
    Deno.mkdirSync(join(app, ".pronto"), { recursive: true });
    Deno.mkdirSync(join(app, "machines"));
    Deno.writeTextFileSync(join(app, "machines/parcel.sql"), "select 1;");
    Deno.mkdirSync(cache);
    Deno.writeTextFileSync(join(app, manifest), JSON.stringify(fixture.graph));
    Deno.writeTextFileSync(join(dir, "tools.nu"), `export def --wrapped run-mise [...args] {
      if $args.0 == 'where' { if $args.1 == 'github:bonisoft3/pronto' { $env.TEST_PRONTO } else { $env.TEST_SAYT } } else {
        ^deno ...($args | skip 3)
      }
    }`);
    Deno.writeTextFileSync(join(dir, "integrate.nu"), `export def --wrapped main [--bake --no-up --with-buildx --target: string --no-cache ...rest] {
      if not ($bake and $no_up and $with_buildx) { exit 20 }
      print $target
      if $no_cache { exit 19 }
    }`);
    const call = async (args: string) => {
      const result = await new Deno.Command("nu", {
        cwd: app,
        args: ["-I", dir, "-c", `${fixture.cmd} ${args}`],
        env: { TEST_PRONTO: fileURLToPath(new URL(".", import.meta.url)), TEST_SAYT: dir,
          PRONTO_INTEGRATE_CACHE: cache, PRONTO_INTEGRATE_CONTEXT: "one", SAYT_NO_CACHE: "" },
      }).output();
      assert.equal(result.code, args ? 19 : 0, decode(result.stderr));
      return decode(result.stdout);
    };
    assert.equal(await call(""), "ci-other,ci-ship");
    assert.equal(await call(""), "ci-other");
    assert.equal(await call("--no-cache"), "ci-other,ci-ship");
    assert.equal(await call(""), "ci-other,ci-ship");
  } finally {
    Deno.removeSync(dir, { recursive: true });
  }
});
