// The docker appliance target (docs/release-targets.md#docker): single-container
// image running PostgreSQL 18, PostgREST, Caddy, Auth, and process-compose.
import { fileURLToPath } from "node:url";
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { parse } from "jsr:@std/yaml@1.0.5";
import { cue, emitFiles, paymentProgram, renderedEndpoints } from "./effects-fixtures.ts";

async function exportJson(expr: string, code: string) {
  const res = await cue(["export", "-", "-e", expr, "--out", "json"], code);
  return { ...res, value: res.success ? JSON.parse(res.stdout) : undefined };
}

Deno.test("docker is the default release target when targets is omitted", async () => {
  const code = paymentProgram().replace("targets: []", "");
  const res = await exportJson("app.meta.targets", code);
  assertEquals(res.success, true, res.stderr);
  assertEquals(res.value, ["docker"]);
});

Deno.test("explicit targets override the docker default", async () => {
  const pagesCode = paymentProgram().replace("targets: []", 'targets: ["pages"]');
  const pagesRes = await exportJson("app.meta.targets", pagesCode);
  assertEquals(pagesRes.success, true, pagesRes.stderr);
  assertEquals(pagesRes.value, ["pages"]);

  const emptyCode = paymentProgram(); // has explicit targets: []
  const emptyRes = await exportJson("app.meta.targets", emptyCode);
  assertEquals(emptyRes.success, true, emptyRes.stderr);
  assertEquals(emptyRes.value, []);
});

Deno.test("docker appliance target emits release-docker with PORT and ORIGIN knobs", async () => {
  const code = paymentProgram().replace("targets: []", 'targets: ["docker"]');
  const res = await exportJson('_build.project.targets["release-docker"]', code);
  assertEquals(res.success, true, res.stderr);
  const rd = res.value;
  assert(rd, "release-docker target must be emitted");
  assertEquals(rd.compose.ports, ["${PORT:-8080}:${PORT:-8080}"]);

  const preamble = rd.dockerfile.preamble.join("\n");
  assertStringIncludes(preamble, "ENV PORT=8080");
  assertStringIncludes(preamble, "ENV PGDATA=/var/lib/pgsql/data");
  assertStringIncludes(preamble, "ENV ORIGIN=http://localhost:8080");
  assertStringIncludes(preamble, "ENV CADDY_TLS_HOST_PORT=8080");

  const epilogue = rd.dockerfile.epilogue.join("\n");
  assertStringIncludes(epilogue, 'export PORT="${PORT:-8080}"');
  assertStringIncludes(epilogue, 'export CADDY_TLS_HOST_PORT="${PORT}"');
  assertStringIncludes(epilogue, "WEBAUTHN_RP_ID");
  assertStringIncludes(epilogue, "WEBAUTHN_ORIGIN");
  assertStringIncludes(epilogue, "process-compose.yaml");
});

type Target = { deps: string[]; compose: { build?: { args?: Record<string, string> } }; dockerfile: { defaultPreamble: unknown; preamble: string[]; epilogue: string[]; copy: { from?: { ref?: string; name?: string }; srcs: string[]; dst: string }[]; cmd: string[] } };

const bridged = (bridge: string) =>
  paymentProgram().replace("targets: []", 'targets: ["docker"]').replace(
    'sink: {origin: "https://api.acquirer.example", idempotent: true}',
    'sink: {bridge: "fetch", idempotent: false}\n      reentry: "repeat"',
  ) +
  `\napp: capabilities: hatches: transport: {kind: "container", note: "a native transport"}\napp: state: bridges: fetch: ${bridge}\n` +
  `_cluster: surface: targets: transport: {activate: "", dockerfile: {from: name: "alpine:3.22"}, compose: {}}\n`;

// The appliance's own processes, as process-compose reads the overlay.
function overlayOf(rd: Target): { processes: Record<string, { command: string; availability?: { restart?: string; exit_on_end?: boolean }; environment?: string[]; shutdown?: {signal: number; timeout_seconds: number}; readiness_probe?: {failure_threshold: number; exec?: {command: string}} }> } {
  const heredoc = rd.dockerfile.preamble.find((l) => l.includes("/.bayt/process-compose.appliance.yaml"))!;
  return parse(heredoc.split("\n").slice(1, -1).join("\n")) as never;
}

async function releaseDocker(code: string): Promise<Target> {
  const res = await exportJson('_build.project.targets["release-docker"]', code);
  assertEquals(res.success, true, res.stderr);
  return res.value;
}

Deno.test("the appliance runs the patched Electric with storage on the database volume", async () => {
  const rd = await releaseDocker(paymentProgram().replace("targets: []", 'targets: ["docker"]'));
  assert(rd.deps.includes(":electric:outs"));
  assert(rd.dockerfile.copy.some((c) => c.from?.ref === ":electric" && c.srcs[0] === "/app/" && c.dst === "/electric-app/"));
  const electric = overlayOf(rd).processes.electric;
  assertStringIncludes(electric.command, "/electric-app/bin/entrypoint");
  // Cold Electric boot on the production appliance exceeds the host probe's 60 attempts.
  assertEquals(electric.readiness_probe?.failure_threshold, 120);
  assertEquals(electric.readiness_probe?.exec?.command, "httpcheck http://127.0.0.1:3002/v1/health");
  assertStringIncludes(electric.command, "PRONTO_ELECTRIC_STORAGE_DIR");
  assertStringIncludes(electric.command, "PRONTO_ELECTRIC_DB_URL");
  assertStringIncludes(electric.command, "DATABASE_URL=$$edb");
  assertStringIncludes(electric.command, "ELECTRIC_STORAGE_DIR=$$edir");
  assertStringIncludes(electric.command, "ELECTRIC_SECRET=$${ELECTRIC_SECRET:-dev-electric-secret}");
  assertStringIncludes(electric.command, "ELECTRIC_MANUAL_TABLE_PUBLISHING=true");
  assertStringIncludes(electric.command, "LD_LIBRARY_PATH=/electric-libs");
  assertStringIncludes(electric.command, "electric_slot_default");
  assertStringIncludes(electric.command, "wal_status");
  assertStringIncludes(electric.command, "pg_drop_replication_slot");
  assert(rd.dockerfile.copy.some((c) => c.from?.ref === ":electric" && c.srcs[0] === "/lib/*-linux-gnu/libtinfo.so.6*" && c.dst === "/electric-libs/"));
  assert(rd.dockerfile.cmd.includes("electric"));
  assertStringIncludes(rd.dockerfile.preamble.join("\n"), "ENV PRONTO_UPSTREAM_ELECTRIC=h2c://127.0.0.1:3002");
  assert(overlayOf(rd).processes.caddy.environment?.includes("PRONTO_UPSTREAM_ELECTRIC=h2c://127.0.0.1:3002"));
  assert(!rd.dockerfile.epilogue.join("\n").includes("electric-handle stub"));
});

// The appliance runs the airlock beside its database: a program with effects
// once released an image whose invoking rows claimed their ledger and never ran.
Deno.test("release-docker runs a program's effects: the airlock and its daprd as processes", async () => {
  const rd = await releaseDocker(paymentProgram().replace("targets: []", 'targets: ["docker"]'));
  for (const dep of [":airlock:outs", ":airlock-mesh:outs"]) assert(rd.deps.includes(dep), `${dep} missing from ${rd.deps}`);
  const copied = rd.dockerfile.copy.map((c) => `${c.from?.ref ?? ""}${c.srcs.join(",")}>${c.dst}`);
  for (const c of [":airlock/usr/bin/deno>/usr/local/bin/airlock-deno", ":airlock/airlock>/airlock", ":airlock-mesh/daprd>/daprd", ":airlock-mesh/dapr>/dapr"]) {
    assert(copied.includes(c), `${c} not copied: ${copied.join(" ")}`);
  }
  const overlay = rd.dockerfile.preamble.find((l) => l.includes("/.bayt/process-compose.appliance.yaml"));
  assert(overlay, "the airlock's processes are not written into the appliance");
  assert(!("airlock-upgrade" in overlayOf(rd).processes));
  for (const s of ["airlock-mesh:", "airlock:", "main.ts", "DATABASE_URL=${PRONTO_ADMIN_DB_URL}", "PRONTO_AIRLOCK_ALLOW_NET"]) assertStringIncludes(overlay, s);
  // The deployment the image was built for, which its environment carries.
  for (const p of ["airlock-mesh", "airlock"]) assertEquals(overlayOf(rd).processes[p].environment?.filter((e) => e.startsWith("PRONTO_DEPLOYMENT=")), [], p);
  assertEquals(rd.dockerfile.cmd.slice(0, 6), ["/usr/local/bin/process-compose", "up", "-f", "/.bayt/process-compose.yaml", "-f", "/.bayt/process-compose.appliance.yaml"]);
  assertEquals(rd.dockerfile.cmd.at(-1), "airlock");
  assertStringIncludes(rd.dockerfile.epilogue.join("\n"), "for n in crud database auth airlock-mesh airlock;");
});

// Regression: a server out of restarts stayed dead while process-compose kept
// the rest of the appliance running, so the container looked alive with a
// component gone (golaberto's compute reached 14 of its 15 restarts).
Deno.test("a server out of restarts ends the appliance", async () => {
  const rd = await releaseDocker(paymentProgram().replace("targets: []", 'targets: ["docker"]'));
  const heredoc = rd.dockerfile.preamble.find((l) => l.includes("/.bayt/process-compose.appliance.yaml"))!;
  const overlay = parse(heredoc.slice(heredoc.indexOf("\n") + 1, heredoc.lastIndexOf("APPLIANCE"))) as {
    processes: Record<string, { availability?: { exit_on_end?: boolean } }>;
  };
  const ending = Object.entries(overlay.processes).filter(([, p]) => p.availability?.exit_on_end === true).map(([n]) => n);
  for (const server of ["electric", "airlock-mesh", "airlock"]) assert(ending.includes(server), `${server} does not end the appliance: ${ending}`);
});

// process-compose runs envsubst over the file text before YAML parsing:
// $$ is a literal $, ${VAR:-default} and ${VAR} take the environment, and \\ collapses to \.
function expandLikeProcessCompose(text: string, env: Record<string, string>) {
  const literal = "\u0000";
  return text
    .replaceAll("$$", literal)
    .replaceAll("\\\\", "\\")
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_m, name: string, dflt?: string) => env[name] ?? dflt ?? "")
    .replaceAll(literal, "$");
}

// process-compose expands ${VAR} in the files as it loads them, before it parses them as YAML. A password with
// a quote (Aurora generates them) once closed the overlay's single-quoted commands: "yaml: line 3: did not find
// expected key", and nothing ran.
Deno.test("the appliance overlay loads whatever the database password and electric's secret hold", async () => {
  const rd = await releaseDocker(paymentProgram().replace("targets: []", 'targets: ["docker"]'));
  const heredoc = rd.dockerfile.preamble.find((l) => l.includes("/.bayt/process-compose.appliance.yaml"))!;
  const text = heredoc.slice(heredoc.indexOf("\n") + 1, heredoc.lastIndexOf("APPLIANCE"));
  const hostile = `p'w"#1@x: }{`;
  // The admin URL arrives percent-encoded from appliance-entrypoint.sh.
  const env: Record<string, string> = { POSTGRES_USER: hostile, POSTGRES_PASSWORD: hostile, POSTGRES_DB: hostile, ELECTRIC_SECRET: hostile, PRONTO_ADMIN_DB_URL: `postgres://admin:${encodeURIComponent(hostile)}@db:5432/app` };
  const overlay = parse(expandLikeProcessCompose(text, env)) as { processes: Record<string, { command?: string }> };
  const command = overlay.processes.electric.command!;
  assert(!command.includes(hostile));
  assertStringIncludes(command, "${PRONTO_ADMIN_DB_URL:?");
  assertStringIncludes(command, "${ELECTRIC_SECRET:-");
});

// The base file's environment entries get the same pasting, as plain scalars: a password ending in `:` made its
// entry a mapping, and one with ` #` was cut at the comment.
Deno.test("the appliance's base processes load whatever their environment holds", async () => {
  const rd = await releaseDocker(paymentProgram().replace("targets: []", 'targets: ["docker"]'));
  const heredoc = rd.dockerfile.epilogue.find((l) => l.includes("COPY <<'BLOCK_ENV'"))!;
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${dir}/block-env.nu`, heredoc.slice(heredoc.indexOf("\n") + 1, heredoc.lastIndexOf("BLOCK_ENV")));
    const base = `version: "0.5"
processes:
  airlock:
    command: exec airlock --port $\${PORT}
    environment:
    - >-
      DATABASE_URL=postgres://\${POSTGRES_USER:-postgres}:\${POSTGRES_PASSWORD:-postgres}@127.0.0.1:5432/app
    - PGPASSWORD=\${POSTGRES_PASSWORD:-postgres}
    - MODE=plain
  redis:
    command: redis-server
`;
    await Deno.writeTextFile(`${dir}/pc.yaml`, base);
    const env = { POSTGRES_PASSWORD: "p'w\"#x #y:" };
    // As written, the entry refuses to parse or loses the password at its ` #`.
    let plain = "";
    try {
      plain = JSON.stringify(parse(expandLikeProcessCompose(base, env)));
    } catch (_) { /* refused to parse */ }
    assert(!plain.includes(JSON.stringify(`PGPASSWORD=${env.POSTGRES_PASSWORD}`).slice(1, -1)), "the password is no hostile one");
    const done = await new Deno.Command("nu", { args: [`${dir}/block-env.nu`, `${dir}/pc.yaml`] }).output();
    assert(done.success, new TextDecoder().decode(done.stderr));
    const loaded = parse(expandLikeProcessCompose(await Deno.readTextFile(`${dir}/pc.yaml`), env)) as { processes: Record<string, { command: string; environment?: string[] }> };
    assertEquals(loaded.processes.airlock.environment, [`DATABASE_URL=postgres://postgres:${env.POSTGRES_PASSWORD}@127.0.0.1:5432/app`, `PGPASSWORD=${env.POSTGRES_PASSWORD}`, "MODE=plain"]);
    assertEquals(loaded.processes.airlock.command, "exec airlock --port ${PORT}");
    assertEquals(loaded.processes.redis.command, "redis-server");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// The overlay's own environment entries are pasted into as well: the lake writer's PGPASSWORD, with events on,
// ending in `:` made its entry a mapping.
Deno.test("the appliance overlay's environment loads whatever the lake's password holds", async () => {
  const rd = await releaseDocker(paymentProgram().replace("targets: []", 'targets: ["docker"]').replace("capabilities: {hatches: {},", `capabilities: {
  auth: {required: false, service: "/auth", providers: ["email"], provider: email: {issuer: "https://id.example.test", client: "origin", scope: "openid profile email"}}
  hatches: {},`) + "\napp: meta: events: {}\n");
  const overlayDoc = rd.dockerfile.preamble.find((l) => l.includes("/.bayt/process-compose.appliance.yaml"))!;
  const script = rd.dockerfile.epilogue.find((l) => l.includes("COPY <<'BLOCK_ENV'"))!;
  assert(rd.dockerfile.epilogue.some((l) => l.includes("block-env.nu /.bayt/process-compose.appliance.yaml")), "the overlay is not rewritten");
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${dir}/block-env.nu`, script.slice(script.indexOf("\n") + 1, script.lastIndexOf("BLOCK_ENV")));
    await Deno.writeTextFile(`${dir}/overlay.yaml`, overlayDoc.slice(overlayDoc.indexOf("\n") + 1, overlayDoc.lastIndexOf("APPLIANCE")));
    const done = await new Deno.Command("nu", { args: [`${dir}/block-env.nu`, `${dir}/overlay.yaml`] }).output();
    assert(done.success, new TextDecoder().decode(done.stderr));
    const env = { LAKE_PASSWORD: "p'w\"#x #y:", PRONTO_LAKE_CATALOG: "postgresql://lake@db:5432/lake" };
    const overlay = parse(expandLikeProcessCompose(await Deno.readTextFile(`${dir}/overlay.yaml`), env)) as { processes: Record<string, { environment?: string[]; command?: string }> };
    const entries = Object.values(overlay.processes).flatMap((p) => p.environment ?? []);
    assert(entries.includes(`PGPASSWORD=${env.LAKE_PASSWORD}`), entries.join("\n"));
    // Commands holding escaped single quotes must survive both `to yaml` and
    // process-compose's pre-YAML `\\` collapsing (electric's lost-slot echo
    // previously failed with `dropping: command not found`).
    const wantElectric = overlayOf(rd).processes.electric.command;
    const expandedWant = expandLikeProcessCompose(wantElectric, env);
    const rewrittenElectric = overlay.processes.electric.command ?? "";
    assertEquals(rewrittenElectric, expandedWant);
    const parsedCmd = await new Deno.Command("sh", { args: ["-n", "-c", rewrittenElectric] }).output();
    assert(parsedCmd.success, new TextDecoder().decode(parsedCmd.stderr));
    await Deno.mkdir(`${dir}/bin`, { recursive: true });
    await Deno.writeTextFile(`${dir}/bin/psql`, '#!/bin/sh\ncase " $* " in *" -XAt "*) echo 1;; esac\n');
    await Deno.chmod(`${dir}/bin/psql`, 0o755);
    const ran = await new Deno.Command("sh", {
      args: ["-c", `PATH=${JSON.stringify(`${dir}/bin`)}:"$PATH"; ${rewrittenElectric.replace("/electric-app/bin/entrypoint start", "true")}`],
      env: { PRONTO_ADMIN_DB_URL: "postgres://u@h/d", PRONTO_ELECTRIC_STORAGE_DIR: `${dir}/el`, ELECTRIC_SECRET: "s" },
    }).output();
    assert(ran.success, `electric wrapper failed: ${new TextDecoder().decode(ran.stderr)}`);
    assertStringIncludes(new TextDecoder().decode(ran.stderr), "electric: slot electric_slot_default was lost; dropping it and clearing shape storage to rebuild");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a bridge on docker runs in the appliance as a process its daprd dials by the container's name", async () => {
  const rd = await releaseDocker(bridged('{container: "transport", port: 8090, targets: ["docker"], appliance: {srcs: ["/bin/fetch"], command: ["/bin/fetch", "--listen", "127.0.0.1:8090"]}}'));
  assert(rd.deps.includes(":transport-appliance:outs"), `the bridge's build is no dependency: ${rd.deps}`);
  assert(rd.dockerfile.copy.some((c) => c.from?.ref === ":transport-appliance" && c.srcs[0] === "/bin/fetch" && c.dst === "/bin/fetch"), "the bridge's binary is not copied");
  const overlay = rd.dockerfile.preamble.find((l) => l.includes("/.bayt/process-compose.appliance.yaml"))!;
  for (const s of ["transport:", "/bin/fetch", "portcheck --port 8090"]) assertStringIncludes(overlay, s);
  assertStringIncludes(rd.dockerfile.epilogue.join("\n"), "airlock-mesh airlock transport;");
});

// The renderer fills a bridge's address from the environment, which the base
// processes set to the compose port: the appliance's daprd dialed a port nothing
// served until it named the appliance's.
Deno.test("a bridge served on another port in the appliance is dialed there, by the address its endpoint is rendered from", async () => {
  const code = bridged('{container: "transport", targets: ["docker"], appliance: {srcs: ["/bin/fetch"], command: ["/bin/fetch", "--listen", "127.0.0.1:8091"], port: 8091}}');
  const rd = await releaseDocker(code);
  const mesh = overlayOf(rd).processes["airlock-mesh"];
  assert(mesh.environment?.includes("BRIDGE_FETCH_URL=http://transport:8091"), `${mesh.environment}`);
  assertStringIncludes(mesh.command, "/app/airlock/render.ts /airlock/config.json /dapr/airlock/effects docker && exec /daprd");
  assertStringIncludes(mesh.command, "--resources-path /dapr/airlock --resources-path /dapr/airlock/effects ");
  assertStringIncludes(rd.dockerfile.preamble.join("\n"), "portcheck --port 8091");
  assert(!rd.dockerfile.epilogue.some((line) => line.includes("/dapr/airlock/charge.yaml")), "the image rewrites an endpoint the renderer writes at start");
  const env = Object.fromEntries(mesh.environment!.map((e) => e.split(/=(.*)/s).slice(0, 2)));
  assertEquals(await rendered(code, { BRIDGE_FETCH_URL: env.BRIDGE_FETCH_URL, PRONTO_DEPLOYMENT: "docker" }), { charge: "http://transport:8091" });
});

// mecha's render.ts at the daprd's start: the running deployment's endpoints,
// expanded from its environment.
const rendered = async (code: string, env: Record<string, string>) => renderedEndpoints(await emitFiles(code), env);

// Downstream's requirement: one program, whose dev tier reaches a stand-in
// and whose production reaches the vendor. The appliance once took the
// compose stack's sinks, so a release@docker image called the simulator.
Deno.test("launch reaches the dev tier's stand-in and release@docker its production origin", async () => {
  const code = paymentProgram().replace("targets: []", 'targets: ["docker"]').replace(
    'sink: {origin: "https://api.acquirer.example", idempotent: true}',
    "sink: {idempotent: false}\n      reentry: \"repeat\"",
  ) +
    `\napp: capabilities: hatches: transport: {kind: "container", note: "the acquirer, played locally"}\napp: state: bridges: fetch: {container: "transport", simulator: true}\n` +
    `_cluster: surface: targets: transport: {activate: "", dockerfile: {from: name: "alpine:3.22"}, compose: {}}\n` +
    `app: meta: tiers: {\n  dev: effects: charge: sink: bridge: "fetch"\n  production: effects: charge: sink: origin: "https://api.acquirer.example"\n}\n`;
  const config = (await emitFiles(code))["config.json"].data;
  assertEquals(config.deployments.dev.effects, { charge: { bridge: "fetch", url: "${BRIDGE_FETCH_URL:-http://transport:8080}" } });
  assertEquals(config.deployments.docker.effects, { charge: { origin: "https://api.acquirer.example" } });
  // launch: compose's daprd, where the stand-in answers by its name.
  assertEquals(await rendered(code, { PRONTO_DEPLOYMENT: "dev" }), { charge: "http://transport:8080" });
  // release@docker: the appliance runs as its production deployment.
  const rd = await releaseDocker(code);
  assertEquals(await rendered(code, { PRONTO_DEPLOYMENT: "docker" }), { charge: "https://api.acquirer.example" });
  // The stand-in is the compose stack's alone: the appliance starts no process for it.
  assert(!("transport" in overlayOf(rd).processes), "the dev tier's stand-in runs in the appliance");
});

// The deployment an appliance runs as is the one the release that built it
// names, baked into its image and overridable where it is started (a
// promotion): the appliance once ran the only deployment on docker, or dev's
// stand-ins, whatever it was told, and nothing named one on purpose.
Deno.test("an appliance runs the docker deployment its release names, and is built for none unnamed", async () => {
  const code = paymentProgram().replace("targets: []", 'targets: ["docker"]') +
    `app: meta: deployments: {\n  live: {target: "docker", tier: "production"}\n  staging: {target: "docker", tier: "sandbox"}\n}\n`;
  const rd = await releaseDocker(code);
  assertEquals(rd.compose.build?.args?.PRONTO_DEPLOYMENT, "${PRONTO_DEPLOYMENT:-}");
  const epilogue = rd.dockerfile.epilogue.join("\n");
  assertStringIncludes(epilogue, "ARG PRONTO_DEPLOYMENT");
  assertStringIncludes(epilogue, "ENV PRONTO_DEPLOYMENT=$PRONTO_DEPLOYMENT");
  const check = rd.dockerfile.epilogue.find((l) => l.startsWith("RUN case \"$PRONTO_DEPLOYMENT\""))!;
  const built = async (name: string) => {
    const out = await new Deno.Command("sh", { args: ["-c", check.replace(/^RUN /, "")], env: { PRONTO_DEPLOYMENT: name }, clearEnv: true }).output();
    return { ok: out.success, stderr: new TextDecoder().decode(out.stderr) };
  };
  assert((await built("staging")).ok);
  for (const name of ["", "dev"]) {
    const refused = await built(name);
    assert(!refused.ok, name);
    assertStringIncludes(refused.stderr, "release@docker names the deployment the appliance runs as, one of live staging");
  }
  for (const p of ["airlock-mesh", "airlock"]) assertEquals(overlayOf(rd).processes[p].environment?.filter((e) => e.startsWith("PRONTO_DEPLOYMENT=")), [], p);
  const run = await secretsStep(rd);
  const unnamed = await run({ PRONTO_DEPLOYMENT: "" });
  assert(!unnamed.ok, "an appliance started told no deployment");
  assertStringIncludes(unnamed.stderr, "appliance: PRONTO_DEPLOYMENT is not set");
  assert((await run({ PRONTO_DEPLOYMENT: "live" })).ok);
  // Codex on stage 5: a start checked only that a name was given, so an
  // appliance whose auth alone reads the section, with no daprd to refuse
  // another target's deployment, ran as dev with its sign-in off.
  const dev = await run({ PRONTO_DEPLOYMENT: "dev" });
  assert(!dev.ok, "an appliance started as the local stack's deployment");
  assertStringIncludes(dev.stderr, "appliance: PRONTO_DEPLOYMENT is dev, and the appliance runs as one of its docker deployments: live staging");
});

Deno.test("a bridge not deployed on docker starts nothing there, and its effects settle not deployed", async () => {
  const code = bridged('{container: "transport"}');
  const rd = await releaseDocker(code);
  assert(!rd.deps.includes(":transport-appliance:outs"), "an undeployed bridge's build is a dependency");
  const overlay = rd.dockerfile.preamble.find((l) => l.includes("/.bayt/process-compose.appliance.yaml"))!;
  assert(!overlay.includes("transport:"), "an undeployed bridge runs in the appliance");
  assertEquals((await emitFiles(code))["config.json"].data.deployments.docker.effects, { charge: { bridge: "fetch", deployed: false } });
  assertEquals(await rendered(code, { PRONTO_DEPLOYMENT: "docker" }), {});
});

Deno.test("release-docker refuses an effect answered by the AI gateway, which the appliance does not run", async () => {
  const code = paymentProgram().replace("targets: []", 'targets: ["docker"]').replace(
    'sink: {origin: "https://api.acquirer.example", idempotent: true}',
    'sink: {ai: "text", idempotent: true}',
  ).replace("capabilities: {hatches: {}", 'capabilities: {ai: {text: ["cheap"]}, hatches: {}');
  const res = await exportJson('_build.project.targets["release-docker"].dockerfile.preamble', code);
  assertEquals(res.success, true, res.stderr);
  assertStringIncludes(res.value[0], "does not yet run the AI gateway");
  assertStringIncludes(res.value[0], "exit 1");
});

Deno.test("a program without effects releases the appliance it did before", async () => {
  const code = paymentProgram({ machine: "pending: type: \"final\"" }).replace("targets: []", 'targets: ["docker"]').replace(/effects: charge: \{[\s\S]*?\n    \}\n/, "");
  const rd = await releaseDocker(code);
  assert(overlayOf(rd).processes.electric);
  // A served app's auth plane runs without capabilities.auth: its reader
  // syncs with the guest the auth service mints.
  assertEquals(rd.dockerfile.cmd, ["/usr/local/bin/process-compose", "up", "-f", "/.bayt/process-compose.yaml", "-f", "/.bayt/process-compose.appliance.yaml", "-t=false", "--no-server", "caddy", "electric", "auth"]);
  // The names each go in, or the entrypoint dies naming the one it could not
  // add: one swallowed write once left the airlock dialing nothing.
  const epilogue = rd.dockerfile.epilogue.join("\n");
  assertStringIncludes(epilogue, "for n in crud database auth;");
  assertStringIncludes(epilogue, "cannot name $n in /etc/hosts");
  assert(!epilogue.includes("2>/dev/null || true"), "a failed /etc/hosts write is swallowed");
});

// Leap ships neither pg_ivm, which the cluster preloads, nor the `plv8` language
// the database's Jessie names: an appliance without pg_ivm failed every start
// with "could not access file \"pg_ivm\"", and one without plv8 ran no
// validation, reducer or function.
Deno.test("every appliance carries pljs as plv8 and pg_ivm, built by the database image's recipe", async () => {
  const code = paymentProgram({ machine: "pending: type: \"final\"" }).replace("targets: []", 'targets: ["docker"]').replace(/effects: charge: \{[\s\S]*?\n    \}\n/, "");
  const rd = await releaseDocker(code);
  // Built once, by mecha, against the server the appliance installs: the
  // per-app stage each docker app compiled the same toolchain in is gone.
  assert(!rd.deps.some((d) => d.includes("pg-extensions")), `a per-app extensions build: ${rd.deps}`);
  const copied = rd.dockerfile.copy.map((c) => `${c.from?.name ?? c.from?.ref ?? ""}${c.srcs.join(",")}>${c.dst}`);
  assert(copied.includes("libraries_mecha-extensions-image/pg-extensions/lib/>/usr/lib/postgresql/18/lib/"), copied.join(" "));
  assert(copied.includes("libraries_mecha-extensions-image/pg-extensions/extension/>/usr/share/postgresql/18/extension/"), copied.join(" "));
  const server = JSON.stringify(rd.dockerfile.defaultPreamble);
  assertStringIncludes(server, "'postgresql-18=18.*'");
});

// The appliance once ran no change feed: an app's drains and pipelines, which
// compose's streams run off the logical slot, never ran there.
Deno.test("release-docker runs the change feed as compose does: Conduit, the bus and the streams", async () => {
  const code = paymentProgram().replace("targets: []", 'targets: ["docker"]') + '\napp: state: drains: "settle-count": {on: ["payment"], call: "count_settled"}\n';
  const rd = await releaseDocker(code);
  for (const d of [":mesh-events:outs", ":conduit:outs", ":transform:outs"]) assert(rd.deps.includes(d), `${d} is no dependency: ${rd.deps}`);
  const copied = rd.dockerfile.copy.map((c) => `${c.from?.ref ?? ""}${c.srcs.join(",")}>${c.dst}`);
  for (const c of [
    ":mesh-events/daprd>/usr/local/bin/daprd",
    ":mesh-events/dapr/components/>/mesh-events/dapr/components/",
    ":conduit/app/conduit>/usr/local/bin/conduit",
    ":conduit/app/connectors/>/usr/local/bin/",
    ":transform/redpanda-connect>/usr/local/bin/redpanda-connect",
    ":transform/cdc-trace.yaml>/transform/cdc-trace.yaml",
    ".pronto/docker/*.yaml>.pronto/docker/",
  ]) assert(copied.includes(c), `${c} not copied: ${copied.join(" ")}`);
  // The whole .pronto/docker/ once came along, its Caddyfile with it, which the door
  // prefers where it is: golaberto's appliance served its renderer's 502.
  assert(!copied.includes(".pronto/docker>.pronto/docker"), "the app's .pronto/docker/ is copied whole, its Caddyfile with it");
  assert(rd.dockerfile.preamble.includes("ENV CADDY_CONFIG_FILE=/etc/caddy/Caddyfile"), "the door may load the app's docker/Caddyfile");
  assert(rd.dockerfile.preamble.includes("ENV CADDY_DATA_HOME=/var/lib/caddy"));
  const preamble = rd.dockerfile.preamble.join("\n");
  for (const s of ["ENV MECHA_MESH_DIR=/mesh-events", "ENV MECHA_TRANSFORM_DIR=/transform"]) assertStringIncludes(preamble, s);
  for (const p of ["conduit", "transform"]) assert(rd.dockerfile.cmd.includes(p), `${p} is not started: ${rd.dockerfile.cmd}`);
  const packages = await exportJson('_build.project.targets["release-docker"].dockerfile.defaultPreamble', code);
  assert(!JSON.stringify(packages.value).includes("redis-server="));
  const redisCopy = rd.dockerfile.copy.find((entry: { from?: { name?: string } }) => entry.from?.name?.startsWith("redis:"));
  assert(redisCopy?.from?.name, "the appliance must copy the pinned Redis binaries used by Compose");
  assertStringIncludes(redisCopy.from.name, "redis:8.4.8-trixie@sha256:");
  assertEquals(redisCopy.srcs, ["/usr/local/bin/redis-server", "/usr/local/bin/redis-cli"]);
});

// The appliance ran Redis as compose does, `--appendonly no`: a restart dropped
// every entry Dapr had acknowledged to Conduit and no reader had acknowledged,
// so derived rows those changes owed were never written.
Deno.test("the appliance's bus keeps what it acknowledged across a restart, in a directory of its own", async () => {
  const code = paymentProgram().replace("targets: []", 'targets: ["docker"]') + '\napp: state: drains: "settle-count": {on: ["payment"], call: "count_settled"}\n';
  const rd = await releaseDocker(code);
  const overlay = overlayOf(rd);
  const redis = overlay.processes.redis;
  for (const s of ["--appendonly yes", "--appendfsync always", "--aof-load-corrupt-tail-max-size", '--maxmemory "$${REDIS_MAXMEMORY:-256mb}"', "--maxmemory-policy noeviction", '--dir /var/lib/redis', 'mkdir -p /var/lib/redis', '--port "$$REDIS_PORT"']) assertStringIncludes(redis.command, s);
  assertStringIncludes(overlay.processes.database.command, "max_slot_wal_keep_size=${PG_MAX_SLOT_WAL_KEEP_SIZE:-1GB}");
  assert(!("redis" in overlayOf(await releaseDocker(paymentProgram().replace("targets: []", 'targets: ["docker"]'))).processes), "a program without a change feed starts no bus");
});

// The appliance runs computations on RisingWave; DuckDB snapshots are used
// only on pages and cloudflare.
Deno.test("release trimming excludes the native snapshot reader", async () => {
  const code = paymentProgram().replace("targets: []", 'targets: ["docker"]') +
    '\napp: state: drains: "settle-count": {on: ["payment"], call: "count_settled"}\n' +
    'app: state: entities: Total: {table: "total", durability: "live", fields: [{name: "id", type: "uuid", pk: true}, {name: "n", type: "int"}]}\n' +
    'app: state: computations: totals: {to: ["Total"], risingwave: "duckstream/totals.risingwave.json"}\n';
  const rd = await releaseDocker(code);
  const env = overlayOf(rd).processes.transform.environment;
  const manifest = env?.find((value: string) => value.startsWith("CDC_GROUPS="));
  assert(manifest);
  const groups = JSON.parse(manifest.slice("CDC_GROUPS=".length));
  assertEquals(groups.length, 1);
  assert(groups[0].endsWith("-settle-count"));
});

Deno.test("release-docker runs a program's computations on RisingWave", async () => {
  const code = paymentProgram().replace("targets: []", 'targets: ["docker"]') +
    '\napp: state: entities: Total: {table: "total", durability: "live", fields: [{name: "id", type: "uuid", pk: true}, {name: "n", type: "int"}]}\n' +
    'app: state: computations: totals: {to: ["Total"], risingwave: "duckstream/totals.risingwave.json"}\n';
  const rd = await releaseDocker(code);
  assert(!rd.dockerfile.preamble.some((l) => l.includes("does not yet run computations")), "computations refused");
  for (const dep of [":compute:outs", ":risingwave:outs"]) assert(rd.deps.includes(dep), `${dep} is no dependency: ${rd.deps}`);
  assert(!rd.deps.includes(":transform:outs"), `transform is a dependency without pipelines: ${rd.deps}`);
  const copied = rd.dockerfile.copy.map((c) => `${c.from?.ref ?? ""}${c.srcs.join(",")}>${c.dst}`);
  for (const c of [
    ":compute/app/>/compute-app/",
    ":compute/deno-dir>/deno-dir",
    ":compute/durex>/durex",
    ":risingwave/risingwave/bin/risingwave>/risingwave/bin/risingwave",
    ":risingwave/risingwave/bin/connector-node>/risingwave/bin/connector-node",
    ":risingwave/etc/java-21-openjdk>/etc/java-21-openjdk",
    ":risingwave/etc/ssl/certs/java>/etc/ssl/certs/java",
  ]) assert(copied.includes(c), `${c} not copied: ${copied.join(" ")}`);
  for (const e of [
    "ENV COMPUTE_APP_DIR=/compute-app",
    "ENV COMPUTE_STATE_DIR=/var/lib/duckstream",
    "ENV BAYT_LOCAL_DUCKDB_EXTENSIONS=/compute-app/extensions",
    "ENV DENO_DIR=/deno-dir",
    "ENV DUCKSTREAM_ENGINE=risingwave",
    "ENV RISINGWAVE_URL=http://risingwave:4566",
  ]) assert(rd.dockerfile.preamble.includes(e), e);
  for (const p of ["risingwave", "compute"]) assert(rd.dockerfile.cmd.includes(p), `${p} not started: ${rd.dockerfile.cmd}`);
  for (const service of ["transform", "conduit"]) assert(!rd.dockerfile.cmd.includes(service), `${service} started without a CDC reader`);
  assert(rd.dockerfile.epilogue.some((line) => line.includes("touch /compute-app/extensions/.installed-v1.5.6")), "compute would install extensions at start");
  assert(rd.dockerfile.epilogue.some((line) => line.includes("/compute-app/step-worker.ts")), "bounded worker must pass the offline dependency check");
  const overlay = overlayOf(rd).processes;
  // process-compose v1.122.0 drops base env entries with `=` in values (e.g.
  // COMPUTATIONS) when merging a process across `-f` files.
  assertEquals(overlay.compute, undefined);
  assertStringIncludes(overlay.risingwave.command, "/usr/local/bin/appliance-risingwave.sh");
  assert(rd.dockerfile.preamble.some((line) => line.includes("clean_all_foreground_jobs_on_recovery = false")), "appliance recovery must preserve recoverable foreground backfills");
  assert(
    rd.dockerfile.preamble.some((line) =>
      line.includes("actor_cnt_per_worker_parallelism_soft_limit = 2000") &&
      line.includes("time_travel_vacuum_interval_sec = 3600") &&
      line.includes("streaming_read_attempt_timeout_ms = 15000")
    ),
    "appliance RisingWave meta limits must accommodate single-core overrides and avoid frequent SQLite vacuum lock storms",
  );
  assert(!overlay.risingwave.command.includes("$"), "process-compose command must not rely on variable expansion");
  assert(
    rd.dockerfile.preamble.some((l) => l.includes("/usr/local/bin/appliance-risingwave.sh") && l.includes("/risingwave/bin/risingwave standalone")),
    "missing /usr/local/bin/appliance-risingwave.sh standalone launcher",
  );
  assert(
    !rd.dockerfile.preamble.some((l) => l.includes("min_sst_retention_time_sec")),
    "a five-minute SST GC grace rejected completed twelve-minute compactions and repeated them indefinitely; retain RisingWave's default",
  );
  assert(
    ![...rd.dockerfile.preamble, ...rd.dockerfile.epilogue].some((l) => /^\s*VOLUME\b/i.test(l)),
    "release-docker must not declare built-in VOLUME mounts",
  );
  const rewrite = rd.dockerfile.epilogue.find((l) => l.startsWith("RUN nu -c") && l.includes("/.bayt/process-compose.yaml"))!;
  assert(rewrite, "missing process-compose.yaml RisingWave rewrite");
  const dir = await Deno.makeTempDir();
  try {
    for (const withTransform of [false, true]) {
      const pc = `${dir}/process-compose.yaml`;
      await Deno.writeTextFile(
        pc,
        [
          "processes:",
          "  compute:",
          "    depends_on:",
          "      database:",
          "        condition: process_healthy",
          "      conduit:",
          "        condition: process_healthy",
          "    availability:",
          "      restart: on_failure",
          "      max_restarts: 15",
          "    environment:",
          "    - 'COMPUTATIONS=[{\"pattern\":\"^a==$\"}]'",
          ...(withTransform
            ? [
              "  transform:",
              "    entrypoint:",
              "    - nu",
              "    - -c",
              "    - exec redpanda-connect streams --no-api -r ($tdir | path join 'cdc-trace.yaml') 'docker/p.yaml' ($$cdir | path join 'events.yaml')",
            ]
            : []),
          "",
        ].join("\n"),
      );
      const cmd = rewrite.slice(4).replaceAll("/.bayt/process-compose.yaml", pc);
      const ran = await new Deno.Command("sh", { args: ["-c", cmd] }).output();
      assert(ran.success, new TextDecoder().decode(ran.stderr));
      const updated = await Deno.readTextFile(pc);
      const parsed = parse(updated) as {
        processes: {
          compute: {
            depends_on: Record<string, { condition: string }>;
            availability: { restart?: string; max_restarts?: number; exit_on_end?: boolean };
            environment: string[];
          };
        };
      };
      assertEquals(parsed.processes.compute.depends_on, { database: { condition: "process_healthy" }, risingwave: { condition: "process_healthy" } });
      assertEquals(parsed.processes.compute.availability, { restart: "on_failure", max_restarts: 15, exit_on_end: true });
      assertEquals(parsed.processes.compute.environment, ['COMPUTATIONS=[{"pattern":"^a==$"}]']);
      if (withTransform) {
        assert(!updated.includes("events.yaml"), updated);
        assertStringIncludes(updated, "'docker/p.yaml'");
      }
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }

  const snapshot = await releaseDocker(code + '_cluster: state: duckstreamEngine: "duckdb-snapshot"\n');
  assert(snapshot.dockerfile.preamble.some((l) => l.includes("refusing DUCKSTREAM_ENGINE=duckdb-snapshot")), "duckdb-snapshot not refused on release-docker");
});

Deno.test("the released appliance overrides development PostgreSQL durability settings", async () => {
  const rd = await releaseDocker(paymentProgram().replace("targets: []", 'targets: ["docker"]'));
  const command = overlayOf(rd).processes.database.command;
  for (const setting of ["fsync", "synchronous_commit", "full_page_writes"]) {
    assertStringIncludes(command, `${setting}=on`);
    assert(command.lastIndexOf(`${setting}=on`) > command.lastIndexOf(`${setting}=off`));
  }
});

Deno.test("a program without drains, pipelines or schedules starts no change feed, ticker or clock", async () => {
  const rd = await releaseDocker(paymentProgram().replace("targets: []", 'targets: ["docker"]'));
  for (const p of ["conduit", "transform", "ticker", "clock"]) assert(!rd.dockerfile.cmd.includes(p), `${p} started: ${rd.dockerfile.cmd}`);
  assert(![":conduit:outs", ":transform:outs", ":ticker:outs"].some((d) => rd.deps.includes(d)), `${rd.deps}`);
});

// The appliance applied only the schema initdb builds: an app whose forward
// migrations create what its drains call (golaberto's refresh_phase_rounds)
// started without them.
Deno.test("release-docker applies a program's forward migrations before what reads the schema", async () => {
  const code = paymentProgram().replace("targets: []", 'targets: ["docker"]') +
    '\napp: state: migrations: "050_forward": operations: [{sql: {up: "SELECT 1;", onComplete: true}}]\n' +
    'app: state: drains: "settle-count": {on: ["payment"], call: "count_settled"}\n';
  const rd = await releaseDocker(code);
  assert(rd.deps.includes(":migrate:outs"), `the migrate image is no dependency: ${rd.deps}`);
  const copied = rd.dockerfile.copy.map((c) => `${c.from?.ref ?? ""}${c.srcs.join(",")}>${c.dst}`);
  for (const c of [":migrate/pgroll>/pgroll", ":migrate/migrate.sh>/migrate.sh", ":migrate/pgroll-history.sql>/pgroll-history.sql", ":migrate/usr/local/bin/pgroll>/usr/local/bin/pgroll"]) {
    assert(copied.includes(c), `${c} not copied: ${copied.join(" ")}`);
  }
});

Deno.test("a program without forward migrations copies no migrate image", async () => {
  const rd = await releaseDocker(paymentProgram().replace("targets: []", 'targets: ["docker"]'));
  assert(!rd.deps.some((d) => d.startsWith(":migrate")), `${rd.deps}`);
});

Deno.test("appliances preserve SSR routes and package the renderer only when declared", async () => {
  const code = paymentProgram().replace("targets: []", 'targets: ["docker"]');
  const plain = await releaseDocker(code);
  assert(!plain.deps.includes(":render:outs"));
  assert(!overlayOf(plain).processes.caddy.environment?.includes("PRONTO_SSR=1"));
  assert(!plain.dockerfile.cmd.includes("render"));
  const rd = await releaseDocker(code + '\n_cluster: surface: targets: render: {activate: "", dockerfile: {from: name: "fixture"}, compose: {}}\n');
  assert(rd.deps.includes(":render:outs"));
  assert(rd.dockerfile.cmd.includes("render"));
  assert(rd.dockerfile.copy.some((c) => c.from?.ref === ":served-release" && c.dst === "/render/entry.html"));
  assert(!rd.dockerfile.epilogue.some((l) => l.includes("RUN awk")));
  assertStringIncludes(rd.dockerfile.epilogue.join("\n"), "caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile");
  const processes = overlayOf(rd).processes;
  assert(processes.caddy.environment?.includes("PRONTO_SSR=1"));
  assert(processes.caddy.environment?.includes("PRONTO_UPSTREAM_RENDER=127.0.0.1:8090"));
  const render = processes.render;
  assertStringIncludes(render.command, "render-deno");
  assertStringIncludes(render.command, "--cached-only");
  assertStringIncludes(render.command, "--parallel");
  assertEquals(render.shutdown, {signal: 15, timeout_seconds: 3});
  assertStringIncludes(render.command, "parallel.ts");
  assert(!render.environment?.some((value) => value.startsWith("DENO_JOBS=")));
  assert(!processes["render-1"]);
  assert(!rd.dockerfile.cmd.includes("render-1"));
  assert(render.environment?.includes("DOOR=http://127.0.0.1:${PORT:-8080}"));
  assert(render.environment?.includes("PORT=8090"));
});

// A restarted appliance starts a temporary server to apply pending steps. Started
// without the server's options, it refused the change feed's slot ("wal_level <
// logical") and the appliance never came back.
Deno.test("the appliance's temporary server starts with the server's options", async () => {
  const rd = await releaseDocker(paymentProgram().replace("targets: []", 'targets: ["docker"]'));
  const script = rd.dockerfile.epilogue.find((l) => l.includes("/usr/local/bin/docker-entrypoint.sh"))!;
  assert(script.indexOf(`'if [ "$1" = "postgres" ]; then shift; fi'`) < script.indexOf("pg_ctl"), "options taken after the temporary start");
  assertEquals(script.split(`listen_addresses='\\'''\\'' $*" start`).length - 1, 2, script);
});

// An argument was single-quoted with nothing escaped: a quote in a bridge's
// command split the shell word, and a `$` was expanded by process-compose as
// it loaded the file, from the container's environment, not at run time.
Deno.test("a bridge's command reaches the shell as written, quotes and dollars included", async () => {
  const rd = await releaseDocker(bridged(`{container: "transport", targets: ["docker"], appliance: {srcs: ["/usr/local/bin/fetch"], command: ["sh", "-c", "exec fetch --name 'x' --port $PORT"], port: 8091}}`));
  assertEquals(overlayOf(rd).processes.transport.command, `'sh' '-c' 'exec fetch --name '\\''x'\\'' --port $$PORT'`);
});

// The base timer-check read .bayt/bayt.timer-check.json, which the appliance
// never carries: crud waited on it, so a program with timers never started.
Deno.test("a program with timers checks them from the image's script in the appliance", async () => {
  const code = paymentProgram({ machine: `pending: after: "1000": "expired"\n        expired: type: "final"` })
    .replace("targets: []", 'targets: ["docker"]').replace("clocks: []", 'clocks: ["docker"]').replace(/effects: charge: \{[\s\S]*?\n    \}\n/, "");
  const rd = await releaseDocker(code);
  assert(!overlayOf(rd).processes["timer-check"].availability?.exit_on_end);
  assert(rd.deps.includes(":timer-check:outs"), `the timers' check is no dependency: ${rd.deps}`);
  assert(rd.dockerfile.copy.some((c) => c.from?.ref === ":timer-check" && c.srcs[0] === "/timer-check.sql" && c.dst === "/timer-check.sql"), "the timers' script is not copied");
  assertStringIncludes(overlayOf(rd).processes["timer-check"].command, "'--file=/timer-check.sql'");
  // The shared entrypoint every tier runs reads its build file, never a path it
  // probes for: a stray /timer-check.sql on a host would have run in its place.
  const check = await exportJson('_cluster.surface.targets["timer-check"].entrypoint.do', code);
  assertEquals(check.success, true, check.stderr);
  assert(!JSON.stringify(check.value).includes("path exists"), `the shared entrypoint probes the filesystem: ${check.value}`);
});

// Compose refuses to start an airlock without a secret an effect declares; the
// appliance's started it, and the handler ran with the secret undefined. A
// `${K:?…}` in the overlay is no refusal there: process-compose substitutes the
// message as the value.
/** The appliance's entrypoint as its image writes it, but for the hosts
 * step, which needs root. */
async function secretsStep(rd: Target): Promise<(env: Record<string, string>) => Promise<{ ok: boolean; stderr: string }>> {
  const line = rd.dockerfile.epilogue.find((l) => l.includes("/usr/local/bin/appliance-entrypoint.sh"))!;
  const dir = await Deno.makeTempDir();
  const script = `${dir}/entrypoint.sh`;
  const write = line.replace(/^RUN /, "").replace(/ > \/usr\/local\/bin\/appliance-entrypoint\.sh && chmod 755 \/usr\/local\/bin\/appliance-entrypoint\.sh$/, ` > ${script}`);
  assert((await new Deno.Command("sh", { args: ["-c", write] }).output()).success, "the entrypoint does not write");
  await Deno.writeTextFile(script, (await Deno.readTextFile(script)).replace(/for n in [^\n]*\n[^\n]*\ndone\n/, ""));
  return async (env) => {
    const out = await new Deno.Command("sh", { args: [script, "true"], env, clearEnv: true }).output();
    return { ok: out.success, stderr: new TextDecoder().decode(out.stderr) };
  };
}

Deno.test("the appliance does not start without a secret an effect declares", async () => {
  const rd = await releaseDocker(paymentProgram({ effect: 'secrets: ["ACQUIRER_KEY"]' }).replace("targets: []", 'targets: ["docker"]'));
  assert(!overlayOf(rd).processes.airlock.environment!.some((e) => e.includes("ACQUIRER_KEY")), "the overlay states the secret");
  const run = await secretsStep(rd);
  const missing = await run({ PRONTO_DEPLOYMENT: "docker", ACQUIRER_KEY: "" });
  assert(!missing.ok, "started without the secret");
  assertStringIncludes(missing.stderr, "ACQUIRER_KEY is required: deployment docker reaches an effect that declares it");
  const given = await run({ PRONTO_DEPLOYMENT: "docker", ACQUIRER_KEY: "k" });
  assert(given.ok, given.stderr);
});

// An appliance refused to start without Google's key, for conversions it
// settled not deployed. Its production deployment sends them, as every
// production one does; a sandbox sends none, so needs no key for them.
Deno.test("the appliance requires the secrets of the effects the deployment it runs as reaches, and no other's", async () => {
  const code = paymentProgram({ effect: 'secrets: ["ACQUIRER_KEY"]' }).replace("targets: []", 'targets: ["docker"]') + `
app: state: entities: Conversion: {table: "conversion", durability: "server", access: scope: "internal", fields: pronto.#conversionFields, uniques: pronto.#conversionUniques}
app: meta: ads: buy: google: {id: "AW-123", hosts: ["shop.example"], customer: "1234567890"}
app: meta: privacy: policy: {url: "https://shop.example/privacy", version: "3"}
app: meta: ads: buy: conversions: purchase: {entity: "Payment", when: "NEW.status = 'settled'", key: "NEW.id::text", person: "NEW.id::text", value: {amount: "(NEW.total * 100)::bigint::text", currency: "'BRL'"}, google: action: "123456"}
app: meta: deployments: {
  live: {target: "docker", tier: "production"}
  staging: {target: "docker", tier: "sandbox"}
}
`;
  const run = await secretsStep(await releaseDocker(code));
  for (const [deployment, keys] of [["live", { GOOGLE_DATA_MANAGER_KEY: "g" }], ["staging", {}]] as const) {
    const started = await run({ PRONTO_DEPLOYMENT: deployment, ACQUIRER_KEY: "k", ...keys });
    assert(started.ok, started.stderr);
    const missing = await run({ PRONTO_DEPLOYMENT: deployment, ...keys });
    assertStringIncludes(missing.stderr, `ACQUIRER_KEY is required: deployment ${deployment} reaches an effect that declares it`);
  }
  assertStringIncludes((await run({ PRONTO_DEPLOYMENT: "live", ACQUIRER_KEY: "k" })).stderr, "GOOGLE_DATA_MANAGER_KEY is required: deployment live reaches an effect that declares it");
});

// A secret field's seal key is the appliance's own: the repository's
// development key is the local stack's, and the appliance refuses it.
Deno.test("the appliance does not start without a seal key of its own", async () => {
  const pinned = paymentProgram({ effect: 'secrets: [{field: "pin"}]' })
    .replace(`{name: "failure", type: "string"},`, `{name: "failure", type: "string"},\n          {name: "pin", type: "string", secret: true},`)
    .replace("targets: []", 'targets: ["docker"]');
  const rd = await releaseDocker(pinned);
  const line = rd.dockerfile.epilogue.find((l) => l.includes("/usr/local/bin/appliance-entrypoint.sh"))!;
  const dir = await Deno.makeTempDir();
  const script = `${dir}/entrypoint.sh`;
  const write = line.replace(/^RUN /, "").replace(/ > \/usr\/local\/bin\/appliance-entrypoint\.sh && chmod 755 \/usr\/local\/bin\/appliance-entrypoint\.sh$/, ` > ${script}`);
  assert((await new Deno.Command("sh", { args: ["-c", write] }).output()).success, "the entrypoint does not write");
  await Deno.writeTextFile(script, (await Deno.readTextFile(script)).replace(/for n in [^\n]*\n[^\n]*\ndone\n/, ""));
  const start = (key: string, previous = "") => new Deno.Command("sh", { args: [script, "true"], env: { PRONTO_DEPLOYMENT: "docker", AIRLOCK_SEAL_KEY: key, AIRLOCK_SEAL_KEY_PREVIOUS: previous } }).output();
  const missing = await start("");
  assertStringIncludes(new TextDecoder().decode(missing.stderr), "AIRLOCK_SEAL_KEY is required");
  const dev = (await Deno.readTextFile(new URL("../../libraries/mecha/services/airlock/dev-seal.key", import.meta.url))).trim();
  const refused = await start(dev);
  assert(!refused.success, "started with the development key");
  assertStringIncludes(new TextDecoder().decode(refused.stderr), "AIRLOCK_SEAL_KEY is the development key in the repository");
  // However its base64 is wrapped, which a key's import ignores; as the previous key too.
  assert(!(await start(dev.replace(/(.{64})/g, "$1\n"))).success, "started with the development key wrapped");
  assert(!(await start(dev.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, ""))).success, "started with the development key in base64url");
  assert(!(await start("a-key-of-its-own", dev)).success, "started with the development key as the previous one");
  const own = await start("a-key-of-its-own");
  assert(own.success, new TextDecoder().decode(own.stderr));
  // Nor on the local stack's word that this is the local stack.
  const claimed = await new Deno.Command("sh", { args: [script, "true"], env: { PRONTO_DEPLOYMENT: "docker", AIRLOCK_SEAL_KEY: "a-key-of-its-own", AIRLOCK_SEAL_DEV: "local" } }).output();
  assert(!claimed.success, "started as the local stack");
  assertStringIncludes(new TextDecoder().decode(claimed.stderr), "AIRLOCK_SEAL_DEV says this is the local stack");
});

// The appliance runs the base file launch@host runs, whose airlock says it is
// the local stack (AIRLOCK_SEAL_DEV=local) so it takes the development key;
// process-compose appends the overlay's environment to the base's. The
// airlock the appliance starts is a release's whichever way that merge went:
// the image drops the base's word, the overlay overrides it, and the release
// it names refuses it outright (seal.ts sealLocal).
Deno.test("the appliance's airlock is a release's, whatever the base file it shares with the local stack says", async () => {
  const pinned = paymentProgram({ effect: 'secrets: [{field: "pin"}]' })
    .replace(`{name: "failure", type: "string"},`, `{name: "failure", type: "string"},\n          {name: "pin", type: "string", secret: true},`)
    .replace("targets: []", 'targets: ["docker"]');
  const rd = await releaseDocker(pinned);
  const env = await exportJson("_cluster.surface.targets.airlock.entrypoint.env", pinned);
  assertEquals(env.success, true, env.stderr);
  assertEquals(env.value.AIRLOCK_SEAL_DEV, "local", "the local stack no longer says so: this test checks nothing");
  // The base as bayt writes the airlock's process: its environment one K=V a line.
  const base = Object.entries(env.value as Record<string, unknown>).flatMap(([k, v]) => typeof v === "string" ? [`${k}=${v}`] : []);
  const dir = await Deno.makeTempDir();
  const file = `${dir}/process-compose.yaml`;
  await Deno.writeTextFile(file, `version: "0.5"\nprocesses:\n  airlock:\n    command: deno\n    environment:\n${base.map((e) => `    - ${e}\n`).join("")}`);
  const strip = rd.dockerfile.epilogue.find((l) => l.startsWith("RUN grep -v -e AIRLOCK_SEAL_DEV"));
  assert(strip, "the image keeps the base's AIRLOCK_SEAL_DEV");
  const ran = await new Deno.Command("sh", { args: ["-c", strip.replace(/^RUN /, "").replaceAll("/.bayt/process-compose.yaml", file).replaceAll("/tmp/process-compose.yaml", `${dir}/pc.tmp`)] }).output();
  assert(ran.success, new TextDecoder().decode(ran.stderr));
  const stripped = (parse(await Deno.readTextFile(file)) as { processes: { airlock: { environment: string[] } } }).processes.airlock.environment;
  const overlay = overlayOf(rd).processes.airlock.environment!;
  // process-compose's merge: the overlay's entries after the base's, the last of a name winning.
  const effective = (lists: string[][]) => new Map(lists.flat().map((e) => [e.slice(0, e.indexOf("=")), e.slice(e.indexOf("=") + 1)]));
  for (const merged of [effective([stripped, overlay]), effective([base, overlay]), effective([stripped]), effective([overlay])]) {
    assertEquals(merged.get("AIRLOCK_SEAL_DEV") ?? "", "", JSON.stringify([...merged]));
  }
  // Had both survived, base after overlay, the airlock sees its release
  // beside the local stack's word, which mecha's seal.ts sealLocal refuses.
  const worst = effective([overlay, base]);
  assertEquals([worst.get("AIRLOCK_SEAL_DEV"), worst.get("AIRLOCK_RELEASE")], ["local", "docker"]);
  assertEquals(effective([base, overlay]).get("AIRLOCK_RELEASE"), "docker");
});

// The local stack's airlock and daprd run the dev deployment whatever their
// environment says (mecha's cluster.cue), and the appliance runs the same base
// file: had its PRONTO_DEPLOYMENT=dev survived the merge, the appliance would
// call the stand-ins' sinks rather than its image's deployment.
Deno.test("the appliance's airlock and daprd run its deployment, not the local stack's dev one the base file names", async () => {
  const code = paymentProgram().replace("targets: []", 'targets: ["docker"]');
  const rd = await releaseDocker(code);
  const dir = await Deno.makeTempDir();
  const file = `${dir}/process-compose.yaml`;
  const processes: Record<string, string[]> = {};
  for (const p of ["airlock", "airlock-mesh"]) {
    const env = await exportJson(`_cluster.surface.targets["${p}"].entrypoint.env`, code);
    assertEquals(env.value.PRONTO_DEPLOYMENT, "dev", "the local stack no longer says so: this test checks nothing");
    processes[p] = Object.entries(env.value as Record<string, unknown>).flatMap(([k, v]) => typeof v === "string" ? [`${k}=${v}`] : []);
  }
  await Deno.writeTextFile(file, `version: "0.5"\nprocesses:\n${Object.entries(processes).map(([p, env]) => `  ${p}:\n    command: deno\n    environment:\n${env.map((e) => `    - ${JSON.stringify(e)}\n`).join("")}`).join("")}`);
  const strip = rd.dockerfile.epilogue.find((l) => l.startsWith("RUN grep -v"))!;
  const ran = await new Deno.Command("sh", { args: ["-c", strip.replace(/^RUN /, "").replaceAll("/.bayt/process-compose.yaml", file).replaceAll("/tmp/process-compose.yaml", `${dir}/pc.tmp`)] }).output();
  assert(ran.success, new TextDecoder().decode(ran.stderr));
  const stripped = (parse(await Deno.readTextFile(file)) as { processes: Record<string, { environment: string[] }> }).processes;
  for (const p of ["airlock", "airlock-mesh"]) {
    assertEquals(stripped[p].environment.filter((e) => e.startsWith("PRONTO_DEPLOYMENT=")), [], p);
    assertEquals(overlayOf(rd).processes[p].environment!.filter((e) => e.startsWith("PRONTO_DEPLOYMENT=")), [], p);
  }
});

// The appliance runs rclone-s3 and imgproxy for blobs, both standalone and
// alongside effects, matching compose and k8s.
Deno.test("release-docker runs rclone-s3 and imgproxy for blobs and effects", async () => {
  const withEffects = paymentProgram().replace("targets: []", 'targets: ["docker"]') + "\napp: capabilities: blobs: true\n";
  const rd = await releaseDocker(withEffects);
  assert(!rd.dockerfile.preamble.some((l) => l.includes("does not yet run the blob plane")), "still refuses effects with blobs");
  assert(rd.deps.includes(":rclone-s3:outs"));
  assert(rd.deps.includes(":imgproxy:outs"));
  assert(rd.dockerfile.copy.some((c) => c.from?.ref === ":rclone-s3" && c.srcs[0] === "/usr/local/bin/rclone" && c.dst === "/usr/local/bin/rclone"));
  for (const p of ["/opt/imgproxy", "/usr/local/bin/imgproxy", "/etc/fonts", "/usr/share/fonts", "/etc/mime.types"]) {
    assert(rd.dockerfile.copy.some((c) => c.from?.ref === ":imgproxy" && c.srcs[0] === p && c.dst === p), `missing imgproxy copy ${p}`);
  }
  assert(rd.dockerfile.cmd.includes("rclone-s3"));
  assert(rd.dockerfile.cmd.includes("imgproxy"));

  const overlay = overlayOf(rd).processes as Record<string, { command: string; availability?: { restart?: string; exit_on_end?: boolean }; environment?: string[]; depends_on?: Record<string, { condition: string }>; readiness_probe?: { exec?: { command: string } } }>;
  assertStringIncludes(overlay["rclone-s3"].command, "/usr/local/bin/appliance-rclone.sh");
  assertEquals(overlay["rclone-s3"].readiness_probe?.exec?.command, "portcheck --port 3900");
  assertEquals(overlay["rclone-s3"].availability, { restart: "on_failure", exit_on_end: true });
  assertStringIncludes(overlay.imgproxy.command, "/opt/imgproxy/bin/imgproxy");
  for (const e of ["IMGPROXY_BIND=127.0.0.1:8081", "IMGPROXY_S3_ENDPOINT=http://127.0.0.1:3900", "LD_LIBRARY_PATH=/opt/imgproxy/lib"]) {
    assert(overlay.imgproxy.environment!.includes(e), `missing imgproxy env ${e}`);
  }
  assertEquals(overlay.imgproxy.depends_on?.["rclone-s3"]?.condition, "process_healthy");
  assertEquals(overlay.imgproxy.readiness_probe?.exec?.command, "httpcheck http://127.0.0.1:8081/health");
  assertEquals(overlay.imgproxy.availability, { restart: "on_failure", exit_on_end: true });
  assert(overlay.caddy.environment!.includes("PRONTO_UPSTREAM_RCLONE_S3=127.0.0.1:3900"));
  assert(overlay.caddy.environment!.includes("PRONTO_UPSTREAM_IMGPROXY=127.0.0.1:8081"));
  assertEquals(overlay.caddy.depends_on?.["rclone-s3"]?.condition, "process_healthy");
  assertEquals(overlay.caddy.depends_on?.imgproxy?.condition, "process_healthy");
  assert(overlay["airlock-mesh"].environment!.includes("BLOBS_S3_URL=http://127.0.0.1:3900"));
  assertEquals(overlay["airlock-mesh"].depends_on?.["rclone-s3"]?.condition, "process_healthy");
  assert(overlay.airlock.environment!.includes("BLOB_URL=/img/insecure/plain/s3://mecha-objects/"));

  const epilogue = rd.dockerfile.epilogue.join("\n");
  assertStringIncludes(epilogue, "rclone-s3");
  assertStringIncludes(epilogue, "imgproxy");
  assertStringIncludes(epilogue, "PRONTO_BLOBS_GCS_BUCKET");
  assertStringIncludes(epilogue, "RCLONE_CONFIG_BLOBS_UPSTREAMS");
  assertStringIncludes(epilogue, "PRONTO_BLOBS_DIR");

  // Run the entrypoint's external-DB blob guard directly.
  const entrypointLine = rd.dockerfile.epilogue.find((l) => l.includes("/usr/local/bin/appliance-entrypoint.sh"))!;
  const guardMatch = entrypointLine.match(/'(if \[ -n "\$\{PGHOST:-\}" \] && \[ -z "\$\{PRONTO_BLOBS_GCS_BUCKET:-\}" \][^']+)'/);
  assert(guardMatch, "missing PGHOST blob guard in appliance-entrypoint.sh");
  const refused = await new Deno.Command("sh", { args: ["-c", guardMatch[1]], env: { PGHOST: "db.internal" } }).output();
  assertEquals(refused.success, false);
  assertStringIncludes(new TextDecoder().decode(refused.stderr), "PRONTO_BLOBS_GCS_BUCKET");
  for (const extra of [{ PRONTO_BLOBS_GCS_BUCKET: "b" }, { RCLONE_CONFIG_BLOBS_UPSTREAMS: "mecha-objects=gcs:b" }, { PRONTO_BLOBS_DIR: "/mnt/blobs" }] as Record<string, string>[]) {
    const ok = await new Deno.Command("sh", { args: ["-c", guardMatch[1]], env: { PGHOST: "db.internal", ...extra } }).output();
    assertEquals(ok.success, true, JSON.stringify(extra));
  }

  // Run appliance-rclone.sh against a stub binary for local and GCS modes.
  const heredoc = rd.dockerfile.preamble.find((l) => l.includes("/usr/local/bin/appliance-rclone.sh"))!;
  assert(rd.dockerfile.preamble.some((l) => l.includes("chmod 755 /usr/local/bin/appliance-rclone.sh") && l.includes("/var/cache/fontconfig")));
  assertEquals(rd.dockerfile.preamble.some((l) => l.includes("/opt/imgproxy/bin/imgproxy version")), false, "imgproxy version must run after COPY, not in preamble");
  assert(rd.dockerfile.epilogue.some((l) => l === "RUN LD_LIBRARY_PATH=/opt/imgproxy/lib /opt/imgproxy/bin/imgproxy version"));
  const dir = await Deno.makeTempDir();
  try {
    const stub = `${dir}/rclone`;
    const script = `${dir}/appliance-rclone.sh`;
    await Deno.writeTextFile(stub, `#!/bin/sh\nprintf 'ARGS=%s\\nGCS_TYPE=%s\\nGCS_BPO=%s\\nBLOBS_TYPE=%s\\nBLOBS_UP=%s\\n' "$*" "\${RCLONE_CONFIG_GCS_TYPE:-}" "\${RCLONE_CONFIG_GCS_BUCKET_POLICY_ONLY:-}" "\${RCLONE_CONFIG_BLOBS_TYPE:-}" "\${RCLONE_CONFIG_BLOBS_UPSTREAMS:-}"\n`);
    await Deno.chmod(stub, 0o755);
    await Deno.writeTextFile(script, heredoc.split("\n").slice(1, -1).join("\n").replaceAll("/usr/local/bin/rclone", stub));
    await Deno.chmod(script, 0o755);

    const localDir = `${dir}/local-blobs`;
    const localRun = await new Deno.Command("sh", { args: [script], env: { PRONTO_BLOBS_DIR: localDir } }).output();
    assertEquals(localRun.success, true, new TextDecoder().decode(localRun.stderr));
    assertStringIncludes(new TextDecoder().decode(localRun.stdout), `ARGS=serve s3 --addr=127.0.0.1:3900 --vfs-cache-mode=off ${localDir}`);
    assertEquals((await Deno.stat(`${localDir}/mecha-objects`)).isDirectory, true);

    const gcsRun = await new Deno.Command("sh", { args: [script], env: { PRONTO_BLOBS_GCS_BUCKET: "my-bucket" } }).output();
    assertEquals(gcsRun.success, true, new TextDecoder().decode(gcsRun.stderr));
    const gcsOut = new TextDecoder().decode(gcsRun.stdout);
    assertStringIncludes(gcsOut, "ARGS=serve s3 --addr=127.0.0.1:3900 --vfs-cache-mode=off blobs:");
    assertStringIncludes(gcsOut, "GCS_TYPE=google cloud storage");
    assertStringIncludes(gcsOut, "GCS_BPO=true");
    assertStringIncludes(gcsOut, "BLOBS_TYPE=combine");
    assertStringIncludes(gcsOut, "BLOBS_UP=mecha-objects=gcs:my-bucket");

    const customRun = await new Deno.Command("sh", { args: [script], env: { RCLONE_CONFIG_BLOBS_UPSTREAMS: "mecha-objects=s3:custom", RCLONE_CONFIG_GCS_TYPE: "alias" } }).output();
    assertEquals(customRun.success, true, new TextDecoder().decode(customRun.stderr));
    const customOut = new TextDecoder().decode(customRun.stdout);
    assertStringIncludes(customOut, "ARGS=serve s3 --addr=127.0.0.1:3900 --vfs-cache-mode=off blobs:");
    assertStringIncludes(customOut, "GCS_TYPE=alias");
    assertStringIncludes(customOut, "BLOBS_UP=mecha-objects=s3:custom");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("release-docker runs rclone-s3 and imgproxy for standalone blobs without effects", async () => {
  const code = paymentProgram().replace("targets: []", 'targets: ["docker"]').replace("capabilities: {hatches: {}", "capabilities: {blobs: true, hatches: {}")
    .replace(/effects: charge: \{[\s\S]*?\n    \}\n/, "").replace(/charging: invoke: \{[\s\S]*?\n        \}/, 'charging: on: settle: "settled"');
  const rd = await releaseDocker(code);
  assert(rd.deps.includes(":rclone-s3:outs"));
  assert(rd.deps.includes(":imgproxy:outs"));
  assert(rd.dockerfile.cmd.includes("rclone-s3"));
  assert(rd.dockerfile.cmd.includes("imgproxy"));
  assertEquals(rd.dockerfile.cmd.includes("airlock"), false);
  const overlay = overlayOf(rd).processes as Record<string, { environment?: string[]; depends_on?: Record<string, { condition: string }> }>;
  assert("rclone-s3" in overlay);
  assert("imgproxy" in overlay);
  assert(overlay.caddy.environment!.includes("PRONTO_UPSTREAM_RCLONE_S3=127.0.0.1:3900"));
  assert(overlay.caddy.environment!.includes("PRONTO_UPSTREAM_IMGPROXY=127.0.0.1:8081"));
  assertEquals(overlay.caddy.depends_on?.["rclone-s3"]?.condition, "process_healthy");
  assertEquals(overlay.caddy.depends_on?.imgproxy?.condition, "process_healthy");
  assertEquals(rd.deps.includes(":seed-blobs:outs"), false);
  assertEquals("seed-blobs" in overlay, false);
  assertEquals("seed-blobs" in (overlay.caddy.depends_on ?? {}), false);
});

// Declared seed blobs must be packaged into the appliance and uploaded to
// rclone-s3 before Caddy starts serving rows that reference them.
Deno.test("release-docker packages and loads capabilities.seedBlobs before caddy starts", async () => {
  const code = paymentProgram()
    .replace("targets: []", 'targets: ["docker"]')
    .replace("statics: []", 'statics: [{file: "shell/index.html", target: "/srv/shell/index.html"}]') +
    '\napp: capabilities: seedBlobs: dir: "assets/seed"\n';
  const rd = await releaseDocker(code);
  assert(rd.deps.includes(":rclone-s3:outs"));
  assert(rd.deps.includes(":imgproxy:outs"));
  assert(rd.deps.includes(":seed-blobs:outs"));
  assert(rd.dockerfile.copy.some((c) => c.from?.ref === ":seed-blobs" && c.srcs[0] === "/seed/" && c.dst === "/seed-blobs/"));
  assert(rd.dockerfile.preamble.some((l) => l === "RUN chmod 755 /usr/local/bin/appliance-seed-blobs.sh"));

  const overlay = overlayOf(rd).processes as Record<string, { command: string; availability?: { restart?: string }; depends_on?: Record<string, { condition: string }> }>;
  assertStringIncludes(overlay["seed-blobs"].command, "/usr/local/bin/appliance-seed-blobs.sh");
  assertEquals(overlay["seed-blobs"].depends_on?.["rclone-s3"]?.condition, "process_healthy");
  assertEquals(overlay["seed-blobs"].availability?.restart, "no");
  assertEquals(overlay.caddy.depends_on?.["seed-blobs"]?.condition, "process_completed_successfully");

  const heredoc = rd.dockerfile.preamble.find((l) => l.includes("/usr/local/bin/appliance-seed-blobs.sh"))!;
  const dir = await Deno.makeTempDir();
  try {
    const bin = `${dir}/bin`;
    const seed = `${dir}/seed`;
    const log = `${dir}/curl.log`;
    const script = `${dir}/appliance-seed-blobs.sh`;
    await Deno.mkdir(bin);
    await Deno.mkdir(seed);
    await Deno.writeTextFile(
      `${bin}/curl`,
      `#!/bin/sh\nif [ "\${FAIL_CURL:-0}" = "1" ]; then echo "curl failed" >&2; exit 22; fi\nprintf '%s\\n' "$*" >> "${log}"\n`,
    );
    await Deno.chmod(`${bin}/curl`, 0o755);
    await Deno.writeTextFile(script, heredoc.split("\n").slice(1, -1).join("\n").replaceAll("/seed-blobs/*", `${seed}/*`));
    await Deno.chmod(script, 0o755);

    const runLoader = (env: Record<string, string> = {}) =>
      new Deno.Command("sh", { args: [script], env: { PATH: `${bin}:/usr/bin:/bin`, ...env } }).output();

    // Empty directory succeeds without uploading anything.
    const empty = await runLoader();
    assertEquals(empty.success, true, new TextDecoder().decode(empty.stderr));
    await Deno.writeTextFile(log, "");

    // Supported picture extensions upload with matching content-type headers when named by SHA-256.
    const sha256Hex = async (text: string) =>
      [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const fixtures = [
      [await sha256Hex("webp-bytes") + ".webp", "webp-bytes", "image/webp"],
      [await sha256Hex("png-bytes") + ".png", "png-bytes", "image/png"],
      [await sha256Hex("jpg-bytes") + ".jpg", "jpg-bytes", "image/jpeg"],
    ] as const;
    for (const [name, content] of fixtures) await Deno.writeTextFile(`${seed}/${name}`, content);
    const loaded = await runLoader();
    assertEquals(loaded.success, true, new TextDecoder().decode(loaded.stderr));
    const lines = (await Deno.readTextFile(log)).trim().split("\n").sort();
    assertEquals(lines.length, 3);
    for (const [name, , ct] of fixtures) {
      assert(lines.some((l) => l.includes(`content-type: ${ct}`) && l.includes(`--data-binary @${seed}/${name}`) && l.includes(`http://127.0.0.1:3900/mecha-objects/seed/${name}`)), `${name}: ${lines.join(" | ")}`);
    }

    // Failing curl fails loudly.
    const curlFail = await runLoader({ FAIL_CURL: "1" });
    assertEquals(curlFail.success, false);
    assertStringIncludes(new TextDecoder().decode(curlFail.stderr), "curl failed");

    // Mismatched hash / non-SHA-256 filename fails loudly.
    await Deno.writeTextFile(`${seed}/wrong-name.png`, "png-bytes");
    const badHash = await runLoader();
    assertEquals(badHash.success, false);
    assertStringIncludes(new TextDecoder().decode(badHash.stderr), "hashes to");
    await Deno.remove(`${seed}/wrong-name.png`);

    // Live and dangling symlinks fail loudly.
    const outside = `${dir}/secret.png`;
    await Deno.writeTextFile(outside, "secret");
    await Deno.symlink(outside, `${seed}/live-link.png`);
    const liveLink = await runLoader();
    assertEquals(liveLink.success, false);
    assertStringIncludes(new TextDecoder().decode(liveLink.stderr), "is a symlink");
    await Deno.remove(`${seed}/live-link.png`);

    await Deno.symlink(`${dir}/missing.png`, `${seed}/dangling-link.png`);
    const danglingLink = await runLoader();
    assertEquals(danglingLink.success, false);
    assertStringIncludes(new TextDecoder().decode(danglingLink.stderr), "is a symlink");
    await Deno.remove(`${seed}/dangling-link.png`);

    // Unsupported extension fails loudly.
    await Deno.writeTextFile(`${seed}/bad.txt`, "nope");
    const badExt = await runLoader();
    assertEquals(badExt.success, false);
    assertStringIncludes(new TextDecoder().decode(badExt.stderr), "no type for");
    await Deno.remove(`${seed}/bad.txt`);

    // Non-regular file fails loudly.
    await Deno.mkdir(`${seed}/subdir`);
    const badDir = await runLoader();
    assertEquals(badDir.success, false);
    assertStringIncludes(new TextDecoder().decode(badDir.stderr), "not a regular file");
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// The appliance's daprd bound its internal gRPC on every interface, at a random
// port, and was not restarted: a crash left the airlock failing every call.
Deno.test("the appliance's daprd listens as compose's does and restarts", async () => {
  const rd = await releaseDocker(paymentProgram().replace("targets: []", 'targets: ["docker"]'));
  const mesh = overlayOf(rd).processes["airlock-mesh"];
  for (const s of ["--dapr-internal-grpc-listen-address 127.0.0.1", "--metrics-port 0", "--profile-port 0", "--dapr-internal-grpc-port 50002"]) assertStringIncludes(mesh.command, s);
  assertEquals(mesh.availability?.restart, "on_failure");
});

// The change feed's ports are the ones bayt assigns the app: a bridge on one
// passed every check and fought that process for it.
Deno.test("the appliance's build refuses a bridge on a port an appliance process takes", async () => {
  const rd = await releaseDocker(bridged('{container: "transport", targets: ["docker"], appliance: {srcs: ["/usr/local/bin/fetch"], command: ["/usr/local/bin/fetch"], port: 8091}}'));
  const guard = rd.dockerfile.epilogue.find((l) => l.includes("is one an appliance process takes"));
  assert(guard, "no build-time port guard");
  assertStringIncludes(guard, 'ports="8091"');
  assertStringIncludes(guard, "/.bayt/process-compose.yaml");
});

// Outside the monorepo, compose resolves the appliance's extensions context to
// mecha's published image rather than failing every compose command with `:?`.
Deno.test("release-docker resolves the published mecha extensions image outside the monorepo", async () => {
  const rd = await releaseDocker(paymentProgram().replace("targets: []", 'targets: ["docker"]')) as Target & { compose: { build: { additional_contexts: Record<string, string> } } };
  const ctx = rd.compose.build.additional_contexts["libraries_mecha-extensions-image"];
  assert(!ctx.includes(":?"), `compose refuses to load the file: ${ctx}`);
  assertStringIncludes(ctx, "${MONOREPO_COMPOSE_MODE:-docker-image://bonitao/mecha-extensions:");
});

// One container serving several bridges (one per action) was two processes of
// one name, whose differing fields conflicted, and two "bridges" on one port.
Deno.test("bridges sharing a container run it once in the appliance", async () => {
  const machine = `pending: on: pay: "charging"
        charging: invoke: {src: "charge", onDone: "settled", onError: "failed"}
        settled: on: refund: "refunding"
        refunding: invoke: {src: "refund", onDone: "refunded", onError: "failed"}
        refunded: type: "final"
        failed: type: "final"`;
  const appliance = '{srcs: ["/usr/local/bin/fetch"], command: ["/usr/local/bin/fetch", "--listen", "127.0.0.1:8091"], port: 8091}';
  const code = paymentProgram({ machine }).replace("targets: []", 'targets: ["docker"]').replace(
    'sink: {origin: "https://api.acquirer.example", idempotent: true}',
    'sink: {bridge: "fetch", idempotent: false}\n      reentry: "repeat"',
  ) +
    `\napp: state: effects: refund: {input: {amount: "NEW.total"}, sink: {bridge: "fetch-refund", idempotent: false}, reentry: "repeat", note: "a repeated refund request is harmless"}\n` +
    `app: capabilities: hatches: transport: {kind: "container", note: "a native transport"}\n` +
    `app: state: bridges: fetch: {container: "transport", targets: ["docker"], appliance: ${appliance}}\n` +
    `app: state: bridges: "fetch-refund": {container: "transport", targets: ["docker"], appliance: ${appliance}}\n` +
    `_cluster: surface: targets: transport: {activate: "", dockerfile: {from: name: "alpine:3.22"}, compose: {}}\n`;
  const rd = await releaseDocker(code);
  assertEquals(rd.deps.filter((d) => d === ":transport-appliance:outs").length, 1, `${rd.deps}`);
  assertEquals(rd.dockerfile.copy.filter((c) => c.from?.ref === ":transport-appliance").length, 1);
  const overlay = overlayOf(rd).processes;
  assertStringIncludes(overlay.transport.command, "'127.0.0.1:8091'");
  for (const b of ["FETCH", "FETCH_REFUND"]) assert(overlay["airlock-mesh"].environment!.includes(`BRIDGE_${b}_URL=http://transport:8091`), `${b}: ${overlay["airlock-mesh"].environment}`);
  assertStringIncludes(rd.dockerfile.epilogue.find((l) => l.includes("is one an appliance process takes"))!, 'ports="8091"');
  assertStringIncludes(rd.dockerfile.epilogue.join("\n"), "airlock-mesh airlock transport;");
});

// A program with the AI capability and no effects released before the
// gateway's refusal, which then fired on the capability alone.
Deno.test("a program with the AI capability and no effects releases the appliance", async () => {
  const code = paymentProgram().replace("targets: []", 'targets: ["docker"]').replace("capabilities: {hatches: {}", 'capabilities: {ai: {text: ["device"]}, hatches: {}')
    .replace(/effects: charge: \{[\s\S]*?\n    \}\n/, "").replace(/charging: invoke: \{[\s\S]*?\n        \}/, 'charging: on: settle: "settled"');
  const rd = await releaseDocker(code);
  assert(!rd.dockerfile.preamble.some((l) => l.includes("does not yet run the AI gateway")), "refused without an effect through the gateway");
});

// The overlay spelled the daprd's, the airlock's and the ticker's ports apart
// from the list a bridge is checked against.
Deno.test("the overlay's ports are the ones a bridge is refused", async () => {
  const ports = await exportJson("ports", `package test\nimport mecha "github.com/bonisoft3/pronto/clusters:mecha"\nports: mecha.#AppliancePort\n`);
  assertEquals(ports.success, true, ports.stderr);
  const rd = await releaseDocker(paymentProgram().replace("targets: []", 'targets: ["docker"]'));
  const overlay = overlayOf(rd).processes;
  assertStringIncludes(overlay["airlock-mesh"].command, `--dapr-http-port ${ports.value.meshHttp} `);
  assertStringIncludes(overlay["airlock-mesh"].command, `--dapr-grpc-port ${ports.value.meshGrpc} `);
  assert(overlay.airlock.environment!.includes(`PORT=${ports.value.airlock}`), `${overlay.airlock.environment}`);
});

// The clock logged a refused poke and kept looping: a wrong SERVICE_JWT swept
// nothing while the container looked healthy.
Deno.test("the appliance's clock ends on a refused poke, so it restarts", async () => {
  const code = paymentProgram({ machine: `pending: after: "1000": "expired"\n        expired: type: "final"` })
    .replace("targets: []", 'targets: ["docker"]').replace("clocks: []", 'clocks: ["docker"]').replace(/effects: charge: \{[\s\S]*?\n    \}\n/, "");
  const rd = await releaseDocker(code);
  const line = rd.dockerfile.preamble.find((l) => l.startsWith("RUN ") && l.includes("> /usr/local/bin/appliance-clock.sh"))!;
  assertStringIncludes(line, "exit 1");
  assert(!line.includes('|| echo "clock: poke failed"'), "the clock swallows a refused poke");
  assertEquals(overlayOf(rd).processes.clock.availability?.restart, "on_failure");
});

// Regression: the appliance's auth turned on every provider its program
// offered (an OIDC_PROVIDERS rewrite of the base file), whatever its
// deployment's identity named. It reads the section its PRONTO_DEPLOYMENT
// names from the config.json its image holds at /auth, so an appliance with
// sign-in and no effect is named its deployment too.
Deno.test("the appliance's auth turns on its deployment's providers, from the config.json beside it", async () => {
  const withGoogle = paymentProgram({ machine: `pending: on: pay: "paid"\n        paid: type: "final"` })
    .replace("targets: []", 'targets: ["docker"]')
    .replace(/effects: charge: \{[\s\S]*?\n    \}\n/, "")
    .replace("capabilities: {hatches: {},", `capabilities: {auth: {required: false, service: "/auth", providers: ["google"], provider: google: {issuer: "https://id.example.com", client: "origin"}}, hatches: {},`);
  const rd = await releaseDocker(withGoogle);
  assertEquals("airlock" in overlayOf(rd).processes, false, "an effect names the deployment: this test checks nothing");
  assert(!rd.dockerfile.epilogue.some((l) => l.includes("OIDC_PROVIDERS")), "the appliance still names the program's providers");
  // Codex on stage 5: the overlay set auth's working_dir to /auth, and
  // process-compose v1.122.0 drops every environment entry holding `=` from
  // a process an overlay names, so OIDC_GOOGLE_AUTHORIZE_PARAMS, which tells
  // the broker its provider, was lost. The base's auth reads config.json in
  // the appliance's working directory instead, and its environment is the
  // base's alone.
  assertEquals("auth" in overlayOf(rd).processes, false);
  assert(rd.dockerfile.copy.some((c) => c.from?.ref === ":auth" && c.srcs[0] === "/auth/config.json" && c.dst === "config.json"), "the auth image's config.json is not where the base's auth reads it");
  assertEquals((await exportJson(`_cluster.surface.targets.auth.entrypoint.env.OIDC_GOOGLE_AUTHORIZE_PARAMS`, withGoogle)).value, "${OIDC_GOOGLE_AUTHORIZE_PARAMS:-}");
  // Codex on stage 4: auth's deployment.ts imports ../airlock/config.ts,
  // which an appliance with no effect and no computation held nowhere.
  for (const dir of ["/airlock/", "/compute/"]) assert(rd.dockerfile.copy.some((c) => c.from?.ref === ":auth" && c.srcs[0] === dir && c.dst === dir), `auth's ${dir} is not copied`);
  const entry = await exportJson(`_cluster.surface.targets.auth.entrypoint`, withGoogle);
  assertEquals(entry.value.env.PRONTO_DEPLOYMENT, "dev");
  assertStringIncludes(entry.value.do, `let config = ('config.json' | path expand); with-env {PRONTO_CONFIG: $config}`);
  const epilogue = rd.dockerfile.epilogue.join("\n");
  assertStringIncludes(epilogue, "ENV PRONTO_DEPLOYMENT=$PRONTO_DEPLOYMENT");
  assertStringIncludes(epilogue, "RUN grep -v -e AIRLOCK_SEAL_DEV -e PRONTO_DEPLOYMENT=dev");
  assertEquals(rd.compose.build?.args?.PRONTO_DEPLOYMENT, "${PRONTO_DEPLOYMENT:-}");
});

function extractHeredoc(epilogue: string[], marker: string): string {
  const line = epilogue.find((l) => l.startsWith("COPY <<") && l.includes(marker))!;
  assert(line, `missing heredoc for ${marker}`);
  const lines = line.split("\n");
  return lines.slice(1, -1).join("\n");
}

async function extractEntrypoint(epilogue: string[], dir: string, hostsPath: string): Promise<string> {
  const line = epilogue.find((l) => l.startsWith("RUN ") && l.includes("> /usr/local/bin/appliance-entrypoint.sh"))!;
  assert(line, "missing appliance-entrypoint.sh line");
  const script = `${dir}/entrypoint.sh`;
  const write = line.replace(/^RUN /, "").replace(/ > \/usr\/local\/bin\/appliance-entrypoint\.sh && chmod 755 \/usr\/local\/bin\/appliance-entrypoint\.sh$/, ` > ${script}`);
  const wrote = await new Deno.Command("sh", { args: ["-c", write] }).output();
  assert(wrote.success, new TextDecoder().decode(wrote.stderr));
  await Deno.writeTextFile(script, (await Deno.readTextFile(script)).replaceAll("/etc/hosts", hostsPath));
  return script;
}

Deno.test("appliance-entrypoint resolves embedded and external TCP/Unix-socket DB URLs, enforces secrets, and skips database in hosts", async () => {
  const rd = await releaseDocker(paymentProgram({ effect: 'secrets: ["ACQUIRER_KEY"]' }).replace("targets: []", 'targets: ["docker"]'));
  const dir = await Deno.makeTempDir();
  try {
    const hosts = `${dir}/hosts`;
    const script = await extractEntrypoint(rd.dockerfile.epilogue, dir, hosts);
    const runEntry = async (env: Record<string, string>, cmd = ["sh", "-c", "env"]) => {
      await Deno.writeTextFile(hosts, "127.0.0.1 localhost\n");
      const out = await new Deno.Command("sh", { args: [script, ...cmd], env: { PRONTO_DEPLOYMENT: "docker", ACQUIRER_KEY: "k", ...env } }).output();
      return {
        ok: out.success,
        stdout: new TextDecoder().decode(out.stdout),
        stderr: new TextDecoder().decode(out.stderr),
        hosts: await Deno.readTextFile(hosts),
      };
    };
    const parseEnv = (stdout: string) => Object.fromEntries(stdout.trim().split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));

    // 1. Embedded mode (PGHOST unset).
    const embedded = await runEntry({});
    assert(embedded.ok, embedded.stderr);
    const eEnv = parseEnv(embedded.stdout);
    assertEquals(eEnv.PRONTO_PGHOST, "127.0.0.1");
    assertEquals(eEnv.PRONTO_PGPORT, "5432");
    assertEquals(eEnv.PRONTO_ADMIN_DB_URL, "postgres://postgres:postgres@127.0.0.1:5432/test-effects?sslmode=disable");
    assertEquals(eEnv.PRONTO_CRUD_DB_URI, "postgres://authenticator:dev-authenticator-password@127.0.0.1:5432/test-effects");
    assertEquals(eEnv.PRONTO_ELECTRIC_DB_URL, "postgresql://electric:dev-electric-password@127.0.0.1:5432/test-effects?sslmode=disable");
    assertEquals(eEnv.PRONTO_ELECTRIC_STORAGE_DIR, "/var/lib/pgsql/data/electric");
    assertStringIncludes(eEnv.PRONTO_AIRLOCK_ALLOW_NET, "database:5432");
    assertStringIncludes(embedded.hosts, "127.0.0.1 database\n");

    // 2. External TCP mode with URL-encoded special characters in credentials.
    const tcp = await runEntry({
      PGHOST: "127.0.0.1",
      PGPORT: "5433",
      PGDATABASE: "appdb",
      PGUSER: "admin+ops",
      PGPASSWORD: "p@ss/w+rd:1=2?a&b#c",
      AUTHENTICATOR_PASSWORD: "a/b+c=d@1",
      ELECTRIC_PASSWORD: "e:f/g?h#i",
      PGSSLMODE: "require",
    });
    assert(tcp.ok, tcp.stderr);
    const tEnv = parseEnv(tcp.stdout);
    assertEquals(tEnv.PRONTO_PGHOST, "127.0.0.1");
    assertEquals(tEnv.PRONTO_PGPORT, "5433");
    assertEquals(tEnv.POSTGRES_DB, "appdb");
    assertEquals(tEnv.POSTGRES_USER, "admin+ops");
    assertEquals(tEnv.PRONTO_ADMIN_DB_URL, "postgres://admin%2Bops:p%40ss%2Fw%2Brd%3A1%3D2%3Fa%26b%23c@127.0.0.1:5433/appdb?sslmode=require");
    assertEquals(tEnv.PRONTO_CRUD_DB_URI, "postgres://authenticator:a%2Fb%2Bc%3Dd%401@127.0.0.1:5433/appdb?sslmode=require");
    assertEquals(tEnv.PRONTO_ELECTRIC_DB_URL, "postgresql://electric:e%3Af%2Fg%3Fh%23i@127.0.0.1:5433/appdb?sslmode=require");
    assertEquals(tEnv.PRONTO_ELECTRIC_STORAGE_DIR, "/tmp/electric");
    assertEquals(tEnv.PRONTO_AIRLOCK_ALLOW_NET, "127.0.0.1:5433,airlock-mesh:3500,0.0.0.0:9997");
    assert(!tcp.hosts.includes("127.0.0.1 database"), tcp.hosts);
    assertStringIncludes(tcp.hosts, "127.0.0.1 crud\n");

    // 3. External Unix socket mode.
    const sock = await runEntry({
      PGHOST: "/cloudsql/my-project:us-central1:app-db",
      PGPASSWORD: "pw",
      AUTHENTICATOR_PASSWORD: "auth",
      ELECTRIC_PASSWORD: "elec",
    });
    assert(sock.ok, sock.stderr);
    const sEnv = parseEnv(sock.stdout);
    assertEquals(sEnv.PRONTO_ADMIN_DB_URL, "postgres://postgres:pw@/test-effects?host=%2Fcloudsql%2Fmy-project%3Aus-central1%3Aapp-db&port=5432&sslmode=disable");
    assertEquals(sEnv.PRONTO_CRUD_DB_URI, "postgres://authenticator:auth@/test-effects?host=%2Fcloudsql%2Fmy-project%3Aus-central1%3Aapp-db&port=5432&sslmode=disable");
    assertEquals(sEnv.PRONTO_ELECTRIC_DB_URL, "postgresql://electric:elec@/test-effects?host=%2Fcloudsql%2Fmy-project%3Aus-central1%3Aapp-db&port=5432&sslmode=disable");
    assertEquals(sEnv.PRONTO_AIRLOCK_ALLOW_NET, "airlock-mesh:3500,0.0.0.0:9997");

    // 4. Missing passwords fail loudly when PGHOST is set.
    for (const [missingKey, env] of [
      ["PGPASSWORD", { PGHOST: "127.0.0.1", AUTHENTICATOR_PASSWORD: "a", ELECTRIC_PASSWORD: "e" }],
      ["AUTHENTICATOR_PASSWORD", { PGHOST: "127.0.0.1", PGPASSWORD: "p", ELECTRIC_PASSWORD: "e" }],
      ["ELECTRIC_PASSWORD", { PGHOST: "127.0.0.1", PGPASSWORD: "p", AUTHENTICATOR_PASSWORD: "a" }],
    ] as [string, Record<string, string>][]) {
      const bad = await runEntry(env);
      assert(!bad.ok, `expected failure when ${missingKey} is missing`);
      assertStringIncludes(bad.stderr, missingKey);
    }

    // 5. Standalone initdb job invocation bypasses effect secret checks.
    const job = await new Deno.Command("sh", {
      args: [script, "/usr/local/bin/appliance-initdb.sh"],
      env: { PGHOST: "/cloudsql/p:r:i", PGPASSWORD: "p", AUTHENTICATOR_PASSWORD: "a", ELECTRIC_PASSWORD: "e", ACQUIRER_KEY: "" },
    }).output();
    // sh tries to exec /usr/local/bin/appliance-initdb.sh (not present on host), which proves
    // entrypoint bypassed ACQUIRER_KEY and /etc/hosts and reached `exec "$@"`.
    const jobErr = new TextDecoder().decode(job.stderr);
    assert(!jobErr.includes("ACQUIRER_KEY is required"), jobErr);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("epilogue rewrites base process-compose.yaml DB vars without dropping =-valued entries", async () => {
  const rd = await releaseDocker(paymentProgram().replace("targets: []", 'targets: ["docker"]'));
  const rewrite = rd.dockerfile.epilogue.find((l) => l.startsWith("RUN nu -c") && l.includes("PRONTO_ADMIN_DB_URL"))!;
  assert(rewrite, "missing process-compose.yaml DB rewrite");
  assert(!rewrite.includes("processes.auth.environment"), "must not shadow auth OIDC rewrite selector");
  const dir = await Deno.makeTempDir();
  try {
    const pc = `${dir}/process-compose.yaml`;
    await Deno.writeTextFile(
      pc,
      [
        "processes:",
        "  auth:",
        "    environment:",
        "    - OIDC_GOOGLE_AUTHORIZE_PARAMS=${OIDC_GOOGLE_AUTHORIZE_PARAMS:-provider=google}",
        "    - DATABASE_URL=postgres://old",
        "  crud:",
        "    environment:",
        "    - PGRST_DB_URI=postgres://old",
        "    - PGRST_SERVER_PORT=3000",
        "  migrate:",
        "    environment:",
        "    - DATABASE_URL=postgres://old",
        "  conduit:",
        "    environment:",
        "    - DATABASE_URL=postgres://old",
        "  compute:",
        "    environment:",
        "    - 'COMPUTATIONS=[{\"pattern\":\"^a==$\"}]'",
        "    - DATABASE_URL=postgresql://old",
        "  electric:",
        "    environment:",
        "    - ADMIN_DATABASE_URL=postgres://old",
        "    - DATABASE_URL=postgresql://old",
        "  timer-check:",
        "    environment:",
        "    - PGHOST=127.0.0.1",
        "    - PGPORT=5432",
        "    - PGDATABASE=old",
        "    - PGUSER=postgres",
        "    - PGPASSWORD=postgres",
        "  airlock-mesh:",
        "    depends_on:",
        "      providers:",
        "        condition: process_started",
        "      tsbifrost:",
        "        condition: process_started",
        "",
      ].join("\n"),
    );
    const cmd = rewrite.slice(4).replaceAll("/.bayt/process-compose.yaml", pc);
    const ran = await new Deno.Command("sh", { args: ["-c", cmd] }).output();
    assert(ran.success, new TextDecoder().decode(ran.stderr));
    const parsed = parse(await Deno.readTextFile(pc)) as {
      processes: Record<string, { environment?: string[]; depends_on?: Record<string, unknown> }>;
    };
    assertEquals(parsed.processes["airlock-mesh"].depends_on, undefined);
    assertEquals(parsed.processes.auth.environment, [
      "OIDC_GOOGLE_AUTHORIZE_PARAMS=${OIDC_GOOGLE_AUTHORIZE_PARAMS:-provider=google}",
      "DATABASE_URL=${PRONTO_ADMIN_DB_URL}",
    ]);
    assertEquals(parsed.processes.crud.environment, [
      "PGRST_SERVER_PORT=3000",
      "PGRST_DB_URI=${PRONTO_CRUD_DB_URI}",
    ]);
    assertEquals(parsed.processes.migrate.environment, ["DATABASE_URL=${PRONTO_ADMIN_DB_URL}"]);
    assertEquals(parsed.processes.conduit.environment, ["DATABASE_URL=${PRONTO_ADMIN_DB_URL}"]);
    assertEquals(parsed.processes.compute.environment, [
      'COMPUTATIONS=[{"pattern":"^a==$"}]',
      "DATABASE_URL=${PRONTO_ADMIN_DB_URL}",
    ]);
    assertEquals(parsed.processes.electric.environment, [
      "ADMIN_DATABASE_URL=${PRONTO_ADMIN_DB_URL}",
      "DATABASE_URL=${PRONTO_ELECTRIC_DB_URL}",
    ]);
    assertEquals(parsed.processes["timer-check"].environment, [
      "PGHOST=${PRONTO_PGHOST}",
      "PGPORT=${PRONTO_PGPORT}",
      "PGDATABASE=${POSTGRES_DB}",
      "PGUSER=${POSTGRES_USER}",
      "PGPASSWORD=${POSTGRES_PASSWORD}",
    ]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("appliance scripts handle Cloud SQL external initdb, readiness gate, and electric TCP guard", async () => {
  const rd = await releaseDocker(paymentProgram().replace("targets: []", 'targets: ["docker"]'));
  const overlay = overlayOf(rd).processes;
  assertStringIncludes(overlay.database.readiness_probe!.exec!.command, "/tmp/pronto-db-ready");
  assertStringIncludes(overlay.database.readiness_probe!.exec!.command, "PRONTO_PGHOST");
  assertStringIncludes(overlay.electric.command, "Electric requires TCP");

  const dockerEntry = rd.dockerfile.epilogue.find((l) => l.includes("/usr/local/bin/docker-entrypoint.sh"))!;
  assertStringIncludes(dockerEntry, "/usr/local/bin/appliance-external-initdb.sh");
  assertStringIncludes(dockerEntry, "touch /tmp/pronto-db-ready");
  assertStringIncludes(dockerEntry, "trap");

  const extInitdb = extractHeredoc(rd.dockerfile.epilogue, "/usr/local/bin/appliance-external-initdb.sh");
  assertStringIncludes(extInitdb, "ALTER ROLE %I BYPASSRLS");
  assert(!extInitdb.includes("ALTER ROLE authenticator BYPASSRLS"));
  assertStringIncludes(extInitdb, "GRANT %I TO %I WITH INHERIT FALSE, SET TRUE");
  assertStringIncludes(extInitdb, "pronto initdb");
  assertStringIncludes(extInitdb, "PRONTO_INITDB");
  assertStringIncludes(extInitdb, "005_create_tables.sql");
  assertStringIncludes(extInitdb, "899_role_passwords.sh");

  const jobInitdb = extractHeredoc(rd.dockerfile.epilogue, "/usr/local/bin/appliance-initdb.sh");
  assertStringIncludes(jobInitdb, "/usr/local/bin/appliance-external-initdb.sh");
  assert(!jobInitdb.includes("/airlock-upgrade.sql"));
  assertStringIncludes(jobInitdb, "/migrate.sh");
  assertStringIncludes(jobInitdb, "/timer-check.sql");
});

Deno.test("external initdb gives the owner replication only where the appliance runs the change feed", async () => {
  const docker = paymentProgram().replace("targets: []", 'targets: ["docker"]');
  const initdb = async (code: string) => extractHeredoc((await releaseDocker(code)).dockerfile.epilogue, "/usr/local/bin/appliance-external-initdb.sh");
  // Regression: an appliance with no feed asked a managed owner for a right
  // it cannot give itself and never uses, and so never became ready.
  const quiet = await initdb(docker);
  assert(!quiet.includes("REPLICATION") && !quiet.includes("rds_replication"), quiet);
  assertStringIncludes(quiet, "ALTER ROLE %I BYPASSRLS");

  const feeding = await initdb(docker +
    '\napp: state: entities: Total: {table: "total", durability: "live", fields: [{name: "id", type: "uuid", pk: true}, {name: "n", type: "int"}]}\n' +
    'app: state: computations: totals: {to: ["Total"], risingwave: "duckstream/totals.risingwave.json"}\n');
  // Regression: conduit opens its replication connection as PGUSER, and a
  // managed owner such as Cloud SQL's postgres is no superuser, so the change
  // feed looped on "insufficient privileges to start walsender".
  assertStringIncludes(feeding, "ALTER ROLE %I REPLICATION");
  // Regression: Amazon RDS and Aurora refuse that ALTER and give replication
  // by rds_replication, which an owner under rds_superuser already holds, so
  // an unconditional ALTER stopped every boot there.
  assertStringIncludes(feeding, "ELSIF NOT pg_has_role(current_user, 'rds_replication', 'MEMBER') THEN\n      RAISE EXCEPTION");
});

Deno.test("integrate host action installs playwright without sudo --with-deps", async () => {
  const res = await exportJson("_build.project.targets.integrate.cmd.builtin.do", paymentProgram());
  assertEquals(res.success, true, res.stderr);
  const text = JSON.stringify(res.value);
  assert(!text.includes("--with-deps"), "integrate host action must not pass --with-deps to playwright install");
  assertStringIncludes(text, "install chromium");
});

Deno.test("external initdb classifies declared rawMigrations as applied regardless of source directory", async () => {
  const code = paymentProgram().replace("targets: []", 'targets: ["docker"]') +
    '\napp: state: rawMigrations: [{name: "005_create_tables.sql", src: ".pronto/database/migrations/held/005_create_tables.sql"}]\n';
  const script = extractHeredoc((await releaseDocker(code)).dockerfile.epilogue, "/usr/local/bin/appliance-external-initdb.sh");
  assertStringIncludes(script, "case ' 005_create_tables.sql ' in");
});

function extractWarmScript(epilogue: unknown[]): string {
  const warmLine = epilogue.find((l): l is string =>
    typeof l === "string" && l.includes("/deno-store")
  );
  assert(
    warmLine,
    `missing /deno-store warm-up in epilogue: ${JSON.stringify(epilogue)}`,
  );
  assert(
    !warmLine.includes("2>/dev/null || true"),
    "cache warm-up must not mask copy or prune errors",
  );
  assert(
    !warmLine.includes("| cut"),
    "cache warm-up must not mask sha256sum failures behind a cut pipeline",
  );
  const match =
    /^RUN --mount=type=cache,target=\/deno-store,[^\n]+ <<'DENO_WARM'\n([\s\S]*)\nDENO_WARM$/
      .exec(warmLine);
  assert(match, `expected BuildKit heredoc RUN <<'DENO_WARM' in: ${warmLine}`);
  assert(
    match[1].startsWith("#!/bin/sh\n"),
    "BuildKit standalone RUN heredoc requires a #! shebang to mount /dev/pipes/DENO_WARM instead of passing body in argv",
  );
  return match[1];
}

Deno.test("browser and check targets execute exported warm-up shell atomically and freeze lockfiles", async () => {
  const prog = paymentProgram() +
    '\n_build: checks: {\n' +
    '  plain: {browser: true, srcs: ["tests/plain.ts"], cmds: ["deno run --no-lock tests/plain.ts"], note: "plain"}\n' +
    '  painted: {browser: true, srcs: ["tests/painted.ts", "tests/deno.json", "tests/deno.lock"], warm: [{config: "tests/deno.json", lock: "tests/deno.lock", entrypoints: ["tests/painted.ts"]}], cmds: ["deno run tests/painted.ts"], note: "painted"}\n' +
    '}\n';
  const browserRes = await exportJson(
    "_build.project.targets.browser.dockerfile.epilogue",
    prog,
  );
  assertEquals(browserRes.success, true, browserRes.stderr);
  const browserScript = extractWarmScript(browserRes.value as unknown[]);

  const plainRes = await exportJson(
    '_build.project.targets."check-plain".dockerfile',
    prog,
  );
  assertEquals(plainRes.success, true, plainRes.stderr);
  assertEquals(
    (plainRes.value as { epilogue?: unknown }).epilogue,
    [],
    "checks without warm must not emit a /deno-store epilogue",
  );

  const checkRes = await exportJson(
    '_build.project.targets."check-painted".dockerfile.epilogue',
    prog,
  );
  assertEquals(checkRes.success, true, checkRes.stderr);
  const checkScript = extractWarmScript(checkRes.value as unknown[]);

  const omni = fileURLToPath(new URL("../omnishell", import.meta.url)).replace(
    /[\\/]+$/,
    "",
  );
  const expectedEntries = [
    `${omni}/test/harness.ts`,
    `${omni}/test/screen-harness.ts`,
    `${omni}/test/localhost-door.ts`,
    `${omni}/test/engine-confidence/readiness.ts`,
    `${omni}/test/engine-confidence/journeys.ts`,
    `${omni}/test/engine-confidence/serve.ts`,
  ];
  const confidenceEntries: string[] = [];
  for await (const entry of Deno.readDir(`${omni}/test/engine-confidence`)) {
    if (
      entry.isFile &&
      entry.name.startsWith("host-") &&
      entry.name.endsWith(".ts")
    ) {
      confidenceEntries.push(`${omni}/test/engine-confidence/${entry.name}`);
    }
  }
  confidenceEntries.sort();
  expectedEntries.push(...confidenceEntries);

  const tmp = await Deno.makeTempDir();
  try {
    const binDir = `${tmp}/bin`;
    const storeDir = `${tmp}/store`;
    const denoDir1 = `${tmp}/deno1`;
    const denoDir2 = `${tmp}/deno2`;
    const argsLog = `${tmp}/args.txt`;
    await Deno.mkdir(binDir, { recursive: true });
    // Shim sha256sum via allowed `nu` if absent on bare macOS PATH so `sh` exercises the exact script without --allow-env or --allow-run=deno.
    await Deno.writeTextFile(
      `${binDir}/sha256sum`,
      `#!/bin/sh\nset -eu\nif [ "$#" -eq 0 ]; then\n  h="$(nu -c 'open --raw /dev/stdin | hash sha256')"\n  printf '%s  -\\n' "$h"\nelse\n  for f in "$@"; do\n    [ -f "$f" ] || exit 1\n    h="$(nu -c 'open --raw /dev/stdin | hash sha256' < "$f")"\n    printf '%s  %s\\n' "$h" "$f"\n  done\nfi\n`,
      { mode: 0o755 },
    );
    await Deno.writeTextFile(
      `${binDir}/mise`,
      `#!/bin/sh\nset -eu\nif [ "$1" = "where" ]; then printf '%s\\n' "${omni}"; exit 0; fi\nif [ "$1" = "x" ] && [ "$2" = "--" ]; then\n  shift 2\n  : > "$ARGS_LOG"\n  for a in "$@"; do printf '%s\\n' "$a" >> "$ARGS_LOG"; done\n  if [ "\${FAIL_INSTALL:-0}" = "1" ]; then exit 7; fi\n  mkdir -p "$DENO_DIR/npm"\n  printf '%s' "\${MARKER:-v1}" > "$DENO_DIR/npm/marker.txt"\n  exit 0\nfi\nexit 2\n`,
      { mode: 0o755 },
    );
    let runSeq = 0;
    const runWarm = async (
      script: string,
      env: Record<string, string>,
      cwd?: string,
    ) => {
      const scriptFile = `${tmp}/warm-${++runSeq}.sh`;
      await Deno.writeTextFile(scriptFile, `${script}\n`, { mode: 0o755 });
      try {
        return await new Deno.Command("sh", {
          args: ["-c", 'PATH="$1:$PATH"; shift; exec "$1"', "sh", binDir, scriptFile],
          ...(cwd ? { cwd } : {}),
          env: { DENO_STORE: storeDir, ARGS_LOG: argsLog, ...env },
          stdout: "piped",
          stderr: "piped",
        }).output();
      } finally {
        await Deno.remove(scriptFile).catch((e) => {
          if (!(e instanceof Deno.errors.NotFound)) throw e;
        });
      }
    };
    const readArgs = async () =>
      (await Deno.readTextFile(argsLog)).replace(/\n$/, "").split("\n");

    // First run populates store generation atomically and invokes exact frozen entrypoints.
    const run1 = await runWarm(browserScript, {
      DENO_DIR: denoDir1,
      MARKER: "gen-one",
    });
    assert(run1.success, new TextDecoder().decode(run1.stderr));
    assertEquals(await readArgs(), [
      "deno",
      "install",
      "--allow-import",
      "--config",
      `${omni}/test/deno.json`,
      "--lock",
      `${omni}/test/deno.lock`,
      "--frozen",
      "--entrypoint",
      ...expectedEntries,
    ]);

    const keys: string[] = [];
    for await (const e of Deno.readDir(`${storeDir}/keys`)) keys.push(e.name);
    assertEquals(keys.length, 1);
    const key = keys[0];
    const gen1 = (await Deno.readTextFile(`${storeDir}/keys/${key}`)).trim();

    // Failed install preserves the prior committed generation untouched.
    const failedRun = await runWarm(browserScript, {
      DENO_DIR: denoDir2,
      FAIL_INSTALL: "1",
    });
    assertEquals(failedRun.success, false);
    assertEquals(
      (await Deno.readTextFile(`${storeDir}/keys/${key}`)).trim(),
      gen1,
    );
    assertEquals(
      await Deno.readTextFile(`${storeDir}/entries/${gen1}/npm/marker.txt`),
      "gen-one",
    );

    // Corrupt pointers (wrong key prefix, dot traversal, missing generation directory,
    // directory pointer, live symlink, dangling symlink) fail loudly before deno install runs.
    const assertCorruptFailsBeforeInstall = async (
      label: string,
      setup: () => Promise<void>,
    ) => {
      await Deno.remove(`${storeDir}/keys/${key}`, { recursive: true }).catch(
        (e) => {
          if (!(e instanceof Deno.errors.NotFound)) throw e;
        },
      );
      await Deno.remove(argsLog).catch((e) => {
        if (!(e instanceof Deno.errors.NotFound)) throw e;
      });
      await setup();
      const corruptRun = await runWarm(browserScript, {
        DENO_DIR: `${tmp}/deno-corrupt`,
      });
      assertEquals(
        corruptRun.success,
        false,
        `expected failure for corrupt pointer (${label})`,
      );
      const ranInstall = await Deno.stat(argsLog).then(
        () => true,
        (e) => {
          if (e instanceof Deno.errors.NotFound) return false;
          throw e;
        },
      );
      assertEquals(
        ranInstall,
        false,
        `corrupt pointer (${label}) must fail before deno install executes`,
      );
    };
    for (
      const badPointer of [
        `${"0".repeat(64)}.abcdef\n`,
        `${key}...\n`,
        `${key}.missing_gen\n`,
      ]
    ) {
      await assertCorruptFailsBeforeInstall(
        JSON.stringify(badPointer),
        () => Deno.writeTextFile(`${storeDir}/keys/${key}`, badPointer),
      );
    }
    await assertCorruptFailsBeforeInstall(
      "directory",
      () => Deno.mkdir(`${storeDir}/keys/${key}`),
    );
    const validPointerTarget = `${tmp}/valid-pointer.txt`;
    await Deno.writeTextFile(validPointerTarget, `${gen1}\n`);
    await assertCorruptFailsBeforeInstall(
      "live-symlink",
      () => Deno.symlink(validPointerTarget, `${storeDir}/keys/${key}`),
    );
    await assertCorruptFailsBeforeInstall(
      "dangling-symlink",
      () => Deno.symlink(`${storeDir}/entries/nonexistent`, `${storeDir}/keys/${key}`),
    );
    await Deno.remove(`${storeDir}/keys/${key}`, { recursive: true }).catch(
      (e) => {
        if (!(e instanceof Deno.errors.NotFound)) throw e;
      },
    );
    await Deno.writeTextFile(`${storeDir}/keys/${key}`, `${gen1}\n`);

    // Second successful run restores prior seed into fresh DENO_DIR and rotates generation.
    const denoDir3 = `${tmp}/deno3`;
    await Deno.writeTextFile(
      `${binDir}/mise`,
      `#!/bin/sh\nset -eu\nif [ "$1" = "where" ]; then printf '%s\\n' "${omni}"; exit 0; fi\nif [ "$1" = "x" ] && [ "$2" = "--" ]; then test -f "$DENO_DIR/npm/marker.txt"; exit 0; fi\nexit 2\n`,
      { mode: 0o755 },
    );
    const run2 = await runWarm(browserScript, { DENO_DIR: denoDir3 });
    assert(run2.success, new TextDecoder().decode(run2.stderr));
    const gen2 = (await Deno.readTextFile(`${storeDir}/keys/${key}`)).trim();
    assert(gen2 !== gen1, "expected fresh immutable generation directory");
    const remainingEntries: string[] = [];
    for await (const e of Deno.readDir(`${storeDir}/entries`)) {
      remainingEntries.push(e.name);
    }
    assertEquals(remainingEntries, [gen2]);

    // Check target warm-up fails loudly when declared lockfile or entrypoint is absent,
    // and passes declared frozen entrypoints when present.
    const appDir = `${tmp}/app`;
    await Deno.mkdir(`${appDir}/tests`, { recursive: true });
    const noLock = await runWarm(
      checkScript,
      { DENO_DIR: `${tmp}/check-empty`, DENO_STORE: `${tmp}/check-store` },
      appDir,
    );
    assertEquals(noLock.success, false);

    await Deno.writeTextFile(
      `${appDir}/tests/deno.json`,
      '{"nodeModulesDir":"none"}\n',
    );
    await Deno.writeTextFile(`${appDir}/tests/deno.lock`, '{"version":"5"}\n');
    await Deno.writeTextFile(`${appDir}/tests/painted.ts`, "export {};\n");
    await Deno.writeTextFile(
      `${binDir}/mise`,
      `#!/bin/sh\nset -eu\nif [ "$1" = "where" ]; then printf '%s\\n' "${omni}"; exit 0; fi\nif [ "$1" = "x" ] && [ "$2" = "--" ]; then\n  shift 2\n  : > "$ARGS_LOG"\n  for a in "$@"; do printf '%s\\n' "$a" >> "$ARGS_LOG"; done\n  exit 0\nfi\nexit 2\n`,
      { mode: 0o755 },
    );
    const withLock = await runWarm(
      checkScript,
      { DENO_DIR: `${tmp}/check-deno`, DENO_STORE: `${tmp}/check-store` },
      appDir,
    );
    assert(withLock.success, new TextDecoder().decode(withLock.stderr));
    assertEquals(await readArgs(), [
      "deno",
      "install",
      "--allow-import",
      "--config",
      "./tests/deno.json",
      "--lock",
      "./tests/deno.lock",
      "--frozen",
      "--entrypoint",
      "./tests/painted.ts",
    ]);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});
