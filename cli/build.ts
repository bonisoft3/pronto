// Builds a pronto CLI program from what write.ts wrote: one binary whose host
// (host/) runs the utility it is called as, with a link per utility beside
// it, for this platform, one named, or every one.
//
//   deno run -A plugins/pronto/cli/build.ts <appDir> [--target <platform> | --all]
//
// The program's Rust is <appDir>/abi, a staticlib exporting its utilities
// through pronto-cli-abi. A platform is one release asset, against the
// system's libc: linux-x64 and linux-arm64 (glibc 2.36), macos-arm64 and
// macos-x64. The binary lands in <appDir>/dist/<platform>/.
import * as path from "node:path";
import { fileURLToPath } from "node:url";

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
  } as Record<string, string>,
  sourceSha256: "a76cda3c174a43097863a07fc0b0c202f770f53e21806ea2636f167d1ffb1e30",
};

type Platform = { zig: string; rust: string; os: "linux" | "macos" };
export const PLATFORMS: Record<string, Platform> = {
  "linux-x64": { zig: "x86_64-linux-gnu.2.36", rust: "x86_64-unknown-linux-gnu", os: "linux" },
  "linux-arm64": { zig: "aarch64-linux-gnu.2.36", rust: "aarch64-unknown-linux-gnu", os: "linux" },
  "macos-arm64": { zig: "aarch64-macos", rust: "aarch64-apple-darwin", os: "macos" },
  "macos-x64": { zig: "x86_64-macos", rust: "x86_64-apple-darwin", os: "macos" },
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
  return path.join(Deno.env.get("XDG_CACHE_HOME") ?? path.join(Deno.env.get("HOME") ?? fail("no HOME"), ".cache"), "pronto-cli");
}

async function fetchVerified(url: string, sha256: string, label: string): Promise<Uint8Array> {
  const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
  if (digest !== sha256) fail(`${label} hashes to ${digest}, not ${sha256}`);
  return bytes;
}

/** libuv for a platform, compiled once into the cache by zig: the sources its
 * CMakeLists.txt names for the system, without CMake. */
async function libuv(platform: Platform): Promise<{ archive: string; include: string }> {
  const cache = cacheDir();
  const source = path.join(cache, `libuv-${LIBUV.version}`);
  const include = path.join(source, "include");
  const archive = path.join(cache, `libuv-${LIBUV.version}-${platform.zig}.a`);
  if (await exists(archive)) return { archive, include };
  if (!(await exists(source))) {
    await Deno.mkdir(cache, { recursive: true });
    const bytes = await fetchVerified(LIBUV.url, LIBUV.sha256, `libuv ${LIBUV.version}'s tarball`);
    const tarball = `${source}.tar.gz`;
    await Deno.writeFile(tarball, bytes);
    await run("tar", ["xzf", tarball, "-C", cache]);
  }
  const common = ["fs-poll", "idna", "inet", "random", "strscpy", "strtok", "thread-common", "threadpool", "timer", "uv-common", "uv-data-getter-setters", "version"].map((f) => `src/${f}.c`);
  const unix = ["async", "core", "dl", "fs", "getaddrinfo", "getnameinfo", "loop-watcher", "loop", "pipe", "poll", "process", "random-devurandom", "signal", "stream", "tcp", "thread", "tty", "udp", "proctitle"].map((f) => `src/unix/${f}.c`);
  const system = platform.os === "linux"
    ? { sources: ["linux", "procfs-exepath", "random-getrandom", "random-sysctl-linux"], defines: ["_GNU_SOURCE", "_POSIX_C_SOURCE=200112"] }
    : { sources: ["darwin-proctitle", "darwin", "fsevents", "bsd-ifaddrs", "kqueue", "random-getentropy"], defines: ["_DARWIN_UNLIMITED_SELECT=1", "_DARWIN_USE_64_BIT_INODE=1"] };
  const sources = [...common, ...unix, ...system.sources.map((f) => `src/unix/${f}.c`)];
  const defines = ["_FILE_OFFSET_BITS=64", "_LARGEFILE_SOURCE", ...system.defines].map((d) => `-D${d}`);
  const objects = path.join(cache, `libuv-${LIBUV.version}-${platform.zig}`);
  await Deno.mkdir(objects, { recursive: true });
  await Promise.all(sources.map((s) =>
    run("zig", ["cc", "-target", platform.zig, "-Os", "-ffunction-sections", "-fdata-sections", "-fPIC", "-w", ...defines, "-I", include, "-I", path.join(source, "src"), "-c", s, "-o", path.join(objects, path.basename(s, ".c") + ".o")], source)
  ));
  await run("zig", ["ar", "rcs", archive, ...sources.map((s) => path.join(objects, path.basename(s, ".c") + ".o"))]);
  return { archive, include };
}

/** Pinned wabt toolchain for running wasm2c and compiling its C runtime. */
async function wabt(): Promise<{ wasm2c: string; include: string; runtimeDir: string }> {
  const host = nativePlatform();
  const sha256 = WABT.assets[host];
  if (!sha256 && host !== "macos-x64") {
    fail(`no pinned wabt ${WABT.version} asset for host ${host}`);
  }
  const cache = cacheDir();
  const root = path.join(cache, `wabt-${WABT.version}-${host}`);
  const wasm2c = path.join(root, "bin/wasm2c");
  const include = path.join(root, "include");
  const runtimeDir = path.join(root, "share/wabt/wasm2c");
  if (!(await exists(wasm2c))) {
    const tmp = path.join(cache, `wabt-${WABT.version}-${host}-tmp`);
    await Deno.remove(tmp, { recursive: true }).catch(() => {});
    await Deno.mkdir(tmp, { recursive: true });
    if (sha256) {
      const name = `wabt-${WABT.version}-${host}.tar.gz`;
      const url = `https://github.com/WebAssembly/wabt/releases/download/${WABT.version}/${name}`;
      const bytes = await fetchVerified(url, sha256, `wabt ${WABT.version} (${host})`);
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
}

async function zigCcWrapper(): Promise<string> {
  const cache = cacheDir();
  await Deno.mkdir(cache, { recursive: true });
  const zigBin = (await run("which", ["zig"])).trim();
  const wrapper = path.join(cache, "zig-cc");
  await Deno.writeTextFile(wrapper, `#!/bin/sh\nexec "${zigBin}" cc "$@"\n`);
  await Deno.chmod(wrapper, 0o755);
  return wrapper;
}

async function compileGuest(appDir: string, app: string, platform: Platform, work: string): Promise<string[]> {
  const manifest = path.join(appDir, "guest/Cargo.toml");
  const crate = /^name\s*=\s*"([^"]+)"/m.exec(await Deno.readTextFile(manifest))?.[1] ?? fail("guest/Cargo.toml names no package");
  await run("rustup", ["target", "add", "wasm32-unknown-unknown"]);
  const hostCc = await zigCcWrapper();
  const hostPlatform = PLATFORMS[nativePlatform()];
  const hostRust = hostPlatform?.rust.toUpperCase().replaceAll("-", "_");
  const cargoEnv: Record<string, string> = { CC: hostCc, HOST_CC: hostCc };
  if (hostRust) cargoEnv[`CARGO_TARGET_${hostRust}_LINKER`] = hostCc;
  await run("cargo", ["build", "--release", "--locked", "--target", "wasm32-unknown-unknown", "--manifest-path", manifest], undefined, cargoEnv);
  const meta = JSON.parse(await run("cargo", ["metadata", "--format-version", "1", "--no-deps", "--manifest-path", manifest])) as { target_directory: string };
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
  const wasmDigest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", wasmBytes)), (b) => b.toString(16).padStart(2, "0")).join("");
  const hostBytes = await Deno.readFile(path.join(here, "host/guest.c"));
  const hostDigest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", hostBytes)), (b) => b.toString(16).padStart(2, "0")).join("");
  const stamp = `${wasmDigest}:${hostDigest}\n`;
  const stampPath = path.join(work, "guest.sha256");
  const allExist = (await Promise.all(objs.map(exists))).every(Boolean);
  if (allExist && await exists(stampPath) && (await Deno.readTextFile(stampPath)) === stamp) {
    return objs;
  }

  await run(tools.wasm2c, [distWasm, "-o", guestC, "--module-name=pronto_guest"]);

  const flags = ["-DWASM_RT_USE_MMAP=0", "-DWASM_RT_USE_SEGUE=0", "-DWASM_RT_MAX_CALL_STACK_DEPTH=8192"];
  const inc = ["-I", tools.include, "-I", tools.runtimeDir, "-I", work];
  const baseCc = ["cc", "-target", platform.zig, "-Os", "-ffunction-sections", "-fdata-sections", "-fPIC", ...flags, ...inc];

  await Promise.all(cUnits.map(([src, dst, warn]) => run("zig", [...baseCc, ...warn, "-c", src, "-o", dst])));
  await Deno.writeTextFile(stampPath, stamp);
  return objs;
}

export async function build(appDir: string, name: string): Promise<{ binary: string; utilities: string[] }> {
  const platform = PLATFORMS[name] ?? fail(`no platform ${name}; one of ${Object.keys(PLATFORMS).join(", ")}`);
  const emitted = JSON.parse(await Deno.readTextFile(path.join(appDir, ".pronto/charts.json"))) as { watches: boolean; charts: Record<string, unknown> };
  const crate = /^name\s*=\s*"([^"]+)"/m.exec(await Deno.readTextFile(path.join(appDir, "abi/Cargo.toml")))?.[1] ?? fail("abi/Cargo.toml names no package");
  const app = path.basename(path.resolve(appDir));

  const uv = await libuv(platform);
  // A release asset's standard library, fetched as libuv's sources are.
  await run("rustup", ["target", "add", platform.rust]);
  await run("cargo", ["build", "--release", "--locked", "--target", platform.rust, "--manifest-path", path.join(appDir, "abi/Cargo.toml")]);
  const metadata = JSON.parse(await run("cargo", ["metadata", "--format-version", "1", "--no-deps", "--manifest-path", path.join(appDir, "abi/Cargo.toml")])) as { target_directory: string };
  const library = path.join(metadata.target_directory, platform.rust, "release", `lib${crate.replaceAll("-", "_")}.a`);

  const work = path.join(metadata.target_directory, "pronto-cli", app, name);
  await Deno.mkdir(work, { recursive: true });
  await Deno.writeTextFile(path.join(work, "options.zig"), `pub const watches = ${emitted.watches};\n`);
  const host = path.join(work, "host.o");
  // `zig build-exe` keeps libc's functions written in Zig whether called or
  // not; linked by `zig cc`, libc is an archive and only what is called stays.
  await run("zig", [
    "build-obj", "-OReleaseSmall", "-fsingle-threaded", "-fno-unwind-tables", "-fPIC", "-target", platform.zig, "-lc",
    "--dep", "options", `-Mroot=${path.join(here, "host/main.zig")}`, `-Moptions=${path.join(work, "options.zig")}`,
    `-femit-bin=${host}`,
  ]);
  const shim = path.join(work, "uv.o");
  await run("zig", ["cc", "-target", platform.zig, "-Os", "-ffunction-sections", "-fdata-sections", "-fPIC", "-I", uv.include, "-c", path.join(here, "host/uv.c"), "-o", shim]);

  const hasGuest = await exists(path.join(appDir, "guest/Cargo.toml"));
  const guestObjs = hasGuest ? await compileGuest(appDir, app, platform, work) : [];

  const out = path.join(appDir, "dist", name);
  await Deno.mkdir(out, { recursive: true });
  const binary = path.join(out, app);
  const gc = platform.os === "macos" ? "-Wl,-dead_strip" : "-Wl,--gc-sections";
  const extraLibs = hasGuest ? ["-lm"] : [];
  await run("zig", ["cc", "-target", platform.zig, "-Os", host, shim, ...guestObjs, library, uv.archive, ...extraLibs, gc, "-s", "-o", binary]);
  const utilities = Object.keys(emitted.charts);
  for (const u of utilities) {
    await Deno.remove(path.join(out, u)).catch((e) => { if (!(e instanceof Deno.errors.NotFound)) throw e });
    await Deno.symlink(app, path.join(out, u));
  }
  return { binary, utilities };
}

if (import.meta.main) {
  const args = Deno.args.slice();
  const appDir = path.resolve(args.shift() ?? fail("usage: build.ts <appDir> [--target <platform>]"));
  let targets = [nativePlatform()];
  while (args.length) {
    const flag = args.shift();
    if (flag === "--target") targets = [args.shift() ?? fail("--target takes a platform")];
    else if (flag === "--all") targets = Object.keys(PLATFORMS);
    else fail(`unknown flag ${flag}`);
  }
  for (const target of targets) {
    const { binary, utilities } = await build(appDir, target);
    console.error(`build: ${binary}, ${(await Deno.stat(binary)).size} bytes: ${utilities.join(", ")}`);
  }
}
