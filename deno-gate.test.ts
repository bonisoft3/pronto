import { assert, assertEquals, assertRejects } from "@std/assert";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { defaultV8Flags, gate } from "./deno-gate.ts";

const launcher = fileURLToPath(new URL("./deno-gate.ts", import.meta.url));

async function probe(tier: string, exit: number) {
  const root = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(join(root, "probe.ts"), `
      const tmp = Deno.env.get("TMPDIR");
      const report = Deno.env.get("BATTERY_REPORT_DIR");
      const can = async (permission) => (await Deno.permissions.query(permission)).state === "granted";
      await Deno.writeTextFile(tmp + "/private", "only this run");
      let denied = false;
      try { await Deno.writeTextFile("leak", "leak"); }
      catch (error) {
        if (!(error instanceof Deno.errors.NotCapable)) throw error;
        denied = true;
      }
      const result = {
        tmp, denied,
        loopback: await can({name:"net",host:"127.0.0.1:8080"}),
        database: await can({name:"net",host:"database:5432"}),
        external: await can({name:"net",host:"example.org:443"}),
        memory: Deno.systemMemoryInfo().total > 0,
        hostname: await can({name:"sys", kind:"hostname"}),
        process: await can({name:"run",command:"deno"}),
        inherited: Deno.env.has("PRIVATE_PROBE"),
        seed: Deno.env.get("BATTERY_SEED"),
        draws: Deno.env.get("OMNISHELL_GENERATED_FUEL"), screens: Deno.env.get("SCREEN_GENERATED_FUEL"),
      };
      await Deno.writeTextFile(report + "/suite.json", JSON.stringify(result));
      await Deno.writeTextFile(Deno.args[0], "{}");
      Deno.exit(Number(Deno.args[1]));
    `);
    const result = await new Deno.Command(Deno.execPath(), {
      cwd: root,
      env: { PRIVATE_PROBE: "hidden", BATTERY_SEED: "42", OMNISHELL_GENERATED_FUEL: "0", SCREEN_GENERATED_FUEL: "8" },
      args: ["run", "--no-config", "--cached-only", "--no-prompt", "--deny-net", "--allow-read", "--allow-write",
        "--allow-env", "--allow-run=deno", launcher, tier, "run", "--no-config", "probe.ts", "@report/check.json", String(exit)],
    }).output();
    assertEquals(result.code, exit, new TextDecoder().decode(result.stderr));
    const output = join(root, ".pronto/development");
    assertEquals(await Deno.readTextFile(join(output, "check.json")), "{}");
    const { tmp, ...permissions } = JSON.parse(await Deno.readTextFile(join(output, "batteries/suite.json")));
    await assertRejects(() => Deno.stat(tmp), Deno.errors.NotFound);
    assertEquals(permissions, {
      denied: true, loopback: tier === "integrate", database: tier === "integrate",
      external: false, memory: true, hostname: false, process: false, inherited: false, seed: "42", draws: "0", screens: "8",
    });
    return tmp;
  } finally {
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test("the gate leaves explicit V8 budgets to the suite", () => {
  assertEquals(defaultV8Flags(["--no-config", "test.ts"]), ["--v8-flags=--memory-saver-mode"]);
  assertEquals(defaultV8Flags(["--no-config", "--v8-flags=--max-old-space-size=192", "test.ts"]), []);
});

Deno.test("parallel checks get private scratch and preserve failure evidence", async () => {
  const [a, b] = await Promise.all([probe("test", 0), probe("test", 7)]);
  assert(a !== b);
});

Deno.test("integration adds only the declared local network", async () => {
  await probe("integrate", 0);
});

Deno.test("gate commands cannot widen writes or network or escape report storage", async () => {
  for (const arg of ["-A", "-W", "--allow-run", "--allow-import", "--allow-all", "--allow-net", "--allow-write=.", "--no-lock", "--reload"]) {
    await assertRejects(() => gate(["test", "run", arg]), Error, "gate owns");
  }
  await assertRejects(() => gate(["test", "run", "@report/../outside.json"]), Error, "invalid report");
});

Deno.test("compiler lint denies scratch, network and native libraries", async () => {
  const flags = await new Deno.Command("cue", {
    cwd: import.meta.dirname,
    args: ["export", "./distribution", "-e", "#LintFlags", "--out", "text"],
  }).output();
  assert(flags.success, new TextDecoder().decode(flags.stderr));
  const result = new Deno.Command(Deno.execPath(), {
    args: ["run", "--no-config", ...new TextDecoder().decode(flags.stdout).trim().split(" "), "-"],
    stdin: "piped",
  }).spawn();
  const input = result.stdin.getWriter();
  await input.write(new TextEncoder().encode(`
    for (const name of ["write", "net", "ffi"]) {
      if ((await Deno.permissions.query({name})).state !== "denied") throw Error(name);
    }
  `));
  await input.close();
  const status = await result.status;
  assert(status.success);
});

Deno.test("scratch reports cannot overwrite app metadata or follow an output symlink", async () => {
  const root = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(join(root, "probe.ts"), `
      await Deno.writeTextFile(Deno.env.get("TMPDIR") + "/reports/shell.json", "{}");
    `);
    const run = (...args: string[]) => new Deno.Command(Deno.execPath(), {
      cwd: root,
      args: ["run", "--no-config", "-A", launcher, "test", "run", "--no-config", "probe.ts", ...args],
    }).output();
    const refused = await run();
    assert(!refused.success && new TextDecoder().decode(refused.stderr).includes("undeclared report"));
    if (Deno.build.os === "windows") return;
    await Deno.symlink(root, join(root, ".pronto"));
    const linked = await run("@report/shell.json");
    assert(!linked.success && new TextDecoder().decode(linked.stderr).includes("invalid report directory"));
    await assertRejects(() => Deno.stat(join(root, "development")), Deno.errors.NotFound);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
