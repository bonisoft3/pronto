import { developmentDoor, issueLocalCertificate } from "./development-door.ts";
import { basename, delimiter, dirname, resolve } from "node:path";
import { exists, ifMissing } from "./missing.ts";
import { type LiveStatic, prepareLiveTree } from "./live-tree.ts";
import { type Finding, followEdits, lint, report } from "./watch-lint.ts";

type Service = Record<string, unknown> & {
  environment?: Record<string, string>;
  volumes?: { target: string; [key: string]: unknown }[];
};
type Compose = { services: Record<string, Service>; [key: string]: unknown };

export type PresentationConfig = {
  dockerfile: string;
  caddyfile: string;
  caddy: { watch: { path: string; action: string; target?: string }[] };
  render: { watch: { path: string; action: string; target?: string }[] };
};

export function sourceSyncRules(sources: LiveStatic[]) {
  const groups = new Map<
    string,
    { path: string; target: string; files: Set<string> }
  >();
  const files: {
    action: string;
    path: string;
    target: string;
    initial_sync: boolean;
  }[] = [];
  for (const { source, target } of sources) {
    const name = basename(source);
    if (name !== basename(target) || !/^[A-Za-z0-9_.-]+$/.test(name)) {
      files.push({
        action: "sync",
        path: source,
        target: `/pronto/.pronto/live${target}`,
        initial_sync: true,
      });
      continue;
    }
    const path = dirname(source);
    const destination = `/pronto/.pronto/live${dirname(target)}`;
    const key = JSON.stringify([path, destination]);
    let group = groups.get(key);
    if (!group) {
      group = { path, target: destination, files: new Set() };
      groups.set(key, group);
    }
    group.files.add(name);
  }
  const directories = [...groups.values()].map(({ path, target, files }) => {
    const include = [...files].sort();
    return {
      action: "sync",
      path,
      target,
      initial_sync: true,
      include,
      // Compose's initial directory sync applies ignore but not include.
      ignore: ["**", ...include.map((name) => `!${name}`)],
    };
  });
  return [...directories, ...files];
}

/** The image `emit.cue` pins for Deno services. */
export const SOURCE_IMAGE = "denoland/deno:debian-2.9.7@sha256:fa335acdf6b72106eda2cb6a8cb5f4187e7630e357467489db4b2e7352d5e432";
const LIVE = "/pronto/.pronto/live";

export function developmentCompose(
  config: Compose,
  app: string,
  root: string,
  presentation: PresentationConfig,
  certificates: boolean,
  sources: LiveStatic[] = [],
  shape = "",
): Compose {
  const out = structuredClone(config);
  const door = out.services[`${app}-caddy`];
  if (door === undefined) {
    throw new Error(`compose has no ${app}-caddy service`);
  }
  const develop = (part: "caddy" | "render") => ({
    watch: presentation[part].watch.map((rule) => ({
      ...rule,
      path: resolve(root, ".bayt", rule.path),
    })),
  });
  door.build = {
    context: root,
    dockerfile_inline: presentation.dockerfile,
    target: "caddy",
  };
  door.image = `${door.image}-presentation`;
  door.entrypoint = [
    "caddy",
    "run",
    "--config",
    `/pronto/${presentation.caddyfile}`,
    "--adapter",
    "caddyfile",
  ];
  door.command = [];
  const caddy = develop("caddy");
  caddy.watch.push(...sourceSyncRules(sources));
  door.develop = caddy;
  door.environment = {
    ...door.environment,
    PRONTO_SRV_ROOT: "/pronto/.pronto/live/srv",
    PRONTO_OMNISHELL_ROOT: "/pronto/.pronto/live/omnishell",
    CADDY_TLS: certificates
      ? "/pronto/.certs/localhost.pem /pronto/.certs/localhost-key.pem"
      : "internal",
    PRONTO_RELEASE_SCRIPTS: "",
    PRONTO_FILE_MODE: "development",
    CADDY_TLS_HOST_PORT:
      new URL(door.environment?.ORIGIN ?? "https://localhost:8443").port ||
      "443",
  };
  door.healthcheck = {
    test: ["CMD", "wget", "-q", "--spider", "http://127.0.0.1:8080/health"],
    interval: "1s",
    timeout: "5s",
    retries: 30,
  };
  // The door's tree is a volume, so the shape's server watches the files the
  // door answers with, and hears of one no sooner than the door has it. It has
  // no name, so a teardown that never read this file removes it too.
  door.volumes = [...door.volumes ?? [], { type: "volume", target: LIVE }];
  const stack = out.services[`${app}-launch`];
  if (stack === undefined) throw new Error(`compose has no ${app}-launch service`);
  stack.depends_on = { ...stack.depends_on as Record<string, unknown>, [`${app}-source`]: { condition: "service_started" } };
  // Compose interpolates a config's content.
  out.configs = { ...out.configs as Record<string, unknown>, source: { content: shape.replaceAll("$", "$$$$") } };
  out.services[`${app}-source`] = {
    // Built, as the door is: `up` pulls an image through the login keychain,
    // which a session without a person cannot open.
    build: { context: root, dockerfile_inline: `FROM ${SOURCE_IMAGE}\n` },
    command: ["run", "--no-config", `--allow-read=${LIVE}`, "--allow-net=0.0.0.0:8080", "/source-shape.ts", LIVE],
    configs: [{ source: "source", target: "/source-shape.ts" }],
    volumes_from: [`${app}-caddy:ro`],
    networks: { default: { aliases: ["source"] } },
  };
  const render = out.services[`${app}-render`];
  if (render !== undefined) {
    render.environment = {
      ...render.environment,
      ENTRY: "/render/.pronto/development/index.html",
      PRONTO_PRESENTATION_WATCH: "1",
    };
    render.develop = develop("render");
  }
  return out;
}

/** A flag inside a spread list is a plain argument to Nushell, so `--down` is named. */
export const LAUNCH =
  "let args = ($env.PRONTO_LAUNCH_ARGS | from json); launch --down=('--down' in $args) ...($args | where $it != '--down')";

async function launch(args: string[]): Promise<void> {
  const where = await new Deno.Command("mise", {
    args: ["where", "github:bonisoft3/sayt"],
    stdout: "piped",
    stderr: "inherit",
  }).output();
  if (!where.success) throw new Error("cannot resolve sayt");
  const sayt = new TextDecoder().decode(where.stdout).trim();
  // The stubs' lock sits beside sayt's .mise.toml; mise reads it only from a
  // trusted config.
  const trusted = [sayt, Deno.env.get("MISE_TRUSTED_CONFIG_PATHS")].filter(Boolean).join(delimiter);
  const launchEnv: Record<string, string> = {};
  const compose = (more: string[], piped = false, signal?: AbortSignal) =>
    new Deno.Command("mise", {
      args: ["tool-stub", `${sayt}/compose.toml`, ...more],
      signal,
      env: {
        ...launchEnv,
        MISE_TRUSTED_CONFIG_PATHS: trusted,
        COMPOSE_BAKE: "true",
        BUILDX_NO_DEFAULT_ATTESTATIONS: "1",
      },
      stdin: "inherit",
      stdout: piped ? "piped" : "inherit",
      stderr: piped ? "piped" : "inherit",
    });
  let origin: string | undefined;
  const manifestPath = ".bayt/bayt.caddy.json";
  if (await exists(manifestPath) && !args.includes("--down")) {
    const manifest = JSON.parse(await Deno.readTextFile(manifestPath));
    const name = `${manifest.project}-caddy`;
    const result = await compose(["config", "--format", "json"], true).output();
    if (!result.success) throw new Error(new TextDecoder().decode(result.stderr));
    const { services } = JSON.parse(new TextDecoder().decode(result.stdout));
    const door = services[name];
    const auth = services[`${manifest.project}-auth`]?.environment ?? {};
    const shell = JSON.parse(await Deno.readTextFile(".pronto/shell/index.json"));
    const mapping = door.ports?.find((p: { protocol: string; target: number }) =>
      p.protocol === "tcp" && p.target === manifest.expose.door.port
    );
    if (!mapping) throw new Error(`no published port for ${name}`);
    const resolvedOrigin = door.environment?.ORIGIN;
    const customOrigin = Deno.env.get("ORIGIN") ||
      (resolvedOrigin !== `https://localhost:${mapping.published}` ? resolvedOrigin : undefined);
    const local = developmentDoor(shell, mapping.published, customOrigin, auth);
    const { https, env, subdomains } = local;
    origin = local.origin;
    Object.assign(launchEnv, env);
    if (!https) {
      const path = resolve(".task/launch-http.yaml");
      await Deno.mkdir(dirname(path), { recursive: true });
      const binding = `127.0.0.1:${mapping.published}:${manifest.expose.http.port}`;
      await Deno.writeTextFile(path, `services:
  ${name}:
    ports: !override ["${binding}"]
`);
      const settings = await compose(["config", "--environment"], true).output();
      if (!settings.success) throw new Error(new TextDecoder().decode(settings.stderr));
      const values = new TextDecoder().decode(settings.stdout);
      const separator = /^COMPOSE_PATH_SEPARATOR=(.+)$/m.exec(values)?.[1] || delimiter;
      const selected = /^COMPOSE_FILE=(.+)$/m.exec(values)?.[1];
      const files = [selected || resolve("compose.yaml")];
      if (!selected) {
        for (const name of ["compose.override.yml", "compose.override.yaml", "docker-compose.override.yml", "docker-compose.override.yaml"]) {
          if (await exists(name)) {
            files.push(resolve(name));
            break;
          }
        }
      }
      launchEnv.COMPOSE_FILE = [...files, path].join(separator);
      console.error(`pronto launch: ${origin}/`);
    } else {
      await issueLocalCertificate(subdomains);
    }
  }
  if (!args.includes("--watch")) {
    const run = await new Deno.Command("mise", {
      args: [
        "tool-stub",
        `${sayt}/nu.toml`,
        "-I",
        sayt,
        "-c",
        `use launch.nu; ${LAUNCH}`,
      ],
      env: { ...launchEnv, MISE_TRUSTED_CONFIG_PATHS: trusted, PRONTO_LAUNCH_ARGS: JSON.stringify(args) },
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    }).output();
    if (run.success && origin !== undefined && !Deno.env.has("CI")) {
      console.error(`
pronto launch: ready at ${origin}/
  This is a snapshot: later edits will not show.
  For HMR over Docker Compose Watch (saved HTML and CSS reach the open page without a rebuild), run:
    ./saytw launch --watch
  It stays in the foreground; agents: run it as a background task.`);
    }
    Deno.exit(run.code);
  }
  const resolved = await compose(["config", "--format", "json"], true).output();
  if (!resolved.success) {
    throw new Error(
      `cannot resolve development compose: ${
        new TextDecoder().decode(resolved.stderr)
      }`,
    );
  }
  const manifest = JSON.parse(await Deno.readTextFile(".bayt/bayt.caddy.json"));
  const certificates = await exists(".certs/localhost.pem") &&
    await exists(".certs/localhost-key.pem");
  await Deno.mkdir(".certs", { recursive: true });
  const sources: LiveStatic[] = JSON.parse(
    await Deno.readTextFile(".pronto/live/sources.json"),
  );
  // What lint finds is a served file like the ones it is about, so the open
  // page hears of it as it hears of them.
  const authored = sources.map(({ source }) => source).filter((source) => source.startsWith(`${Deno.cwd()}/`));
  const findingsFile = resolve(".pronto/live/findings/findings.json");
  await Deno.mkdir(dirname(findingsFile), { recursive: true });
  let found = "[]";
  await Deno.writeTextFile(findingsFile, found);
  const tell = async (findings: Finding[]) => {
    const now = JSON.stringify(findings);
    if (now === found) return;
    found = now;
    console.error(report(findings));
    await Deno.writeTextFile(findingsFile, now);
  };
  sources.push({ source: findingsFile, target: "/srv/shell/findings.json" });
  await prepareLiveTree(resolve(".pronto/live"), sources);
  const config = developmentCompose(
    JSON.parse(new TextDecoder().decode(resolved.stdout)),
    manifest.project,
    Deno.cwd(),
    JSON.parse(await Deno.readTextFile(".bayt/presentation.json")),
    certificates,
    sources,
    await Deno.readTextFile(new URL("source-shape.ts", import.meta.url)),
  );
  const path = resolve(".pronto/live/compose.json");
  await Deno.writeTextFile(path, JSON.stringify(config));
  const down = await compose([
    "-f",
    path,
    "down",
    "-v",
    "--timeout",
    "0",
    "--remove-orphans",
  ]).output();
  if (!down.success) throw new Error("development compose down failed");
  const tokenFile = resolve(".pronto/live/readiness/token");
  await Deno.mkdir(dirname(tokenFile), { recursive: true });
  await ifMissing(Deno.remove(tokenFile), undefined);
  await Deno.writeTextFile(tokenFile, crypto.randomUUID());
  const server = compose([
    "-f",
    path,
    "up",
    `${manifest.project}-launch`,
    "--build",
    "--force-recreate",
    "--remove-orphans",
    "--attach-dependencies",
    "--watch",
    ...args.filter((a) => a !== "--watch"),
  ]).spawn();
  const children = [server].map((child) => {
    let done = false;
    const status = child.status.then((s) => {
      done = true;
      return s;
    });
    return {
      status,
      stop: () => {
        if (!done) child.kill("SIGTERM");
      },
    };
  });
  const probeStop = new AbortController();
  let stopping = false;
  const stop = () => {
    stopping = true;
    probeStop.abort();
    for (const child of children) child.stop();
  };
  Deno.addSignalListener("SIGINT", stop);
  if (Deno.build.os !== "windows") Deno.addSignalListener("SIGTERM", stop);
  const synchronized = (async () => {
    const deadline = performance.now() + 300_000;
    let initial = true;
    while (!stopping) {
      const token = await ifMissing(Deno.readTextFile(tokenFile), null);
      if (token !== null) {
        const timeout = AbortSignal.timeout(5000);
        const result = await compose(
          [
            "-f",
            path,
            "exec",
            "-T",
            `${manifest.project}-caddy`,
            "cat",
            "/pronto/.pronto/live/readiness/token",
          ],
          true,
          AbortSignal.any([probeStop.signal, timeout]),
        ).output().catch((error) => {
          if (timeout.aborted && !probeStop.signal.aborted) return null;
          throw error;
        });
        if (
          result?.success && new TextDecoder().decode(result.stdout) === token
        ) {
          // Initial synchronization does not exercise the live event path.
          if (initial) {
            initial = false;
            await Deno.writeTextFile(tokenFile, crypto.randomUUID());
            continue;
          }
          console.error(`
pronto launch: Compose HMR ready at ${origin}/
  Saved HTML and CSS reach the open page without a rebuild or a reload.
  Running in the foreground; Ctrl-C stops the stack.`);
          return null;
        }
      }
      if (performance.now() >= deadline) {
        throw new Error(
          "presentation synchronization did not become ready within five minutes",
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return null;
  })().catch((error) => {
    if (probeStop.signal.aborted) return null;
    throw error;
  });
  // Once saves are known to arrive: lint holds back neither the stack nor a
  // save. Only its failure ends the launch; a finished watch has been stopped.
  const checkFailed = new Promise<never>((_, reject) =>
    synchronized.then(() => followEdits(authored, lint, tell, probeStop.signal)).catch(reject)
  );
  const ended = Promise.race([...children.map((c) => c.status), checkFailed]);
  let failure: unknown;
  try {
    const first = await Promise.race([ended, synchronized]) ?? await ended;
    const interrupted = stopping;
    stop();
    await Promise.all(children.map((c) => c.status));
    if (!first.success && !interrupted) {
      throw new Error(`development launch exited ${first.code}`);
    }
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    Deno.removeSignalListener("SIGINT", stop);
    if (Deno.build.os !== "windows") Deno.removeSignalListener("SIGTERM", stop);
    stop();
    await Promise.all(children.map((c) => c.status));
    try {
      await synchronized;
    } finally {
      try {
        const stopped = await compose(["-f", path, "stop", "--timeout", "5"]).output();
        if (!stopped.success) throw new Error("development compose stop failed");
      } catch (error) {
        if (failure !== undefined) {
          throw new AggregateError([failure, error], "development launch and cleanup failed");
        }
        throw error;
      }
    }
  }
}

if (import.meta.main) {
  const args = Deno.args.length > 0
    ? Deno.args
    : Deno.env.get("SAYT_TASK_VERB") === "launch"
    ? JSON.parse(Deno.env.get("SAYT_TASK_ARGS") ?? "[]")
    : [];
  await launch(args);
}
