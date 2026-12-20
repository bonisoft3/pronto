import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

type Kind = "reducer" | "row" | "cortex" | "screen";
type Entry = { kind: Kind; name: string; path: string };
type Engine = { sha256: string; bytes: number };
export type Compiled = { source: string; engine: Engine };
export type ReducerFile<T> = { declaration: T; compiled: Compiled; cases?: unknown };
type Values = Record<string, unknown>;
type Declarations = {
  reducers: Values; machines: Values; reducerCases?: Values;
  cortex?: Values; cortexImplementations?: Values;
};
const index = ".pronto/verification/index.json";
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const digest = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex");
const rootOf = (app: URL | string) => app instanceof URL ? fileURLToPath(app) : app;

export function isSharedInputs(value: unknown) {
  return record(value) && value.version === 2 &&
    !["reducers", "machines", "reducerCases", "cortex", "cortexImplementations"].some(key => key in value);
}

function record(value: unknown): value is Values {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validEngine(value: unknown): value is Engine {
  return record(value) && typeof value.sha256 === "string" && /^[a-f0-9]{64}$/.test(value.sha256) &&
    typeof value.bytes === "number" && Number.isSafeInteger(value.bytes) && value.bytes > 0;
}

function filename(kind: Kind, name: string, used: Set<string>) {
  if (!name || (kind === "screen" && /[/\\]/.test(name))) throw Error("invalid verification name " + name);
  const route = ".pronto/shell/routes/" + name + ".json";
  const path = ".pronto/verification/" + kind + "/" + name + ".json";
  const ordinary = /^[a-zA-Z_][a-zA-Z_0-9-]{0,119}$/.test(name) && !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name);
  const file = kind === "screen" ? route : ordinary && !used.has(path.toLowerCase()) ? path :
    ".pronto/verification/" + kind + "/~" + digest(name) + ".json";
  if (used.has(file.toLowerCase())) throw Error("duplicate verification path " + file);
  used.add(file.toLowerCase());
  return file;
}

export function verificationFiles(inputs: Declarations, compiled: Record<string, Compiled>, screens: string[]) {
  const files = new Map<string, string>();
  const entries: Entry[] = [];
  const used = new Set<string>();
  function add(kind: Kind, name: string, body?: Values) {
    const path = filename(kind, name, used);
    entries.push({ kind, name, path });
    if (body) files.set(path, json({ version: 1, kind, name, ...body }));
  }
  const { reducers, reducerCases, machines, cortex, cortexImplementations, ...shared } = inputs;
  // Cortex migration SQL depends on declaration order. Keep it in the
  // roster so moving a chart never changes the contents of its siblings.
  for (const name of Object.keys(reducers)) {
    if (!Object.hasOwn(compiled, name)) throw Error("missing compiled reducer " + name);
    add("reducer", name, { declaration: reducers[name], cases: reducerCases?.[name], compiled: compiled[name] });
  }
  for (const name of Object.keys(machines)) add("row", name, { declaration: machines[name] });
  for (const name of Object.keys(cortex ?? {})) {
    if (!cortexImplementations || !Object.hasOwn(cortexImplementations, name)) throw Error("missing setup for " + name);
    add("cortex", name, { config: cortex![name], setup: cortexImplementations[name] });
  }
  for (const name of [...screens].sort()) add("screen", name);
  files.set(index, json({ version: 1, entries }));
  return { files, shared: { ...shared, version: 2 } };
}

// The install script also includes grants and schema checks. Only the exact
// compiled statement is the identity used for replay.
export function engineSql(script: string, name: string, engine: Engine): string {
  if (!validEngine(engine)) throw Error("invalid engine metadata for " + name);
  const start = "\nCREATE OR REPLACE FUNCTION hybrid_" + name + ".engine_text(input text)";
  const offset = script.indexOf(start);
  if (offset < 0 || offset !== script.lastIndexOf(start)) throw Error("missing or ambiguous native engine for " + name);
  // The length is in UTF-8 bytes. A code-unit slice of that length
  // includes the whole statement even when the source contains Unicode.
  const bytes = new TextEncoder().encode(script.slice(offset + 1, offset + 1 + engine.bytes)).subarray(0, engine.bytes);
  if (bytes.length !== engine.bytes || digest(bytes) !== engine.sha256) throw Error("native engine digest mismatch for " + name);
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

export async function verification(app: string | URL) {
  const read = async (path: string) => JSON.parse(await Deno.readTextFile(resolve(rootOf(app), path)));
  const manifest = await read(index);
  if (manifest?.version !== 1 || !Array.isArray(manifest.entries)) throw Error("invalid " + index);
  const groups = { reducer: new Map<string, string>(), row: new Map<string, string>(),
    cortex: new Map<string, string>(), screen: new Map<string, string>() };
  const used = new Set<string>();
  for (const entry of manifest.entries as Entry[]) {
    const { kind, name, path } = entry ?? {};
    if (typeof kind !== "string" || !Object.hasOwn(groups, kind) || typeof name !== "string" ||
      groups[kind].has(name) || path !== filename(kind, name, used)) throw Error("invalid verification entry " + path);
    groups[kind].set(name, path);
  }
  async function load(kind: Kind, name: string) {
    const path = groups[kind].get(name);
    if (!path) throw Error(`unknown ${kind} ${name}`);
    const file = await read(path);
    if (file?.version !== 1 || file.kind !== kind || file.name !== name ||
      (kind === "cortex" ? !record(file.config) || !record(file.setup) : file.declaration?.name !== name) ||
      (kind === "reducer" && (typeof file.compiled?.source !== "string" || !file.compiled.source ||
        !validEngine(file.compiled.engine)))) {
      throw Error("invalid verification file " + path);
    }
    return file;
  }
  async function all(kind: Kind): Promise<Record<string, Awaited<ReturnType<typeof load>>>> {
    return Object.fromEntries(await Promise.all([...groups[kind].keys()].map(async name => [name, await load(kind, name)])));
  }
  return {
    rowNames: [...groups.row.keys()],
    async reducerDeclarations<T>(): Promise<Record<string, T>> {
      return Object.fromEntries(Object.entries(await all("reducer")).map(([n, file]) => [n, file.declaration]));
    },
    reducer: <T>(name: string): Promise<ReducerFile<T>> => load("reducer", name),
    reducers: <T>(): Promise<Record<string, ReducerFile<T>>> => all("reducer"),
    rows: async () => Object.fromEntries(Object.entries(await all("row")).map(([n, f]) => [n, f.declaration])),
    cortex: () => all("cortex"),
  };
}

// Cross-chart lints join declarations by name. Execution hosts read only
// their own family and retain each reducer's cases alongside its code.
export async function declarations(app: string | URL, metadata?: object) {
  const shared = metadata ?? JSON.parse(await Deno.readTextFile(resolve(rootOf(app), ".pronto/check-inputs.json")));
  if (shared?.version === 1) return shared;
  if (!isSharedInputs(shared)) throw Error("invalid checker inputs; regenerate the application");
  const files = await verification(app);
  const [reducers, machines, cortex] = await Promise.all([files.reducerDeclarations(), files.rows(), files.cortex()]);
  return { ...shared, machines, reducers,
    cortex: Object.fromEntries(Object.entries(cortex).map(([n, c]) => [n, c.config])),
    cortexImplementations: Object.fromEntries(Object.entries(cortex).map(([n, c]) => [n, c.setup])),
  };
}
