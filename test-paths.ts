import { resolve } from "node:path";

type TestPaths = { battery: string[]; hatches: Record<string, string> };

async function optional<T>(read: () => Promise<T>): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

async function modules(dir: string, prefix = ""): Promise<string[]> {
  const files: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    const path = prefix + entry.name;
    if (entry.isDirectory && entry.name !== "node_modules") {
      files.push(...await modules(resolve(dir, entry.name), path + "/"));
    } else if (entry.isFile && /(?:[._]test|^test)\.[cm]?[jt]sx?$/.test(entry.name)) {
      files.push(path);
    }
  }
  return files;
}

type Hosts = { reducers?: Record<string, unknown>; machines?: Record<string, unknown>; mounts?: unknown[] };

export async function testPaths(app: string, inputs: Hosts = {}) {
  const dir = resolve(app, "tests");
  const authored = await optional(() => Deno.readTextFile(resolve(dir, "machine-scenarios.json")));
  const scenarios: { id: string; host: string; machine: string }[] = authored === undefined ? [] : JSON.parse(authored);
  if (!Array.isArray(scenarios)) throw Error("tests/machine-scenarios.json needs an array");
  for (const { id, host, machine } of scenarios) {
    const reducer = Object.hasOwn(inputs.reducers ?? {}, machine);
    const supported = host === "reducer" ? reducer : host === "sql" ? reducer || Object.hasOwn(inputs.machines ?? {}, machine)
      : host === "screen" && inputs.mounts !== undefined;
    if (!supported) throw Error(`${id}: no ${host} runner for ${machine}`);
  }
  const manifest = await optional(() => Deno.readTextFile(resolve(dir, "test-paths.json")));
  const files = (await optional(() => modules(dir)) ?? []).sort();
  const paths: TestPaths = manifest === undefined ? { battery: [], hatches: {} } : JSON.parse(manifest);
  if (!Array.isArray(paths?.battery) || !paths.hatches || typeof paths.hatches !== "object" || Array.isArray(paths.hatches)) {
    throw Error("tests/test-paths.json needs a battery array and a hatches map");
  }
  const known = new Set<string>();
  for (const path of [...paths.battery, ...Object.keys(paths.hatches)]) {
    if (!files.includes(path) || known.has(path)) throw Error("stale or duplicate test path: " + path);
    known.add(path);
  }
  for (const [path, reason] of Object.entries(paths.hatches)) {
    if (typeof reason !== "string" || !reason.trim()) throw Error("test hatch needs a reason: " + path);
  }
  return {
    generated: { reducers: Object.keys(inputs.reducers ?? {}), rows: Object.keys(inputs.machines ?? {}), mounts: inputs.mounts?.length ?? 0 },
    scenarios: scenarios.map(({ id, host, machine }) => ({ id, host, machine })),
    battery: paths.battery,
    hatches: Object.entries(paths.hatches).map(([path, reason]) => ({ path, reason })),
    unclassified: files.filter(path => !known.has(path)),
  };
}
