// The door compresses an answer that streams, and holds none of it back.
//
// Regression: Caddy judges an answer with no declared length by its first
// piece alone, 512 bytes by default. Electric's first piece is 116, so a table
// asked for whole crossed uncompressed however large it was (4.5 MB for 354 KB).
//
// Read from what ships: pronto's Caddyfile, which every app's docker/Caddyfile
// is emitted from, behind resilience's snippets as emit puts them.

import { get as httpGet, type IncomingMessage, request as httpRequest } from "node:http";
import { createGunzip } from "node:zlib";
import { created } from "./docker-copy.ts";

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

const FIRST = `[${JSON.stringify({ first: "x".repeat(80) })},`;
const REST = `${JSON.stringify({ rest: "y".repeat(4000) })}]`;

Deno.test({ name: "the door compresses a streamed answer whose first piece is small, and passes that piece on at once", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  // Electric and the auth service at once: the rest waits until the reader has the first piece.
  let release = () => {};
  const upstream = Deno.serve({ hostname: "0.0.0.0", port: 0, onListen() {} }, (request) => {
    if (new URL(request.url).pathname === "/auth/shape/verify") return new Response("{}");
    const held = new Promise<void>((resolve) => release = resolve);
    const encode = new TextEncoder();
    return new Response(new ReadableStream({
      async start(stream) {
        stream.enqueue(encode.encode(FIRST));
        await held;
        stream.enqueue(encode.encode(REST));
        stream.close();
      },
    }), { headers: { "Content-Type": "application/json" } });
  });
  const scratch = await Deno.makeTempDir({ prefix: "caddy-stream-" });
  const name = `caddy-stream-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const at = `host.docker.internal:${upstream.addr.port}`;
  await Deno.writeTextFile(`${scratch}/Caddyfile`, await run("cue", ["export", ".", "-e", "caddySnippets", "--out", "text"], new URL("./resilience/", import.meta.url))
    + await Deno.readTextFile(new URL("./assets/Caddyfile", import.meta.url)));
  try {
    await docker(["start", await created(["--name", name, "--add-host=host.docker.internal:host-gateway",
      "-e", `PRONTO_UPSTREAM_ELECTRIC=${at}`, "-e", `PRONTO_UPSTREAM_AUTH=${at}`, "-e", "ELECTRIC_SECRET=test", "-e", "ORIGIN=https://test.example",
      "-p", "127.0.0.1::8080", CADDY], [[`${scratch}/Caddyfile`, "/etc/caddy/Caddyfile"]])]);
    const url = `http://127.0.0.1:${(await docker(["port", name, "8080"])).trim().split("\n")[0].split(":").pop()}`;
    for (let i = 0; ; i++) {
      if (await fetch(`${url}/health`).then((r) => r.text().then(() => r.ok), () => false)) break;
      if (i === 40) fail(`the door never answered:\n${await docker(["logs", name])}`);
      await new Promise((r) => setTimeout(r, 250));
    }
    const headers = { "Accept-Encoding": "gzip" };
    // node:http leaves the body as it crossed; fetch would decode it.
    const asks: [string, (answer: (r: IncomingMessage) => void) => { on(event: "error", f: (e: Error) => void): unknown }][] = [
      ["/electric/v1/shape?table=t&offset=-1", (answer) => httpGet(`${url}/electric/v1/shape?table=t&offset=-1`, { headers }, answer)],
      ["/electric/v1/live", (answer) => httpRequest(`${url}/electric/v1/live`, { method: "POST", headers }, answer).end("{}")],
    ];
    for (const [path, ask] of asks) {
      const body = await new Promise<string>((resolve, reject) => {
        let read = "";
        const late = setTimeout(() => reject(new Error(`${path}: the door held the answer back, having passed on ${JSON.stringify(read)}`)), 10_000);
        ask((response) => {
          if (response.statusCode !== 200) return reject(new Error(`${path}: ${response.statusCode}`));
          if (response.headers["content-encoding"] !== "gzip") return reject(new Error(`${path} crossed uncompressed`));
          response.pipe(createGunzip()).setEncoding("utf8")
            .on("data", (piece: string) => { if ((read += piece) === FIRST) release(); })
            .on("end", () => { clearTimeout(late); resolve(read); })
            .on("error", reject);
        }).on("error", reject);
      });
      if (body !== FIRST + REST) fail(`${path} answered ${body.slice(0, 200)}`);
    }
  } finally {
    release();
    await docker(["rm", "-f", name]);
    await upstream.shutdown();
    await Deno.remove(scratch, { recursive: true });
  }
} });
