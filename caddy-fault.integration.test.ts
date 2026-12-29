// What the door makes of Electric's answers, read from the artifacts that ship:
// pronto's Caddyfile, which every app's docker/Caddyfile is emitted from, and
// mecha's own proxy.
//
// A 5xx has a fixed body, since Postgres's text can quote a row the token does
// not reach. Regression: the replacement dropped every header Electric sent
// with it, so a 503 lost its Retry-After and the client retried on its own
// backoff while Electric was still starting, the window in which a screen
// fires dozens of subset requests.
//
// Every answer is private and unstored. Regression: Electric calls its own
// public for a week, so a browser answered a shape from its cache after its
// reader signed out, and the gate was not asked.

import { created } from "./docker-copy.ts";

const PRONTO = new URL("./assets/Caddyfile", import.meta.url);
const MECHA = new URL("../../libraries/mecha/services/proxy/Caddyfile", import.meta.url);

function fail(message: string): never {
  throw new Error(message);
}

// The image the cluster's door runs.
const CADDY = (await Deno.readTextFile(new URL("../../libraries/mecha/cluster.cue", import.meta.url)))
  .match(/"(caddy:[^"@]+@sha256:[0-9a-f]{64})"/)?.[1] ?? fail("cluster.cue pins no caddy image");

async function run(command: string, args: string[], cwd?: URL): Promise<string> {
  const result = await new Deno.Command(command, { args, cwd, stdout: "piped", stderr: "piped" }).output();
  if (!result.success) fail(`${command} ${args.join(" ")}: ${new TextDecoder().decode(result.stderr)}`);
  return new TextDecoder().decode(result.stdout);
}
const docker = (args: string[]) => run("docker", args);

// Electric: a snapshot, its revalidation, and a subset Postgres failed on
// another subject's row.
const ELECTRIC = `:3000 {
  header Cache-Control "public, max-age=604800, s-maxage=3600, stale-while-revalidate=2629746"
  header electric-handle 41-1700000000
  header Content-Type application/json
  @failed query offset=failed
  handle @failed {
    header Retry-After 7
    respond \`{"message":"invalid input syntax for type integer: \\"secret_1\\""}\` 503
  }
  @known header If-None-Match *
  handle @known {
    respond 304
  }
  handle {
    respond "[]" 200
  }
}
`;
// The gate, which admits any token, and the batch of live polls beside it.
const AUTH = `:9999 {
  header Cache-Control "public, max-age=5"
  @refused {
    path /auth/shape/verify
    not header Authorization *
  }
  handle @refused {
    respond 401
  }
  handle {
    respond "{}" 200
  }
}
`;

for (const file of [PRONTO, MECHA]) {
  Deno.test({ name: `${file.pathname.split("/").slice(-3).join("/")} lets no cache keep Electric's answers, and drops a 5xx's text and not its headers`, sanitizeOps: false, sanitizeResources: false, fn: async () => {
    // Pronto's imports the bounds emit puts before it.
    const bounds = file === PRONTO ? await run("cue", ["export", ".", "-e", "caddySnippets", "--out", "text"], new URL("./resilience/", import.meta.url)) : "";
    const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
    const network = `caddy-fault-${suffix}`;
    const scratch = await Deno.makeTempDir({ prefix: "caddy-fault-" });
    const started: string[] = [];
    await Deno.writeTextFile(`${scratch}/electric`, ELECTRIC);
    await Deno.writeTextFile(`${scratch}/auth`, AUTH);
    await Deno.writeTextFile(`${scratch}/door`, bounds + await Deno.readTextFile(file));
    await docker(["network", "create", network]);
    try {
      for (const [conf, extra] of [
        ["electric", ["--network-alias", "electric"]],
        ["auth", ["--network-alias", "auth"]],
        ["door", ["-e", "ELECTRIC_SECRET=test", "-e", "ORIGIN=https://test.example", "-p", "127.0.0.1::8080"]],
      ] as const) {
        const name = `${conf}-${suffix}`;
        await docker(["start", await created(["--rm", "--name", name, "--network", network, ...extra, CADDY], [[`${scratch}/${conf}`, "/etc/caddy/Caddyfile"]])]);
        started.push(name);
      }
      const port = (await docker(["port", `door-${suffix}`, "8080"])).trim().split("\n")[0].split(":").pop();
      const ask = (path: string, headers: Record<string, string> = { authorization: "Bearer t" }, method = "GET") =>
        fetch(`http://127.0.0.1:${port}/electric/v1/${path}`, { headers, method });
      let response: Response | undefined;
      for (let i = 0; i < 40 && response === undefined; i++) {
        response = await ask("shape?offset=failed").catch(() => undefined);
        if (response === undefined) await new Promise((r) => setTimeout(r, 250));
      }
      if (response === undefined) fail("the door never answered");
      const body = await response.text();
      const got = {
        status: response.status,
        body,
        retryAfter: response.headers.get("retry-after"),
        handle: response.headers.get("electric-handle"),
        type: response.headers.get("content-type"),
        cache: response.headers.get("cache-control"),
      };
      const want = { status: 503, body: '{"message":"electric failed"}', retryAfter: "7", handle: "41-1700000000", type: "application/json", cache: "private, no-store" };
      if (JSON.stringify(got) !== JSON.stringify(want)) fail(`got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
      for (const [what, status, answer] of [
        ["a snapshot", 200, await ask("shape?offset=-1")],
        ["a revalidation", 304, await ask("shape?offset=-1", { authorization: "Bearer t", "if-none-match": '"41"' })],
        ["a refusal", 401, await ask("shape?offset=-1", {})],
        ["a batch of polls", 200, await ask("live", {}, "POST")],
      ] as const) {
        await answer.body?.cancel();
        const cache = answer.headers.get("cache-control");
        if (answer.status !== status || cache !== "private, no-store") fail(`${what} came as ${answer.status} with Cache-Control ${cache}`);
      }
    } finally {
      for (const name of started) await docker(["rm", "-f", name]);
      await docker(["network", "rm", network]);
      await Deno.remove(scratch, { recursive: true });
    }
  } });
}
