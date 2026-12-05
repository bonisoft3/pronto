import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { cue, edgeTargets, emitFiles, K8S_DEPLOYMENT, paymentProgram } from "./effects-fixtures.ts";

const BUILT = '{activate: "", dockerfile: {from: name: "alpine:3.22"}, compose: {}}';
const program = (bridge: string, transport = BUILT) =>
  paymentProgram().replace(
    'sink: {origin: "https://api.acquirer.example", idempotent: true}',
    'sink: {bridge: "fetch", idempotent: false}\n      reentry: "repeat"',
  ) +
  `\napp: capabilities: hatches: transport: {kind: "container", note: "a native transport"}\napp: state: bridges: fetch: ${bridge}\n` +
  `_cluster: surface: targets: transport: ${transport}\n`;

type Manifest = { data: { effects: Record<string, { bridge?: unknown }> } };
type Config = { data: { deployments: Record<string, { effects?: Record<string, unknown> }> } };

Deno.test("an effect through a bridge is reached where the bridge runs: its simulator in the dev deployment, no release yet", async () => {
  const bare = await emitFiles(program('{container: "transport"}')) as unknown as Record<string, Manifest & Config>;
  // Each deployment's sink is its section's; the manifest names none.
  assertEquals(bare["services/airlock/effects.json"].data.effects.charge.bridge, undefined);
  assertEquals(bare["config.json"].data.deployments.dev.effects, { charge: { bridge: "fetch", deployed: false } });
  const simulated = await emitFiles(program('{container: "transport", simulator: dockerfile: from: name: "alpine:3.22"}').replace("targets: []", 'targets: ["docker"]')) as unknown as Record<string, Config>;
  assertEquals(simulated["config.json"].data.deployments.dev.effects, { charge: { bridge: "fetch", url: "${BRIDGE_FETCH_URL:-http://transport:8080}" } });
  assertEquals(simulated["config.json"].data.deployments.docker.effects, { charge: { bridge: "fetch", deployed: false } });
});

Deno.test("a bridge on docker needs its appliance form, and one on a target that lowers none is refused", async () => {
  const bare = await cue(["export", "-", "-e", "out"], program('{container: "transport", targets: ["docker"]}'));
  assert(!bare.success, "a bridge on docker without an appliance form was accepted");
  assertStringIncludes(bare.stderr, "appliance");
  const gcp = await cue(["export", "-", "-e", "out"], program('{container: "transport", targets: ["gcp"]}'));
  assert(!gcp.success, "a bridge on gcp, whose airlock has no daprd, was accepted");
  assertStringIncludes(gcp.stderr, "bridges.fetch.targets");
  const held = await cue(["export", "-", "-e", "out"], program('{container: "transport", targets: ["docker"], appliance: {srcs: ["/bin/fetch"], command: ["/bin/fetch"]}}'));
  assert(!held.success, "a bridge served on the appliance door's port 8080 was accepted");
  assertStringIncludes(held.stderr, "appliance port is one the docker appliance");
  const docker = await cue(["export", "-", "-e", "out"], program('{container: "transport", targets: ["docker"], appliance: {srcs: ["/bin/fetch"], command: ["/bin/fetch", "--listen", "127.0.0.1:8090"], port: 8090}}'));
  assert(docker.success, docker.stderr);
});


// Cloudflare ships the image the publish builds from the container's
// Dockerfile, so the bridge needs no appliance form and a container that only
// pulls an image has nothing to ship.
Deno.test("a bridge on cloudflare needs a built container and no appliance form", async () => {
  for (const targets of ['["cloudflare"]', '["docker", "cloudflare"]']) {
    const built = await cue(["export", "-", "-e", "out"], program(`{container: "transport", targets: ${targets}, appliance: {srcs: ["/bin/fetch"], command: ["/bin/fetch", "--listen", "127.0.0.1:8090"], port: 8090}}`));
    assert(built.success, built.stderr);
  }
  const pulled = await cue(["export", "-", "-e", "out"], program('{container: "transport", targets: ["cloudflare"]}', '{activate: "", dockerfile: {from: null}, compose: image: "ghcr.io/example/transport:1"}'));
  assert(!pulled.success, "a bridge on cloudflare whose container pulls its image was accepted");
  assertStringIncludes(pulled.stderr, "builds no image from a Dockerfile");
  const sized = await emitFiles(program('{container: "transport", targets: ["cloudflare"], instance_type: "standard-1"}')) as unknown as Record<string, { data: { bridges?: unknown } }>;
  assertEquals(sized[".pronto/cluster.json"].data.bridges, [{
    name: "fetch",
    container: "transport",
    port: 8080,
    targets: ["cloudflare"],
    instance_type: "standard-1",
    build: "transport-appliance",
  }]);
  const dockerSized = await cue(["export", "-", "-e", "out"], program('{container: "transport", targets: ["docker"], instance_type: "standard-1", appliance: {srcs: ["/bin/fetch"], command: ["/bin/fetch", "--listen", "127.0.0.1:8090"], port: 8090}}'));
  assert(!dockerSized.success, "a bridge without cloudflare in targets accepted instance_type");
  assertStringIncludes(dockerSized.stderr, "instance_type");
});

// The mail action's cloudflare lowering is Email Routing, so the container a
// `cloudflare` target would ship is one nothing calls, built from a compose
// alias `docker build` cannot resolve.
Deno.test("an Activepieces bridge cannot name cloudflare", async () => {
  const activepieces = `
app: capabilities: hatches: smtp: {
  kind: "container", note: "trusted integration"
  activepieces: {
    lock: "./pieces/integrations.lock"
    pieces: mail: {local: "./pieces/mail", export: "mail"}
    actions: sendMail: {
      piece: "mail", action: "send-mail"
      inputSchema: "./pieces/mail/send.input.schema.json"
      outputSchema: "./pieces/mail/send.output.schema.json"
      fixedProps: {host: "smtp.example.test"}
      idempotencyKeyProp: "requestKey"
    }
  }
}
`;
  const mail = (bridge: string) =>
    paymentProgram().replace(
      'sink: {origin: "https://api.acquirer.example", idempotent: true}',
      'sink: {bridge: "mail", idempotent: false}\n      reentry: "unknown"',
    ) + `\napp: state: bridges: mail: ${bridge}\n` + activepieces;
  const docker = await cue(["export", "-", "-e", "out"], mail('{container: "smtp", action: "sendMail", targets: ["docker"], appliance: {srcs: ["/app"], command: ["node", "/app/main.js"], port: 8090}}'));
  assert(docker.success, docker.stderr);
  const cloudflare = await cue(["export", "-", "-e", "out"], mail('{container: "smtp", action: "sendMail", targets: ["cloudflare"]}'));
  assert(!cloudflare.success, "an Activepieces bridge on cloudflare was accepted");
  assertStringIncludes(cloudflare.stderr, "names cloudflare, where its Activepieces action runs without a container");
});

// A secret named as a bridge's binding would be the dispatcher's one name
// twice over: a Durable Object namespace and a string.
Deno.test("an effect's secret cannot take a bridge's name", async () => {
  const bridged = await cue(["export", "-", "-e", "out"], program('{container: "transport"}').replace('reentry: "repeat"', 'reentry: "repeat"\n      secrets: ["BRIDGE_FETCH"]'));
  assert(!bridged.success, "a secret named as the bridge's binding was accepted");
  assertStringIncludes(bridged.stderr, "BRIDGE_");
  const credential = (secret: string) => cue(["export", "-", "-e", "out"], paymentProgram({ effect: `sink: credential: {secret: "${secret}"}` }));
  assert((await credential("ACQUIRER_KEY")).success);
  assert(!(await credential("BRIDGE_FETCH_URL")).success, "a credential named as a bridge's mesh address was accepted");
});

// A release tells an effect's secret from the airlock's wiring by name: one
// named as the wiring would be written into a manifest as wiring.
Deno.test("an effect's secret cannot take the airlock's own environment's name", async () => {
  for (const secret of ["BLOB_URL", "PORT", "ORIGIN", "PRONTO_DEPLOYMENT", "AIRLOCK_DIR", "MESH_URL", "DATABASE_URL", "PGPASSWORD", "PGOPTIONS", "AIRLOCK_APP_DIR", "BAYT_LOCAL_WORK_DIR", "SAYT_PLATFORM", "HTTPS_PROXY", "DENO_DIR", "LD_PRELOAD", "PATH", "RCLONE_SECRET_KEY", "REDIS_URL", "OIDC_GOOGLE_CLIENT_ID"]) {
    const wired = await cue(["export", "-", "-e", "out"], program('{container: "transport"}').replace('reentry: "repeat"', `reentry: "repeat"\n      secrets: ["${secret}"]`));
    assert(!wired.success, `a secret named ${secret} was accepted`);
    assertStringIncludes(wired.stderr, `invalid value "${secret}"`);
  }
});

// An app released on cloudflare may reach a bridge: one naming cloudflare runs
// there as a container, and one that does not settles its effects failed at
// run time as not deployed (container-bridges.md#Targets), so neither is a
// compile error.
Deno.test("an app on cloudflare compiles with a bridge whether or not the bridge runs there", async () => {
  const onCloudflare = (bridge: string) => program(bridge).replace("targets: []", 'targets: ["cloudflare"]').replace("clocks: []", 'clocks: ["cloudflare"]');
  const runs = await cue(["export", "-", "-e", "out"], onCloudflare('{container: "transport", targets: ["cloudflare"]}'));
  assert(runs.success, runs.stderr);
  const settles = await cue(["export", "-", "-e", "out"], onCloudflare('{container: "transport", targets: ["docker"], appliance: {srcs: ["/bin/fetch"], command: ["/bin/fetch", "--listen", "127.0.0.1:8090"], port: 8090}}'));
  assert(settles.success, settles.stderr);
});

// A tier's sink on cloudflare may be another bridge than the dev tier's: the
// edge calls that one.
Deno.test("a cloudflare deployment's bridge is the one its layers name", async () => {
  const code = program('{container: "transport", simulator: dockerfile: from: name: "alpine:3.22"}')
    .replace('sink: {bridge: "fetch", idempotent: false}', "sink: idempotent: false")
    .replace("targets: []", 'targets: ["cloudflare"]').replace("clocks: []", 'clocks: ["cloudflare"]') +
    'app: meta: tiers: {dev: effects: charge: sink: bridge: "fetch", production: effects: charge: sink: bridge: "remote"}\n' +
    'app: state: bridges: remote: {container: "relay", targets: ["cloudflare"]}\n' +
    `app: capabilities: hatches: relay: {kind: "container", note: "a relay on the edge"}\n_cluster: surface: targets: relay: ${BUILT}\n`;
  const files = await emitFiles(code);
  assertEquals((await edgeTargets(files)).charge, { kind: "container", bridge: "remote", binding: "BRIDGE_REMOTE" });
  // A layer's bridge its deployment's target does not run is refused, where
  // a per-target map's settled not deployed in every release.
  const unrun = await cue(["export", "-", "-e", "out"], code.replace('production: effects: charge: sink: bridge: "remote"', 'production: effects: charge: sink: bridge: "fetch"').replace(/app: state: bridges: remote: .*\n/, ""));
  assert(!unrun.success, "a production layer reaching a bridge cloudflare does not run was accepted");
  assertStringIncludes(unrun.stderr, "deployment cloudflare reaches bridge fetch for effect charge on cloudflare, which fetch does not name in its targets");
});

// An effect whose sink only the dev tier's layer names a bridge is settled by
// that bridge where it does not run: the dev deployment without its
// simulator.
Deno.test("an effect bridged on the dev tier alone is settled not deployed where the bridge has no simulator", async () => {
  type Emitted = Record<string, { data: { deployments: Record<string, { effects?: Record<string, unknown> }> } }>;
  const stood = (bridge: string) =>
    cue(["export", "-", "-e", "out", "--out", "json"],
      paymentProgram().replace(
        'sink: {origin: "https://api.acquirer.example", idempotent: true}',
        "sink: idempotent: true",
      ) + `\napp: meta: tiers: dev: effects: charge: sink: bridge: "fetch"\napp: capabilities: hatches: transport: {kind: "container", note: "a native transport"}\napp: state: bridges: fetch: ${bridge}\n_cluster: surface: targets: transport: ${BUILT}\n`,
    );
  const bare = await stood('{container: "transport"}');
  assert(!bare.success, "a dev layer reaching a bridge with no simulator was accepted");
  assertStringIncludes(bare.stderr, "deployment dev reaches bridge fetch for effect charge, which has no simulator");
  const simulated = await stood('{container: "transport", simulator: dockerfile: from: name: "alpine:3.22"}');
  assert(simulated.success, simulated.stderr);
  assertEquals((JSON.parse(simulated.stdout) as Emitted)["config.json"].data.deployments.dev.effects, { charge: { bridge: "fetch", url: "${BRIDGE_FETCH_URL:-http://transport:8080}" } });
});

// k8s runs the container's own image as a Deployment the airlock's daprd
// calls by the container's name, as cloudflare runs it as a Cloudflare
// Container: built from its Dockerfile as `<container>-appliance`, its own
// process the image's.
Deno.test("a bridge on k8s ships its built container, which the daprd there reaches by name", async () => {
  type Emitted = Record<string, { data: { effects?: Record<string, { bridge?: unknown }>; bridges?: unknown; deployments?: Record<string, { effects?: unknown }>; targets?: Record<string, unknown> } }>;
  const k8s = await emitFiles(program('{container: "transport", targets: ["k8s"]}').replace("targets: []", 'targets: ["k8s"]') + K8S_DEPLOYMENT) as unknown as Emitted;
  assertEquals(k8s[".pronto/cluster.json"].data.bridges, [{ name: "fetch", container: "transport", port: 8080, targets: ["k8s"], build: "transport-appliance" }]);
  assertEquals(k8s["config.json"].data.deployments!.k8s.effects, { charge: { bridge: "fetch", url: "${BRIDGE_FETCH_URL:-http://transport:8080}" } });
  assert((k8s["bayt.json"].data.targets as Record<string, unknown>)["transport-appliance"] !== undefined, "the k8s release has no target to bake the bridge's image from");
  const pulled = await cue(["export", "-", "-e", "out"], program('{container: "transport", targets: ["k8s"]}', '{activate: "", dockerfile: {from: null}, compose: image: "ghcr.io/example/transport:1"}'));
  assert(!pulled.success, "a bridge on k8s whose container pulls its image was accepted");
  assertStringIncludes(pulled.stderr, "names k8s but its container transport builds no image from a Dockerfile");
  const commanded = await cue(["export", "-", "-e", "out"], program('{container: "transport", targets: ["k8s"]}', '{activate: "", dockerfile: {from: name: "alpine:3.22"}, compose: command: ["fetch"]}'));
  assert(!commanded.success, "a bridge on k8s whose process only compose runs was accepted");
  assertStringIncludes(commanded.stderr, "names k8s but its container transport sets compose.command");
  const placed = await cue(["export", "-", "-e", "out"], program('{container: "transport", targets: ["k8s"]}', '{activate: "", dockerfile: {from: name: "alpine:3.22"}, compose: working_dir: "/srv"}'));
  assert(!placed.success, "a bridge on k8s whose directory only compose states was accepted");
  assertStringIncludes(placed.stderr, "names k8s but its container transport sets compose.working_dir");
  const empty = await cue(["export", "-", "-e", "out"], program('{container: "transport", targets: ["k8s"]}', '{activate: "", dockerfile: {from: name: "alpine:3.22"}, compose: {volumes: [], privileged: false}}'));
  assert(empty.success, empty.stderr);
});

// A k8s deployment's sink is its layers': an origin for production over a
// bridge on the dev tier, as an app keeps simulators for launch and the
// vendor's API on its clusters. A production layer reaching on k8s a bridge
// k8s does not run would settle not deployed in every release there.
Deno.test("a k8s deployment's sink is its layers'", async () => {
  const layered = (production: string) => program('{container: "transport", simulator: dockerfile: from: name: "alpine:3.22"}').replace(
    'sink: {bridge: "fetch", idempotent: false}',
    "sink: idempotent: false",
  ).replace("targets: []", 'targets: ["docker", "k8s"]') + K8S_DEPLOYMENT + `app: meta: tiers: {dev: effects: charge: sink: bridge: "fetch", production: effects: charge: sink: ${production}}\n`;
  const origin = await emitFiles(layered('origin: "https://api.acquirer.example"')) as unknown as Record<string, Config>;
  const deployments = origin["config.json"].data.deployments;
  assertEquals(deployments.k8s.effects, { charge: { origin: "https://api.acquirer.example" } });
  assertEquals(deployments.docker.effects, { charge: { origin: "https://api.acquirer.example" } });
  assertEquals(deployments.dev.effects, { charge: { bridge: "fetch", url: "${BRIDGE_FETCH_URL:-http://transport:8080}" } });
  const unreached = await cue(["export", "-", "-e", "out"], layered('bridge: "fetch"'));
  assert(!unreached.success, "an effect reaching on k8s a bridge k8s does not run was accepted");
  assertStringIncludes(unreached.stderr, "reaches bridge fetch for effect charge on");
});
