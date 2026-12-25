import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { join } from "node:path";
import { copyJsfb, repo, writer } from "./testdata/writer-fixture.ts";

Deno.test("Pronto check gates retain consumer rules and track test fixtures", async () => {
  const app = await Deno.makeTempDir({
    dir: join(repo, "apps"),
    prefix: ".check-test-",
  });
  const decoder = new TextDecoder();
  // A nested frontend must not inherit the outer Bayt leaf's dispatch identity.
  const commandEnv = Object.fromEntries(
    Object.entries(Deno.env.toObject()).filter(([name]) =>
      !name.startsWith("SAYT_") && !name.startsWith("BAYT_")
    ),
  );
  async function run(args: string[], success = true): Promise<string> {
    const result = await new Deno.Command("mise", {
      args: ["tool-stub", join(repo, "plugins/sayt/nu.toml"), ...args],
      cwd: app,
      clearEnv: true,
      env: {
        ...commandEnv,
        MISE_TRUSTED_CONFIG_PATHS: repo,
      },
      stdout: "piped",
      stderr: "piped",
    }).output();
    const output = decoder.decode(result.stdout) +
      decoder.decode(result.stderr);
    assertEquals(result.success, success, output);
    return output;
  }
  try {
    // The scratch app has no published schema, independent of the enclosing checkout.
    const init = await new Deno.Command("git", { cwd: app, args: ["init", "-q", "-b", "main"] }).output();
    assert(init.success, decoder.decode(init.stderr));
    await copyJsfb(app);
    await Deno.mkdir(join(app, "pronto"), { recursive: true });
    await Deno.writeTextFile(
      join(app, "pronto/config.cue"),
      `package prontoproject
pronto: say: say: {
  build: rulemap: {builtin: stop: false, custom: {priority: 1, cmds: [{do: "print build-extension"}]}}
  test: keep_going: true
  integrate: rulemap: {
    common: cmds: [{do: "print common-extension"}]
    local: {platform: "host", cmds: [{do: "print host-extension"}]}
    container: {platform: "compose", cmds: [{do: "error make {msg: 'compose on host'}"}]}
  }
  lint: rulemap: custom: {priority: -1, cmds: [{do: "print lint-extension"}]}
  test: rulemap: custom: {priority: -1, cmds: [{do: "print test-extension"}]}
}
`,
    );
    const build = await new Deno.Command(Deno.execPath(), {
      args: [
        "run",
        "--config",
        join(repo, "plugins/pronto/deno.json"),
        "--allow-all",
        writer,
        ".",
      ],
      cwd: app,
      env: { ...Deno.env.toObject(), MISE_TRUSTED_CONFIG_PATHS: repo },
      stdout: "piped",
      stderr: "piped",
    }).output();
    assert(build.success, decoder.decode(build.stderr));
    await run([
      "-I",
      join(repo, "plugins/sayt"),
      "-c",
      `use ${repo}/plugins/bayt/stacks/sayt/auto-bayt.nu; auto-bayt`,
    ]);
    const checks = await Deno.readTextFile(join(app, ".bayt/checks.yaml"));
    assertStringIncludes(checks, "lint-extension");
    assertStringIncludes(checks, "test-extension");
    assertStringIncludes(checks, "check-proto.ts");
    assertStringIncludes(checks, "check-facts.ts");
    assert(!checks.includes("bayt:test"), checks);
    const publicConfig = await Deno.readTextFile(join(app, ".say.json"));
    assertStringIncludes(publicConfig, "bayt-task lint --generate");
    assertStringIncludes(publicConfig, "bayt-task test --generate");
    assert(!publicConfig.includes("lint-extension"), publicConfig);

    // Returning from Bayt on a warm stack must still dispatch shared and host
    // checks. Running a generated Compose rule here would require Docker.
    const host = JSON.parse(publicConfig).say.integrate.rulemap.host.cmds[0].do;
    const warmHost = await run([
      "-I",
      join(repo, "plugins/sayt"),
      "-c",
      `def --wrapped bayt-task [...args] { print stack-hit }
       $env.SAYT_PLATFORM = "host"
       ${host.replace("^mise install", "null")}`,
    ]);
    assertStringIncludes(warmHost, "stack-hit");
    assertStringIncludes(warmHost, "common-extension");
    assertStringIncludes(warmHost, "host-extension");

    await run([join(repo, "plugins/sayt/sayt.nu"), "setup"]);
    assertStringIncludes(
      await run([join(repo, "plugins/sayt/sayt.nu"), "build"]),
      "build-extension",
    );
    assertStringIncludes(publicConfig, '"keep_going": true');
    await Deno.writeTextFile(
      join(app, "pronto/config.cue"),
      '\npronto: say: say: test: rulemap: added: {priority: -1, cmds: [{do: "print fresh-check"}]}\n',
      { append: true },
    );
    assertStringIncludes(
      await run([join(repo, "plugins/sayt/sayt.nu"), "test"]),
      "fresh-check",
    );

    // Checks are generated cache outputs; dispatch fixtures must enter through authored rules.
    await Deno.writeTextFile(
      join(app, "pronto/config.cue"),
      "package prontoproject\npronto: say: " + JSON.stringify({
        say: {
          build: { do: "null" },
          lint: {
            copies: [["tests/copy-a.txt", "tests/copy-b.txt"]],
            rulemap: {
              "auto-cue": { priority: -2 },
              dispatch: {
                priority: -1,
                stop: true,
                cmds: [
                  { do: '"lint-one" | save -f .task/lint-one' },
                  { do: '"lint-two" | save -f .task/lint-two' },
                ],
              },
            },
          },
          test: {
            rulemap: {
              dispatch: {
                priority: -100,
                stop: true,
                cmds: [{
                  do:
                    'if (open --raw tests/input.txt | str trim) == "fail" { error make {msg: "fixture failure"} }; open --raw tests/input.txt | save -f .task/test-result',
                }],
              },
            },
          },
          launch: {
            rulemap: {
              dispatch: {
                priority: -100,
                stop: true,
                cmds: [
                  { do: '"prepared" | save -f .task/launch-prepared' },
                  {
                    use: join(app, "tests/capture-args.nu").replaceAll(
                      "\\",
                      "/",
                    ),
                    do: "capture-args launch",
                  },
                ],
              },
            },
          },
          integrate: {
            rulemap: {
              dispatch: {
                priority: -100,
                stop: true,
                cmds: [{ do: "nu tests/capture-args.nu integrate" }],
              },
            },
          },
        },
      }),
    );
    await Deno.writeTextFile(
      join(app, "fixture-build.cue"),
      'package jsfb\nbuild: project: targets: lint: state: globs: [".task/lint-one", ".task/lint-two"]\n',
    );
    await Deno.mkdir(join(app, "tests"), { recursive: true });
    const input = join(app, "tests/input.txt");
    await Deno.writeTextFile(input, "first");
    await Deno.writeTextFile(join(app, "tests/copy-a.txt"), "same");
    await Deno.writeTextFile(join(app, "tests/copy-b.txt"), "same");
    const gate = (verb: string, success = true, args: string[] = []) =>
      run([join(repo, "plugins/sayt/sayt.nu"), verb, ...args], success);
    const firstLint = await gate("lint");
    assertStringIncludes(firstLint, "bayt:generate");
    assertStringIncludes(firstLint, "bayt:lint");
    assertEquals(
      await Deno.readTextFile(join(app, ".task/lint-one")),
      "lint-one",
    );
    assertEquals(
      await Deno.readTextFile(join(app, ".task/lint-two")),
      "lint-two",
    );
    await Deno.remove(join(app, ".task/lint-one"));
    await gate("lint");
    assertEquals(
      await Deno.readTextFile(join(app, ".task/lint-one")),
      "lint-one",
    );
    await Deno.writeTextFile(join(app, "tests/copy-b.txt"), "different");
    const drift = await gate("lint", false);
    assertStringIncludes(drift, "bayt:lint");
    assertStringIncludes(drift, "differs from");
    await Deno.writeTextFile(join(app, "tests/copy-b.txt"), "same");
    await gate("lint");
    assertEquals(
      await Deno.readTextFile(join(app, ".task/lint-one")),
      "lint-one",
    );
    await gate("test");
    assertEquals(
      await Deno.readTextFile(join(app, ".task/test-result")),
      "first",
    );
    await gate("test");
    await Deno.writeTextFile(input, "second");
    await gate("test");
    assertEquals(
      await Deno.readTextFile(join(app, ".task/test-result")),
      "second",
    );

    await Deno.writeTextFile(
      join(app, "tests/capture-args.nu"),
      `export def --wrapped main [verb: string, ...args] {
  if "--fail" in $args { error make {msg: "action failure"} }
  $args | to json | save -f ($".task/($verb)-args.json")
}
`,
    );
    const actionArgs = ["--watch", "--target", "a target with spaces"];
    await gate("launch", true, actionArgs);
    const launchArgs = join(app, ".task/launch-args.json");
    assertEquals(JSON.parse(await Deno.readTextFile(launchArgs)), actionArgs);
    await Deno.remove(launchArgs);
    await gate("launch", true, actionArgs);
    assertEquals(JSON.parse(await Deno.readTextFile(launchArgs)), actionArgs);
    const integrateArgs = ["--no-cache", "--progress", "plain"];
    await gate("integrate", true, integrateArgs);
    assertEquals(
      JSON.parse(
        await Deno.readTextFile(join(app, ".task/integrate-args.json")),
      ),
      integrateArgs,
    );
    const cachedArgs = ["--progress", "plain"];
    await gate("integrate", true, cachedArgs);
    const warm = await gate("integrate", true, cachedArgs);
    assertStringIncludes(warm, "bayt:integrate-action:default");
    assert(!warm.includes("task-leaf integrate"), warm);
    await Deno.writeTextFile(input, "integration edit");
    assertStringIncludes(await gate("integrate", true, cachedArgs), "task-leaf integrate");
    assertStringIncludes(await gate("integrate", true, integrateArgs), "task-leaf integrate");
    assertStringIncludes(await gate("integrate", true, integrateArgs), "task-leaf integrate");
    assertStringIncludes(
      await gate("integrate", false, ["--fail"]),
      "action failure",
    );

    await Deno.writeTextFile(input, "fail");
    assertStringIncludes(await gate("test", false), "fixture failure");
    assertEquals(
      await Deno.readTextFile(join(app, ".task/test-result")),
      "second",
    );
  } finally {
    await Deno.remove(app, { recursive: true });
  }
});
