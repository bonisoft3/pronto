// What the SQL and proto passes decline to read, and why. Inspection is
// default-on, so every case here is one where something is NOT read: the set a
// mistake would silently widen.

import { assertEquals } from "jsr:@std/assert@1";
import { fileURLToPath } from "node:url";
import { findings as sqlFindings, RETAINED_RLS_FLOOR_SHA256, retainedFloorSkip, withheld as sqlWithheld } from "./check-sql.ts";
import { findings as protoFindings, gitInput, holdsProto, withheld as protoWithheld } from "./check-proto.ts";

Deno.test("only a sql-kind hatch withholds SQL", () => {
  // A container hatch withholds a service, and a proto hatch a proto; neither
  // says anything about what squawk may read.
  const skip = sqlWithheld({
    vendored: { kind: "container", note: "a hand-written service" },
    legacy: { kind: "sql", files: ["services/database/sql/legacy.sql"], note: "predates the vocabulary" },
    api: { kind: "proto", files: ["hatch/vendor.proto"], note: "a vendored proto" },
  });
  assertEquals([...skip.keys()], ["services/database/sql/legacy.sql"]);
});

Deno.test("retained mecha 003_rls.sql floor is skipped only when unmodified", async () => {
  const dir = await Deno.makeTempDir({ prefix: "withheld-rls-" });
  try {
    await Deno.mkdir(`${dir}/services/database/sql`, { recursive: true });
    const mechaRls = new URL("../../apps/realworld/services/database/sql/003_rls.sql", import.meta.url);
    const bytes = await Deno.readFile(mechaRls).catch(async () =>
      await Deno.readFile(new URL("../../apps/snapcards/migrations/baseline/003_rls.sql", import.meta.url))
    );
    await Deno.writeFile(`${dir}/services/database/sql/003_rls.sql`, bytes);
    const skip = await retainedFloorSkip(dir, [{ name: "003_rls.sql", src: "services/database/sql/003_rls.sql" }]);
    assertEquals(skip.has("services/database/sql/003_rls.sql"), true);
    await Deno.writeTextFile(`${dir}/services/database/sql/003_rls.sql`, "-- edited\n");
    const edited = await retainedFloorSkip(dir, [{ name: "003_rls.sql", src: "services/database/sql/003_rls.sql" }]);
    assertEquals(edited.has("services/database/sql/003_rls.sql"), false);
    assertEquals(RETAINED_RLS_FLOOR_SHA256.length, 64);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("the domain rule is forgiven only in the file pronto derives", () => {
  const reported = [
    { file: "/app/.pronto/database/migrations/004_types.sql", line: 9, rule_name: "ban-create-domain-with-constraint", message: "m" },
    { file: "/app/services/database/sql/011_owner.sql", line: 2, rule_name: "ban-create-domain-with-constraint", message: "m" },
  ];
  const found = sqlFindings(reported, "/app");
  assertEquals(found.length, 1);
  assertEquals(found[0].path, "services/database/sql/011_owner.sql");
});

Deno.test("the domain rule is also forgiven when 004_types.sql is pinned as a baseline rawMigration", () => {
  const reported = [
    { file: "/app/migrations/baseline/004_types.sql", line: 9, rule_name: "ban-create-domain-with-constraint", message: "m" },
    { file: "/app/migrations/baseline/005_create_tables.sql", line: 2, rule_name: "ban-create-domain-with-constraint", message: "m" },
  ];
  const found = sqlFindings(reported, "/app", [
    { name: "004_types.sql", src: "migrations/baseline/004_types.sql" },
    { name: "005_create_tables.sql", src: "migrations/baseline/005_create_tables.sql" },
  ]);
  assertEquals(found.length, 1);
  assertEquals(found[0].path, "migrations/baseline/005_create_tables.sql");
});

Deno.test("only a proto-kind hatch withholds a proto", () => {
  const skip = protoWithheld({
    legacy: { kind: "sql", files: ["services/database/sql/legacy.sql"], note: "sql" },
    api: { kind: "proto", files: ["hatch/vendor.proto"], note: "a vendored proto" },
  });
  assertEquals([...skip.keys()], ["hatch/vendor.proto"]);
});

Deno.test("the git input carries a subdir in a monorepo and none at a repo root", () => {
  // The same emitted buf.yaml has to compare correctly in this repo and in the
  // one copybara gives the app, where the app IS the root.
  assertEquals(gitInput("/r/.git", "apps/realworld/", "main"), "/r/.git#branch=main,subdir=apps/realworld");
  assertEquals(gitInput("/r/.git", "", "main"), "/r/.git#branch=main");
});

const run = (cwd: string) =>
  new Deno.Command("deno", {
    args: ["run", "-A", fileURLToPath(new URL("./check-proto.ts", import.meta.url)), cwd],
    env: { CI: "true" },
    stdout: "piped",
    stderr: "piped",
  }).output();

Deno.test("a tree with no repository is refused, a repository with no commits is an answer", async () => {
  // These two absences fail `rev-parse --verify HEAD` identically — both exit
  // 128 — so reading that alone reported "no history" about a tree that was
  // never a checkout, and the pass went green having compared nothing. Only the
  // second is genuinely nothing-to-compare-against.
  const root = await Deno.makeTempDir({ prefix: "pronto-norepo-" });
  try {
    const bare = await run(root);
    assertEquals(bare.success, false);
    assertEquals(new TextDecoder().decode(bare.stderr).includes("is not in a git repository"), true);

    await new Deno.Command("git", { args: ["init", "-q"], cwd: root }).output();
    const fresh = await run(root);
    assertEquals(fresh.success, true);
    assertEquals(new TextDecoder().decode(fresh.stdout).trim(), "[]");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("an app the branch holds no proto of is an answer", async () => {
  // buf's git input names the app's subdir on the branch, and a new app's
  // subdir is not there: buf failed to read the input and the pass went red
  // before the app was ever merged.
  const root = await Deno.makeTempDir({ prefix: "pronto-newapp-" });
  const git = (...args: string[]) =>
    new Deno.Command("git", { args: ["-c", "user.name=t", "-c", "user.email=t@t", ...args], cwd: root }).output();
  try {
    await git("init", "-q", "-b", "main");
    await Deno.writeTextFile(`${root}/README`, "");
    await git("add", "README");
    await git("commit", "-q", "-m", "root");
    await Deno.mkdir(`${root}/apps/fresh/schema`, { recursive: true });
    await Deno.writeTextFile(`${root}/apps/fresh/schema/entities.proto`, 'syntax = "proto3";\n');
    const out = await run(`${root}/apps/fresh`);
    assertEquals(out.success, true, new TextDecoder().decode(out.stderr));
    assertEquals(new TextDecoder().decode(out.stdout).trim(), "[]");
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("an app whose branch holds a proto is compared", async () => {
  // ls-tree reads a pathspec literally, never as a glob, so asking it for
  // '*.proto' found nothing on any branch and buf breaking ran for no app.
  const root = await Deno.makeTempDir({ prefix: "pronto-held-" });
  const git = (...args: string[]) =>
    new Deno.Command("git", { args: ["-c", "user.name=t", "-c", "user.email=t@t", ...args], cwd: root }).output();
  try {
    await git("init", "-q", "-b", "main");
    await Deno.mkdir(`${root}/apps/held/schema`, { recursive: true });
    await Deno.mkdir(`${root}/apps/bare`, { recursive: true });
    await Deno.writeTextFile(`${root}/apps/held/schema/entities.proto`, 'syntax = "proto3";\n');
    await Deno.writeTextFile(`${root}/apps/bare/README`, "");
    await git("add", ".");
    await git("commit", "-q", "-m", "root");
    assertEquals(await holdsProto(`${root}/apps/held`, "main"), true);
    assertEquals(await holdsProto(`${root}/apps/bare`, "main"), false);
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("a buf line that carries no file:line is still reported", () => {
  // Losing it would turn a complaint buf made into a clean verdict.
  const found = protoFindings("something buf said without a position");
  assertEquals(found.length, 1);
  assertEquals(found[0].severity, "error");
});

Deno.test("lint leaves the checkout untouched when the comparison ref exists only on origin", async () => {
  const remote = await Deno.makeTempDir({ prefix: "pronto-remote-" });
  const local = await Deno.makeTempDir({ prefix: "pronto-local-" });
  try {
    const gitRun = (cwd: string, ...args: string[]) =>
      new Deno.Command("git", { args, cwd, stdout: "null", stderr: "null" }).output();

    await gitRun(remote, "init", "-q", "-b", "main");
    await gitRun(remote, "config", "user.name", "Test");
    await gitRun(remote, "config", "user.email", "test@example.com");
    await Deno.writeTextFile(`${remote}/test.txt`, "base\n");
    await gitRun(remote, "add", ".");
    await gitRun(remote, "commit", "-q", "-m", "init");

    await gitRun(remote, "checkout", "-q", "-b", "pr-branch");
    await Deno.writeTextFile(`${remote}/test.txt`, "pr change\n");
    await gitRun(remote, "commit", "-q", "-a", "-m", "pr");

    await gitRun(local, "init", "-q");
    await gitRun(local, "remote", "add", "origin", remote);
    await gitRun(local, "fetch", "--depth=1", "origin", "pr-branch:pr-branch");
    await gitRun(local, "checkout", "-q", "pr-branch");

    const check = await new Deno.Command("deno", {
      args: ["run", "-A", fileURLToPath(new URL("./check-proto.ts", import.meta.url)), local, "main"],
      env: { CI: "true" },
      stdout: "piped",
      stderr: "piped",
    }).output();

    assertEquals(check.success, false);
    assertEquals(new TextDecoder().decode(check.stderr).includes("missing local comparison ref"), true);
    const verifyMain = await new Deno.Command("git", {
      args: ["rev-parse", "--verify", "main^{commit}"],
      cwd: local,
      stdout: "null",
      stderr: "null",
    }).output();
    assertEquals(verifyMain.success, false);
  } finally {
    await Deno.remove(remote, { recursive: true });
    await Deno.remove(local, { recursive: true });
  }
});

