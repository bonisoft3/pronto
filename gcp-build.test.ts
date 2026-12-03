import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { delimiter } from "node:path";
import { fileURLToPath } from "node:url";

async function mockGcloud(bin: string) {
  const script = `${bin}/gcloud-mock.ts`;
  await Deno.writeTextFile(script, `
const args = Deno.args[0] === "--quiet" ? Deno.args.slice(1) : Deno.args;
const state = Deno.env.get("MOCK_STATE");
if (Deno.env.get("MOCK_CALLS")) {
  await Deno.writeTextFile(Deno.env.get("MOCK_CALLS")!, args.join(" ") + "\\n", { append: true });
} else if (args.slice(0, 3).join(" ") === "artifacts docker images") {
  const tag = args[4].split(":").at(-1)!;
  if (tag.startsWith("src-")) {
    try { await Deno.stat(state + "/" + tag); }
    catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      console.error("NOT_FOUND");
      Deno.exit(1);
    }
  }
  console.log(Deno.env.get("MOCK_DIGEST"));
} else if (args.slice(0, 3).join(" ") === "artifacts docker tags") {
  await Deno.writeTextFile(state + "/" + args[5].split(":").at(-1), "");
} else if (args.slice(0, 2).join(" ") === "projects describe") {
  console.log("123456");
} else if (args.slice(0, 2).join(" ") === "builds submit") {
  await Deno.copyFile(args[2], state + "/source.tgz");
  await Deno.copyFile(args[4], state + "/cloudbuild.yaml");
  await Deno.writeTextFile(state + "/builds", "build\\n", { append: true });
  console.log("build-id");
} else {
  console.error("unexpected gcloud call: " + args.join(" "));
  Deno.exit(1);
}
`);
  const deno = Deno.execPath();
  if (Deno.build.os === "windows") {
    await Deno.writeTextFile(`${bin}/gcloud.cmd`, `@"${deno}" run --no-config -A "${script}" %*\r\n`);
  } else {
    const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
    await Deno.writeTextFile(`${bin}/gcloud`, `#!/bin/sh\nexec ${quote(deno)} run --no-config -A ${quote(script)} "$@"\n`, { mode: 0o755 });
  }
}

Deno.test("Cloud Build archives monorepo app files and reuses only matching sources", async () => {
  const root = await Deno.makeTempDir({ prefix: "pronto-gcp-build-" });
  const app = `${root}/repo/apps/example`;
  const bin = `${root}/bin`;
  const state = `${root}/state`;
  const digest = `sha256:${"a".repeat(64)}`;
  const run = async (cmd: string, args: string[], cwd = app) => {
    const result = await new Deno.Command(cmd, {
      args, cwd, env: { PATH: `${bin}${delimiter}${Deno.env.get("PATH")}`, MOCK_STATE: state, MOCK_DIGEST: digest },
      stdout: "piped", stderr: "piped",
    }).output();
    assertEquals(result.success, true, new TextDecoder().decode(result.stderr));
    return new TextDecoder().decode(result.stdout);
  };
  try {
    await Deno.mkdir(app, { recursive: true });
    await Deno.mkdir(bin);
    await Deno.mkdir(state);
    await Deno.writeTextFile(`${app}/compose.yaml`, "services: {}\n");
    await Deno.writeTextFile(`${app}/input.txt`, "first\n");
    await mockGcloud(bin);
    await run("git", ["init", "-q", `${root}/repo`]);
    await run("git", ["add", "."]);
    const build = fileURLToPath(new URL("./gcp/build.nu", import.meta.url));
    const command = `use ${JSON.stringify(build)} [push-images]; push-images ${JSON.stringify(app)} {project: "fixture", registry: "us-central1-docker.pkg.dev/fixture/pronto", tag: "release"} example [database migrate schema] | to json`;
    assertStringIncludes(await run("nu", ["-c", command]), digest);
    const archive = await run("tar", ["-tzf", `${state}/source.tgz`]);
    assertStringIncludes(archive, "input.txt");
    assertStringIncludes(archive, ".pronto-schema.bake.json");
    assertEquals(await Deno.readTextFile(`${state}/builds`), "build\n");
    assertStringIncludes(await run("nu", ["-c", command]), "reusing them");
    assertEquals(await Deno.readTextFile(`${state}/builds`), "build\n");
    await Deno.writeTextFile(`${app}/input.txt`, "changed without a commit\n");
    await run("nu", ["-c", command]);
    assertEquals(await Deno.readTextFile(`${state}/builds`), "build\nbuild\n");
    if (Deno.build.os !== "windows") {
      await Deno.chmod(`${app}/input.txt`, 0o755);
      await run("nu", ["-c", command]);
      assertEquals(await Deno.readTextFile(`${state}/builds`), "build\nbuild\nbuild\n");
    }
    const verify = fileURLToPath(new URL("./gcp/verify.nu", import.meta.url));
    await run("nu", ["-c", `use ${JSON.stringify(verify)} [start-drivers]; start-drivers ${JSON.stringify(app)} {project: "fixture", region: "us-central1", service: "example-rc", registry: "us-central1-docker.pkg.dev/fixture/pronto"}`]);
    const config = `${state}/cloudbuild.yaml`;
    const script = await run("nu", ["-c", `open ${JSON.stringify(config)} | get steps.0.args.1 | str replace -a '$$' '$'`]);
    assertStringIncludes(await Deno.readTextFile(config), "https://example-rc-123456.us-central1.run.app");
    assertStringIncludes(script, "waiting for the service");
    await Deno.writeTextFile(`${state}/drivers.sh`, script);
    await run("sh", ["-n", `${state}/drivers.sh`]);

    // Non-ASCII paths (`git ls-files -z`), unstaged deletions, and empty gitlink
    // directories (`ls -l -D`) archive cleanly instead of C-quoting or crashing.
    const sub = `${root}/sub`;
    await Deno.mkdir(sub);
    await run("git", ["init", "-q", sub], sub);
    await Deno.writeTextFile(`${sub}/s.txt`, "sub\n");
    await Deno.mkdir(`${sub}/.certs`);
    await Deno.writeTextFile(`${sub}/.certs/localhost-key.pem`, "private-key\n");
    await run("git", ["add", "."], sub);
    await run("git", ["-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "-m", "init"], sub);
    await Deno.writeTextFile(`${app}/.gitignore`, "*.local\n");
    await Deno.writeTextFile(`${app}/old`, "was-a-file\n");
    await Deno.writeTextFile(`${app}/café.txt`, "utf8\n");
    if (Deno.build.os !== "windows") {
      await Deno.writeTextFile(`${app}/line1\nline2.txt`, "nl\n");
    }
    await Deno.writeTextFile(`${app}/deleted.txt`, "gone\n");
    await run("git", ["-c", "protocol.file.allow=always", "submodule", "-q", "add", sub, "submod"]);
    await Deno.remove(`${app}/submod`, { recursive: true });
    await Deno.mkdir(`${app}/submod`);
    await run("git", ["add", ".gitignore", "old", "café.txt", "deleted.txt"]);
    await run("git", ["-c", "user.email=a@b", "-c", "user.name=a", "commit", "-q", "-m", "track-old"]);
    await Deno.remove(`${app}/old`);
    await Deno.mkdir(`${app}/old`);
    await Deno.writeTextFile(`${app}/old/keep.txt`, "kept\n");
    await Deno.writeTextFile(`${app}/old/keys.local`, "secret\n");
    await Deno.mkdir(`${app}/services/api/.certs`, { recursive: true });
    await Deno.writeTextFile(`${app}/services/api/.certs/localhost-key.pem`, "nested-private-key\n");
    await Deno.remove(`${app}/deleted.txt`);
    const beforeSub = (await Deno.readTextFile(`${state}/builds`)).split("\n").filter(Boolean).length;
    await run("nu", ["-c", command]);
    const specialArchive = await run("tar", ["-tzf", `${state}/source.tgz`]);
    assertStringIncludes(specialArchive.normalize("NFC"), "café.txt");
    assertStringIncludes(specialArchive, "old/keep.txt");
    assertEquals(specialArchive.includes("keys.local"), false);
    assertEquals(specialArchive.includes(".certs"), false);
    assertStringIncludes(specialArchive, "submod/");
    // Populating or editing files inside a submodule must invalidate source-key.
    await run("git", ["clone", "-q", sub, `${app}/submod/tmp`]);
    for (const entry of [".git", ".certs", "s.txt"]) {
      await Deno.rename(`${app}/submod/tmp/${entry}`, `${app}/submod/${entry}`);
    }
    await Deno.remove(`${app}/submod/tmp`, { recursive: true });
    await run("nu", ["-c", command]);
    const afterPopulate = (await Deno.readTextFile(`${state}/builds`)).split("\n").filter(Boolean).length;
    assertEquals(afterPopulate, beforeSub + 2);
    await Deno.writeTextFile(`${app}/submod/s.txt`, "sub-edited\n");
    await run("nu", ["-c", command]);
    const afterSubEdit = (await Deno.readTextFile(`${state}/builds`)).split("\n").filter(Boolean).length;
    assertEquals(afterSubEdit, beforeSub + 3);
    const subArchive = await run("tar", ["-tzf", `${state}/source.tgz`]);
    assertStringIncludes(subArchive, "submod/s.txt");
    assertEquals(subArchive.includes("submod/.git"), false);
    assertEquals(subArchive.includes(".certs"), false);
    if (Deno.build.os !== "windows") {
      await Deno.mkdir(`${app}/linked_dir`);
      await Deno.writeTextFile(`${app}/linked_dir/leaked.txt`, "tracked-in-index\n");
      await run("git", ["add", "linked_dir/leaked.txt"]);
      await Deno.remove(`${app}/linked_dir`, { recursive: true });
      const outside = `${root}/outside`;
      await Deno.mkdir(outside);
      await Deno.writeTextFile(`${outside}/leaked.txt`, "outside-secret\n");
      await Deno.symlink(outside, `${app}/linked_dir`);
      await run("nu", ["-c", command]);
      const symArchive = await run("tar", ["-tzf", `${state}/source.tgz`]);
      assertStringIncludes(symArchive, "linked_dir");
      assertEquals(symArchive.includes("linked_dir/leaked.txt"), false);
    }
    await run("nu", ["-c", `use ${JSON.stringify(verify)} [start-drivers]; start-drivers ${JSON.stringify(app)} {project: "fixture", region: "us-central1", service: "example-rc", registry: "us-central1-docker.pkg.dev/fixture/pronto"}`]);
    const verifyArchive = await run("tar", ["-tzf", `${state}/source.tgz`]);
    assertStringIncludes(verifyArchive.normalize("NFC"), "café.txt");
    assertStringIncludes(verifyArchive, "old/keep.txt");
    assertEquals(verifyArchive.includes("keys.local"), false);
    assertEquals(verifyArchive.includes(".certs"), false);
    assertStringIncludes(verifyArchive, "submod/s.txt");
    if (Deno.build.os !== "windows") {
      assertEquals(verifyArchive.includes("linked_dir/leaked.txt"), false);
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("deleting a preview invalidates its infrastructure setup cache", async () => {
  const root = await Deno.makeTempDir({ prefix: "pronto-gcp-delete-" });
  try {
    await mockGcloud(root);
    const release = fileURLToPath(new URL("./gcp/release.nu", import.meta.url));
    const result = await new Deno.Command("nu", {
      args: ["-c", `source ${JSON.stringify(release)}; delete-preview {project: "fixture", region: "us-central1", service: "app-rc", preview: "rc", names: {job: "app-rc-initdb", migrateJob: "app-rc-migrate", instance: "app-rc-db", clock: "app-rc-clock", secrets: {PASSWORD: "app-rc-password"}}}`],
      env: { PATH: `${root}${delimiter}${Deno.env.get("PATH")}`, MOCK_CALLS: `${root}/calls` },
      stdout: "piped", stderr: "piped",
    }).output();
    assertEquals(result.success, true, new TextDecoder().decode(result.stderr));
    const calls = await Deno.readTextFile(`${root}/calls`);
    assertStringIncludes(calls, "secrets delete app-rc-password --project fixture");
    assertStringIncludes(calls, "secrets delete app-rc-setup --project fixture");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});
