import { fileURLToPath } from "node:url";
import { assert, assertEquals } from "jsr:@std/assert@1.0.11";
import { cue, paymentProgram } from "./effects-fixtures.ts";

const omniRoot = fileURLToPath(new URL("../omnishell", import.meta.url))
  .replace(/[\\/]+$/, "");

async function copyTree(src: string, dst: string): Promise<void> {
  await Deno.mkdir(dst, { recursive: true });
  for await (const entry of Deno.readDir(src)) {
    if (entry.name === "node_modules") continue;
    const from = `${src}/${entry.name}`;
    const to = `${dst}/${entry.name}`;
    if (entry.isDirectory) {
      await copyTree(from, to);
    } else if (entry.isFile) {
      await Deno.copyFile(from, to);
    }
  }
}

async function exportEpilogue(expr: string, program: string): Promise<string> {
  const out = await cue(["export", "-", "-e", expr, "--out", "json"], program);
  assert(out.success, out.stderr);
  const epilogue = JSON.parse(out.stdout) as unknown[];
  const warmLine = epilogue.find(
    (item): item is string =>
      typeof item === "string" && item.includes("target=/deno-store"),
  );
  assert(
    warmLine,
    `missing /deno-store warm-up line in: ${JSON.stringify(epilogue)}`,
  );
  // Regression: BuildKit v0.33.1 `dispatchRun` (`convert.go:1366`) materializes a
  // standalone `RUN <<'DENO_WARM'` heredoc at `/dev/pipes/DENO_WARM` (`0755`) ONLY
  // when its body begins with `#!`; otherwise it passes the entire body to `/bin/sh -c`
  // as one argument, risking Linux's 131,072-byte `MAX_ARG_STRLEN` (`E2BIG`).
  const match =
    /^(RUN --mount=type=cache,target=\/deno-store,[^\n]+ <<'DENO_WARM')\n([\s\S]*)\nDENO_WARM$/
      .exec(warmLine);
  assert(match, `expected BuildKit heredoc RUN <<'DENO_WARM' in: ${warmLine}`);
  const headerBytes = new TextEncoder().encode(match[1]).byteLength;
  assert(
    headerBytes < 512,
    `warm-up RUN header (${headerBytes}B) must stay bounded`,
  );
  assert(
    match[2].startsWith("#!/bin/sh\n"),
    "BuildKit standalone RUN heredoc must begin with #!/bin/sh",
  );
  return match[2];
}

async function runWarmScript(
  binDir: string,
  script: string,
  cwd: string,
  env: Record<string, string>,
): Promise<Deno.CommandOutput> {
  const scriptFile = await Deno.makeTempFile({
    prefix: "deno-warm-",
    suffix: ".sh",
  });
  try {
    await Deno.writeTextFile(scriptFile, `${script}\n`, { mode: 0o755 });
    return await new Deno.Command("sh", {
      args: [
        "-c",
        'PATH="$1:$PATH"; shift; exec "$1"',
        "sh",
        binDir,
        scriptFile,
      ],
      cwd,
      env,
      stdout: "piped",
      stderr: "piped",
    }).output();
  } finally {
    await Deno.remove(scriptFile).catch((e) => {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
    });
  }
}

Deno.test("browser and check warm-up scripts commit and restore caches into a fresh DENO_DIR for offline replay", async () => {
  const rawTmp = await Deno.makeTempDir();
  const abortController = new AbortController();
  let remoteHits = 0;
  let server: Deno.HttpServer<Deno.NetAddr> | undefined;
  let v6Server: Deno.HttpServer<Deno.NetAddr> | undefined;

  try {
    const tmp = await Deno.realPath(rawTmp);
    server = Deno.serve(
      {
        hostname: "127.0.0.1",
        port: 0,
        signal: abortController.signal,
        onListen: () => {},
      },
      (req) => {
        const url = new URL(req.url);
        const modules: Record<string, string> = {
          "/browser-dep.ts": 'export const browserBanner = "cached-browser";\n',
          "/app-dep.ts": 'export const appBanner = "cached-app";\n',
          "/media-dep.ts": 'export const mediaBanner = "cached-media";\n',
          "/dash-dep.ts": 'export const dashBanner = "cached-dash";\n',
          "/harness-ext-dep.ts":
            'export const harnessExtBanner = "cached-harness-ext";\n',
        };
        const body = modules[url.pathname];
        if (body !== undefined) {
          remoteHits++;
          return new Response(body, {
            headers: { "content-type": "application/typescript" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    );
    v6Server = Deno.serve(
      {
        hostname: "::1",
        port: 0,
        signal: abortController.signal,
        onListen: () => {},
      },
      (req) => {
        const url = new URL(req.url);
        if (url.pathname === "/ipv6-dep.ts") {
          remoteHits++;
          return new Response('export const ipv6Banner = "cached-ipv6";\n', {
            headers: { "content-type": "application/typescript" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    );

    const baseUrl = `http://127.0.0.1:${server.addr.port}`;
    const v6BaseUrl = `http://[::1]:${v6Server.addr.port}`;

    const omniStage = `${tmp}/omnishell-stage`;
    await Deno.mkdir(`${omniStage}/test/engine-confidence`, {
      recursive: true,
    });
    await Deno.writeTextFile(
      `${omniStage}/test/deno.json`,
      JSON.stringify({
        nodeModulesDir: "none",
        imports: {
          "@test/harness": "./harness.ts",
          "#harness-ext": `${baseUrl}/harness-ext-dep.ts`,
        },
      }) + "\n",
    );
    await Deno.writeTextFile(
      `${omniStage}/test/harness.ts`,
      `import { browserBanner } from "${baseUrl}/browser-dep.ts";\nexport { browserBanner };\n`,
    );
    await Deno.writeTextFile(
      `${omniStage}/test/screen-harness.ts`,
      `export { browserBanner } from "@test/harness";\n`,
    );
    await Deno.writeTextFile(
      `${omniStage}/test/engine-confidence/host-app.ts`,
      `import { browserBanner } from "@test/harness";\nif (browserBanner !== "cached-browser") throw new Error(browserBanner);\n`,
    );
    // Regression: standalone omnishell releases lack sibling monorepo trees;
    // monorepo-only engine-confidence/release-rollback.ts must not be warmed.
    await Deno.writeTextFile(
      `${omniStage}/test/engine-confidence/release-rollback.ts`,
      `import "../../../../libraries/mecha/nonexistent.ts";\n`,
    );

    const appStage = `${tmp}/app-stage`;
    await Deno.mkdir(`${appStage}/tests`, { recursive: true });
    await Deno.mkdir(`${appStage}/services/media`, { recursive: true });
    await Deno.writeTextFile(
      `${appStage}/tests/deno.json`,
      JSON.stringify({
        nodeModulesDir: "none",
        imports: { "#app-dep": `${baseUrl}/app-dep.ts` },
      }) + "\n",
    );
    await Deno.writeTextFile(
      `${appStage}/tests/visual-ready.ts`,
      `import { appBanner } from "#app-dep";\nimport { ipv6Banner } from "${v6BaseUrl}/ipv6-dep.ts";\nif (appBanner !== "cached-app" || ipv6Banner !== "cached-ipv6") throw new Error("stale");\n`,
    );
    await Deno.writeTextFile(
      `${appStage}/tests/acceptance.ts`,
      `import { browserBanner } from "@test/harness";\nimport { harnessExtBanner } from "#harness-ext";\nif (browserBanner !== "cached-browser" || harnessExtBanner !== "cached-harness-ext") throw new Error("stale");\n`,
    );
    await Deno.writeTextFile(
      `${appStage}/services/media/deno.json`,
      JSON.stringify({
        nodeModulesDir: "auto",
        lock: "deno.lock",
        imports: { "#media-dep": `${baseUrl}/media-dep.ts` },
      }) + "\n",
    );
    await Deno.writeTextFile(
      `${appStage}/tests/media-normalize.ts`,
      `import { mediaBanner } from "#media-dep";\nif (mediaBanner !== "cached-media") throw new Error(mediaBanner);\n`,
    );
    await Deno.writeTextFile(
      `${appStage}/-dash-entry.ts`,
      `import { dashBanner } from "${baseUrl}/dash-dep.ts";\nif (dashBanner !== "cached-dash") throw new Error(dashBanner);\n`,
    );

    // Generate frozen v5 lockfiles across all four groups.
    const lockDenoDir = `${tmp}/lock-gen-deno`;
    const lockCmds: Array<[string, string[]]> = [
      [
        omniStage,
        [
          "install",
          "--config",
          "test/deno.json",
          "--lock",
          "test/deno.lock",
          "--entrypoint",
          "test/harness.ts",
          "test/screen-harness.ts",
          "test/engine-confidence/host-app.ts",
          `${appStage}/tests/acceptance.ts`,
        ],
      ],
      [
        appStage,
        [
          "install",
          "--config",
          "tests/deno.json",
          "--lock",
          "tests/deno.lock",
          "--entrypoint",
          "tests/visual-ready.ts",
        ],
      ],
      [
        appStage,
        [
          "install",
          "--config",
          "services/media/deno.json",
          "--lock",
          "services/media/deno.lock",
          "--entrypoint",
          "tests/media-normalize.ts",
        ],
      ],
      [
        appStage,
        [
          "install",
          "--no-config",
          "--lock",
          "dash.lock",
          "--unstable-raw-imports",
          "--entrypoint",
          "./-dash-entry.ts",
        ],
      ],
    ];
    for (const [cwd, args] of lockCmds) {
      const out = await new Deno.Command(Deno.execPath(), {
        args: [args[0], "--allow-import", ...args.slice(1)],
        cwd,
        env: { ...Deno.env.toObject(), DENO_DIR: lockDenoDir },
        stdout: "piped",
        stderr: "piped",
      }).output();
      assert(out.success, new TextDecoder().decode(out.stderr));
    }
    await Deno.remove(`${appStage}/services/media/node_modules`, {
      recursive: true,
    }).catch((e) => {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
    });

    const binDir = `${tmp}/bin`;
    await Deno.mkdir(binDir, { recursive: true });
    await Deno.writeTextFile(
      `${binDir}/sha256sum`,
      `#!/bin/sh\nset -eu\nif [ "$#" -eq 0 ]; then\n  h="$(nu -c 'open --raw /dev/stdin | hash sha256')"\n  printf '%s  -\\n' "$h"\nelse\n  for f in "$@"; do\n    [ -f "$f" ] || exit 1\n    h="$(nu -c 'open --raw /dev/stdin | hash sha256' < "$f")"\n    printf '%s  %s\\n' "$h" "$f"\n  done\nfi\n`,
      { mode: 0o755 },
    );
    await Deno.writeTextFile(
      `${binDir}/mise`,
      `#!/bin/sh\nset -eu\nif [ "$1" = "where" ]; then\n  case "$2" in\n    github:bonisoft3/omnishell) printf '%s\\n' "\${OMNI_STAGE}"; exit 0;;\n  esac\n  exit 2\nfi\nif [ "$1" = "x" ] && [ "$2" = "--" ] && [ "$3" = "deno" ]; then\n  shift 3\n  exec "${Deno.execPath()}" "$@"\nfi\nexit 2\n`,
      { mode: 0o755 },
    );

    const prog = paymentProgram() + `
_harnessWarm: {
  tree:   "omnishell"
  config: "test/deno.json"
  lock:   "test/deno.lock"
  ...
}
_build: checks: compound: {
  browser: true
  srcs: ["tests/deno.json", "tests/deno.lock", "tests/visual-ready.ts", "tests/media-normalize.ts", "tests/acceptance.ts", "services/media/deno.json", "services/media/deno.lock", "-dash-entry.ts", "dash.lock"]
  warm: [
    {config: "tests/deno.json", lock: "tests/deno.lock", entrypoints: ["tests/visual-ready.ts"]},
    {config: "services/media/deno.json", lock: "services/media/deno.lock", entrypoints: ["tests/media-normalize.ts"]},
    {lock: "dash.lock", flags: ["--unstable-raw-imports"], entrypoints: ["-dash-entry.ts"]},
    _harnessWarm & {entrypoints: ["tests/acceptance.ts"]},
  ]
  cmds: ["deno run --config tests/deno.json --lock tests/deno.lock --frozen tests/visual-ready.ts"]
  note: "compound"
}
`;
    const browserScript = await exportEpilogue(
      "_build.project.targets.browser.dockerfile.epilogue",
      prog,
    );
    const checkScript = await exportEpilogue(
      '_build.project.targets."check-compound".dockerfile.epilogue',
      prog,
    );

    const browserStore = `${tmp}/browser-store`;
    const checkStore = `${tmp}/check-store`;
    const warmDeno1 = `${tmp}/warm-deno-1`;
    remoteHits = 0;

    // Build 1: populate /deno-store for :browser and check-compound.
    const baseEnv = {
      ...Deno.env.toObject(),
      OMNI_STAGE: omniStage,
    };
    const b1 = await runWarmScript(binDir, browserScript, appStage, {
      ...baseEnv,
      DENO_DIR: warmDeno1,
      DENO_STORE: browserStore,
    });
    assert(b1.success, new TextDecoder().decode(b1.stderr));

    // Regression: read-only files/directories inside DENO_DIR/npm tarballs must not
    // fail cp -af or generation pruning under non-root execution.
    await Deno.mkdir(`${warmDeno1}/npm/ro-pkg`, { recursive: true });
    await Deno.writeTextFile(`${warmDeno1}/npm/ro-pkg/ro.txt`, "readonly\n");
    await Deno.chmod(`${warmDeno1}/npm/ro-pkg/ro.txt`, 0o444);
    await Deno.chmod(`${warmDeno1}/npm/ro-pkg`, 0o555);

    const c1 = await runWarmScript(binDir, checkScript, appStage, {
      ...baseEnv,
      DENO_DIR: warmDeno1,
      DENO_STORE: checkStore,
    });
    assert(c1.success, new TextDecoder().decode(c1.stderr));
    assert(remoteHits >= 6, `expected remote fetches on cold warm, got ${remoteHits}`);

    const checkKeys1: string[] = [];
    for await (const e of Deno.readDir(`${checkStore}/keys`)) {
      checkKeys1.push(e.name);
    }
    assertEquals(checkKeys1.length, 1);

    // Shut down all HTTP servers so any uncached network request fails immediately.
    const hitsAfterWarm = remoteHits;
    abortController.abort();
    await Promise.all([server.finished, v6Server.finished]);
    server = undefined;
    v6Server = undefined;

    // Build 2 (offline): restore from /deno-store into a fresh DENO_DIR, fresh workspace
    // without node_modules, and a relocated omnishell store path, then execute every entrypoint
    // with --cached-only --frozen.
    const offlineStage = `${tmp}/offline-stage`;
    await copyTree(appStage, offlineStage);
    const relocatedOmni = `${tmp}/relocated-omnishell`;
    await copyTree(omniStage, relocatedOmni);
    const warmDeno2 = `${tmp}/warm-deno-2`;

    const b2 = await runWarmScript(binDir, browserScript, offlineStage, {
      ...baseEnv,
      OMNI_STAGE: relocatedOmni,
      DENO_DIR: warmDeno2,
      DENO_STORE: browserStore,
    });
    assert(b2.success, new TextDecoder().decode(b2.stderr));
    const browserKeys2: string[] = [];
    for await (const e of Deno.readDir(`${browserStore}/keys`)) {
      browserKeys2.push(e.name);
    }
    assertEquals(browserKeys2.length, 1);

    const c2 = await runWarmScript(binDir, checkScript, offlineStage, {
      ...baseEnv,
      OMNI_STAGE: relocatedOmni,
      DENO_DIR: warmDeno2,
      DENO_STORE: checkStore,
    });
    assert(c2.success, new TextDecoder().decode(c2.stderr));
    assertEquals(remoteHits, hitsAfterWarm);

    const offlineRuns: string[][] = [
      [
        "run",
        "--cached-only",
        "--frozen",
        "--config",
        `${relocatedOmni}/test/deno.json`,
        "--lock",
        `${relocatedOmni}/test/deno.lock`,
        `${relocatedOmni}/test/engine-confidence/host-app.ts`,
      ],
      [
        "run",
        "--cached-only",
        "--frozen",
        "--config",
        "tests/deno.json",
        "--lock",
        "tests/deno.lock",
        "tests/visual-ready.ts",
      ],
      [
        "run",
        "--cached-only",
        "--frozen",
        "--config",
        "services/media/deno.json",
        "--lock",
        "services/media/deno.lock",
        "tests/media-normalize.ts",
      ],
      [
        "run",
        "--cached-only",
        "--frozen",
        "--no-config",
        "--lock",
        "dash.lock",
        "--unstable-raw-imports",
        "./-dash-entry.ts",
      ],
      [
        "run",
        "--cached-only",
        "--frozen",
        "--config",
        `${omniStage}/test/deno.json`,
        "--lock",
        `${omniStage}/test/deno.lock`,
        "tests/acceptance.ts",
      ],
    ];
    for (const args of offlineRuns) {
      const run = await new Deno.Command(Deno.execPath(), {
        args: [args[0], "--allow-import", ...args.slice(1)],
        cwd: offlineStage,
        env: { ...Deno.env.toObject(), DENO_DIR: warmDeno2 },
        stdout: "piped",
        stderr: "piped",
      }).output();
      assert(
        run.success,
        `offline run failed (${args.join(" ")}): ${new TextDecoder().decode(run.stderr)}`,
      );
    }

    // Regression: updating :browser's omnishell test/deno.lock rotates check-*'s cache key
    // so stale packuments from an older :browser layer are never restored over a newer base.
    const rawLock = await Deno.readTextFile(`${omniStage}/test/deno.lock`);
    await Deno.writeTextFile(`${omniStage}/test/deno.lock`, `${rawLock}\n`);
    const c3 = await runWarmScript(binDir, checkScript, offlineStage, {
      ...baseEnv,
      DENO_DIR: warmDeno2,
      DENO_STORE: checkStore,
    });
    assert(c3.success, new TextDecoder().decode(c3.stderr));
    const checkKeys2: string[] = [];
    for await (const e of Deno.readDir(`${checkStore}/keys`)) {
      checkKeys2.push(e.name);
    }
    assertEquals(checkKeys2.length, 1);
    assert(
      checkKeys2[0] !== checkKeys1[0],
      "check-* cache key must rotate when base omnishell test/deno.lock changes",
    );
  } finally {
    abortController.abort();
    await Promise.allSettled([server?.finished, v6Server?.finished]);
    const ch = await new Deno.Command("sh", {
      args: ["-c", 'chmod -R u+w "$1"', "sh", rawTmp],
    }).output();
    assert(ch.success);
    await Deno.remove(rawTmp, { recursive: true });
  }
});

Deno.test("#DenoWarm rejects unsafe paths and flags at CUE compile time and fails loudly on missing files or store symlinks", async () => {
  const invalidSpecs = [
    '{lock: "tests/deno.lock", entrypoints: []}',
    '{lock: "", entrypoints: ["tests/a.ts"]}',
    '{lock: "/etc/passwd", entrypoints: ["tests/a.ts"]}',
    '{lock: "tests/", entrypoints: ["tests/a.ts"]}',
    '{lock: ".", entrypoints: ["tests/a.ts"]}',
    '{lock: "..", entrypoints: ["tests/a.ts"]}',
    '{lock: "./tests/deno.lock", entrypoints: ["tests/a.ts"]}',
    '{lock: "tests/../deno.lock", entrypoints: ["tests/a.ts"]}',
    '{lock: "tests/deno.lock", entrypoints: ["../outside.ts"]}',
    '{lock: "tests/deno.lock", entrypoints: ["tests/$bad.ts"]}',
    '{lock: "tests/deno.lock", entrypoints: ["tests/a;b.ts"]}',
    '{lock: "tests/deno.lock", entrypoints: ["tests/*.ts"]}',
    '{tree: "unknown", lock: "test/deno.lock", entrypoints: ["tests/a.ts"]}',
    '{lock: "tests/deno.lock", flags: ["--no-lock"], entrypoints: ["tests/a.ts"]}',
    '{lock: "tests/deno.lock", flags: ["--frozen=false"], entrypoints: ["tests/a.ts"]}',
    '{lock: "tests/deno.lock", flags: ["--config=other.json"], entrypoints: ["tests/a.ts"]}',
  ];
  for (const spec of invalidSpecs) {
    const prog = paymentProgram() +
      `\n_build: checks: bad: {srcs: [], warm: [${spec}], cmds: ["echo ok"], note: "bad"}\n`;
    const res = await cue(
      ["export", "-", "-e", '_build.project.targets."check-bad".dockerfile', "--out", "json"],
      prog,
    );
    assertEquals(
      res.success,
      false,
      `expected CUE schema rejection for warm spec: ${spec}`,
    );
  }

  // Runtime check: missing config, missing entrypoint, or symlinked store subdirectories fail loudly.
  const prog = paymentProgram() +
    '\n_build: checks: strict: {srcs: ["tests/deno.json", "tests/deno.lock", "tests/a.ts"], warm: [{config: "tests/deno.json", lock: "tests/deno.lock", entrypoints: ["tests/a.ts"]}], cmds: ["echo ok"], note: "strict"}\n';
  const script = await exportEpilogue(
    '_build.project.targets."check-strict".dockerfile.epilogue',
    prog,
  );
  const tmp = await Deno.makeTempDir();
  try {
    const binDir = `${tmp}/bin`;
    const appDir = `${tmp}/app`;
    await Deno.mkdir(binDir, { recursive: true });
    await Deno.mkdir(`${appDir}/tests`, { recursive: true });
    await Deno.writeTextFile(
      `${binDir}/sha256sum`,
      `#!/bin/sh\nset -eu\nif [ "$#" -eq 0 ]; then\n  h="$(nu -c 'open --raw /dev/stdin | hash sha256')"\n  printf '%s  -\\n' "$h"\nelse\n  for f in "$@"; do\n    [ -f "$f" ] || exit 1\n    h="$(nu -c 'open --raw /dev/stdin | hash sha256' < "$f")"\n    printf '%s  %s\\n' "$h" "$f"\n  done\nfi\n`,
      { mode: 0o755 },
    );
    await Deno.writeTextFile(
      `${binDir}/mise`,
      `#!/bin/sh\nset -eu\nif [ "$1" = "where" ]; then printf '%s\\n' "${omniRoot}"; exit 0; fi\nif [ "$1" = "x" ]; then mkdir -p "$DENO_DIR/npm"; exit 0; fi\nexit 2\n`,
      { mode: 0o755 },
    );
    await Deno.writeTextFile(`${appDir}/tests/deno.json`, "{}\n");
    await Deno.writeTextFile(`${appDir}/tests/deno.lock`, '{"version":"5"}\n');

    // Missing entrypoint fails.
    const missingEp = await runWarmScript(binDir, script, appDir, {
      ...Deno.env.toObject(),
      DENO_DIR: `${tmp}/d1`,
      DENO_STORE: `${tmp}/s1`,
    });
    assertEquals(missingEp.success, false);

    // Valid files succeed, then replacing entries/<gen>/npm with a symlink fails restore.
    await Deno.writeTextFile(`${appDir}/tests/a.ts`, "export {};\n");
    const okRun = await runWarmScript(binDir, script, appDir, {
      ...Deno.env.toObject(),
      DENO_DIR: `${tmp}/d2`,
      DENO_STORE: `${tmp}/s2`,
    });
    assert(okRun.success, new TextDecoder().decode(okRun.stderr));

    const keys: string[] = [];
    for await (const e of Deno.readDir(`${tmp}/s2/keys`)) keys.push(e.name);
    const gen = (await Deno.readTextFile(`${tmp}/s2/keys/${keys[0]}`)).trim();
    await Deno.remove(`${tmp}/s2/entries/${gen}/npm`, { recursive: true });
    const outsideDir = `${tmp}/outside`;
    await Deno.mkdir(outsideDir);
    await Deno.symlink(outsideDir, `${tmp}/s2/entries/${gen}/npm`);

    const symlinkSubRun = await runWarmScript(binDir, script, appDir, {
      ...Deno.env.toObject(),
      DENO_DIR: `${tmp}/d3`,
      DENO_STORE: `${tmp}/s2`,
    });
    assertEquals(symlinkSubRun.success, false);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("native SQL checks cache dynamically imported platform modules before offline execution", async () => {
  const script = await exportEpilogue(
    '_build.project.targets."check-mecha-native".dockerfile.epilogue',
    paymentProgram(),
  );
  for (const entry of [
    "$tree_mecha/packages/machine-test/check-sql.ts",
    "$tree_omnishell/check-machines.ts",
    "$tree_pronto/bundle/edge-scripts.ts",
  ]) {
    assert(script.includes(`--entrypoint "${entry}"`), entry);
  }
});
