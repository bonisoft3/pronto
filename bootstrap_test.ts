import { fileURLToPath } from "node:url";
import { join } from "node:path";
import $ from "@david/dax";
import { projectSay } from "./project-config.ts";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const decoder = new TextDecoder();

function assert(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message);
}

Deno.test("registry bootstrap seeds the default roster, regenerates, and preserves existing seeds", async () => {
  const scratch = await Deno.makeTempDir({ prefix: "pronto-distribution-" });
  const registry = new Deno.Command("cue", {
    args: ["mod", "registry", "localhost:0"], stdout: "piped", stderr: "piped",
  }).spawn();
  const stdout = registry.stdout.getReader();
  const stderr = registry.stderr.getReader();
  try {
    const first = await Promise.race([stdout.read(), stderr.read()]);
    const address = decoder.decode(first.value).match(/listening on (\S+)/)?.[1];
    assert(address, "registry did not announce its address");
    const env = { CUE_REGISTRY: `${address}+insecure`, CUE_CACHE_DIR: join(scratch, "cache") };
    async function cue(cwd: string, args: string[], success = true): Promise<string> {
      const result = await new Deno.Command("cue", { args, cwd, env, stdout: "piped", stderr: "piped" }).output();
      assert(result.success === success, `${args.join(" ")}: ${decoder.decode(result.stderr)}`);
      return decoder.decode(result.stdout);
    }
    const modules = [
      ["plugins/bayt", "bayt"],
      ["plugins/sayt", "sayt"],
      ["libraries/mecha", "mecha"],
      ["plugins/omnishell", "omnishell"],
      ["plugins/pronto", "pronto"],
    ].map(([local, name]) => [local, name, name === "sayt" ? Deno.env.get("PRONTO_SAYT_SOURCE") ?? join(repo, local) : join(repo, local)]);
    // Fixture module identity stays independent of the published tool self-pin.
    const prontoModule = JSON.parse(await cue(repo, ["export", join(repo, "plugins/pronto/.mirror/cue.mod/module.cue"), "--out", "json"])).module as string;
    const prontoMajor = prontoModule.match(/^github\.com\/bonisoft3\/pronto@(v\d+)$/)?.[1];
    assert(prontoMajor, `invalid Pronto module identity: ${prontoModule}`);
    const prontoVersion = `${prontoMajor}.0.0`;
    const versions = new Map<string, Set<string>>();
    // Transitive pins may intentionally lag the direct ones. Publish this
    // fixture's sources at every declared version into the isolated registry.
    for (const [, , source] of modules) {
      const module = JSON.parse(await cue(repo, ["export", join(source, ".mirror/cue.mod/module.cue"), "--out", "json"]));
      for (const [name, dependency] of Object.entries(module.deps ?? {}) as [string, {v: string}][]) {
        if (!versions.has(name)) versions.set(name, new Set());
        versions.get(name)!.add(dependency.v);
      }
    }
    async function copy(source: string, target: string): Promise<void> {
      await Deno.mkdir(target, { recursive: true });
      for await (const entry of Deno.readDir(source)) {
        if ([".git", ".github", ".mirror", "node_modules", "dist", "zig-out", ".zig-cache", ".build", ".wrangler"].includes(entry.name)) continue;
        const from = join(source, entry.name), to = join(target, entry.name);
        if (entry.isDirectory) await copy(from, to);
        else if (entry.isFile) {
          if (entry.name.endsWith(".cue")) {
            let content = await Deno.readTextFile(from);
            for (const [local, name] of modules) content = content.replaceAll(`bonisoft.org/${local}`, `github.com/bonisoft3/${name}`);
            await Deno.writeTextFile(to, content);
          } else await Deno.copyFile(from, to);
        }
      }
    }
    for (const [, name, source] of modules) {
      const mirror = join(scratch, name);
      await copy(source, mirror);
      // A sibling's CUE tag is cut before its GitHub release exists, so its
      // published toolchain/tools.cue lags by one release; Pronto's adapter
      // must still emit the version bootstrap/mise.lock locks.
      if (name === "mecha" || name === "omnishell") {
        const tc = join(mirror, "toolchain/tools.cue");
        const lagged = (await Deno.readTextFile(tc)).replace(
          new RegExp(`("github:bonisoft3/${name}":\\s*)"[^"]+"`),
          '$1"0.0.1"',
        );
        await Deno.writeTextFile(tc, lagged);
      }
      await Deno.mkdir(join(mirror, "cue.mod"), { recursive: true });
      await Deno.copyFile(join(source, ".mirror/cue.mod/module.cue"), join(mirror, "cue.mod/module.cue"));
      await cue(mirror, ["mod", "edit", "--source=self"]);
      await cue(mirror, ["mod", "tidy"]);
      if (name === "pronto") {
        versions.set(prontoModule, new Set([prontoVersion]));
      }
      const required = versions.get(name === "pronto" ? prontoModule : `github.com/bonisoft3/${name}@v0`);
      assert(required?.size, `no fixture version declared for ${name}`);
      for (const version of required) await cue(mirror, ["mod", "publish", version]);
    }
    const app = join(scratch, "consumer with spaces");
    await Deno.mkdir(app);
    await cue(app, ["mod", "init", "example.com/consumer@v0"]);
    await cue(app, ["mod", "get", `github.com/bonisoft3/pronto@${prontoVersion}`]);
    await cue(app, ["cmd", "bootstrap", `github.com/bonisoft3/pronto/bootstrap@${prontoMajor}`]);
    const mise = await Deno.readTextFile(join(app, ".mise.toml"));
    const miseHost = await Deno.readTextFile(join(app, ".mise.host.toml"));
    const say = await Deno.readTextFile(join(app, ".say.yaml"));
    const miseData = JSON.parse(await cue(app, ["export", ".mise.toml", "--out", "json"]));
    const miseHostData = JSON.parse(await cue(app, ["export", ".mise.host.toml", "--out", "json"]));
    for (const [pkg, ver] of Object.entries((miseData.bootstrap?.packages ?? {}) as Record<string, string>)) {
      assert(typeof ver === "string" && ver !== "latest" && ver.length > 0, `bootstrap package ${pkg} must have an exact version pin, got '${ver}'`);
    }
    const tools = miseData.tools;
    const hostTools = miseHostData.tools;
    // The lock bootstrap ships is the roster's: a pin it does not cover would
    // send the first install to GitHub's API to resolve it.
    const lock = JSON.parse(await cue(app, ["export", "toml:", "mise.lock", "--out", "json"])).tools as Record<string, { version: string }[]>;
    const hostLock = JSON.parse(await cue(app, ["export", "toml:", "mise.host.lock", "--out", "json"])).tools as Record<string, { version: string }[]>;
    const bare = (v: string) => v.replace(/^v/, "");
    for (const [tool, pin] of Object.entries(tools as Record<string, string | { version: string }>)) {
      const version = bare(typeof pin === "string" ? pin : pin.version);
      assert(lock[tool]?.some((entry) => bare(entry.version) === version), `${tool}@${version}: plugins/pronto/bootstrap/mise.lock has no entry; run plugins/pronto/bootstrap/relock.ts`);
    }
    for (const [tool, pin] of Object.entries(hostTools as Record<string, string | { version: string }>)) {
      const version = bare(typeof pin === "string" ? pin : pin.version);
      assert(hostLock[tool]?.some((entry) => bare(entry.version) === version), `${tool}@${version}: plugins/pronto/bootstrap/mise.host.lock has no entry; run plugins/pronto/bootstrap/relock.ts`);
    }
    const d2 = tools["github:terrastruct/d2"];
    assert(typeof d2 === "string" && /^v\d+\.\d+\.\d+$/.test(d2), "D2 must have an exact release pin");
    // A finish tag may update Pronto's CUE module while retaining an already
    // published tool self-pin; Pronto's adapters own the runtime roster and
    // hold image digests, CUE module deps, and sibling toolchains in lockstep.
    const declaredPins = await Promise.all([
      ["mecha", "libraries/mecha/toolchain", '#Tools["github:bonisoft3/mecha"]'],
      ["mecha", "plugins/pronto/clusters:mecha", "#Version"],
      ["omnishell", "plugins/omnishell/toolchain", '#Tools["github:bonisoft3/omnishell"]'],
      ["omnishell", "plugins/pronto/terminals:omnishell", "#Version"],
      ["pronto", "plugins/pronto/distribution", "#Version"],
      ["sayt", "plugins/pronto/distribution", "#SaytVersion"],
      ["bayt", "plugins/pronto/builders:bayt", '#Toolchain.tools["github:bonisoft3/bayt"]'],
    ].map(async ([name, source, expression]) => {
      const version = (await cue(repo, ["export", `./${source}`, "-e", expression, "--out", "text"])).trim();
      return { name, source, expression, version };
    }));
    for (const { name, source, expression, version } of declaredPins) {
      assert(/^\d+\.\d+\.\d+$/.test(version), `${source} ${expression}: tool self-pin must be an exact release version`);
      assert(tools[`github:bonisoft3/${name}`] === version, `${name}: bootstrap tool version (${tools[`github:bonisoft3/${name}`]}) differs from ${source} ${expression} (${version})`);
    }
    const prontoDeps = JSON.parse(await cue(repo, ["export", join(repo, "plugins/pronto/.mirror/cue.mod/module.cue"), "--out", "json"])).deps as Record<string, { v: string }>;
    for (const sibling of ["bayt", "mecha", "omnishell", "sayt"]) {
      const want = `v${tools[`github:bonisoft3/${sibling}`]}`;
      const got = prontoDeps[`github.com/bonisoft3/${sibling}@v0`]?.v;
      assert(got === want, `plugins/pronto/.mirror/cue.mod/module.cue pins ${sibling} at ${got}, expected ${want}`);
    }
    const mechaImages = JSON.parse(await cue(repo, ["export", "./plugins/pronto/clusters:mecha", "-e", "#Images", "--out", "json"])) as string[];
    const mechaPublished = JSON.parse(await cue(repo, ["export", "./plugins/pronto/clusters:mecha", "-e", "published", "--out", "json"])) as Record<string, string>;
    assert(JSON.stringify(Object.keys(mechaPublished).sort()) === JSON.stringify([...mechaImages].sort()), `clusters/mecha.cue published keys (${Object.keys(mechaPublished).sort().join(",")}) do not cover #Images (${[...mechaImages].sort().join(",")})`);
    for (const [svc, ref] of Object.entries(mechaPublished)) {
      // An image mecha has not released yet carries a pre-release tag.
      const tag = new RegExp(`^bonitao/mecha-${svc}:(${tools["github:bonisoft3/mecha"].replaceAll(".", "\\.")}|\\d+\\.\\d+\\.\\d+-rc\\.\\d+)@sha256:`);
      assert(tag.test(ref), `clusters/mecha.cue published.${svc} (${ref}) does not match mecha ${tools["github:bonisoft3/mecha"]}`);
    }
    const omnishellRuntime = (await cue(repo, ["export", "./plugins/pronto/terminals:omnishell", "-e", "published.runtime", "--out", "text"])).trim();
    assert(omnishellRuntime.startsWith(`bonitao/omnishell:${tools["github:bonisoft3/omnishell"]}@sha256:`), `terminals/omnishell.cue published.runtime (${omnishellRuntime}) does not match omnishell ${tools["github:bonisoft3/omnishell"]}`);
    const duckdb = tools["http:duckdb"];
    const assets: Record<string, string> = {
      "linux-x64": "linux-amd64",
      "linux-arm64": "linux-arm64",
      "linux-x64-musl": "linux-amd64-musl",
      "linux-arm64-musl": "linux-arm64-musl",
      "macos-x64": "osx-amd64",
      "macos-arm64": "osx-arm64",
      "windows-x64": "windows-amd64",
      "windows-arm64": "windows-arm64",
    };
    assert(duckdb.platforms, "DuckDB must declare its supported platforms");
    assert(!("url" in duckdb), "DuckDB must not fall back to a glibc URL on an unsupported platform");
    assert(JSON.stringify(Object.keys(duckdb.platforms).sort()) === JSON.stringify(Object.keys(assets).sort()), "DuckDB platform coverage differs");
    for (const [platform, asset] of Object.entries(assets)) {
      assert(duckdb.platforms[platform].url === `https://github.com/duckdb/duckdb/releases/download/v{{ version }}/duckdb_cli-${asset}.zip`, `DuckDB selects the wrong asset for ${platform}`);
    }
    assert(!/\/Users\/|\.\.\/plugins/.test(mise + say), "bootstrap leaked a battery or source path");
    // The seed carries the default roster, so the first lock and install
    // already see the whole toolchain: terminal omnishell, cluster mecha,
    // build bayt, with each seat's commands.
    for (const tool of ["github:bonisoft3/omnishell", "github:bonisoft3/mecha", "github:bonisoft3/bayt"]) {
      assert(mise.includes(tool), `bootstrap did not seed the default seat for ${tool}`);
    }
    assert(say.includes("omnishell mode"), "bootstrap did not seed the terminal's commands");
    assert(say.includes("do: auto-bayt"), "bootstrap did not seed the builder's commands");
    await cue(app, ["cmd", "generate", "./pronto"]);
    assert(mise === await Deno.readTextFile(join(app, ".mise.toml")), "Mise generation drifted");
    assert(miseHost === await Deno.readTextFile(join(app, ".mise.host.toml")), "Mise host generation drifted");
    // Distributed lockfiles refresh whenever the generated config still matches #Host
    // so Pronto upgrades keep mise.lock and mise.host.lock aligned without relocking.
    const lockBytes = await Deno.readTextFile(join(app, "mise.lock"));
    const hostLockBytes = await Deno.readTextFile(join(app, "mise.host.lock"));
    await Deno.writeTextFile(join(app, "mise.lock"), "# stale lock\n");
    await Deno.writeTextFile(join(app, "mise.host.lock"), "# stale host lock\n");
    await cue(app, ["cmd", "generate", "./pronto"]);
    assert(lockBytes === await Deno.readTextFile(join(app, "mise.lock")), "generate did not refresh mise.lock for default roster");
    assert(hostLockBytes === await Deno.readTextFile(join(app, "mise.host.lock")), "generate did not refresh mise.host.lock for default roster");
    // Custom tools leave mise.lock alone while still refreshing mise.host.lock when hostTools match #Host.
    await Deno.writeTextFile(join(app, "pronto/custom.cue"), 'package prontoproject\npronto: tools: "github:example/custom": "1.0.0"\n');
    await Deno.writeTextFile(join(app, "mise.lock"), "# custom lock\n");
    await Deno.writeTextFile(join(app, "mise.host.lock"), "# stale host lock\n");
    await cue(app, ["cmd", "generate", "./pronto"]);
    assert((await Deno.readTextFile(join(app, "mise.lock"))) === "# custom lock\n", "generate overwrote custom mise.lock");
    assert(hostLockBytes === await Deno.readTextFile(join(app, "mise.host.lock")), "generate did not refresh mise.host.lock while custom tools left host roster unchanged");
    await Deno.remove(join(app, "pronto/custom.cue"));
    await cue(app, ["cmd", "generate", "./pronto"]);
    // Compared semantically, not by byte: the seed and the regeneration
    // compose the same roster two ways (one inline expression, one file),
    // and CUE orders the unified keys by composition, so the first
    // regeneration only reorders. Sayt reads the rules as data, and a
    // repeat generation is stable with itself.
    const sayJson = async (path: string): Promise<unknown> =>
      JSON.parse(await cue(app, ["export", path, "--out", "json"]));
    const norm = (v: unknown): unknown =>
      Array.isArray(v)
        ? v.map(norm)
        : v !== null && typeof v === "object"
        ? Object.fromEntries(Object.keys(v as Record<string, unknown>).sort().map((k) => [k, norm((v as Record<string, unknown>)[k])]))
        : v;
    const sayNorm = JSON.stringify(norm(await sayJson(join(app, ".say.yaml"))));
    await cue(app, ["cmd", "generate", "./pronto"]);
    assert(sayNorm === JSON.stringify(norm(await sayJson(join(app, ".say.yaml")))), "Sayt generation drifted");
    const saySettled = await Deno.readTextFile(join(app, ".say.yaml"));
    await cue(app, ["cmd", "bootstrap", `github.com/bonisoft3/pronto/bootstrap@${prontoMajor}`], false);
    assert(saySettled === await Deno.readTextFile(join(app, ".say.yaml")), "bootstrap overwrote existing configuration");
    await Deno.writeTextFile(join(app, "pronto/terminal.cue"), 'package prontoproject\nimport terminal "github.com/bonisoft3/pronto/terminals:omnishell"\npronto: terminal.#Project\n');
    await cue(app, ["cmd", "generate", "./pronto"]);
    assert((await Deno.readTextFile(join(app, ".say.yaml"))).includes("omnishell mode"), "terminal did not contribute its commands");
    assert((await Deno.readTextFile(join(app, ".mise.toml"))).includes("github:bonisoft3/omnishell"), "terminal did not contribute its tool");
    // The cluster pins its own tree as the terminal does: the bundler an app
    // outside the monorepo runs finds mecha where mise put it, or not at all.
    await Deno.writeTextFile(join(app, "pronto/cluster.cue"), 'package prontoproject\nimport cluster "github.com/bonisoft3/pronto/clusters:mecha"\npronto: cluster.#Project\n');
    await cue(app, ["cmd", "generate", "./pronto"]);
    assert((await Deno.readTextFile(join(app, ".mise.toml"))).includes("github:bonisoft3/mecha"), "cluster did not contribute its tool");
    await Deno.writeTextFile(join(app, "pronto/builder.cue"), 'package prontoproject\nimport builder "github.com/bonisoft3/pronto/builders:bayt"\npronto: builder.#Toolchain\npronto: say: say: generate: rulemap: custom: {priority: 3, cmds: [{do: "print custom"}]}\n');
    for (let pass = 0; pass < 2; pass++) {
      await cue(app, ["cmd", "generate", "./pronto"]);
      const merged = await projectSay(app, { say: { generate: { rulemap: { pronto: { priority: 1 } } } } }, env) as {say: {generate: {rulemap: Record<string, {priority: number}>}}};
      assert(merged.say.generate.rulemap["auto-bayt"].priority === 2, "writer dropped builder ordering");
      assert((await Deno.readTextFile(join(app, ".say.yaml"))).includes("do: auto-bayt"), "builder ordering dropped bayt's generator");
      assert(merged.say.generate.rulemap.custom.priority === 3, "writer dropped the consumer rule");
    }
    const fixture = join(repo, "apps/jsfb");
    for await (const entry of Deno.readDir(fixture)) {
      if (entry.name.startsWith(".") || ["mise.lock", "mise.host.lock", "mise.local.toml", "bayt.cue", "bayt.json", "program_terminal.cue"].includes(entry.name)) continue;
      const source = join(fixture, entry.name), target = join(app, entry.name);
      if (entry.isDirectory) await copy(source, target);
      else if (entry.isFile) {
        let content = await Deno.readTextFile(source);
        if (entry.name.endsWith(".cue")) {
          for (const [local, name] of modules) content = content.replaceAll(`bonisoft.org/${local}`, `github.com/bonisoft3/${name}`);
        }
        await Deno.writeTextFile(target, content);
      }
    }
    // A prerendered route, whose document the writer renders through the
    // installed omnishell, as it reads markup through it.
    await Deno.writeTextFile(join(app, "program_document.cue"), 'package jsfb\ncode: surface: screens: about: {title: "About", route: "/about", prerender: true, reads: [], writes: [], forms: [], states: ["populated"], files: {handlers: [], adapters: []}}\n');
    await Deno.writeTextFile(join(app, "shell/screens/about.html"), '<section class="screen" data-screen="about"><h1>About</h1></section>\n');
    await Deno.writeTextFile(join(app, "shell/screens/about.css"), "");
    async function deno(script: string, args: string[], success = true): Promise<string> {
      const result = await new Deno.Command(Deno.execPath(), {
        args: ["run", "--no-check", "--config", join(scratch, "pronto/deno.json"), "--allow-read", "--allow-write=.", "--allow-run", "--allow-env", script, ...args],
        cwd: app, env, stdout: "piped", stderr: "piped",
      }).output();
      const text = decoder.decode(result.stderr);
      assert(result.success === success, text);
      return success ? decoder.decode(result.stdout) : text;
    }
    // The installed source runtimes are this tree's, as the monorepo's
    // mise.local.toml makes them: the writer and derive run them through
    // mise, and derive reads markup through omnishell's command.
    const local = ["omnishell", "pronto", "mecha"].map((name) => `"github:bonisoft3/${name}" = "path:${join(scratch, name).replaceAll("\\", "/")}"\n`);
    await Deno.writeTextFile(join(app, "mise.local.toml"), `[tools]\n${local.join("")}`);
    await $`mise trust -q ${app}`;
    const runMise = async (args: string[]): Promise<void> => {
      const result = await new Deno.Command("mise", { args, cwd: app, stdout: "piped", stderr: "piped" }).output();
      assert(result.success, `${args.join(" ")}: ${decoder.decode(result.stderr)}`);
    };
    // The released binaries it executes install from the lock bootstrap
    // wrote, as a consumer's first install does; local source stands in for
    // the other tools.
    const released = ["github:terrastruct/d2", "github:bonisoft3/bayt", "github:bonisoft3/sayt"];
    await runMise(["install", ...released.map((tool) => `${tool}@${tools[tool]}`)]);
    const terminal = join(scratch, "omnishell/runtime/cli.ts");
    await Deno.writeTextFile(join(app, "program_terminal.cue"), await deno(terminal, ["mode", "."]));
    let written = "";
    for (let pass = 0; pass < 2; pass++) {
      await cue(app, ["cmd", "generate", "./pronto"]);
      // Beside a program the writer alone owns .say.yaml. A bootstrap copy
      // standing until the writer ran is what a failed write left behind, and
      // in the monorepo its rules declared the installed pronto for good.
      if (pass === 1) assert(await Deno.readTextFile(join(app, ".say.yaml")) === written, "generate rewrote the writer's .say.yaml");
      if (pass === 1) {
        // A tightened grammar must judge the authored screen, not yesterday's output.
        await Deno.writeTextFile(join(app, "program_document.cue"), '\ncode: surface: screens: about: markup: "<section class=\\"screen\\" data-screen=\\"about\\"><h1>About</h1></section>"\n', { append: true });
        await Deno.writeTextFile(join(app, "shell/screens/about.html"), `<div data-live="row" data-filter="id=eq.the" data-machine='{"field":"phase","initial":"idle","context":{"old":true},"states":{"idle":{}}}'></div>`);
      }
      await deno(join(scratch, "pronto/write.ts"), ["."]);
      const build = JSON.parse(await Deno.readTextFile(join(app, ".pronto/bayt/project.json")));
      const targets: Record<string, unknown> = {};
      for await (const entry of Deno.readDir(join(app, ".pronto/bayt/targets"))) {
        if (entry.isFile && entry.name.endsWith(".json")) {
          targets[entry.name.slice(0, -5)] = JSON.parse(await Deno.readTextFile(join(app, ".pronto/bayt/targets", entry.name)));
        }
      }
      assert(build.name === "jsfb", "standalone build has an invalid project name");
      const probe = join(app, "render_probe.cue");
      await Deno.writeTextFile(
        probe,
        `@extern(embed)\npackage jsfb\n\nimport bayt "github.com/bonisoft3/bayt/core:bayt"\n\n_render: bayt.#render & {project: ${JSON.stringify({ ...build, targets })}, depManifests: {}}\n`,
      );
      let dockerfile: string;
      try {
        dockerfile = await cue(app, ["export", ".", "-e", "_render.docker.dockerfiles.build", "--out", "text"]);
      } finally {
        await Deno.remove(probe);
      }
      assert(dockerfile.startsWith("FROM jsfb-generate AS build\n"), "standalone Dockerfile has an invalid setup context");
      const generated = await Deno.readTextFile(join(app, ".say.yaml"));
      assert(build.files["checks.yaml"].say.generate.rulemap.custom, "real writer lost the consumer rule");
      assert(!generated.includes("../../plugins"), "external writer emitted a monorepo command");
      assert((await Deno.readTextFile(join(app, ".pronto/documents/about/index.html"))).includes("<h1>About</h1>"), "the installed omnishell rendered no document");
      if (pass === 1) assert(generated === written, "real writer did not settle");
      written = generated;
    }
    // A static the cluster serves but nothing holds fails at generate,
    // not minutes later in a docker build.
    const journalPath = join(app, "journal.html");
    const journal = await Deno.readTextFile(journalPath);
    await Deno.remove(journalPath);
    const missing = await deno(join(scratch, "pronto/write.ts"), ["."], false);
    assert(missing.includes("journal.html: no such file"), "the writer did not refuse the missing static");
    await Deno.writeTextFile(journalPath, journal);
    await Deno.writeTextFile(join(app, "pronto/conflict.cue"), 'package prontoproject\npronto: tools: "github:denoland/deno": "0.0.0"\n');
    await cue(app, ["cmd", "generate", "./pronto"], false);
  } finally {
    registry.kill("SIGTERM");
    await registry.status;
    await stdout.cancel();
    await stderr.cancel();
    async function writable(dir: string): Promise<void> {
      await $.path(dir).chmod(0o700);
      for await (const entry of Deno.readDir(dir)) {
        if (entry.isDirectory) await writable(join(dir, entry.name));
        else if (entry.isFile) await $.path(join(dir, entry.name)).chmod(0o600);
      }
    }
    await writable(scratch);
    await $`rm -rf ${scratch}`;
  }
});

// front_test.ts runs identity/hydra's hydra, the host roster pins hydra for apps:
// one sqlite build per platform, stated twice, so they are held equal here.
Deno.test("pronto's own hydra pin is the host roster's", async () => {
  const cue = async (args: string[]) => {
    const result = await new Deno.Command("cue", { args, cwd: repo, stdout: "piped", stderr: "piped" }).output();
    assert(result.success, `${args.join(" ")}: ${decoder.decode(result.stderr)}`);
    return decoder.decode(result.stdout);
  };
  const canonical = (value: unknown): string => JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v);
  const host = JSON.parse(await cue(["export", "./plugins/pronto/distribution", "-e", '#HostTools["http:hydra"]', "--out", "json"]));
  const own = JSON.parse(await cue(["export", "toml:", "plugins/pronto/identity/hydra/mise.toml", "--out", "json"])).tools["http:hydra"];
  assert(canonical(own) === canonical(host), `plugins/pronto/identity/hydra/mise.toml pins hydra as ${canonical(own)}; distribution/config.cue #HostTools as ${canonical(host)}`);
});
