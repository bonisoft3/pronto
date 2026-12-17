// A check can omit only files owned exclusively by machines outside its
// closure. The rest of the checkout, including the graph itself, is shared.
import { createHash } from "node:crypto";
import { isAbsolute, join, relative, sep } from "node:path";

type Graph = {
  version: number;
  app: string;
  machines: Record<string, { files: string[]; dependsOn: string[] }>;
  contacts: Record<string, string[]>;
  checks: Record<string, string[]>;
};

const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

function keys(root: string, targets: string[], context: string) {
  const manifest = ".pronto/integration-cache.json";
  const raw = Deno.readTextFileSync(join(root, manifest));
  const graph: Graph = JSON.parse(raw);
  if (graph.version !== 1 || !graph.app) throw Error("unknown integration graph");
  const edges = new Map<string, Set<string>>();
  const owners = new Map<string, Set<string>>();
  function add(map: Map<string, Set<string>>, from: string, to: string) {
    if (!map.has(from)) map.set(from, new Set());
    map.get(from)!.add(to);
  }
  // Both ends of a send or a table interaction can observe the other.
  for (const [name, contacts] of Object.entries(graph.contacts)) {
    for (const contact of contacts) {
      add(edges, `machine:${name}`, contact);
      add(edges, contact, `machine:${name}`);
    }
  }
  function machine(name: string) {
    if (!Object.hasOwn(graph.machines, name) && !Object.hasOwn(graph.contacts, name)) throw Error(`unknown machine ${name}`);
    return `machine:${name}`;
  }
  for (const [name, { files, dependsOn }] of Object.entries(graph.machines)) {
    for (const dep of dependsOn) add(edges, machine(name), machine(dep));
    for (const path of files) {
      if (/^(\.|mise\.|deno\.|saytw|bayt\.|compose\.)/.test(path)) throw Error(`shared input ${path}`);
      add(owners, path, machine(name));
    }
  }
  const common = createHash("sha256");
  common.update(JSON.stringify([context, Deno.build.target, Deno.version, digest(Deno.readFileSync(new URL(import.meta.url)))]));
  const privateFiles = new Map<string, string>();
  function walk(dir: string) {
    const entries = Array.from(Deno.readDirSync(join(root, dir)), (e) => e.name).sort();
    for (const name of entries) {
      if (!dir && name === ".git") continue;
      const path = dir ? `${dir}/${name}` : name;
      const full = join(root, path);
      const info = Deno.lstatSync(full);
      if (info.isDirectory) {
        common.update(JSON.stringify([path, info.mode]));
        walk(path);
      } else if (info.isFile) {
        const hash = digest(Deno.readFileSync(full));
        if (path === manifest && hash !== digest(raw)) throw Error("graph changed during selection");
        const input = JSON.stringify([path, info.mode, hash]);
        if (owners.has(path)) privateFiles.set(path, input);
        else common.update(input);
      } else throw Error(`unresolved input ${path}`);
    }
  }
  walk("");
  if (owners.size !== privateFiles.size) throw Error("missing machine input");
  const shared = common.digest("hex");
  const result = new Map<string, string>();
  for (const target of targets) {
    const roots = graph.checks[target.slice(3)];
    if (!roots?.length) continue;
    const reached = new Set(roots.map(machine));
    for (const node of reached) for (const dep of edges.get(node) ?? []) reached.add(dep);
    const inputs = [];
    for (const [path, input] of privateFiles) {
      if (Array.from(owners.get(path)!).some((owner) => reached.has(owner))) inputs.push(input);
    }
    result.set(target, digest(JSON.stringify([target, shared, inputs])));
  }
  return result;
}

// The store is a trusted CI volume outside the app. A failed batch has no
// individual success evidence. Publish nothing until the entire batch exits 0.
export async function integrate(root: string, targets: string[], store: string, context: string, run: (batch: string[]) => Promise<number>, force = false) {
  if (!store || !context) return run(targets);
  let before: Map<string, string>;
  const pending: string[] = [];
  try {
    if (!isAbsolute(store)) throw Error("expected an absolute cache directory");
    const rel = relative(Deno.realPathSync(root), Deno.realPathSync(store));
    if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) throw Error("cache inside app");
    before = keys(root, targets, context);
    for (const target of targets) {
      const key = before.get(target);
      if (key) {
        try {
          // A failed or interrupted forced run must not leave an old green.
          if (force) Deno.removeSync(join(store, key));
          else if (Deno.readTextFileSync(join(store, key)) === `passed ${key}\n`) continue;
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) throw error;
        }
      }
      pending.push(target);
    }
  } catch (error) {
    console.error(`integrate: running all checks: ${error}`);
    return run(targets);
  }
  for (const target of targets) if (!pending.includes(target)) console.error(`integrate: ${target} cached`);
  if (!pending.length) return 0;
  const code = await run(pending);
  if (code || force || !before.size) return code;
  try {
    const after = keys(root, targets, context);
    for (const target of targets) {
      if (before.get(target) !== after.get(target)) throw Error(`inputs changed for ${target}`);
    }
  } catch (error) {
    console.error(`integrate: unstable inputs: ${error}`);
    if (pending.length !== targets.length) return run(targets);
    return code;
  }
  try {
    for (const target of pending) {
      const key = before.get(target);
      if (!key) continue;
      const temp = Deno.makeTempFileSync({ dir: store });
      try {
        Deno.writeTextFileSync(temp, `passed ${key}\n`);
        Deno.renameSync(temp, join(store, key));
      } catch (error) {
        Deno.removeSync(temp);
        throw error;
      }
    }
  } catch (error) {
    console.error(`integrate: could not record verdicts: ${error}`);
  }
  return code;
}

if (import.meta.main) {
  const [nu, sayt, names, ...args] = Deno.args;
  const targets = names.split(",");
  const run = async (batch: string[]) => (await new Deno.Command(nu, {
    args: ["-I", sayt, join(sayt, "integrate.nu"), "--bake", "--no-up", "--with-buildx", "--target", batch.join(","), ...args],
    stdin: "inherit", stdout: "inherit", stderr: "inherit",
  }).spawn().status).code;
  const store = Deno.env.get("PRONTO_INTEGRATE_CACHE") ?? "";
  const context = Deno.env.get("PRONTO_INTEGRATE_CONTEXT") ?? "";
  const force = args.length > 0 || !!Deno.env.get("SAYT_NO_CACHE");
  Deno.exit(await integrate(".", targets, store, context, run, force));
}
