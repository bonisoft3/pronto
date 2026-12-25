import { developmentDoor } from "./development-door.ts";
import { assertEquals, assertStringIncludes, assertThrows } from "jsr:@std/assert@1.0.11";
import { LAUNCH, SOURCE_IMAGE } from "./launch-watch.ts";
import { delimiter } from "node:path";
import { fileURLToPath } from "node:url";

Deno.test("non-watch launch invokes the sayt nu tool-stub with the caller's locking", async () => {
  if (Deno.build.os === "windows") return;
  const root = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${root}/bin`, { recursive: true });
    for (const file of ["launch-watch.ts", "development-door.ts", "missing.ts", "live-tree.ts", "source-shape.ts"]) {
      await Deno.copyFile(
        fileURLToPath(new URL(file, import.meta.url)),
        `${root}/${file}`,
      );
    }
    await Deno.writeTextFile(`${root}/deno.json`, "{}");
    await Deno.writeTextFile(
      `${root}/bin/mise`,
      `#!/bin/sh
if [ "$1" = where ]; then printf '%s/sayt' "${root}"; exit 0; fi
printf '%s\\n' "locked=$MISE_LOCKED" "trusted=$MISE_TRUSTED_CONFIG_PATHS" "stub=$2" "args=$PRONTO_LAUNCH_ARGS" > "${root}/observed"
`,
    );
    await Deno.chmod(`${root}/bin/mise`, 0o755);
    const out = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "-A",
        "--config",
        `${root}/deno.json`,
        `${root}/launch-watch.ts`,
        "--port",
        "8080",
      ],
      cwd: root,
      env: { PATH: `${root}/bin:${Deno.env.get("PATH")}`, MISE_LOCKED: "1", MISE_TRUSTED_CONFIG_PATHS: "/prior/trusted" },
    }).output();
    assertEquals(out.code, 0);
    assertEquals(
      await Deno.readTextFile(`${root}/observed`),
      `locked=1\ntrusted=${root}/sayt${delimiter}/prior/trusted\nstub=${root}/sayt/nu.toml\nargs=["--port","8080"]\n`,
    );
    await Deno.mkdir(`${root}/.bayt`);
    await Deno.mkdir(`${root}/.pronto/shell`, { recursive: true });
    await Deno.writeTextFile(`${root}/.pronto/shell/index.json`, '{"server":true,"batchLive":true}');
    await Deno.writeTextFile(`${root}/.bayt/bayt.caddy.json`, '{"project":"app","expose":{"door":{"port":8443}}}');
    await Deno.writeTextFile(`${root}/bin/mise`, `#!/bin/sh
case "$1:$3" in
  where:*) echo "$PWD" ;;
  tool-stub:config) echo '{"services":{"app-caddy":{"ports":[{"protocol":"tcp","target":8443,"published":"17995"}]}}}' ;;
  exec:mkcert) if [ "$4" = "-CAROOT" ]; then echo "$PWD"; exit 0; fi; touch .certs/localhost.pem .certs/localhost-key.pem ;;
  tool-stub:-I) test -z "$COMPOSE_FILE" && test -f .certs/localhost.pem ;;
  *) exit 2 ;;
esac
`);
    const { CI: _, ...person } = Deno.env.toObject();
    const https = await new Deno.Command(Deno.execPath(), {
      args: ["run", "-A", `${root}/launch-watch.ts`],
      cwd: root,
      clearEnv: true,
      env: { ...person, PATH: `${root}/bin:${Deno.env.get("PATH")}`, PRONTO_DEV_HTTPS: "1" },
    }).output();
    const said = new TextDecoder().decode(https.stderr);
    assertEquals(https.code, 0, said);
    assertStringIncludes(said, "pronto launch: ready at https://localhost:17995/");
    assertStringIncludes(said, "./saytw launch --watch");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

for (const mode of ["cancel", "recover", "fail"]) Deno.test({
  cancel: "stopping launch cancels an in-flight Compose readiness probe",
  recover: "launch retries a timed-out readiness probe and then synchronizes",
  fail: "launch preserves the original failure when cleanup also fails",
}[mode]!, async () => {
  const recovery = mode === "recover";
  const failure = mode === "fail";
  if (Deno.build.os === "windows") return;
  const root = await Deno.makeTempDir();
  let child: Deno.ChildProcess | undefined;
  let finished = false;
  try {
    for (const dir of ["bin", ".bayt", ".pronto/live", ".pronto/shell"]) {
      await Deno.mkdir(`${root}/${dir}`, { recursive: true });
    }
    for (const file of ["launch-watch.ts", "development-door.ts", "missing.ts", "live-tree.ts", "source-shape.ts"]) {
      await Deno.copyFile(
        fileURLToPath(new URL(file, import.meta.url)),
        `${root}/${file}`,
      );
    }
    await Deno.writeTextFile(`${root}/deno.json`, "{}");
    await Deno.writeTextFile(`${root}/.pronto/shell/index.json`, "{}");
    await Deno.writeTextFile(
      `${root}/.bayt/bayt.caddy.json`,
      '{"project":"app","expose":{"http":{"port":8080},"door":{"port":8443}}}',
    );
    await Deno.writeTextFile(
      `${root}/.bayt/presentation.json`,
      JSON.stringify({
        dockerfile: "FROM scratch AS caddy",
        caddyfile: "Caddyfile",
        caddy: { watch: [] },
        render: { watch: [] },
      }),
    );
    await Deno.writeTextFile(`${root}/.pronto/live/sources.json`, "[]");
    await Deno.writeTextFile(
      `${root}/bin/mise`,
      `#!/bin/sh
if [ "$1" = where ]; then printf '%s' "$PWD"; exit 0; fi
if [ "$3" = config ] && [ "$4" = --environment ]; then echo "COMPOSE_FILE=custom.yaml|extra.yaml"; echo "COMPOSE_PATH_SEPARATOR=|"; exit 0; fi
if [ -n "$COMPOSE_FILE" ]; then
  case "$COMPOSE_FILE" in "custom.yaml|extra.yaml|"*/.task/launch-http.yaml) ;; *) exit 75 ;; esac
  [ "$ORIGIN" = "http://localhost:17995" ] || exit 71
  [ "$WEBAUTHN_ORIGIN" = "https://ops.localhost:4433" ] || exit 72
  [ "$WEBAUTHN_ORIGINS" = "https://support.localhost,http://localhost:17995" ] || exit 73
  grep -Fq '127.0.0.1:17995:8080' .task/launch-http.yaml || exit 74
fi
shift 2
if [ "$1" = config ]; then printf '%s' '{"services":{"app-caddy":{"image":"test","ports":[{"protocol":"tcp","target":8443,"published":"17995"}]},"app-launch":{}}}'; exit 0; fi
shift 2
case "$1" in
  down) exit 0 ;;
  stop) touch stopped; exit ${failure ? 9 : 0} ;;
  up) ${failure ? "exit 7" : "exec sleep 30"} ;;
  exec)
    if [ ! -f probe.pid ]; then echo $$ > probe.pid; exec sleep 30; fi
    if [ "${recovery}" = true ]; then
      if [ -f responded ]; then touch synchronized; else touch responded; fi
      cat .pronto/live/readiness/token
    else exit 2; fi
    ;;
  *) exit 2 ;;
esac
`,
    );
    await Deno.chmod(`${root}/bin/mise`, 0o755);
    child = new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "-A",
        "--config",
        `${root}/deno.json`,
        `${root}/launch-watch.ts`,
        "--watch",
      ],
      cwd: root,
      env: {
        PATH: `${root}/bin:${Deno.env.get("PATH")}`,
        WEBAUTHN_ORIGIN: "https://ops.localhost:4433",
        WEBAUTHN_ORIGINS: "https://support.localhost",
      },
      stdout: "null",
      stderr: failure || recovery ? "piped" : "null",
    }).spawn();
    const status = child.status.then((s) => {
      finished = true;
      return s;
    });
    if (failure) {
      const stderr = await new Response(child.stderr).text();
      assertEquals((await status).success, false);
      assertStringIncludes(stderr, "development launch exited 7");
      assertStringIncludes(stderr, "development compose stop failed");
      await Deno.stat(`${root}/stopped`);
      return;
    }
    const deadline = performance.now() + 15000;
    while (true) {
      try {
        await Deno.stat(`${root}/${recovery ? "synchronized" : "probe.pid"}`);
        break;
      } catch (error) {
        if (!(error instanceof Deno.errors.NotFound)) throw error;
      }
      if (finished || performance.now() > deadline) {
        throw new Error("readiness probe did not start");
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assertEquals(finished, false, "launch exited before the readiness deadline");
    if (recovery) {
      let said = "";
      for await (const text of child.stderr.pipeThrough(new TextDecoderStream())) {
        said += text;
        if (said.includes("Ctrl-C")) break;
      }
      assertStringIncludes(said, "pronto launch: Compose HMR ready at http://localhost:17995/");
      assertStringIncludes(said, "foreground");
    }
    child.kill("SIGTERM");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        status,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("launch did not cancel its probe")),
            2000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    await Deno.stat(`${root}/stopped`);
    const pid = (await Deno.readTextFile(`${root}/probe.pid`)).trim();
    const probe = await new Deno.Command("ps", {
      args: ["-p", pid, "-o", "pid="],
      stdout: "piped",
    }).output();
    assertEquals(probe.stdout.length, 0, "probe survived launch shutdown");
  } finally {
    if (child && !finished) {
      child.kill("SIGKILL");
      await child.status;
    }
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("the source shape runs in the Deno image the compiler pins", async () => {
  assertStringIncludes(await Deno.readTextFile(new URL("emit.cue", import.meta.url)), `_denoImage: "${SOURCE_IMAGE}"`);
});

// Nushell binds a flag spread from a list as a plain argument, so a forwarded
// --down reached `docker compose up`, which refuses it.
Deno.test("launch --down reaches sayt as its flag", async () => {
  const run = await new Deno.Command("mise", {
    args: ["tool-stub", fileURLToPath(new URL("../sayt/nu.toml", import.meta.url)), "-c",
      `def --wrapped launch [--down, ...args] { print ({down: $down, args: $args} | to json -r) }; ${LAUNCH}`],
    env: { PRONTO_LAUNCH_ARGS: '["--down","--quiet"]' },
  }).output();
  assertEquals(run.code, 0, new TextDecoder().decode(run.stderr));
  assertEquals(JSON.parse(new TextDecoder().decode(run.stdout)), { down: true, args: ["--quiet"] });
});

Deno.test("native HTTP keeps application routes and publishes one loopback listener without certificates", async () => {
  const root = await Deno.makeTempDir();
  try {
    await Deno.mkdir(`${root}/.pronto/shell`, { recursive: true });
    await Deno.writeTextFile(`${root}/.pronto/shell/index.json`, '{"server":true,"batchLive":true}');
    const caddyfile = fileURLToPath(new URL("./assets/Caddyfile", import.meta.url));
    const run = await new Deno.Command(Deno.execPath(), {
      cwd: root,
      args: ["run", "--allow-read", "--allow-write", "--allow-env",
        fileURLToPath(new URL("./development-door.ts", import.meta.url)), "18317", root, caddyfile],
      clearEnv: true,
    }).output();
    assertEquals(run.code, 0, new TextDecoder().decode(run.stderr));
    const { env, origins } = JSON.parse(new TextDecoder().decode(run.stdout));
    assertEquals(origins, ["http://localhost:18317"]);
    assertEquals(env.WEBAUTHN_ORIGIN, origins[0]);
    assertEquals(env.CADDY_HTTP_PORT, "18317");
    const config = await Deno.readTextFile(env.BAYT_LOCAL_CADDY_CONFIG);
    assertStringIncludes(config, "handle /electric/v1/live");
    assertStringIncludes(config, "bind 127.0.0.1\n  import app");
    assertEquals(config.includes("tls {$CADDY_TLS"), false);
    for await (const file of Deno.readDir(root)) assertEquals(file.name === ".certs", false);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("HTTP launch reports an incompatible relying party before starting auth", () => {
  assertThrows(() => developmentDoor({}, "18317", undefined, { WEBAUTHN_RP_ID: "app.example" }),
    Error, "HTTP development requires WEBAUTHN_RP_ID=localhost");
});
