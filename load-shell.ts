import * as path from "node:path";
import { fileURLToPath } from "node:url";

const toFsPath = (dir: string | URL): string =>
  dir instanceof URL ? fileURLToPath(dir) : dir;

export interface AssembleShellOptions {
  inlineSeed?: boolean;
}

function parseJsonl<T = unknown>(text: string, source: string): T[] {
  const rows: T[] = [];
  for (const [i, raw] of text.split("\n").entries()) {
    const line = raw.trim();
    if (!line) continue;
    try {
      rows.push(JSON.parse(line) as T);
    } catch (err) {
      throw new Error(
        `${source}:${i + 1}: invalid JSONL: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return rows;
}

/** Assembles a shell config object from `.pronto/shell/` fragments. */
export async function assembleShellFromDir(
  shellDir: string | URL,
  options: AssembleShellOptions = {},
): Promise<Record<string, unknown>> {
  const dir = toFsPath(shellDir);
  const { inlineSeed = true } = options;
  const indexRaw = JSON.parse(
    await Deno.readTextFile(path.join(dir, "index.json")),
  ) as Record<string, unknown>;
  const { _generated_from: _, routeOrder, seedTables, ...base } = indexRaw;

  const expectedTables = new Set<string>([
    ...(Array.isArray(base.tables) ? base.tables.map(String) : []),
    ...(base.local && typeof base.local === "object"
      ? Object.keys(base.local as Record<string, unknown>)
      : []),
  ]);
  // The sync plane registers the flag store separately from authored entity schemas.
  if (Array.isArray(base.flags)) expectedTables.delete("pronto_client_flags");
  const hasTableDecl = base.tables !== undefined || base.local !== undefined;

  const schema: Record<string, unknown> = {};
  const schemaDir = path.join(dir, "schema");
  try {
    const schemaNames: string[] = [];
    for await (const entry of Deno.readDir(schemaDir)) {
      if (entry.isFile && entry.name.endsWith(".json")) schemaNames.push(entry.name);
    }
    schemaNames.sort();
    for (const name of schemaNames) {
      const table = name.slice(0, -".json".length);
      schema[table] = JSON.parse(
        await Deno.readTextFile(path.join(schemaDir, name)),
      );
    }
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) {
      if (expectedTables.size > 0) {
        throw new Error(
          `${dir}: missing schema/ directory for tables: ${[...expectedTables].sort().join(", ")}`,
        );
      }
    } else {
      throw err;
    }
  }
  const missingSchemas = [...expectedTables].filter((t) => !(t in schema)).sort();
  if (missingSchemas.length > 0) {
    throw new Error(`${dir}: missing schema fragment(s): ${missingSchemas.join(", ")}`);
  }
  if (hasTableDecl) {
    const extraSchemas = Object.keys(schema).filter((t) => !expectedTables.has(t)).sort();
    if (extraSchemas.length > 0) {
      throw new Error(
        `${dir}: unexpected schema fragment(s) not declared in index.json: ${extraSchemas.join(", ")}`,
      );
    }
  }

  const routesDir = path.join(dir, "routes");
  let routeNames: string[];
  if (Array.isArray(routeOrder)) {
    routeNames = routeOrder.map((s) => `${String(s)}.json`);
  } else {
    routeNames = [];
    try {
      for await (const entry of Deno.readDir(routesDir)) {
        if (entry.isFile && entry.name.endsWith(".json")) routeNames.push(entry.name);
      }
      routeNames.sort();
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) throw err;
    }
  }
  const routes: unknown[] = [];
  for (const name of routeNames) {
    routes.push(
      JSON.parse(await Deno.readTextFile(path.join(routesDir, name))),
    );
  }

  const out: Record<string, unknown> = { ...base, routes, schema };

  const seedDir = path.join(dir, "seed");
  let seedList: string[];
  if (Array.isArray(seedTables)) {
    seedList = seedTables.map(String);
  } else {
    seedList = [];
    try {
      for await (const entry of Deno.readDir(seedDir)) {
        if (entry.isFile && entry.name.endsWith(".jsonl")) {
          seedList.push(entry.name.slice(0, -".jsonl".length));
        }
      }
      seedList.sort();
    } catch (err) {
      if (!(err instanceof Deno.errors.NotFound)) throw err;
    }
  }

  if (seedList.length > 0) {
    if (inlineSeed) {
      const seed: Record<string, unknown[]> = {};
      for (const table of seedList) {
        const p = path.join(seedDir, `${table}.jsonl`);
        seed[table] = parseJsonl(await Deno.readTextFile(p), p);
      }
      out.seed = seed;
    } else {
      const seedFiles: Record<string, string> = {};
      for (const table of seedList) {
        const asset = path.join(seedDir, `${table}.jsonl`);
        const stat = await Deno.stat(asset).catch((err) => {
          if (err instanceof Deno.errors.NotFound) throw new Error(`${dir}: missing declared seed asset for ${table}: /shell/seed/${table}.jsonl`);
          throw err;
        });
        if (!stat.isFile) throw new Error(`${asset}: declared seed asset is not a file`);
        seedFiles[table] = `/shell/seed/${table}.jsonl`;
      }
      out.seedFiles = seedFiles;
    }
  }

  return out;
}

/** Reads an app's shell configuration from `.pronto/shell/` or `shell/shell.json`. */
export async function loadShell(
  appDir: string | URL,
  options: AssembleShellOptions = {},
): Promise<Record<string, unknown>> {
  const dir = toFsPath(appDir);
  const splitIndex = path.join(dir, ".pronto/shell/index.json");
  let hasSplit = false;
  try {
    await Deno.stat(splitIndex);
    hasSplit = true;
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) throw err;
  }
  if (hasSplit) {
    return await assembleShellFromDir(path.join(dir, ".pronto/shell"), options);
  }
  const legacyPath = path.join(dir, "shell/shell.json");
  try {
    return JSON.parse(await Deno.readTextFile(legacyPath)) as Record<string, unknown>;
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) {
      throw new Error(
        `${dir}: missing .pronto/shell/index.json (or shell/shell.json); regenerate the application`,
      );
    }
    throw err;
  }
}

/**
 * Assembles `.pronto/shell/` inside a staged release/output tree into
 * `shell/shell.json` and `shell/seed/*.jsonl`, removing the split fragments.
 */
export async function materializeShellTree(
  treeDir: string | URL,
  options: AssembleShellOptions = { inlineSeed: false },
): Promise<boolean> {
  const dir = toFsPath(treeDir);
  const splitDir = path.join(dir, ".pronto/shell");
  try {
    await Deno.stat(path.join(splitDir, "index.json"));
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return false;
    throw err;
  }
  const assembled = await assembleShellFromDir(splitDir, options);
  const splitSeedDir = path.join(splitDir, "seed");
  const entries = await Array.fromAsync(Deno.readDir(splitSeedDir)).catch((err) => {
    if (err instanceof Deno.errors.NotFound) return [];
    throw err;
  });
  const seeds = entries.filter(entry => entry.isFile && entry.name.endsWith(".jsonl"));
  const stagedPaths = new Set(seeds.map(entry => `/shell/seed/${entry.name}`));
  for (const [table, seedPath] of Object.entries((assembled.seedFiles ?? {}) as Record<string, string>)) {
    if (stagedPaths.has(seedPath)) continue;
    const stat = await Deno.stat(path.join(dir, seedPath)).catch((err) => {
      if (err instanceof Deno.errors.NotFound) throw new Error(`${dir}: missing declared seed asset for ${table}: ${seedPath}`);
      throw err;
    });
    if (!stat.isFile) throw new Error(`${dir}: declared seed asset for ${table} is not a file: ${seedPath}`);
  }
  const destDir = path.join(dir, "shell/seed");
  if (seeds.length) await Deno.mkdir(destDir, { recursive: true });
  for (const entry of seeds) {
    await Deno.copyFile(path.join(splitSeedDir, entry.name), path.join(destDir, entry.name));
  }
  await Deno.mkdir(path.join(dir, "shell"), { recursive: true });
  await Deno.writeTextFile(
    path.join(dir, "shell/shell.json"),
    JSON.stringify(assembled),
  );
  await Deno.remove(splitDir, { recursive: true });
  try {
    const remaining = [];
    for await (const entry of Deno.readDir(path.join(dir, ".pronto"))) {
      remaining.push(entry);
    }
    if (remaining.length === 0) await Deno.remove(path.join(dir, ".pronto"));
  } catch (err) {
    if (!(err instanceof Deno.errors.NotFound)) throw err;
  }
  return true;
}
