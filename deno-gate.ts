// The parent owns scratch and publication. Only the child imports application code.
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const common = ["--no-prompt", "--cached-only", "--frozen"];
const environment = [
  "PATH", "PATHEXT", "COMSPEC", "SystemRoot", "WINDIR", "HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA",
  "DENO_DIR", "MISE_DATA_DIR", "MISE_CONFIG_DIR", "MISE_TRUSTED_CONFIG_PATHS", "MISE_WINDOWS_SHIM_MODE",
  "XDG_CACHE_HOME", "XDG_CONFIG_HOME", "CUE_CACHE_DIR", "CUE_REGISTRY", "CUE_EXPERIMENT",
  "BATTERY_SEED", "GITHUB_SHA", "MECHA_GENERATED_FUEL", "MECHA_Z3_EXECUTABLE", "MECHA_SQL_SOURCE", "MECHA_COVERAGE_SOURCE",
  "OMNISHELL_GENERATED_FUEL", "SCREEN_GENERATED_FUEL", "CORTEX_FAST_GENERATED_FUEL", "HOST_GENERATED_FUEL", "HOST_BATTERY_PROFILE", "HOST_WORKERS", "CASE_FILTER",
  "DUCKDB_EXTENSIONS_DIR", "NO_COLOR", "CI",
];

function inputs(integrate: boolean) {
  const names = integrate ? [...environment, "DATABASE_URL", "APP_URL", "SAYT_PLATFORM"] : environment;
  const env: Record<string, string> = { MISE_OFFLINE: "1", DENO_NO_UPDATE_CHECK: "1" };
  for (const name of names) {
    const value = Deno.env.get(name);
    if (value !== undefined) env[name] = value;
  }
  return env;
}

// The machine CLI receives the platform directories as positional arguments.
// App suites declare the same roots in their generated inline import map.
function readRoots(args: string[], scratch: string) {
  const roots = new Set([".", scratch, import.meta.dirname!]);
  for (const arg of args) {
    if (arg.startsWith("data:application/json,")) {
      const { imports } = JSON.parse(decodeURIComponent(arg.slice(arg.indexOf(",") + 1)));
      for (const name of ["pronto", "omnishell", "mecha"]) {
        const url = imports?.[`@bonisoft3/${name}/`];
        if (url) roots.add(fileURLToPath(url));
      }
    }
    if (!isAbsolute(arg)) continue;
    if (arg.endsWith(join("packages", "machine-test", "deno.json"))) roots.add(resolve(dirname(arg), "../.."));
    if (Deno.statSync(arg).isDirectory) roots.add(arg);
  }
  return [...roots].map((path) => path.replaceAll(",", ",,")).join(",");
}

async function reportDirectory(target: string) {
  let dir = ".";
  for (const component of target.split("/")) {
    dir = join(dir, component);
    try {
      await Deno.mkdir(dir);
    } catch (error) {
      if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
      if (!(await Deno.lstat(dir)).isDirectory) throw Error("invalid report directory: " + dir);
    }
  }
}

async function publish(source: string, target: string, declared?: Set<string>) {
  if (!(await Deno.lstat(source)).isDirectory) throw Error("invalid report directory");
  for await (const file of Deno.readDir(source)) {
    if (!file.isFile || !/^[\w.%-]+\.json$/.test(file.name)) throw Error("invalid report: " + file.name);
    if (declared && !declared.has(file.name)) throw Error("undeclared report: " + file.name);
    await reportDirectory(target);
    const staged = await Deno.makeTempFile({ dir: target });
    try {
      await Deno.copyFile(join(source, file.name), staged);
      await Deno.rename(staged, join(target, file.name));
    } catch (error) {
      await Deno.remove(staged);
      throw error;
    }
  }
}

// PGlite workers and DOM sweeps have different live sets. Ask V8 to
// collect earlier without imposing one heap ceiling on every battery.
export function defaultV8Flags(args: string[]): string[] {
  return args.some((arg) => arg.startsWith("--v8-flags=")) ? [] : ["--v8-flags=--memory-saver-mode"];
}

export async function gate([tier, command, ...args]: string[]): Promise<number> {
  if (tier !== "test" && tier !== "integrate") throw Error("expected test or integrate");
  if (command !== "run" && command !== "test") throw Error("expected deno run or test");
  const integrate = tier === "integrate";
  const env = inputs(integrate);
  const scratch = await Deno.makeTempDir({ prefix: "pronto-" });
  try {
    const reports = join(scratch, "reports");
    const batteries = join(scratch, "batteries");
    await Deno.mkdir(reports);
    await Deno.mkdir(batteries);
    // Graphile's cosmiconfig walks ancestors and PGlite loads WASM from the npm cache.
    const nodeConfig = args[0] === "--node-config";
    if (nodeConfig) args.shift();
    const read = nodeConfig || args.includes("--allow-ffi") ? "--allow-read" :
      "--allow-read=" + readRoots(args, scratch);
    const flags = [
      ...common, ...defaultV8Flags(args), "--allow-env", "--allow-sys=systemMemoryInfo", read, "--allow-write=" + scratch.replaceAll(",", ",,"),
      integrate ? "--allow-net=localhost,127.0.0.1,[::1],database:5432" : "--deny-net",
    ];
    const declared = new Set<string>();
    const forwarded = args.map((arg) => {
      if (/^(-[^-]*[ARWENP]|--allow-run$|--allow-(all|write|net|env|read|import)|--no-lock|--reload|--frozen(?:-lockfile)?=|--cached-only|--permission-set)/.test(arg)) {
        throw Error("gate owns permission or dependency option: " + arg);
      }
      if (!arg.startsWith("@report/")) return arg;
      const name = arg.slice(8);
      if (!/^[\w-]+\.json$/.test(name)) throw Error("invalid report name");
      declared.add(name);
      if (name === "screen-guard-boundaries.json") {
        for (const sidecar of ["events", "walk", "battery"]) declared.add(name.replace(".json", "." + sidecar + ".json"));
      }
      return join(reports, name);
    });
    const status = await new Deno.Command(Deno.execPath(), {
      args: [command, ...flags, ...forwarded],
      clearEnv: true,
      env: { ...env, TMPDIR: scratch, TEMP: scratch, TMP: scratch, BATTERY_REPORT_DIR: batteries },
      stdin: "null", stdout: "inherit", stderr: "inherit",
    }).spawn().status;
    // Failed checks also emit evidence needed to reproduce the failure.
    await publish(reports, ".pronto/development", declared);
    await publish(batteries, ".pronto/development/batteries");
    return status.code;
  } finally {
    await Deno.remove(scratch, { recursive: true });
  }
}

if (import.meta.main) Deno.exit(await gate(Deno.args));
