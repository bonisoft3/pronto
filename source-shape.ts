// The files a development door serves, as an Electric shape: a `source` row for
// each path, holding its content's hash. It watches the door's own tree, so a
// change is told only once the door can answer it.
//
// One file with no imports: launch --watch hands its text to a stock Deno image.

type Change = { operation: "insert" | "update" | "delete"; path: string; hash: string };

const SCHEMA = JSON.stringify({ path: { type: "text", pk_index: 0, not_null: true }, hash: { type: "text", not_null: true } });

/** `roots` maps a directory to the address its files are served under. */
export async function sourceShape(
  roots: Record<string, string>,
  { holdMs = 20_000, settleMs = 30 }: { holdMs?: number; settleMs?: number } = {},
) {
  const handle = `source-${crypto.randomUUID()}`;
  const rows = new Map<string, string>();
  const log: Change[] = [];
  let changed = Promise.withResolvers<void>();

  const hashOf = async (file: string): Promise<string | undefined> => {
    try {
      const digest = await crypto.subtle.digest("SHA-256", await Deno.readFile(file));
      return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    } catch (error) {
      if (error instanceof Deno.errors.NotFound || error instanceof Deno.errors.IsADirectory) return undefined;
      throw error;
    }
  };
  const addressOf = (file: string) => {
    const root = Object.keys(roots).find((root) => file.startsWith(`${root}/`));
    if (root === undefined) throw new Error(`${file} is under no served root`);
    return roots[root] + file.slice(root.length);
  };
  const walk = async (dir: string): Promise<void> => {
    for await (const entry of Deno.readDir(dir)) {
      const file = `${dir}/${entry.name}`;
      if (entry.isDirectory) await walk(file);
      else rows.set(addressOf(file), (await hashOf(file))!);
    }
  };

  // Watching starts before the first read, so no edit falls between them.
  const watcher = Deno.watchFs(Object.keys(roots));
  for (const root of Object.keys(roots)) await walk(root);

  const take = async (files: string[]) => {
    const before = log.length;
    for (const file of files) {
      const path = addressOf(file);
      const [was, hash] = [rows.get(path), await hashOf(file)];
      if (was === hash) continue;
      if (hash === undefined) rows.delete(path);
      else rows.set(path, hash);
      log.push({ operation: hash === undefined ? "delete" : was === undefined ? "insert" : "update", path, hash: hash ?? was! });
    }
    if (log.length === before) return;
    changed.resolve();
    changed = Promise.withResolvers();
  };
  const watching = (async () => {
    let dirty = new Set<string>();
    let taking = Promise.resolve();
    let timer: ReturnType<typeof setTimeout> | undefined;
    for await (const event of watcher) {
      if (event.kind === "access") continue;
      for (const file of event.paths) if (!(file in roots)) dirty.add(file);
      clearTimeout(timer);
      // One save is several events, and an editor's save can touch several files.
      timer = setTimeout(() => {
        const files = [...dirty];
        dirty = new Set();
        taking = taking.then(() => take(files));
      }, settleMs);
    }
    clearTimeout(timer);
    await taking;
  })();

  const answer = (changes: Change[], status = 200) =>
    new Response(JSON.stringify([
      ...changes.map(({ operation, path, hash }) => ({
        key: `"public"."source"/"${path}"`,
        value: { path, hash },
        headers: { operation, relation: ["public", "source"] },
      })),
      { headers: { control: status === 409 ? "must-refetch" : "up-to-date" } },
    ]), {
      status,
      headers: {
        "cache-control": "no-store",
        "content-type": "application/json",
        "electric-cursor": String(Date.now()),
        "electric-handle": handle,
        "electric-offset": `${log.length}_0`,
        "electric-schema": SCHEMA,
      },
    });

  return {
    async handle(request: Request): Promise<Response> {
      const query = new URL(request.url).searchParams;
      if (query.get("table") !== "source") return new Response("this shape is over source", { status: 400 });
      const offset = query.get("offset") ?? "-1";
      if (offset === "now") return answer([]);
      if (offset === "-1") return answer([...rows].map(([path, hash]) => ({ operation: "insert", path, hash })));
      if (query.get("handle") !== handle) return answer([], 409);
      const at = Number(offset.split("_")[0]);
      if (query.get("live") === "true" && at === log.length) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([changed.promise, new Promise((resolve) => timer = setTimeout(resolve, holdMs))]);
        clearTimeout(timer);
      }
      return answer(log.slice(at));
    },
    async close() {
      watcher.close();
      await watching;
    },
  };
}

if (import.meta.main) {
  const [live] = Deno.args;
  const shape = await sourceShape({ [`${live}/srv`]: "", [`${live}/omnishell`]: "/omnishell" });
  Deno.serve({ port: 8080, hostname: "0.0.0.0" }, shape.handle);
}
