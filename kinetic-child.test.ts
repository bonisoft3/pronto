// A Cortex `via: "kinetic"` child (cortex.cue #KineticActor), held by #App
// (`_cortexRefusal`, one sentence per violation) and carried to the terminal in
// shell.yaml's `kinetic`. Each refusal is asserted by its sentence, so a
// fixture failing elsewhere does not pass as the refusal under test.
import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { APP_USER, cue, emitFiles } from "./effects-fixtures.ts";

const actor = ({ engine = "race", sound = "voice", presenter = "painter", bindings = `{up: ["ArrowUp", "gamepad:axis:1:-"]}`, pause = `["Escape"]` } = {}) => `{
      via: "kinetic"
      handler: "shell/handlers/run.js"
      engine: "${engine}"
      sound: "${sound}"
      presenter: "${presenter}"
      bindings: ${bindings}
      seats: [{up: ["KeyW"]}, {up: ["ArrowUp"]}]
      menu: {up: ["ArrowUp", "gamepad:axis:1:-"], confirm: ["Enter"]}
      pause: ${pause}
    }`;

const google = [{ urls: "stun:stun.l.google.com:19302" }];
const preparation = (target: {dockerfile: {epilogue: string[]}}) => {
  const match = target.dockerfile.epilogue[0].match(/printf '%s' '(.+)' > \/prepare-request.json/);
  if (!match) throw new Error("target carries no preparation request");
  return JSON.parse(match[1]);
};

const program = ({ child = actor(), markup = `<main data-live="run"><div data-kinetic="race" data-on-milestone="run"></div></main>`, targets = "[]", statics = "[]", durability = "tab" } = {}) => `
package test

import "github.com/bonisoft3/pronto"

app: pronto.#App & {
  meta: {
    ${targets.includes("k8s") ? `deployments: k8s: {target: "k8s", tier: "production", domain: "app.example"}` : ""}
    name: "test-kinetic"
    description: "test"
    ir: sha256: ""
    targets: ${targets}
    clocks: []
    decisions: {}
    tests: {}
  }
  state: {
    entities: Run: {
      table: "run"
      durability: "${durability}"
      fields: [
        {name: "id", type: "string", pk: true},
        {name: "seed", type: "int32"},
      ]
    }
    entities: {${durability == "tab" ? "" : APP_USER}}
    cortex: root: {
      config: {id: "root", initial: "arena", states: arena: {meta: screen: "arena", invoke: [{src: "race"}]}}
      setup: actors: race: ${child}
    }
  }
  capabilities: {hatches: {}, vendored: painter: {
    isolation: "agent"
    ports: {reads: [], raises: {}}
    scripts: []
    src: "shell/engine/present.js"
    files: ["shell/engine/present.js"]
    note: "paints the race"
  }}
  surface: {
    screens: arena: {
      title: "Arena"
      route: "/"
      markup: ${JSON.stringify(markup)}
      reads: [{table: "run", kind: "live", nested: false, lists: [], route: "whole", clauses: [], embeds: [], orders: []}]
      forms: []
      states: []
    }
    engines: {
      race: {src: "shell/engine/engine.js", note: "the race"}
      voice: {src: "shell/engine/sound.js", role: "sound", note: "its sound"}
    }
    handlers: {}
    design: {colors: {primary: "#111111", secondary: "#555555", accent: "#0055aa", danger: "#aa0000", neutral: "#fafafa", surface: "#ffffff", border: "#dddddd", "surface-muted": "#efefef"}, dark: {primary: "#f5f5f5", secondary: "#aaaaaa", accent: "#66aaff", danger: "#ff6666", neutral: "#111111", surface: "#1a1a1a", border: "#333333", "surface-muted": "#242424"}, shell: nav: "topbar"}
    flows: {}
  }
}

_terminal: (pronto.#DefaultTerminal & {code: app}).out
_cluster: (pronto.#DefaultCluster & {code: app, statics: ${statics}}).out
_loop: (pronto.#DefaultLoop & {code: app, terminal: _terminal, cluster: _cluster}).out
_build: (pronto.#DefaultBuild & {code: app, loop: _loop, cluster: _cluster, terminal: _terminal}).out
out: (pronto.#emit & {
  code:     app
  cluster:  _cluster
  terminal: _terminal
  loop:     _loop
  build:    _build
}).files
`;

async function refused(code: string, sentence: string) {
  const res = await cue(["vet", "-c", "-"], code);
  assertEquals(res.success, false, `vet passed where the refusal was: ${sentence}`);
  assertStringIncludes(res.stderr, sentence);
}

Deno.test("a kinetic child passes, and shell.yaml carries its graphs, presenter and mappers", async () => {
  const vet = await cue(["vet", "-c", "-"], program());
  assertEquals(vet.success, true, vet.stderr);
  const files = await emitFiles(program()) as unknown as Record<string, { data: { kinetic: unknown } }>;
  assertEquals(files[".pronto/shell/index.json"].data.kinetic, {
    race: {
      engine: "shell/engines/race.json",
      sound: "shell/engines/voice.json",
      presenter: "painter",
      bindings: { up: ["ArrowUp", "gamepad:axis:1:-"] },
      seats: [{ up: ["KeyW"] }, { up: ["ArrowUp"] }],
      menu: { up: ["ArrowUp", "gamepad:axis:1:-"], confirm: ["Enter"] },
      pause: ["Escape"],
    },
  });
  assertEquals(files["shell/handlers/race.js"], undefined, "a kinetic child composes no handler over a machine");
});

Deno.test("a kinetic child names a declared engine, sound role and presenter", async () => {
  await refused(program({ child: actor({ engine: "voice" }) }), "root.arena: no engine voice races the kinetic child race");
  await refused(program({ child: actor({ engine: "nobody" }) }), "root.arena: no engine nobody races the kinetic child race");
  await refused(program({ child: actor({ sound: "race" }) }), "root.arena: no sound role race voices the kinetic child race");
  await refused(program({ child: actor({ presenter: "nobody" }) }), "root.arena: no presenter nobody paints the kinetic child race");
});

// An action polls a motion as a number and every other key as a press, so one
// bound to both would hand commandOf either.
Deno.test("a kinetic child's car binds the mouse's buttons beside its keys and a motion alone, and nothing else binds the mouse", async () => {
  const bound = await cue(["vet", "-c", "-"], program({ child: actor({ bindings: `{fire: ["ControlLeft", "mouse:button:0"], look: ["mouse:motion:x"]}` }) }));
  assertEquals(bound.success, true, bound.stderr);
  for (const child of [
    actor({ bindings: `{look: ["mouse:motion:x", "ArrowLeft"]}` }),
    actor({ bindings: `{look: ["mouse:motion:z"]}` }),
    actor({ bindings: `{fire: ["mouse:left"]}` }),
    actor({ pause: `["Escape", "mouse:button:2"]` }),
    // The mapper's vendor reads these of any pointer, a finger's too.
    actor({ pause: `["mouse1"]` }),
    actor({ bindings: `{fire: ["Mouse2"]}` }),
  ]) assertEquals((await cue(["vet", "-c", "-"], program({ child }))).success, false, child);
});

Deno.test("a kinetic child's screen mounts it", async () => {
  await refused(program({ markup: `<main data-live="run"></main>` }), `root.arena: no data-kinetic=\\"race\\" mounts the kinetic child on its screen`);
});

Deno.test("cortex states support hierarchical sub-states and intent transitions", async () => {
  const hierarchicalProgram = (invokeSrc = "race") => program().replace(
    'states: arena: {meta: screen: "arena", invoke: [{src: "race"}]}',
    `states: arena: {
          meta: screen: "arena"
          initial: "idle"
          states: {
            idle: {
              on: {"intent:start": "racing"}
            }
            racing: {
              invoke: [{src: "${invokeSrc}"}]
              on: {"intent:stop": "idle"}
            }
          }
        }`,
  );
  const res = await cue(["vet", "-c", "-"], hierarchicalProgram("race"));
  assertEquals(res.success, true, res.stderr);
  await refused(hierarchicalProgram("ghost"), "root.arena: the setup implements no actor ghost");
});

Deno.test("host and image staging place split seeds beside the index until release preparation", async () => {
  const source = program({ statics: "_terminal.surface.statics" }) + '\napp: state: entities: Run: seed: [{id: "first", seed: 1}]\n';
  const files = await emitFiles(source);
  const seed = ".pronto/shell/seed/run.jsonl";
  const project = files[".pronto/bayt/project.json"].data as { files: { "serving.json": { inputs: { file: string; target: string }[] } } };
  assertEquals(project.files["serving.json"].inputs.filter(input => input.file === seed).map(input => input.target), [`/srv/${seed}`]);
  const image = files[".pronto/bayt/targets/served-source.json"].data as { dockerfile: { epilogue: string[] } };
  assertEquals(image.dockerfile.epilogue.join("\n").includes(`'/app/${seed}' '/served/${seed}'`), true);
});

// STUN is the release target's, never the app's (distribution's #IceServers):
// a dev or CI stack gathers host candidates only, so no test reaches a server
// outside it, and a release that lost its list would still duel on one network
// and fail only between two homes.
Deno.test("each release target writes its own ICE servers, and a dev or CI stack none", async () => {
  const files = await emitFiles(program({ targets: '["cloudflare", "docker"]', statics: "_terminal.surface.statics", durability: "server" }));
  // deno-lint-ignore no-explicit-any
  const data = (name: string) => (files[name] as unknown as { data: any }).data;
  assertEquals(data(".pronto/shell/index.json").iceServers, [], "the config every stack reads names none");
  const named: string[] = [];
  const walk = (value: unknown, at: string[]) => {
    if (typeof value === "string" && value.includes("--ice-servers")) named.push(at.join("."));
    else if (value !== null && typeof value === "object") for (const [k, v] of Object.entries(value)) walk(v, [...at, k]);
  };
  walk(files, []);
  // The deployment named after its target runs that target's rule.
  assertEquals(named.sort(), [
    ".pronto/bayt/project.json.data.files.checks.yaml.say.release.rulemap.cloudflare.cmds.0.do",
    ".pronto/bayt/project.json.data.files.checks.yaml.say.release.rulemap.deployment-cloudflare.cmds.0.do",
    ".say.json.data.say.release.rulemap.cloudflare.cmds.0.do",
    ".say.json.data.say.release.rulemap.deployment-cloudflare.cmds.0.do",
  ], "only release@cloudflare's build and the container targets' tree name ICE servers");
  assertStringIncludes(data(".say.json").say.release.rulemap.cloudflare.cmds[0].do, ` --ice-servers '[{"urls":"stun:stun.cloudflare.com:3478"}]'`);
  const served = data(".pronto/bayt/targets/served.json");
  const servedRelease = data(".pronto/bayt/targets/served-release.json");
  const servedSource = data(".pronto/bayt/targets/served-source.json");
  const releaseDocker = data(".pronto/bayt/targets/release-docker.json");
  assertEquals(preparation(served).binding, { frames: [], precompress: true });
  assertEquals(preparation(servedRelease).binding.iceServers, google);
  for (const target of [served, servedRelease]) {
    assertEquals(target.deps, [":served-source:outs"]);
    assertEquals(target.dockerfile.copy.map((c: { from: { ref: string } }) => c.from.ref), [":served-source", ":served-source"]);
  }
  assertEquals(servedSource.dockerfile.epilogue[0].includes("prepare.ts"), false);
  assertEquals(releaseDocker.dockerfile.preamble.some((l: string) => l.includes("does not yet deploy airlock")), false, "a program without effects releases its appliance");
  const copied = releaseDocker.dockerfile.copy.filter((c: { from: { ref?: string } | null }) => c.from?.ref === ":served-release");
  assertEquals(copied.map((c: { srcs: string[]; dst: string }) => [c.srcs, c.dst]), [
    [["/served/omnishell/"], "/omnishell/"],
    [["/served/"], "/srv/"],
    [["/served.scripts"], "/etc/caddy/release-scripts"],
  ], "the image serves the release's tree and names its inline scripts");
});

// gcp and k8s bake the door over this tree (k8s/release.nu release-tree, held
// by k8s/release_test.nu), so each target alone emits it.
Deno.test("gcp and k8s each emit the container targets' tree, with Google's list", async () => {
  for (const target of ["gcp", "k8s"]) {
    const files = await emitFiles(program({ targets: `["${target}"]`, statics: "_terminal.surface.statics", durability: "server" }));
    // deno-lint-ignore no-explicit-any
    const servedRelease = files[".pronto/bayt/targets/served-release.json"] as unknown as { data: any } | undefined;
    // deno-lint-ignore no-explicit-any
    const served = files[".pronto/bayt/targets/served.json"] as unknown as { data: any } | undefined;
    assertEquals(preparation(servedRelease?.data).binding.iceServers, google, target);
    assertEquals(served?.data.dockerfile.epilogue[0].includes("--ice-servers"), false, `${target}: the dev stack's tree names none`);
  }
});

// release@k8s bakes the door from omnishell's tree, which is only whole with
// its data-plane bundle: without the gate a monorepo release failed in its
// build on interpreter/vendor/mecha-client.js.
Deno.test("a release that ships omnishell's tree first builds its bundle, k8s's among them", async () => {
  const files = await emitFiles(program({ targets: '["cloudflare", "k8s"]', statics: "_terminal.surface.statics", durability: "server" }));
  // deno-lint-ignore no-explicit-any
  const release = (files[".pronto/bayt/project.json"] as unknown as { data: any }).data.files["say.yaml"].say.release.rulemap;
  for (const platform of ["cloudflare", "k8s"]) {
    assertEquals(release[`omnishell-bundle-${platform}`].platform, platform);
    assertEquals(release[`omnishell-bundle-${platform}`].priority, -2);
  }
});
