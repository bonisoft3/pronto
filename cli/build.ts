// Builds a pronto CLI program from what write.ts wrote: one binary whose host
// (host/) runs the utility it is called as, with a link per utility beside
// it, for this platform, one named, or every one.
//
//   deno run -A plugins/pronto/cli/build.ts <appDir> [--target <platform> | --all]
//
// The program's Rust is <appDir>/abi, a staticlib exporting its utilities
// through pronto-cli-abi. A platform is one release asset, against the
// system's libc / CRT: linux-x64 and linux-arm64 (glibc 2.36), macos-arm64 and
// macos-x64, windows-x64 and windows-arm64 (MinGW-w64 UCRT). The binary lands
// in <appDir>/dist/<platform>/.
import * as path from "node:path";
import { fileURLToPath } from "node:url";

// The amalgamation's tarball; sqlite.org publishes its SHA3-256,
// 21ba795069fe2197759d1622c281c299e1953c6640c327bc5604e2b0a8367a27, which
// this file's SHA-256 was taken from.
const SQLITE = {
  version: "3.55.0",
  url: "https://sqlite.org/2026/sqlite-autoconf-3550000.tar.gz",
  sha256: "1d9c4569215c99f8e8e1c4a8aa405a89105de45bb1ce010a6bfba9dfa74049e8",
};

// SQLite's own REGEXP, from the same release: a CHECK a cel `matches()`
// renders to runs one engine on every platform, Windows' included.
const SQLITE_REGEXP = {
  url: "https://raw.githubusercontent.com/sqlite/sqlite/version-3.55.0/ext/misc/regexp.c",
  sha256: "00384277d7f8b2c31c6bc77632430fa2831e81024bc03e58d93e57beb01c7f2b",
};

const LIBUV = {
  version: "1.53.0",
  url: "https://github.com/libuv/libuv/archive/refs/tags/v1.53.0.tar.gz",
  sha256: "279f3f67a24bb9921fe999ca6cd5e332fade8d515873ef9ba054b70e70a31d9e",
};

const WABT = {
  version: "1.0.42",
  assets: {
    "macos-arm64": "3f654779b436c628db3ca4323c51538815f5fbc887a6d5f3bb1c18d36281e240",
    "linux-x64": "84895407a6bbb80e918f33b16b2fb2206021c150b6bc9ff6f761263a745ab131",
    "linux-arm64": "a7632c1cc66f70886441842ecf5a2ffa91a98c79e026059458451234ad013ea8",
    "windows-x64": "62f1eb2b51aa57cf0f0b8ba333bf2c72a049930aa9c5de01dcad271c4fe48c88",
  } as Record<string, string>,
  sourceSha256: "a76cda3c174a43097863a07fc0b0c202f770f53e21806ea2636f167d1ffb1e30",
};

type Platform = { zig: string; rust: string; os: "linux" | "macos" | "windows" };
export const PLATFORMS: Record<string, Platform> = {
  "linux-x64": { zig: "x86_64-linux-gnu.2.36", rust: "x86_64-unknown-linux-gnu", os: "linux" },
  "linux-arm64": { zig: "aarch64-linux-gnu.2.36", rust: "aarch64-unknown-linux-gnu", os: "linux" },
  "macos-arm64": { zig: "aarch64-macos", rust: "aarch64-apple-darwin", os: "macos" },
  "macos-x64": { zig: "x86_64-macos", rust: "x86_64-apple-darwin", os: "macos" },
  "windows-x64": { zig: "x86_64-windows-gnu", rust: "x86_64-pc-windows-gnullvm", os: "windows" },
  "windows-arm64": { zig: "aarch64-windows-gnu", rust: "aarch64-pc-windows-gnullvm", os: "windows" },
};

export function nativePlatform(): string {
  const os = Deno.build.os === "darwin" ? "macos" : Deno.build.os;
  const arch = Deno.build.arch === "aarch64" ? "arm64" : "x64";
  return `${os}-${arch}`;
}

const here = path.dirname(fileURLToPath(import.meta.url));

function fail(message: string): never {
  console.error(`build: ${message}`);
  Deno.exit(1);
}

async function run(cmd: string, args: string[], cwd?: string, env?: Record<string, string>): Promise<string> {
  const r = await new Deno.Command(cmd, { args, cwd, env, stdout: "piped", stderr: "inherit" }).output();
  if (!r.success) fail(`${cmd} ${args.join(" ")} failed`);
  return new TextDecoder().decode(r.stdout);
}

const exists = (p: string) => Deno.stat(p).then(() => true, (e) => e instanceof Deno.errors.NotFound ? false : Promise.reject(e));

function cacheDir(): string {
  const base = Deno.env.get("XDG_CACHE_HOME")
    ?? (Deno.build.os === "windows" ? (Deno.env.get("LOCALAPPDATA") ?? Deno.env.get("USERPROFILE")) : undefined)
    ?? path.join(Deno.env.get("HOME") ?? fail("no HOME"), ".cache");
  return path.join(base, "pronto-cli");
}

async function sha256Hex(bytes: BufferSource): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function fetchVerified(url: string, sha256: string, label: string): Promise<Uint8Array> {
  const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
  const digest = await sha256Hex(bytes);
  if (digest !== sha256) fail(`${label} hashes to ${digest}, not ${sha256}`);
  return bytes;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

async function syncFile(src: string, dst: string): Promise<void> {
  const data = await Deno.readFile(src);
  const current = await Deno.readFile(dst).catch((e) => e instanceof Deno.errors.NotFound ? undefined : Promise.reject(e));
  if (current && bytesEqual(current, data)) return;
  await Deno.mkdir(path.dirname(dst), { recursive: true });
  await Deno.writeFile(dst, data);
}

async function syncTree(srcDir: string, dstDir: string, skip: Set<string> = new Set()): Promise<void> {
  await Deno.mkdir(dstDir, { recursive: true });
  const keep = new Set<string>();
  const tasks: Promise<void>[] = [];
  for await (const entry of Deno.readDir(srcDir)) {
    if (skip.has(entry.name)) continue;
    keep.add(entry.name);
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory) {
      tasks.push(syncTree(src, dst, skip));
    } else if (entry.isFile) {
      tasks.push(syncFile(src, dst));
    }
  }
  await Promise.all(tasks);
  for await (const entry of Deno.readDir(dstDir)) {
    if (!keep.has(entry.name)) await Deno.remove(path.join(dstDir, entry.name), { recursive: true });
  }
}

async function rewriteManifest(manifestPath: string, cliDir: string): Promise<void> {
  const text = await Deno.readTextFile(manifestPath);
  const next = text.replace(/(?:\.\.\/)+plugins\/pronto\/cli\//g, `${cliDir.replaceAll("\\", "/")}/`);
  if (next !== text) await Deno.writeTextFile(manifestPath, next);
}

/** In a mirror or against an installed pronto, stage Cargo manifests under
 * target/pronto-stage with path dependencies rewritten to this pronto tree so
 * the mirror's committed Cargo.toml files stay clean. */
async function resolveCargoWorkspace(appDir: string): Promise<{ root: string; abiEnv: Record<string, string>; guestEnv: Record<string, string> }> {
  const localCore = path.resolve(appDir, "../../plugins/pronto/cli/core");
  const hereCore = path.join(here, "core");
  const [localReal, hereReal] = await Promise.all([
    Deno.realPath(localCore).catch((e) => e instanceof Deno.errors.NotFound ? "" : Promise.reject(e)),
    Deno.realPath(hereCore),
  ]);
  if (localReal && localReal === hereReal) {
    return { root: appDir, abiEnv: {}, guestEnv: {} };
  }
  const stage = path.join(appDir, "target/pronto-stage");
  await Promise.all([
    syncFile(path.join(appDir, "Cargo.toml"), path.join(stage, "Cargo.toml")),
    syncFile(path.join(appDir, "Cargo.lock"), path.join(stage, "Cargo.lock")),
    syncFile(path.join(appDir, ".pronto/charts.min.json"), path.join(stage, ".pronto/charts.min.json")),
    syncTree(path.join(appDir, "src"), path.join(stage, "src")),
    syncTree(path.join(appDir, "abi"), path.join(stage, "abi"), new Set(["target"])),
    exists(path.join(appDir, "guest")).then((ok) => ok ? syncTree(path.join(appDir, "guest"), path.join(stage, "guest"), new Set(["target"])) : undefined),
  ]);
  await rewriteManifest(path.join(stage, "Cargo.toml"), here);
  await rewriteManifest(path.join(stage, "abi/Cargo.toml"), here);
  if (await exists(path.join(stage, "guest/Cargo.toml"))) {
    await rewriteManifest(path.join(stage, "guest/Cargo.toml"), here);
  }
  return {
    root: stage,
    abiEnv: { CARGO_TARGET_DIR: path.join(appDir, "target") },
    guestEnv: { CARGO_TARGET_DIR: path.join(appDir, "guest/target") },
  };
}

const inflight = new Map<string, Promise<unknown>>();
function memo<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const existing = inflight.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const promise = fn().catch((err) => {
    inflight.delete(key);
    throw err;
  });
  inflight.set(key, promise);
  return promise;
}

export async function mapBounded<T, R>(items: readonly T[], concurrency: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) fail(`invalid concurrency: ${concurrency}`);
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(items.length, concurrency) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

/** libuv for a platform, compiled once into the cache by zig: the sources its
 * CMakeLists.txt names for the system, without CMake. */
async function ensureLibuvSource(): Promise<{ source: string; include: string }> {
  const cache = cacheDir();
  const source = path.join(cache, `libuv-${LIBUV.version}`);
  return await memo(`libuv-src:${source}`, async () => {
    if (!(await exists(source))) {
      await Deno.mkdir(cache, { recursive: true });
      const bytes = await fetchVerified(LIBUV.url, LIBUV.sha256, `libuv ${LIBUV.version}'s tarball`);
      const tarball = `${source}.tar.gz`;
      await Deno.writeFile(tarball, bytes);
      await run("tar", ["xzf", tarball, "-C", cache]);
    }
    return { source, include: path.join(source, "include") };
  });
}

async function libuv(platform: Platform): Promise<{ archive: string; include: string }> {
  const cache = cacheDir();
  const source = path.join(cache, `libuv-${LIBUV.version}`);
  const include = path.join(source, "include");
  const archive = path.join(cache, `libuv-${LIBUV.version}-${platform.zig}.a`);
  if (await exists(archive)) return { archive, include };
  await ensureLibuvSource();
  const common = ["fs-poll", "idna", "inet", "random", "strscpy", "strtok", "thread-common", "threadpool", "timer", "uv-common", "uv-data-getter-setters", "version"].map((f) => `src/${f}.c`);
  const osSetup = platform.os === "windows"
    ? {
      sources: [
        "async", "core", "detect-wakeup", "dl", "error", "fs", "fs-event",
        "getaddrinfo", "getnameinfo", "handle", "loop-watcher", "pipe",
        "thread", "poll", "process", "process-stdio", "signal", "snprintf",
        "stream", "tcp", "tty", "udp", "util", "winapi", "winsock",
      ].map((f) => `src/win/${f}.c`),
      defines: ["WIN32_LEAN_AND_MEAN", "_WIN32_WINNT=0x0A00", "_CRT_DECLARE_NONSTDC_NAMES=0"],
      extra: [] as string[],
    }
    : {
      sources: [
        ...["async", "core", "dl", "fs", "getaddrinfo", "getnameinfo", "loop-watcher", "loop", "pipe", "poll", "process", "random-devurandom", "signal", "stream", "tcp", "thread", "tty", "udp", "proctitle"],
        ...(platform.os === "linux"
          ? ["linux", "procfs-exepath", "random-getrandom", "random-sysctl-linux"]
          : ["darwin-proctitle", "darwin", "fsevents", "bsd-ifaddrs", "kqueue", "random-getentropy"]),
      ].map((f) => `src/unix/${f}.c`),
      defines: [
        "_FILE_OFFSET_BITS=64",
        "_LARGEFILE_SOURCE",
        ...(platform.os === "linux"
          ? ["_GNU_SOURCE", "_POSIX_C_SOURCE=200112"]
          : ["_DARWIN_UNLIMITED_SELECT=1", "_DARWIN_USE_64_BIT_INODE=1"]),
      ],
      extra: ["-fPIC"],
    };
  const sources = [...common, ...osSetup.sources];
  const defines = osSetup.defines.map((d) => `-D${d}`);
  const objects = path.join(cache, `libuv-${LIBUV.version}-${platform.zig}`);
  await Deno.mkdir(objects, { recursive: true });
  await Promise.all(sources.map((s) =>
    run("zig", ["cc", "-target", platform.zig, "-Os", "-ffunction-sections", "-fdata-sections", ...osSetup.extra, "-w", ...defines, "-I", include, "-I", path.join(source, "src"), "-c", s, "-o", path.join(objects, path.basename(s, ".c") + ".o")], source)
  ));
  await run("zig", ["ar", "rcs", archive, ...sources.map((s) => path.join(objects, path.basename(s, ".c") + ".o"))]);
  return { archive, include };
}

/** SQLite for a platform, compiled once into the cache: one object, without
 * the features a CLI's in-memory state has no use for. */
async function ensureSqliteSource(): Promise<string> {
  const cache = cacheDir();
  const source = path.join(cache, "sqlite-autoconf-3550000");
  return await memo(`sqlite-src:${source}`, async () => {
    if (!(await exists(source))) {
      await Deno.mkdir(cache, { recursive: true });
      const tarball = `${source}.tar.gz`;
      await Deno.writeFile(tarball, await fetchVerified(SQLITE.url, SQLITE.sha256, `SQLite ${SQLITE.version}'s tarball`));
      await run("tar", ["xzf", tarball, "-C", cache]);
    }
    const regexpSource = path.join(source, "regexp.c");
    if (!(await exists(regexpSource))) {
      await Deno.writeFile(regexpSource, await fetchVerified(SQLITE_REGEXP.url, SQLITE_REGEXP.sha256, `SQLite ${SQLITE.version}'s regexp.c`));
    }
    return source;
  });
}

async function sqlite(platform: Platform): Promise<{ objects: string[]; include: string }> {
  const cache = cacheDir();
  const source = path.join(cache, "sqlite-autoconf-3550000");
  const object = path.join(cache, `sqlite-${SQLITE.version}-${platform.zig}.o`);
  const regexp = path.join(cache, `sqlite-regexp-${SQLITE.version}-${platform.zig}.o`);
  const objects = [object, regexp];
  if (await exists(object) && await exists(regexp)) return { objects, include: source };
  await ensureSqliteSource();
  const regexpSource = path.join(source, "regexp.c");
  const defines = [
    "SQLITE_THREADSAFE=0", "SQLITE_OMIT_LOAD_EXTENSION", "SQLITE_DEFAULT_MEMSTATUS=0", "SQLITE_OMIT_DEPRECATED",
    "SQLITE_OMIT_SHARED_CACHE", "SQLITE_OMIT_PROGRESS_CALLBACK", "SQLITE_DQS=0", "SQLITE_OMIT_JSON",
  ].map((d) => `-D${d}`);
  const pic = platform.os === "windows" ? [] : ["-fPIC"];
  await run("zig", ["cc", "-target", platform.zig, "-Os", "-ffunction-sections", "-fdata-sections", ...pic, "-w", ...defines, "-c", path.join(source, "sqlite3.c"), "-o", object]);
  await run("zig", ["cc", "-target", platform.zig, "-Os", "-ffunction-sections", "-fdata-sections", ...pic, "-w", "-DSQLITE_CORE", "-I", source, "-c", regexpSource, "-o", regexp]);
  return { objects, include: source };
}

/** Pinned wabt toolchain for running wasm2c and compiling its C runtime. */
async function wabt(): Promise<{ wasm2c: string; include: string; runtimeDir: string }> {
  const host = nativePlatform();
  const assetKey = host === "windows-arm64" ? "windows-x64" : host;
  return await memo(`wabt:${WABT.version}:${assetKey}`, async () => {
    const sha256 = WABT.assets[assetKey];
    if (!sha256 && host !== "macos-x64") {
      fail(`no pinned wabt ${WABT.version} asset for host ${host}`);
    }
    const cache = cacheDir();
    const root = path.join(cache, `wabt-${WABT.version}-${assetKey}`);
    const wasm2c = path.join(root, Deno.build.os === "windows" ? "bin/wasm2c.exe" : "bin/wasm2c");
    const include = path.join(root, "include");
    const runtimeDir = path.join(root, "share/wabt/wasm2c");
    if (!(await exists(wasm2c))) {
      const tmp = path.join(cache, `wabt-${WABT.version}-${assetKey}-tmp`);
      await Deno.remove(tmp, { recursive: true }).catch(() => {});
      await Deno.mkdir(tmp, { recursive: true });
      if (sha256) {
        const name = `wabt-${WABT.version}-${assetKey}.tar.gz`;
        const url = `https://github.com/WebAssembly/wabt/releases/download/${WABT.version}/${name}`;
        const bytes = await fetchVerified(url, sha256, `wabt ${WABT.version} (${assetKey})`);
        const tarball = path.join(tmp, name);
        await Deno.writeFile(tarball, bytes);
        await run("tar", ["xzf", tarball, "-C", tmp]);
        await Deno.remove(root, { recursive: true }).catch(() => {});
        await Deno.rename(path.join(tmp, `wabt-${WABT.version}`), root);
      } else {
        // macos-x64 has no upstream binary tarball in 1.0.42: build wasm2c from the pinned source archive.
        const name = `wabt-${WABT.version}.tar.xz`;
        const url = `https://github.com/WebAssembly/wabt/releases/download/${WABT.version}/${name}`;
        const bytes = await fetchVerified(url, WABT.sourceSha256, `wabt ${WABT.version} source`);
        const tarball = path.join(tmp, name);
        await Deno.writeFile(tarball, bytes);
        await run("tar", ["xJf", tarball, "-C", tmp]);
        const srcDir = path.join(tmp, `wabt-${WABT.version}`);
        const buildDir = path.join(tmp, "build");
        const stageDir = path.join(tmp, "stage");
        await run("cmake", ["-S", srcDir, "-B", buildDir, "-DBUILD_TESTS=OFF", "-DBUILD_LIBWASM=OFF", "-DCMAKE_BUILD_TYPE=Release"]);
        await run("cmake", ["--build", buildDir, "--target", "wasm2c", "--parallel"]);
        await Deno.mkdir(path.join(stageDir, "bin"), { recursive: true });
        await Deno.mkdir(path.join(stageDir, "include"), { recursive: true });
        await Deno.mkdir(path.join(stageDir, "share/wabt/wasm2c"), { recursive: true });
        await Deno.copyFile(path.join(buildDir, "wasm2c"), path.join(stageDir, "bin/wasm2c"));
        for (const h of ["wasm-rt.h", "wasm-rt-exceptions.h"]) {
          await Deno.copyFile(path.join(srcDir, "wasm2c", h), path.join(stageDir, "include", h));
        }
        for (const f of ["wasm-rt-impl.c", "wasm-rt-impl.h", "wasm-rt-exceptions-impl.c", "wasm-rt-mem-impl.c", "wasm-rt-mem-impl-helper.inc", "wasm-rt-impl-tableops.inc"]) {
          await Deno.copyFile(path.join(srcDir, "wasm2c", f), path.join(stageDir, "share/wabt/wasm2c", f));
        }
        await Deno.remove(root, { recursive: true }).catch(() => {});
        await Deno.rename(stageDir, root);
      }
      await Deno.remove(tmp, { recursive: true }).catch(() => {});
    }
    return { wasm2c, include, runtimeDir };
  });
}

async function zigCcWrapper(): Promise<string> {
  return await memo("zig-cc-wrapper", async () => {
    const cache = cacheDir();
    await Deno.mkdir(cache, { recursive: true });
    if (Deno.build.os === "windows") {
      const zigBin = (await run("where", ["zig"])).trim().split(/\r?\n/)[0].trim();
      const wrapper = path.join(cache, "zig-cc.cmd");
      await Deno.writeTextFile(wrapper, `@echo off\r\n"${zigBin}" cc %*\r\n`);
      return wrapper;
    }
    const zigBin = (await run("which", ["zig"])).trim();
    const wrapper = path.join(cache, "zig-cc");
    await Deno.writeTextFile(wrapper, `#!/bin/sh\nexec "${zigBin}" cc "$@"\n`);
    await Deno.chmod(wrapper, 0o755);
    return wrapper;
  });
}

async function cargoTool(): Promise<{ bin: string; env: Record<string, string> }> {
  return await memo("cargo-tool", async () => {
    const [bin, rustc] = await Promise.all([
      run("rustup", ["which", "cargo"]).then((s) => s.trim()),
      run("rustup", ["which", "rustc"]).then((s) => s.trim()),
    ]);
    return { bin, env: { RUSTC: rustc } };
  });
}

type GuestWasm = { distWasm: string; wasmDigest: string };

async function compileGuestWasm(appDir: string, workspaceRoot: string, guestEnv: Record<string, string>, app: string): Promise<GuestWasm> {
  const manifest = path.join(workspaceRoot, "guest/Cargo.toml");
  const crate = /^name\s*=\s*"([^"]+)"/m.exec(await Deno.readTextFile(manifest))?.[1] ?? fail("guest/Cargo.toml names no package");
  const cargo = await cargoTool();
  const hostCc = await zigCcWrapper();
  const hostPlatform = PLATFORMS[nativePlatform()];
  const hostRust = hostPlatform?.rust.toUpperCase().replaceAll("-", "_");
  const cargoEnv: Record<string, string> = { CC: hostCc, HOST_CC: hostCc, ...cargo.env, ...guestEnv };
  if (hostRust) cargoEnv[`CARGO_TARGET_${hostRust}_LINKER`] = hostCc;
  await run(cargo.bin, ["build", "--release", "--locked", "--target", "wasm32-unknown-unknown", "--manifest-path", manifest], undefined, cargoEnv);
  const meta = JSON.parse(await run(cargo.bin, ["metadata", "--format-version", "1", "--no-deps", "--manifest-path", manifest], undefined, cargoEnv)) as { target_directory: string };
  const builtWasm = path.join(meta.target_directory, "wasm32-unknown-unknown", "release", `${crate.replaceAll("-", "_")}.wasm`);
  const wasmBytes = await Deno.readFile(builtWasm);
  const mod = new WebAssembly.Module(wasmBytes);
  const imports = WebAssembly.Module.imports(mod);
  if (imports.length > 0) {
    fail(`guest ${crate} is not import-free: ${imports.map((i) => `${i.module}.${i.name}`).join(", ")}`);
  }
  const wasmDir = path.join(appDir, "dist", "wasm");
  await Deno.mkdir(wasmDir, { recursive: true });
  const distWasm = path.join(wasmDir, `${app}.wasm`);
  await Deno.writeFile(distWasm, wasmBytes);
  const wasmDigest = await sha256Hex(wasmBytes);
  return { distWasm, wasmDigest };
}

async function compileGuestObjects({ distWasm, wasmDigest }: GuestWasm, platform: Platform, work: string): Promise<string[]> {

  const tools = await wabt();
  const guestC = path.join(work, "guest.c");
  const cUnits: [string, string, string[]][] = [
    [guestC, path.join(work, "guest_mod.o"), ["-w"]],
    [path.join(tools.runtimeDir, "wasm-rt-impl.c"), path.join(work, "wasm-rt-impl.o"), ["-w"]],
    [path.join(tools.runtimeDir, "wasm-rt-mem-impl.c"), path.join(work, "wasm-rt-mem-impl.o"), ["-w"]],
    [path.join(tools.runtimeDir, "wasm-rt-exceptions-impl.c"), path.join(work, "wasm-rt-exceptions-impl.o"), ["-w"]],
    [path.join(here, "host/guest.c"), path.join(work, "guest_host.o"), ["-Wall", "-Wextra", "-Werror"]],
  ];
  const objs = cUnits.map(([, dst]) => dst);
  const hostBytes = await Deno.readFile(path.join(here, "host/guest.c"));
  const hostDigest = await sha256Hex(hostBytes);
  const stamp = `${wasmDigest}:${hostDigest}\n`;
  const stampPath = path.join(work, "guest.sha256");
  const allExist = (await Promise.all(objs.map(exists))).every(Boolean);
  if (allExist && await exists(stampPath) && (await Deno.readTextFile(stampPath)) === stamp) {
    return objs;
  }

  await run(tools.wasm2c, [distWasm, "-o", guestC, "--module-name=pronto_guest"]);

  const flags = ["-DWASM_RT_USE_MMAP=0", "-DWASM_RT_USE_SEGUE=0", "-DWASM_RT_MAX_CALL_STACK_DEPTH=8192"];
  const inc = ["-I", tools.include, "-I", tools.runtimeDir, "-I", work];
  const pic = platform.os === "windows" ? [] : ["-fPIC"];
  const baseCc = ["cc", "-target", platform.zig, "-Os", "-ffunction-sections", "-fdata-sections", ...pic, ...flags, ...inc];

  await Promise.all(cUnits.map(([src, dst, warn]) => run("zig", [...baseCc, ...warn, "-c", src, "-o", dst])));
  await Deno.writeTextFile(stampPath, stamp);
  return objs;
}

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[i] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

async function deflateRaw(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

async function writeZip(dir: string, outFile: string): Promise<void> {
  const names: string[] = [];
  for await (const e of Deno.readDir(dir)) {
    if (e.isFile) names.push(e.name);
  }
  names.sort();
  const enc = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;
  for (const name of names) {
    const raw = await Deno.readFile(path.join(dir, name));
    const comp = await deflateRaw(raw);
    const crc = crc32(raw);
    const nameBytes = enc.encode(name);

    const lfh = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(lfh.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 8, true);
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0x0021, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, comp.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, nameBytes.length, true);
    lfh.set(nameBytes, 30);
    localParts.push(lfh, comp);

    const cdh = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(cdh.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 0x0314, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 8, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x0021, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, comp.length, true);
    cv.setUint32(24, raw.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(38, (0o100755 << 16) >>> 0, true);
    cv.setUint32(42, offset, true);
    cdh.set(nameBytes, 46);
    cdParts.push(cdh);

    offset += lfh.length + comp.length;
  }
  const cd = concatBytes(cdParts);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, names.length, true);
  ev.setUint16(10, names.length, true);
  ev.setUint32(12, cd.length, true);
  ev.setUint32(16, offset, true);
  await Deno.writeFile(outFile, concatBytes([...localParts, cd, eocd]));
}

type BuildContext = {
  appDir: string;
  emitted: { name?: string; watches: boolean; state?: unknown; charts: Record<string, unknown> };
  workspace: { root: string; abiEnv: Record<string, string>; guestEnv: Record<string, string> };
  abiManifest: string;
  crate: string;
  app: string;
  hasGuest: boolean;
  cargo: { bin: string; env: Record<string, string> };
};

async function prepareContext(appDir: string): Promise<BuildContext> {
  const emitted = JSON.parse(await Deno.readTextFile(path.join(appDir, ".pronto/charts.json"))) as { name?: string; watches: boolean; state?: unknown; charts: Record<string, unknown> };
  const workspace = await resolveCargoWorkspace(appDir);
  const abiManifest = path.join(workspace.root, "abi/Cargo.toml");
  const crate = /^name\s*=\s*"([^"]+)"/m.exec(await Deno.readTextFile(abiManifest))?.[1] ?? fail("abi/Cargo.toml names no package");
  const app = emitted.name ?? path.basename(path.resolve(appDir));
  const [hasGuest, cargo] = await Promise.all([
    exists(path.join(workspace.root, "guest/Cargo.toml")),
    cargoTool(),
  ]);
  return { appDir, emitted, workspace, abiManifest, crate, app, hasGuest, cargo };
}

async function buildTarget(ctx: BuildContext, guestWasm: GuestWasm | undefined, name: string): Promise<{ binary: string; utilities: string[] }> {
  const platform = PLATFORMS[name] ?? fail(`no platform ${name}; one of ${Object.keys(PLATFORMS).join(", ")}`);
  const { appDir, emitted, workspace, abiManifest, crate, app, hasGuest, cargo } = ctx;

  const uv = await libuv(platform);
  const abiEnv = { ...cargo.env, ...workspace.abiEnv };
  await run(cargo.bin, ["build", "--release", "--locked", "--target", platform.rust, "--manifest-path", abiManifest], undefined, abiEnv);
  const metadata = JSON.parse(await run(cargo.bin, ["metadata", "--format-version", "1", "--no-deps", "--manifest-path", abiManifest], undefined, abiEnv)) as { target_directory: string };
  const library = path.join(metadata.target_directory, platform.rust, "release", `lib${crate.replaceAll("-", "_")}.a`);

  const work = path.join(metadata.target_directory, "pronto-cli", app, name);
  await Deno.mkdir(work, { recursive: true });
  const utilities = Object.keys(emitted.charts).sort();
  await Deno.writeTextFile(
    path.join(work, "options.zig"),
    `pub const watches = ${emitted.watches};\npub const state = ${emitted.state !== undefined};\npub const app_name = ${JSON.stringify(app)};\npub const utilities: []const []const u8 = &.{ ${utilities.map((u) => JSON.stringify(u)).join(", ")} };\n`,
  );
  const host = path.join(work, "host.o");
  const pic = platform.os === "windows" ? [] : ["-fPIC"];
  // `zig build-exe` keeps libc's functions written in Zig whether called or
  // not; linked by `zig cc`, libc is an archive and only what is called stays.
  await run("zig", [
    "build-obj", "-OReleaseSmall", "-fsingle-threaded", "-fno-unwind-tables", ...pic, "-target", platform.zig, "-lc",
    "--dep", "options", `-Mroot=${path.join(here, "host/main.zig")}`, `-Moptions=${path.join(work, "options.zig")}`,
    `-femit-bin=${host}`,
  ]);
  const shim = path.join(work, "uv.o");
  await run("zig", ["cc", "-target", platform.zig, "-Os", "-ffunction-sections", "-fdata-sections", ...pic, "-I", uv.include, "-c", path.join(here, "host/uv.c"), "-o", shim]);

  // A program that declares entities links SQLite and the host's state.c.
  const stateObjs: string[] = [];
  if (emitted.state !== undefined) {
    const db = await sqlite(platform);
    const glue = path.join(work, "state.o");
    await run("zig", ["cc", "-target", platform.zig, "-Os", "-ffunction-sections", "-fdata-sections", ...pic, "-Wall", "-Wextra", "-Werror", "-I", db.include, "-c", path.join(here, "host/state.c"), "-o", glue]);
    stateObjs.push(glue, ...db.objects);
  }

  const guestObjs = guestWasm ? await compileGuestObjects(guestWasm, platform, work) : [];

  const out = path.join(appDir, "dist", name);
  await Deno.mkdir(out, { recursive: true });
  const binary = path.join(out, platform.os === "windows" ? `${app}.exe` : app);
  const gc = platform.os === "macos" ? "-Wl,-dead_strip" : "-Wl,--gc-sections";
  const extraLibs = platform.os === "windows"
    ? ["-lpsapi", "-luser32", "-ladvapi32", "-liphlpapi", "-luserenv", "-lws2_32", "-ldbghelp", "-lole32", "-lshell32", "-lapi-ms-win-core-synch-l1-2-0"]
    : hasGuest ? ["-lm"] : [];
  await run("zig", ["cc", "-target", platform.zig, "-Os", host, shim, ...stateObjs, ...guestObjs, library, uv.archive, ...extraLibs, gc, "-s", "-o", binary]);
  if (platform.os !== "windows") {
    for (const u of utilities) {
      await Deno.remove(path.join(out, u)).catch((e) => { if (!(e instanceof Deno.errors.NotFound)) throw e });
      await Deno.symlink(app, path.join(out, u));
    }
  }
  return { binary, utilities };
}

export async function build(appDir: string, name: string): Promise<{ binary: string; utilities: string[] }> {
  const [result] = await buildAll(appDir, [name], 1);
  return result;
}

export async function buildAll(
  appDir: string,
  targets: string[],
  concurrency = Math.max(1, Math.min(targets.length, navigator.hardwareConcurrency || 4)),
): Promise<{ binary: string; utilities: string[] }[]> {
  if (!targets.length) return [];
  const ctx = await prepareContext(appDir);
  const rustTargets = targets.map((name) => {
    const platform = PLATFORMS[name] ?? fail(`no platform ${name}; one of ${Object.keys(PLATFORMS).join(", ")}`);
    return platform.rust;
  });
  if (ctx.hasGuest) rustTargets.push("wasm32-unknown-unknown");
  await run("rustup", ["target", "add", ...new Set(rustTargets)]);
  const guestWasm = ctx.hasGuest ? await compileGuestWasm(ctx.appDir, ctx.workspace.root, ctx.workspace.guestEnv, ctx.app) : undefined;
  return await mapBounded(targets, concurrency, (target) => buildTarget(ctx, guestWasm, target));
}

export async function packageRelease(appDir: string, targets: string[]): Promise<string[]> {
  const emitted = JSON.parse(await Deno.readTextFile(path.join(appDir, ".pronto/charts.json"))) as { name?: string };
  const app = emitted.name ?? path.basename(path.resolve(appDir));
  const releaseDir = path.join(appDir, "dist", "release");
  await Deno.remove(releaseDir, { recursive: true }).catch((e) => { if (!(e instanceof Deno.errors.NotFound)) throw e });
  await Deno.mkdir(releaseDir, { recursive: true });
  const assets: string[] = [];
  for (const target of targets) {
    const platform = PLATFORMS[target];
    if (platform?.os === "windows") {
      const archive = `${app}-${target}.zip`;
      await writeZip(path.join(appDir, "dist", target), path.join(releaseDir, archive));
      assets.push(archive);
    } else {
      const archive = `${app}-${target}.tar.gz`;
      await run("tar", ["-czf", path.join(releaseDir, archive), "-C", path.join(appDir, "dist", target), "."], undefined, { ...Deno.env.toObject(), COPYFILE_DISABLE: "1" });
      assets.push(archive);
    }
  }
  const wasm = path.join(appDir, "dist", "wasm", `${app}.wasm`);
  if (await exists(wasm)) {
    const name = `${app}.wasm`;
    await Deno.copyFile(wasm, path.join(releaseDir, name));
    assets.push(name);
  }
  assets.sort();
  const lines = await Promise.all(assets.map(async (name) => `${await sha256Hex(await Deno.readFile(path.join(releaseDir, name)))}  ${name}`));
  await Deno.writeTextFile(path.join(releaseDir, "checksums.txt"), lines.join("\n") + "\n");
  return [...assets, "checksums.txt"].map((name) => path.join(releaseDir, name));
}

if (import.meta.main) {
  const args = Deno.args.slice();
  const appDir = path.resolve(args.shift() ?? fail("usage: build.ts <appDir> [--target <platform> | --all] [--package]"));
  let targets = [nativePlatform()];
  let pack = false;
  while (args.length) {
    const flag = args.shift();
    if (flag === "--target") targets = [args.shift() ?? fail("--target takes a platform")];
    else if (flag === "--all") targets = Object.keys(PLATFORMS);
    else if (flag === "--package") pack = true;
    else fail(`unknown flag ${flag}`);
  }
  const built = await buildAll(appDir, targets);
  for (const { binary, utilities } of built) {
    console.error(`build: ${binary}, ${(await Deno.stat(binary)).size} bytes: ${utilities.join(", ")}`);
  }
  if (pack) {
    const files = await packageRelease(appDir, targets);
    for (const f of files) {
      console.error(`package: ${f}, ${(await Deno.stat(f)).size} bytes`);
    }
  }
}
