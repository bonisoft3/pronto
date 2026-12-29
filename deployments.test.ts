import { assert, assertEquals, assertStringIncludes, assertThrows } from "@std/assert";
import { expand, expandString } from "@bonisoft3/mecha/services/airlock/expand.ts";
import { cloudflareJob, cue, edgeTargets, emitFiles, paymentProgram, renderedEndpoints } from "./effects-fixtures.ts";

type Config = { deployments: Record<string, Record<string, unknown>> };

const config = async (code: string): Promise<Config> => (await emitFiles(code))["config.json"].data as Config;

const refused = async (code: string, message: string) => {
  const res = await cue(["export", "-", "-e", "out"], code);
  assert(!res.success, `accepted, expected ${message}`);
  assertStringIncludes(res.stderr, message);
};

// The payment program reaching `fetch`, a bridge with a simulator, from the
// dev tier's stand-ins, on `targets`.
const bridged = (targets: string, extra = "") =>
  paymentProgram().replace("targets: []", `targets: ${targets}`).replace(
    'sink: {origin: "https://api.acquirer.example", idempotent: true}',
    "sink: idempotent: true",
  ) +
  `\napp: capabilities: hatches: transport: {kind: "container", note: "the acquirer, played locally"}
app: state: bridges: fetch: {container: "transport", port: 3000, simulator: dockerfile: from: name: "alpine:3.22"}
_cluster: surface: targets: transport: {activate: "", dockerfile: {from: name: "alpine:3.22"}, compose: {}}
app: meta: tiers: dev: effects: charge: sink: bridge: "fetch"
` + extra;

const conversion = `{entity: "Payment", when: "NEW.status = 'settled'", key: "NEW.id::text", person: "NEW.id::text", value: {amount: "(NEW.total * 100)::bigint::text", currency: "'BRL'"}, google: action: "123456"}`;
const sold = `
app: state: entities: Conversion: {table: "conversion", durability: "server", access: scope: "internal", fields: pronto.#conversionFields, uniques: pronto.#conversionUniques}
app: meta: ads: buy: google: {id: "AW-123", hosts: ["shop.example"], customer: "1234567890"}
app: meta: privacy: policy: {url: "https://shop.example/privacy", version: "3"}
app: meta: ads: buy: conversions: purchase: ${conversion}
app: capabilities: auth: {required: false, service: "/auth", providers: ["google", "apple"]}
`;

// snapcards.fun and its sandbox: one cloudflare asset, the acquirer's API
// from both, the sandbox with its test keys, signing in through the broker
// and, as a sandbox, reporting no purchases. The sandbox is `cloudflare`, so
// release@cloudflare runs it; production keeps its Worker by name.
const snapcards = bridged(`["cloudflare"]`, sold + `
app: meta: tiers: {
  production: effects: charge: sink: origin: "https://api.acquirer.example"
  sandbox: effects: charge: sink: origin: "https://api.acquirer.example"
}
app: meta: deployments: {
  production: {target: "cloudflare", tier: "production", domain: "snapcards.fun", ssrOrigin: "https://snapcards.fun", name: "snapcards"}
  cloudflare: {
    target: "cloudflare", tier: "sandbox", domain: "snapcards.bonisoft3.com"
    secrets: "staging.secrets.enc.yaml"
    with: {identity: {broker: "https://id.bonisoft3.com", providers: ["apple"]}}
  }
}
`).replace("clocks: []", `clocks: ["cloudflare"]`);

// #Deployments alone, over a program of no effects, with pronto's tier
// policies as #App gives them.
const evaluated = async (fields: string) => {
  const code = `package test\nimport "github.com/bonisoft3/pronto"\n_d: pronto.#Deployments & {effects: {}, bridges: {}, ai: false, aiTiers: {}, aiModels: {}, passkeys: *"signup" | "enrolled" | "step-up" | "off", exchanges: *[] | [...string], ${fields}}\n_d: meta: name: "app"\n_d: meta: tiers: (pronto.#TierDefaults & {signIn: len(_d.providers) > 0, passkeys: _d.passkeys, conversions: _d.conversions}).out\nout: _d\n`;
  const res = await cue(["export", "-", "-e", "out", "--out", "json"], code);
  assert(res.success, res.stderr);
  return JSON.parse(res.stdout) as { config: Config; violations: string[]; deployments: Record<string, { name?: string }> };
};

Deno.test("each of meta.targets no declared deployment releases to is a production deployment named after it", async () => {
  const emitted = await config(paymentProgram().replace("targets: []", `targets: ["docker", "cloudflare"]`));
  const charge = { charge: { origin: "https://api.acquirer.example" } };
  assertEquals(emitted, {
    deployments: {
      dev: { tier: "dev", target: "compose", effects: charge },
      docker: { tier: "production", target: "docker", effects: charge },
      cloudflare: { tier: "production", target: "cloudflare", effects: charge },
    },
  });
  // A target a declared deployment releases to has no shorthand one.
  const mixed = await config(snapcards.replace(`targets: ["cloudflare"]`, `targets: ["cloudflare", "docker"]`));
  assertEquals(Object.keys(mixed.deployments), ["dev", "docker", "production", "cloudflare"]);
  assertEquals([mixed.deployments.docker.tier, mixed.deployments.docker.target], ["production", "docker"]);
});

// A section is the deployment's whole configuration: a runtime takes it by
// name, with nothing to join and so nothing to disagree.
Deno.test("each deployment's section holds its whole configuration, its layers' and what every deployment shares", async () => {
  const emitted = await config(snapcards);
  const ads = { origin: "https://datamanager.googleapis.com" };
  assertEquals(Object.keys(emitted), ["deployments"]);
  assertEquals(emitted.deployments, {
    dev: {
      tier: "dev", target: "compose",
      effects: { charge: { bridge: "fetch", url: "${BRIDGE_FETCH_URL:-http://transport:3000}" }, "conversion-google-ads": { bridge: "ads", url: "${BRIDGE_ADS_URL:-http://ads-simulator:8080}" } },
      identity: { providers: [] },
      conversions: true,
    },
    production: {
      tier: "production", target: "cloudflare", domain: "snapcards.fun", ssrOrigin: "https://snapcards.fun",
      effects: { charge: { origin: "https://api.acquirer.example" }, "conversion-google-ads": ads },
      identity: { providers: ["google", "apple"] },
      conversions: true,
    },
    cloudflare: {
      tier: "sandbox", target: "cloudflare", domain: "snapcards.bonisoft3.com", secrets: "staging.secrets.enc.yaml",
      effects: { charge: { origin: "https://api.acquirer.example" }, "conversion-google-ads": null },
      identity: { providers: ["apple"], broker: "https://id.bonisoft3.com" },
      conversions: false,
    },
  });
});

// Stage 3 refused this: k8s read each effect's sink from effects.json, the
// program's per target, so a sandbox origin a layer gave a k8s deployment was
// generated and its airlock called production's. Its daprd renders its
// section's now (k8s/release.nu), as compose's does.
Deno.test("a k8s deployment's section names the sinks its layers state", async () => {
  const kube = snapcards.replace(`targets: ["cloudflare"]`, `targets: ["cloudflare", "k8s"]`).replace(`app: meta: deployments: {`, `app: meta: deployments: {\n  kube: {target: "k8s", tier: "sandbox", domain: "kube.example"}`)
    .replace(`sandbox: effects: charge: sink: origin: "https://api.acquirer.example"`, `sandbox: effects: charge: sink: origin: "https://api.sandbox.acquirer.example"`);
  const emitted = await config(kube);
  assertEquals((emitted.deployments.kube.effects as Record<string, unknown>).charge, { origin: "https://api.sandbox.acquirer.example" });
});

// The edge read effects.json's sink per target, so a sandbox origin a layer
// gave a cloudflare deployment was generated, and its Worker called
// production's. Each Worker now calls the sink its deployment's section names.
Deno.test("cloudflare deployments of one asset call the sinks their layers name", async () => {
  const files = await emitFiles(snapcards.replace(`sandbox: effects: charge: sink: origin: "https://api.acquirer.example"`, `sandbox: effects: charge: sink: origin: "https://api.sandbox.acquirer.example"`));
  assertEquals((await edgeTargets(files, "production")).charge, { kind: "origin", url: "https://api.acquirer.example" });
  assertEquals((await edgeTargets(files, "cloudflare")).charge, { kind: "origin", url: "https://api.sandbox.acquirer.example" });
  await refused(
    snapcards.replace(`  sandbox: effects: charge: sink: origin: "https://api.acquirer.example"\n`, ""),
    "deployment cloudflare names no sink for effect charge",
  );
});

// A sandbox's test orders are no purchases: its Worker's object settles its
// conversion effects not deployed and its dispatcher calls neither platform,
// whatever a run it is handed names.
Deno.test("a sandbox deployment's conversion effects settle not deployed on the edge", async () => {
  const files = await emitFiles(snapcards);
  assertEquals((await edgeTargets(files, "cloudflare"))["conversion-google-ads"], "not deployed");
  assertEquals((await edgeTargets(files, "production"))["conversion-google-ads"], { kind: "origin", url: "https://datamanager.googleapis.com" });
});

// conversions: false was emitted and nothing read it: the airlock dispatched
// by its sinks, so a sandbox reported purchases to Google.
Deno.test("a deployment sending no conversions reaches none of their sinks", async () => {
  const emitted = await config(snapcards);
  assertEquals(emitted.deployments.cloudflare.conversions, false);
  assertEquals((emitted.deployments.cloudflare.effects as Record<string, unknown>)["conversion-google-ads"], null);
  assertEquals((emitted.deployments.production.effects as Record<string, unknown>)["conversion-google-ads"], { origin: "https://datamanager.googleapis.com" });
  assertEquals(await renderedEndpoints({ "config.json": { data: emitted } }, { PRONTO_DEPLOYMENT: "cloudflare" }), { charge: "https://api.acquirer.example" });
});

Deno.test("a tier and a deployment stating one fact apart are refused, naming both", async () => {
  const apart = snapcards.replace(`providers: ["apple"]}`, `providers: ["apple"]}, effects: charge: sink: origin: "https://other.acquirer.example"`);
  await refused(apart, "deployment cloudflare: tiers.sandbox states effects.charge.sink.origin");
  await refused(apart, "and deployments.cloudflare.with states");
});

// The compose stack and the docker appliance read their deployment's sink
// from config.json, so the program need not name one for docker; a
// deployment that reads it and names none would dial nothing.
Deno.test("a deployment reading config.json takes its sink from its layers, and one naming none is refused", async () => {
  const layered = (tiers: string) => paymentProgram().replace("targets: []", `targets: ["docker"]`)
    .replace('sink: {origin: "https://api.acquirer.example", idempotent: true}', "sink: idempotent: true") + `app: meta: tiers: {${tiers}}\n`;
  const both = await config(layered(`dev: effects: charge: sink: origin: "https://sandbox.acquirer.example", production: effects: charge: sink: origin: "https://api.acquirer.example"`));
  assertEquals([both.deployments.dev.effects, both.deployments.docker.effects], [{ charge: { origin: "https://sandbox.acquirer.example" } }, { charge: { origin: "https://api.acquirer.example" } }]);
  await refused(layered(`production: effects: charge: sink: origin: "https://api.acquirer.example"`), "deployment dev names no sink for effect charge");
  await refused(layered(`dev: effects: charge: sink: origin: "https://sandbox.acquirer.example"`), "deployment docker names no sink for effect charge");
});

// A tier-only sink fell through to the program's on sink.targets, dropped
// without a word.
Deno.test("a layer's sink names exactly one of origin, bridge and ai, and a tier only beside ai", async () => {
  const layered = (sink: string) => snapcards.replace(`  sandbox: effects: charge: sink: origin: "https://api.acquirer.example"`, `  sandbox: effects: charge: sink: ${sink}`);
  await refused(layered(`tier: "cheap"`), "tiers.sandbox: effect charge's sink names none of origin, bridge and ai: a layer's sink names exactly one");
  await refused(layered(`{origin: "https://api.sandbox.acquirer.example", bridge: "fetch"}`), "tiers.sandbox: effect charge's sink names more than one of origin, bridge and ai");
  await refused(layered(`{origin: "https://api.sandbox.acquirer.example", tier: "cheap"}`), "tiers.sandbox: effect charge's sink names an AI tier and no ai");
});

Deno.test("an effect every deployment shares may be restated by a layer, never changed", async () => {
  const shared = paymentProgram().replace("targets: []", `targets: ["docker"]`);
  const restated = await config(shared + `app: meta: tiers: production: effects: charge: sink: origin: "https://api.acquirer.example"\n`);
  assertEquals(restated.deployments.docker.effects, { charge: { origin: "https://api.acquirer.example" } });
  await refused(shared + `app: meta: tiers: production: effects: charge: sink: origin: "https://sandbox.acquirer.example"\n`, `deployment docker: effect charge's sink is the program's {\\"origin\\":\\"https://api.acquirer.example\\"}, which every deployment shares, and its layers state {\\"origin\\":\\"https://sandbox.acquirer.example\\"}`);
  await refused(shared + `app: meta: tiers: dev: effects: charge: sink: ai: "text"\n`, `deployment dev: effect charge's sink is the program's {\\"origin\\":\\"https://api.acquirer.example\\"}, which every deployment shares, and its layers state {\\"tier\\":\\"cheap\\",\\"ai\\":\\"text\\"}`);
});

// sink.targets and origin: {secret} were per-axis maps beside the layers: a
// per-target sink is a deployment's or a tier's now, and an origin from the
// environment a reference in one.
Deno.test("a sink varies by layer alone", async () => {
  await refused(paymentProgram().replace('idempotent: true}', 'idempotent: true, targets: docker: bridge: "fetch"}'), "app.state.effects.charge.sink.targets: field not allowed");
  await refused(paymentProgram().replace('origin: "https://api.acquirer.example"', 'origin: {secret: "ACQUIRER_ORIGIN"}'), "app.state.effects.charge.sink.origin");
});

Deno.test("a deployment's target is one of meta.targets, and dev is the dev deployment's", async () => {
  await refused(snapcards.replace(`production: {target: "cloudflare"`, `production: {target: "docker"`), "deployment production releases to docker, which meta.targets does not name");
  await refused(snapcards.replace("cloudflare: {\n", "dev: {\n"), "deployment dev is reserved");
  await refused(snapcards.replace("cloudflare: {\n", "Staging: {\n"), "deployment Staging is not a DNS label");
});

Deno.test("a layer names only what the program declares", async () => {
  await refused(snapcards.replace("production: effects: charge:", "production: effects: refund:"), "tiers.production names effect refund, which the program does not declare");
  await refused(snapcards.replace(`providers: ["apple"]`, `providers: ["github"]`), "deployments.cloudflare.with offers sign-in through github");
  await refused(snapcards.replace(/app: meta: ads: buy: conversions: .*\n/, "").replace(`providers: ["apple"]}`, `providers: ["apple"]}, conversions: false`), "deployments.cloudflare.with sets conversions, but meta.ads.buy declares none");
  // A layer is runtime configuration: it cannot reach the program's code.
  await refused(snapcards.replace(`providers: ["apple"]}`, `providers: ["apple"]}, screens: {}`), "with.screens: field not allowed");
});

Deno.test("a production deployment reaches only a bridge its target runs", async () => {
  const reached = snapcards.replace(`production: effects: charge: sink: origin: "https://api.acquirer.example"`, `production: effects: charge: sink: bridge: "fetch"`)
    .replace(`sandbox: effects: charge: sink: origin: "https://api.acquirer.example"`, `sandbox: effects: charge: sink: bridge: "fetch"`);
  await refused(reached, "deployment production reaches bridge fetch for effect charge on cloudflare, which fetch does not name in its targets");
  const runs = await config(reached.replace(`simulator: dockerfile`, `targets: ["cloudflare"], simulator: dockerfile`));
  assertEquals((runs.deployments.production.effects as Record<string, unknown>).charge, { bridge: "fetch", url: "${BRIDGE_FETCH_URL:-http://transport:3000}" });
});

// One stand-in rule: a dev-tier deployment reaches the stand-ins, which the
// compose stack runs and k8s runs as bridges; a dev-tier deployment on any
// other target reached a bridge nothing ran. kind is no special cluster: it
// releases a dev-tier k8s deployment, whose section names the stand-ins its
// release runs, and a production one beside it names its origins.
Deno.test("a dev-tier deployment runs where its stand-ins run, and reaches them there", async () => {
  const preview = (target: string) =>
    snapcards.replace(`targets: ["cloudflare"]`, `targets: ["cloudflare", "docker"${target === "k8s" ? `, "k8s"` : ""}]`)
      .replace("app: meta: deployments: {", `app: meta: deployments: {\n  preview: {target: "${target}", tier: "dev", domain: "preview.example"}\n  live: {target: "docker", tier: "production"}`);
  for (const target of ["cloudflare", "docker"]) {
    await refused(preview(target), `deployment preview is of tier dev, whose sinks are stand-ins, and ${target} runs none: a dev-tier deployment runs on k8s`);
  }
  const k3d = await config(preview("k8s"));
  assertEquals(k3d.deployments.preview.effects, k3d.deployments.dev.effects);
  assertEquals((k3d.deployments.preview.effects as Record<string, unknown>).charge, { bridge: "fetch", url: "${BRIDGE_FETCH_URL:-http://transport:3000}" });
  assertEquals((k3d.deployments.live.effects as Record<string, unknown>).charge, { origin: "https://api.acquirer.example" });
});

// Codex on stage 3: a k8s release handed its airlock compose's keys, the dev
// deployment's, so a key only the released deployment reaches never arrived.
// Each deployment's are its own: its reached effects' keys, and the
// references without a default its sinks name, which its daprd expands.
Deno.test("a deployment's keys are those of the effects it reaches, and its sinks' references", async () => {
  const keyed = paymentProgram().replace("targets: []", `targets: ["k8s", "gcp"]`)
    .replace('sink: {origin: "https://api.acquirer.example", idempotent: true}', 'sink: {credential: {scheme: "Bearer", secret: "ACQUIRER_KEY"}, idempotent: true}') +
    `app: meta: tiers: {dev: effects: charge: sink: origin: "\${ACQUIRER_ORIGIN:-https://sandbox.acquirer.example}", production: effects: charge: sink: origin: "\${ACQUIRER_ORIGIN}"}\n` +
    `app: meta: deployments: {live: {target: "gcp", tier: "production"}, k3d: {target: "k8s", tier: "dev", domain: "k3d.localhost"}}\n`;
  const files = await emitFiles(keyed);
  const keys = (files[".pronto/cluster.json"].data as { deploymentKeys: Record<string, unknown> }).deploymentKeys;
  assertEquals(keys, {
    live: { airlock: ["ACQUIRER_KEY"], mesh: ["ACQUIRER_ORIGIN"], meshDefaulted: [] },
    k3d: { airlock: ["ACQUIRER_KEY"], mesh: [], meshDefaulted: ["ACQUIRER_ORIGIN"] },
  });
});

// The dev tier's sinks came from docker's sink.targets entry, which named no
// variable; a dev layer may. Codex on stage 4: compose hands the launched
// daprd each variable the dev section names as ${NAME:-}, set and empty
// where the caller's shell has none, so `https://${PREFIX}example.com`
// rendered https://example.com. With a default, unset and empty are one.
Deno.test("a dev-tier deployment names no variable without a default", async () => {
  const layered = (origin: string) => paymentProgram().replace("targets: []", `targets: ["docker"]`)
    .replace('sink: {origin: "https://api.acquirer.example", idempotent: true}', "sink: idempotent: true") +
    `app: meta: tiers: {dev: effects: charge: sink: origin: "${origin}", production: effects: charge: sink: origin: "https://api.acquirer.example"}\n`;
  await refused(layered("${ACQUIRER_ORIGIN}"), "deployments.dev.effects.charge.origin names ACQUIRER_ORIGIN with no default, and a dev-tier deployment needs no variable set");
  await refused(layered("https://${PREFIX}acquirer.example"), "deployments.dev.effects.charge.origin names PREFIX with no default");
  assertEquals((await config(layered("${ACQUIRER_ORIGIN:-https://sandbox.acquirer.example}"))).deployments.dev.effects, { charge: { origin: "${ACQUIRER_ORIGIN:-https://sandbox.acquirer.example}" } });
});

// A sink a deployment's target does not run says so in config.json, so a runtime
// reading it need not consult effects.json.
Deno.test("a bridge a deployment's target does not run is emitted not deployed", async () => {
  const runsOn = (sink: string) =>
    bridged(`["docker", "cloudflare"]`).replace("sink: idempotent: true", sink).replace(`app: meta: tiers: dev: effects: charge: sink: bridge: "fetch"\n`, "")
      .replace("simulator: dockerfile", `targets: ["cloudflare"], simulator: dockerfile`);
  const reached = { bridge: "fetch", url: "${BRIDGE_FETCH_URL:-http://transport:3000}" };
  const shared = await config(runsOn('sink: {bridge: "fetch", idempotent: false}, reentry: "repeat"'));
  assertEquals(shared.deployments.dev.effects, { charge: reached });
  assertEquals(shared.deployments.docker.effects, { charge: { bridge: "fetch", deployed: false } });
  assertEquals(shared.deployments.cloudflare.effects, { charge: reached });
});

// Tier policies were code branches; they are meta.tiers' defaults, which an
// app reads and overrides there, and a deployment's `with` may not contradict.
Deno.test("conversions are sent from dev and production by default, never sandbox, as meta.tiers states", async () => {
  const { config: emitted } = await evaluated(`providers: [], conversions: true, meta: {targets: ["docker"], deployments: {
    live: {target: "docker", tier: "production"}, staging: {target: "docker", tier: "sandbox"}}}`);
  assertEquals(Object.fromEntries(Object.entries(emitted.deployments).map(([n, c]) => [n, c.conversions])), { dev: true, live: true, staging: false });
  const overridden = await config(snapcards + `app: meta: tiers: sandbox: conversions: true\n`);
  assertEquals((overridden.deployments.cloudflare.effects as Record<string, unknown>)["conversion-google-ads"], { origin: "https://datamanager.googleapis.com" });
  await refused(snapcards.replace(`providers: ["apple"]}`, `providers: ["apple"]}, conversions: true`), "deployment cloudflare: tiers.sandbox states conversions false and deployments.cloudflare.with states true");
});

// The page's cluster answers /auth/oidc with no provider, in the tab or under
// Deno, so a providers list there named sign-ins nothing offered.
Deno.test("a deployment on a target running no sign-in service carries no identity", async () => {
  const { config: emitted } = await evaluated(`providers: ["google"], conversions: false, meta: targets: ["pages", "deno", "docker"]`);
  assertEquals(Object.fromEntries(Object.entries(emitted.deployments).map(([n, c]) => [n, c.identity ?? null])), {
    dev: { providers: [] }, pages: null, deno: null, docker: { providers: ["google"] },
  });
  const { violations } = await evaluated(`providers: ["google"], conversions: false, meta: {targets: ["pages"], deployments: site: {target: "pages", tier: "production", with: identity: providers: ["google"]}}`);
  assertEquals(violations, ["deployments.site.with names identity, but pages runs no sign-in service"]);
});

// A deployment's identity layer reached config.json while its auth turned on
// the program's providers from the environment. Every auth service reads its
// section now (mecha's services/auth/deployment.ts), k8s's and gcp's among
// them, whose stage-3 refusal of the layer is lifted.
// Onfly's people sign in by its token alone: an app declaring an exchange and
// no provider still has an identity to carry the exchange's keys.
Deno.test("a deployment's exchange keys reach its section, a shared secret only in the dev one", async () => {
  const key = "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=";
  const exchanged = await evaluated(`providers: [], exchanges: ["onfly"], conversions: false, meta: {targets: ["k8s"], deployments: {
    k8s: {target: "k8s", tier: "production", domain: "app.example", with: identity: exchange: onfly: keys: [{alg: "EdDSA", key: "${key}"}]}
    staging: {target: "k8s", tier: "sandbox", domain: "staging.example", with: identity: exchange: onfly: {keys: [{alg: "EdDSA", key: "${key}"}], audience: "pronto"}}
  }}`);
  assertEquals(exchanged.violations, []);
  assertEquals(exchanged.config.deployments.k8s.identity, { providers: [], exchange: { onfly: { keys: [{ alg: "EdDSA", key }] } } });
  assertEquals(exchanged.config.deployments.staging.identity, { providers: [], exchange: { onfly: { keys: [{ alg: "EdDSA", key }], audience: "pronto" } } });
  // Regression: a released auth service is given its client secrets alone
  // (k8s/release.nu auth-provider-environment, gcp's GCP.auth.secrets), so a
  // sandbox's shared secret, or its `:-` stand-in, reached it unset or stated.
  for (const secret of ["\${ONFLY_SECRET}", "\${ONFLY_SECRET:-a-stated-secret}"]) {
    const sandbox = await evaluated(`providers: [], exchanges: ["onfly"], conversions: false, meta: {targets: ["k8s"], deployments: staging: {target: "k8s", tier: "sandbox", domain: "staging.example", with: identity: exchange: onfly: keys: [{alg: "HS256", key: "${secret}"}]}}`);
    assert(sandbox.violations.includes("deployment staging verifies exchange onfly with a shared secret, which only the dev deployment takes: name its Ed25519 key"), JSON.stringify(sandbox.violations));
  }
  // Regression: identityOf expands `audience` and `issuer` too, and only the
  // keys were inventoried; they are stated, never a variable.
  const audience = `package test\nimport "github.com/bonisoft3/pronto"\nout: pronto.#DeploymentLayer & {identity: exchange: onfly: {keys: [{alg: "EdDSA", key: "${key}"}], audience: "\${AUD}"}}\n`;
  assert(!(await cue(["export", "-", "-e", "out"], audience)).success);
  const dev = (key: string) => evaluated(`providers: [], exchanges: ["onfly"], conversions: false, meta: {targets: ["docker"], tiers: dev: identity: exchange: onfly: keys: [{alg: "HS256", key: "${key}"}]}`);
  const local = await dev("${ONFLY_SECRET:-a-local-simulator-secret}");
  assertEquals(local.violations, []);
  assertEquals((local as unknown as { identityReferences: Record<string, string[]> }).identityReferences.dev, ["ONFLY_SECRET"]);
  assertEquals((await dev("${ONFLY_SECRET}")).violations, [
    "deployments.dev.identity.exchange.onfly.keys[0].key names ONFLY_SECRET with no default, and a dev-tier deployment needs no variable set: write ${ONFLY_SECRET:-<stand-in>}",
  ]);

  const shared = await evaluated(`providers: [], exchanges: ["onfly"], conversions: false, meta: {targets: ["k8s"], deployments: k8s: {target: "k8s", tier: "production", domain: "app.example", with: identity: exchange: onfly: keys: [{alg: "HS256", key: "\${ONFLY_SECRET}"}]}}`);
  assertEquals(shared.violations, ["deployment k8s verifies exchange onfly with a shared secret, which only the dev deployment takes: name its Ed25519 key"]);
  const undeclared = await evaluated(`providers: [], exchanges: ["onfly"], conversions: false, meta: {targets: ["k8s"], deployments: k8s: {target: "k8s", tier: "production", domain: "app.example", with: identity: exchange: other: keys: [{alg: "EdDSA", key: "${key}"}]}}`);
  assertEquals(undeclared.violations, ["deployments.k8s.with names exchange other, which capabilities.auth.exchange does not declare"]);
  // A secret stated in place would sit in config.json: only its variable is taken.
  const literal = `package test\nimport "github.com/bonisoft3/pronto"\nout: pronto.#DeploymentLayer & {identity: exchange: onfly: keys: [{alg: "HS256", key: "a-literal-secret"}]}\n`;
  assert(!(await cue(["export", "-", "-e", "out"], literal)).success);
});

Deno.test("capabilities.auth.exchange names the exchanges a deployment keys, none a provider's", async () => {
  const key = "11qYAYKxCrfVS/7TyWQHOg7hcvPapiMlrwIaaPcHURo=";
  const program = (auth: string) => paymentProgram().replace("targets: []", `targets: ["docker"]`) + `
app: capabilities: auth: {required: false, service: "/auth", ${auth}}
app: meta: tiers: production: identity: exchange: onfly: keys: [{alg: "EdDSA", key: "${key}"}]
`;
  const emitted = await config(program(`exchange: ["onfly"]`));
  assertEquals(emitted.deployments.docker.identity, { providers: [], exchange: { onfly: { keys: [{ alg: "EdDSA", key }] } } });
  await refused(program(`exchange: ["google"], providers: ["google"]`), "_exchangeNoProvider");
});

Deno.test("a deployment's identity layer reaches its section on every target running sign-in", async () => {
  const layered = (target: string, tier: string) =>
    `providers: ["google", "apple"], conversions: false, meta: {targets: ["${target}"], deployments: live: {target: "${target}", tier: "${tier}", ${target === "k8s" ? `domain: "live.example", ` : ""}with: identity: providers: ["apple"]}}`;
  for (const target of ["docker", "k8s", "gcp"]) {
    const { violations, config: emitted } = await evaluated(layered(target, "sandbox"));
    assertEquals(violations, []);
    assertEquals(emitted.deployments.live.identity, { providers: ["apple"] });
  }
  const tiered = await evaluated(`providers: ["google"], conversions: false, meta: {targets: ["k8s"], deployments: k8s: {target: "k8s", tier: "production", domain: "app.example"}, tiers: production: identity: broker: "https://id.example.test"}`);
  assertEquals(tiered.violations, []);
  assertEquals(tiered.config.deployments.k8s.identity, { providers: ["google"], broker: "https://id.example.test" });
  // The dev tier's sign-in is a default an app may turn on.
  const signedIn = await evaluated(`providers: ["google"], conversions: false, meta: {targets: ["docker"], tiers: dev: identity: providers: ["google"]}`);
  assertEquals(signedIn.config.deployments.dev.identity, { providers: ["google"] });
});

// The program's passkeys mode was a value built into the auth image and the
// shell, so the dev stack, which offers no provider, enrolled as releases do
// and could make no account: its local checks had no way in.
Deno.test("passkeys enroll on every deployment the program enrolls on but the dev tier's, which signs up", async () => {
  const enrolled = `providers: ["google"], passkeys: "enrolled", conversions: false, meta: {targets: ["k8s"], deployments: {k8s: {target: "k8s", tier: "production", domain: "app.example"}, staging: {target: "k8s", tier: "sandbox", domain: "staging.example"`;
  const { violations, config: emitted } = await evaluated(enrolled + `}}}`);
  assertEquals(violations, []);
  assertEquals(Object.fromEntries(Object.entries(emitted.deployments).map(([n, c]) => [n, c.identity])), {
    dev: { providers: [] }, k8s: { providers: ["google"], passkeys: "enrolled" }, staging: { providers: ["google"], passkeys: "enrolled" },
  });
  // A deployment may let its passkeys sign up, and enrolls only where the program does.
  const own = await evaluated(enrolled + `, with: identity: passkeys: "signup"}}}`);
  assertEquals(own.config.deployments.staging.identity, { providers: ["google"] });
  const unasked = await evaluated(`providers: ["google"], conversions: false, meta: {targets: ["k8s"], deployments: k8s: {target: "k8s", tier: "production", domain: "app.example", with: identity: passkeys: "enrolled"}}`);
  assertEquals(unasked.violations, ["deployments.k8s.with enrolls passkeys, which capabilities.auth.passkeys does not: a deployment enrolls only where the program does"]);
  // Enrolled with no provider, a deployment could never make an account.
  const alone = await evaluated(enrolled + `, with: identity: providers: []}}}`);
  assertEquals(alone.violations, ['deployment staging enrolls passkeys and offers no provider to make an account through: give it a provider, or let its passkeys sign up (with: identity: passkeys: "signup")']);
  const devEnrolled = await evaluated(enrolled + `}}, tiers: dev: identity: passkeys: "enrolled"}`);
  assertEquals(devEnrolled.violations.length, 1);

  // Program-level passkeys: "off" keeps dev on signup and emits "off" on releases.
  const off = `providers: ["google"], passkeys: "off", conversions: false, meta: {targets: ["k8s"], deployments: {k8s: {target: "k8s", tier: "production", domain: "app.example"}, staging: {target: "k8s", tier: "sandbox", domain: "staging.example"`;
  const offRes = await evaluated(off + `}}}`);
  assertEquals(offRes.violations, []);
  assertEquals(Object.fromEntries(Object.entries(offRes.config.deployments).map(([n, c]) => [n, c.identity])), {
    dev: { providers: [] }, k8s: { providers: ["google"], passkeys: "off" }, staging: { providers: ["google"], passkeys: "off" },
  });
  // A layer may turn passkeys off on a signup or enrolled program, or loosen off to signup.
  const layerOffFromSignup = await evaluated(`providers: ["google"], conversions: false, meta: {targets: ["k8s"], deployments: k8s: {target: "k8s", tier: "production", domain: "app.example", with: identity: passkeys: "off"}}`);
  assertEquals(layerOffFromSignup.violations, []);
  assertEquals(layerOffFromSignup.config.deployments.k8s.identity, { providers: ["google"], passkeys: "off" });
  const layerOffFromEnrolled = await evaluated(enrolled + `, with: identity: passkeys: "off"}}}`);
  assertEquals(layerOffFromEnrolled.violations, []);
  assertEquals(layerOffFromEnrolled.config.deployments.staging.identity, { providers: ["google"], passkeys: "off" });
  const offToSignup = await evaluated(off + `, with: identity: passkeys: "signup"}}}`);
  assertEquals(offToSignup.violations, []);
  assertEquals(offToSignup.config.deployments.staging.identity, { providers: ["google"] });
  // A layer still cannot enroll unless the program enrolls.
  const offToEnrolled = await evaluated(off + `, with: identity: passkeys: "enrolled"}}}`);
  assertEquals(offToEnrolled.violations, ["deployments.staging.with enrolls passkeys, which capabilities.auth.passkeys does not: a deployment enrolls only where the program does"]);
  // Off with no provider leaves no way to sign in.
  const offAlone = await evaluated(off + `, with: identity: providers: []}}}`);
  assertEquals(offAlone.violations, ['deployment staging turns passkeys off and offers no provider to sign in through: give it a provider, or let its passkeys sign up (with: identity: passkeys: "signup")']);
  const devOff = await evaluated(off + `}}, tiers: dev: identity: passkeys: "off"}`);
  assertEquals(devOff.violations, ['deployment dev turns passkeys off and offers no provider to sign in through: give it a provider, or let its passkeys sign up (with: identity: passkeys: "signup")']);

  // Program-level passkeys: "step-up" keeps dev on signup and emits "step-up" on releases.
  const stepUp = `providers: ["google"], passkeys: "step-up", conversions: false, meta: {targets: ["k8s"], deployments: {k8s: {target: "k8s", tier: "production", domain: "app.example"}, staging: {target: "k8s", tier: "sandbox", domain: "staging.example"`;
  const stepUpRes = await evaluated(stepUp + `}}}`);
  assertEquals(stepUpRes.violations, []);
  assertEquals(Object.fromEntries(Object.entries(stepUpRes.config.deployments).map(([n, c]) => [n, c.identity])), {
    dev: { providers: [] }, k8s: { providers: ["google"], passkeys: "step-up" }, staging: { providers: ["google"], passkeys: "step-up" },
  });
  const layerStepUp = await evaluated(`providers: ["google"], conversions: false, meta: {targets: ["k8s"], deployments: k8s: {target: "k8s", tier: "production", domain: "app.example", with: identity: passkeys: "step-up"}}`);
  assertEquals(layerStepUp.violations, []);
  assertEquals(layerStepUp.config.deployments.k8s.identity, { providers: ["google"], passkeys: "step-up" });
  const stepUpToSignup = await evaluated(stepUp + `, with: identity: passkeys: "signup"}}}`);
  assertEquals(stepUpToSignup.violations, []);
  assertEquals(stepUpToSignup.config.deployments.staging.identity, { providers: ["google"] });
  const stepUpToEnrolled = await evaluated(stepUp + `, with: identity: passkeys: "enrolled"}}}`);
  assertEquals(stepUpToEnrolled.violations, ["deployments.staging.with enrolls passkeys, which capabilities.auth.passkeys does not: a deployment enrolls only where the program does"]);
  const stepUpAlone = await evaluated(stepUp + `, with: identity: providers: []}}}`);
  assertEquals(stepUpAlone.violations, ['deployment staging restricts passkeys to step-up and offers no provider to sign in through: give it a provider, or let its passkeys sign up (with: identity: passkeys: "signup")']);
  const offWithStrong = await evaluated(`strongStepUp: true, ` + off + `}}}`);
  assertEquals(offWithStrong.violations, [
    'deployment k8s turns passkeys off, but capabilities.auth.stepUp.external requires level "strong", which needs a passkey',
    'deployment staging turns passkeys off, but capabilities.auth.stepUp.external requires level "strong", which needs a passkey',
  ]);
  const stepUpWithStrong = await evaluated(`strongStepUp: true, ` + stepUp + `}}}`);
  assertEquals(stepUpWithStrong.violations, []);
});

// The k8s release ran no gateway outside the stand-ins and refused such a
// deployment only once it had built every image.
Deno.test("a k8s deployment off the dev tier reaching the AI gateway is refused at generate", async () => {
  const ai = paymentProgram().replace("targets: []", `targets: ["k8s"]`)
    .replace('sink: {origin: "https://api.acquirer.example", idempotent: true}', 'sink: {ai: "text", idempotent: true}') + `app: capabilities: ai: text: ["cheap"]\n`;
  await refused(ai + `app: meta: deployments: k8s: {target: "k8s", tier: "production", domain: "app.example"}\n`, "deployment k8s reaches the AI gateway for effect charge, and a k8s release runs it only among a dev-tier deployment's stand-ins");
  const k3d = await config(ai + `app: meta: deployments: k3d: {target: "k8s", tier: "dev", domain: "k3d.localhost"}\n`);
  assertEquals((k3d.deployments.k3d.effects as Record<string, unknown>).charge, { ai: "text", tier: "cheap", url: "${TSBIFROST_URL:-http://tsbifrost:8090}" });
});

Deno.test("a deployment runs as <app>-<deployment> unless named, and two of one target never share a name", async () => {
  const { deployments } = await evaluated(`providers: [], conversions: false, meta: {targets: ["cloudflare", "docker"], deployments: {
    cloudflare: {target: "cloudflare", tier: "sandbox"}, production: {target: "cloudflare", tier: "production", name: "app"}}}`);
  assertEquals(Object.fromEntries(Object.entries(deployments).map(([n, d]) => [n, d.name ?? null])), { dev: null, docker: "app", cloudflare: "app-cloudflare", production: "app" });
  const { violations } = await evaluated(`providers: [], conversions: false, meta: {targets: ["cloudflare"], deployments: {
    cloudflare: {target: "cloudflare", tier: "sandbox", name: "app"}, production: {target: "cloudflare", tier: "production", name: "app"}}}`);
  assertEquals(violations, ["deployments cloudflare and production of cloudflare are both named app: name each its own with `name`"]);
});

// Codex on stage 5: a sandbox and a production deployment of k8s were
// accepted, and both releases deployed release.cue's App.name into its
// namespace, the second over the first. Each runs as its name now, which the
// k8s and gcp releases take as App.name and GCP.deployment.
Deno.test("k8s and gcp deployments run as their names, several of each", async () => {
  const { deployments, violations } = await evaluated(`providers: [], conversions: false, meta: {targets: ["k8s", "gcp"], deployments: {
    staging: {target: "k8s", tier: "sandbox", domain: "staging.example"}, live: {target: "k8s", tier: "production", name: "app", domain: "app.example"},
    run: {target: "gcp", tier: "sandbox"}, served: {target: "gcp", tier: "production", name: "app"}}}`);
  assertEquals(violations, []);
  assertEquals(Object.fromEntries(Object.entries(deployments).map(([n, d]) => [n, d.name ?? null])), { dev: null, staging: "app-staging", live: "app", run: "app-run", served: "app" });
  // Codex: a 27-character name passed generate and failed creating its run
  // account, `<name>-run`, past the 30 characters Google admits.
  const { violations: long } = await evaluated(`providers: [], conversions: false, meta: {targets: ["gcp"], deployments: {
    run: {target: "gcp", tier: "sandbox", name: "a-deployment-of-27-letterss"}, ok: {target: "gcp", tier: "sandbox", name: "a-deployment-of-26-letters"}}}`);
  assertEquals(long, ["deployment run runs as a-deployment-of-27-letterss, whose gcp run account a-deployment-of-27-letterss-run is not 6 to 30 characters: name it with `name`"]);
  const { violations: parted } = await evaluated(`providers: [], conversions: false, meta: {targets: ["gcp"], deployments: {
    run: {target: "gcp", tier: "sandbox", name: "app--run"}}}`);
  assertEquals(parted, ["deployment run runs as app--run, whose `--` a gcp release parts a deployment from its preview by: name it with `name`"]);
});

// The forms expand.ts reads, and only those, pass generate: a value a running
// deployment would refuse at startup is refused before any release. An
// env-backed origin on the dev tier once reached mecha's literal origin and
// failed generate.
Deno.test("config.json's references are expand.ts's forms, checked at generate", async () => {
  const referenced = paymentProgram().replace("targets: []", `targets: ["docker"]`)
    .replace('sink: {origin: "https://api.acquirer.example", idempotent: true}', "sink: idempotent: true") +
    `app: meta: tiers: {dev: effects: charge: sink: origin: "\${ACQUIRER_ORIGIN:-https://sandbox.acquirer.example}", production: effects: charge: sink: origin: "$ACQUIRER_ORIGIN"}\n` +
    `app: meta: deployments: live: {target: "docker", tier: "production", domain: "$LIVE_DOMAIN"}\n`;
  const files = await emitFiles(referenced);
  const emitted = files["config.json"].data as Config;
  assertEquals(await renderedEndpoints(files), { charge: "https://sandbox.acquirer.example" });
  const env = { ACQUIRER_ORIGIN: "https://api.acquirer.example", LIVE_DOMAIN: "shop.example" };
  assertEquals(await renderedEndpoints(files, { ...env, PRONTO_DEPLOYMENT: "live" }), { charge: "https://api.acquirer.example" });
  const live = expand(emitted.deployments.live as never, env) as Record<string, unknown>;
  assertEquals(live.domain, "shop.example");
  assertThrows(() => expand(emitted.deployments.live as never, { LIVE_DOMAIN: "shop.example" }), Error, "ACQUIRER_ORIGIN is not set (effects.charge.origin)");
  await refused(referenced.replace(`domain: "$LIVE_DOMAIN"`, `domain: "\${LIVE_DOMAIN:+x}"`), "deployments.live.domain is");
  await refused(referenced.replace(`domain: "$LIVE_DOMAIN"`, `domain: "\${LIVE_DOMAIN:+x}"`), "which holds a reference that is not a supported form: write $NAME, ${NAME} or ${NAME:-default}");
});

// One regular expression stands for expand.ts's grammar in CUE: each sample
// is accepted by one exactly when expand.ts expands it with every name set.
Deno.test("#Expandable accepts exactly what expand.ts expands", async () => {
  const samples = [
    "", "plain", "$", "a$", "$$", "$$$", "$$$$", "$1", "$-", "$.x", "$ x", "$A", "$A_b9", "x$A.y", "${A}", "${A}${B}", "${_}",
    "${A:-}", "${A:-x y}", "${A:-a:-b}", "${A:-{}", "$${A}", "$${", "${", "${A", "${}", "${1}", "${A-}", "${A:+x}", "${A:=x}",
    "${A?}", "${A:-$B}", "${A:-$$}", "${A$$}", "${A }", "${ A}", "${A:-x}}", "https://${HOST:-a.example}:$PORT/$$",
  ];
  const code = `package test\nimport "github.com/bonisoft3/pronto"\nout: [for s in ${JSON.stringify(samples)} {(s & pronto.#Expandable) != _|_}]\n`;
  const res = await cue(["export", "-", "-e", "out", "--out", "json"], code);
  assert(res.success, res.stderr);
  const accepted: boolean[] = JSON.parse(res.stdout);
  const env = Object.fromEntries(samples.flatMap((s) => s.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? []).map((n) => [n, "v"]));
  samples.forEach((s, i) => {
    let expands = true;
    try {
      expandString(s, env);
    } catch {
      expands = false;
    }
    assertEquals(accepted[i], expands, JSON.stringify(s));
  });
});

type Rule = { platform?: string; priority?: number; stop?: boolean; cmds: { do: string; use?: string }[] };
const sayRules = async (code: string) => {
  const res = await cue(["export", "-", "-e", "_loop.surface.sayYaml.say", "--out", "json"], code);
  assert(res.success, res.stderr);
  return JSON.parse(res.stdout) as Record<"release" | "verify", { rulemap: Record<string, Rule> }>;
};

Deno.test("Docker verifies the default appliance and named deployments against their live URLs", async () => {
  const code = paymentProgram().replace("targets: []", "");
  const defaults = (await sayRules(code)).verify.rulemap;
  const docker = defaults.docker;
  assertEquals(docker.platform, "docker");
  const command = docker.cmds[0].do;
  assertStringIncludes(command, "verify verify.ts) . --platform docker");
  for (const arg of ["DOMAIN", "TARGET", "TIER", "HEADLESS", "SESSION"]) {
    assertStringIncludes(command, `SAY_VERIFY_ARGS_${arg}`);
  }
  assertEquals(defaults["deployment-docker"].stop, true);
  assertStringIncludes(defaults["deployment-docker"].cmds[0].do, command);

  const named = (await sayRules(code + `
app: meta: deployments: live: {target: "docker", tier: "production", domain: "app.example.com"}
`)).verify.rulemap;
  assertEquals(named.live.platform, "live");
  assertStringIncludes(named.live.cmds[0].do, '"SAY_VERIFY_ARGS_DOMAIN":"app.example.com"');
  assertStringIncludes(named.live.cmds[0].do, command);
  assertEquals(named["no-deployment-docker"].stop, true);
});

// snapcards, iris and pronto-site each hand-wrote the same rules in .say.cue:
// a deployment's release and verify are its target's, run with its facts.
Deno.test("each deployment releases and verifies as its target's rules run with its facts", async () => {
  const say = await sayRules(snapcards);
  const target = say.release.rulemap.cloudflare;
  const load = (verb: string, name: string, worker: string, domain?: string, ssr?: string) =>
    `load-env ${JSON.stringify({ PRONTO_DEPLOYMENT: name, ...(domain ? { [`SAY_${verb}_ARGS_DOMAIN`]: domain } : {}), ...(ssr ? { [`SAY_${verb}_ARGS_SSR_ORIGIN`]: ssr } : {}), [`SAY_${verb}_ARGS_NAME`]: worker })}; `;
  const sandbox = say.release.rulemap["deployment-cloudflare"];
  const hide = sandbox.cmds[0].do.match(/^hide-env -i [A-Z0-9_ ]+; /)![0];
  const sops = hide + "use tools.nu [run-mise]; load-env (run-mise exec -- sops decrypt --output-type json staging.secrets.enc.yaml | from json | update cells { into string }); ";
  assertEquals(say.release.rulemap.production, { platform: "production", cmds: target.cmds.map((c) => ({ ...c, do: load("RELEASE", "production", "snapcards", "snapcards.fun", "https://snapcards.fun") + c.do })) });
  // A release decrypts the deployment's keys; a verify names them only.
  assertEquals(sandbox.cmds.map((c) => c.do), target.cmds.map((c) => sops + load("RELEASE", "cloudflare", "test-effects-cloudflare", "snapcards.bonisoft3.com") + c.do));
  assertEquals(say.verify.rulemap["deployment-cloudflare"].cmds.map((c) => c.do), say.verify.rulemap.cloudflare.cmds.map((c) => load("VERIFY", "cloudflare", "test-effects-cloudflare", "snapcards.bonisoft3.com") + c.do));
  // The target's own rule names no deployment: run bare, the release refuses.
  assertStringIncludes(target.cmds[target.cmds.length - 3].do, `...(if ('PRONTO_DEPLOYMENT' in $env) { ['--deployment' $env.PRONTO_DEPLOYMENT] } else { [] })`);
  // meta.targets' shorthand releases each target's deployment, named after
  // it, at the target's platform; its Worker keeps the app's name.
  const plain = await sayRules(paymentProgram().replace("targets: []", `targets: ["cloudflare"]`).replace("clocks: []", `clocks: ["cloudflare"]`));
  assertEquals(Object.keys(plain.release.rulemap).sort(), ["cloudflare", "deployment-cloudflare"]);
  assertEquals(plain.release.rulemap["deployment-cloudflare"], {
    platform: "cloudflare", priority: -1, stop: true,
    cmds: plain.release.rulemap.cloudflare.cmds.map((c) => ({ ...c, do: load("RELEASE", "cloudflare", "test-effects") + c.do })),
  });
  assertEquals(plain.verify.rulemap["deployment-cloudflare"].cmds[0].do, load("VERIFY", "cloudflare", "test-effects") + plain.verify.rulemap.cloudflare.cmds[0].do);
});

// Codex on stage 4: a release loaded its SOPS file over the caller's
// environment, so a key the sandbox's file lacked was the caller's, a
// production value, and was uploaded to the sandbox.
Deno.test("a deployment with a SOPS file takes its keys from it alone", async () => {
  const say = await sayRules(snapcards);
  const hide = say.release.rulemap["deployment-cloudflare"].cmds[0].do.match(/^hide-env -i [A-Z0-9_ ]+; /)![0];
  for (const key of ["GOOGLE_DATA_MANAGER_KEY", "OIDC_GOOGLE_CLIENT_SECRET", "OIDC_APPLE_CLIENT_SECRET", "AIRLOCK_SEAL_KEY", "JWT_SECRET"]) assertStringIncludes(hide, ` ${key}`);
  const nu = new Deno.Command("nu", { args: ["-c", `$env.GOOGLE_DATA_MANAGER_KEY = "live"; $env.PATH_LIKE = "kept"; ${hide}load-env {JWT_SECRET: "sandbox"}; print ([($env.GOOGLE_DATA_MANAGER_KEY? | default "missing") $env.PATH_LIKE $env.JWT_SECRET] | str join " ")`] });
  const out = await nu.output();
  assert(out.success, new TextDecoder().decode(out.stderr));
  assertEquals(new TextDecoder().decode(out.stdout).trim(), "missing kept sandbox");
  // A deployment with no file reads the caller's keys, production's own.
  assert(!say.release.rulemap.production.cmds[0].do.includes("hide-env"));
  // Codex on stage 5: only required sink references were withheld, so a
  // defaulted one, or the broker's, took the caller's production value.
  const referenced = await sayRules(snapcards
    .replace(`sandbox: effects: charge: sink: origin: "https://api.acquirer.example"`, `sandbox: effects: charge: sink: origin: "\${ACQUIRER_ORIGIN:-https://api.acquirer.example}"`)
    .replace(`broker: "https://id.bonisoft3.com"`, `broker: "\${BROKER_ORIGIN:-https://id.bonisoft3.com}"`)
    .replace(`domain: "snapcards.bonisoft3.com"`, `domain: "\${SANDBOX_HOST:-snapcards.bonisoft3.com}"`));
  const withheld = referenced.release.rulemap["deployment-cloudflare"].cmds[0].do.match(/^hide-env -i [A-Z0-9_ ]+; /)![0];
  for (const key of ["ACQUIRER_ORIGIN", "BROKER_ORIGIN", "SANDBOX_HOST"]) assertStringIncludes(withheld, ` ${key}`);
  // Final review: an edge hatch's bindings were not withheld, so the
  // publisher read the caller's production value for the sandbox.
  const hatched = await sayRules(snapcards + `app: capabilities: hatches: quote: {kind: "container", note: "prices", edge: {route: "/quote", src: "quote.js", environment: ["QUOTE_PRICE"], secrets: ["QUOTE_KEY"]}}\n`);
  const bound = hatched.release.rulemap["deployment-cloudflare"].cmds[0].do.match(/^hide-env -i [A-Z0-9_ ]+; /)![0];
  for (const key of ["QUOTE_PRICE", "QUOTE_KEY"]) assertStringIncludes(bound, ` ${key}`);
});

// The CD authenticated to Cloud KMS for the sandbox's SOPS file, a cloud
// credential in the mirror for a file only its age recipient needs opening.
Deno.test("the CD's release of a deployment with a SOPS file decrypts it with the mirror's age key", async () => {
  const cd = (await emitFiles(snapcards))[".github/workflows/cd.yml"].text;
  assertEquals(cloudflareJob(cd).steps.filter(step => step.env?.SOPS_AGE_KEY).map(step => [step.run, step.env!.SOPS_AGE_KEY]), [
    ["sayt release@cloudflare", "${{ secrets.SOPS_AGE_KEY }}\n${{ secrets.SOPS_AGE_KEY_PQ }}"],
  ]);
  assert(!cd.includes("google-github-actions/auth"), cd);
  assert(!(await emitFiles(snapcards.replace(`secrets: "staging.secrets.enc.yaml"`, "")))[".github/workflows/cd.yml"].text.includes("SOPS_AGE_KEY"));
  // Final review: the CD handed the release an age key and no sops, a bare
  // ^sops the runner's image does not carry; the release runs the toolchain's.
  const tools = await cue(["export", "-", "-e", "out", "--out", "json"], `package test\nimport "github.com/bonisoft3/pronto/distribution"\nout: distribution.#Tools\n`);
  assert(tools.success, tools.stderr);
  assert("github:getsops/sops" in JSON.parse(tools.stdout), tools.stdout);
});

// release@cloudflare ran the target's lowest-tier deployment where it was
// alone in its tier: which deployment a bare platform reached changed when one
// was added. It runs only the deployment named after its target, else refuses
// naming the app's deployments, before the target's own rule runs.
Deno.test("a target's bare platform runs only the deployment named after it, else refuses naming the deployments", async () => {
  const unnamed = snapcards.replace("  cloudflare: {\n", "  staging: {\n");
  const say = await sayRules(unnamed);
  for (const verb of ["release", "verify"] as const) {
    const refusal = say[verb].rulemap["no-deployment-cloudflare"];
    assertEquals([refusal.platform, refusal.priority, refusal.stop, refusal.cmds.length], ["cloudflare", -1, true, 1]);
    const msg = JSON.parse(refusal.cmds[0].do.replace(/^error make \{msg: /, "").replace(/\}$/, ""));
    assertEquals(msg, `${verb}@cloudflare runs the deployment named cloudflare, and none is: the deployments are production (cloudflare, production), staging (cloudflare, sandbox); run one as ./saytw ${verb}@<name>`);
  }
  const named = await sayRules(snapcards);
  assertEquals(named.release.rulemap["no-deployment-cloudflare"], undefined);
  assertStringIncludes(named.release.rulemap["deployment-cloudflare"].cmds[0].do, `load-env {"PRONTO_DEPLOYMENT":"cloudflare"`);
  await refused(unnamed.replace("  staging: {\n", "  k8s: {\n"), "deployment k8s is named after target k8s and releases to cloudflare");
});

// A layer's references bypassed the origin and broker checks: any string
// with a dollar passed, and an origin expanded to "" was written.
Deno.test("a layer's reference is a reference, and an origin's opens with its scheme or with one", async () => {
  const sandbox = (sink: string) => snapcards.replace(`sandbox: effects: charge: sink: origin: "https://api.acquirer.example"`, `sandbox: effects: charge: sink: origin: ${sink}`);
  for (const bad of [`"not-a-url$$"`, `"http://id.example/$X"`, `"api.example/\${HOST}"`]) await refused(sandbox(bad), "effects.charge.sink.origin");
  const files = await emitFiles(sandbox(`"\${ACQUIRER_ORIGIN}"`));
  assertEquals((await edgeTargets(files, "cloudflare", { ACQUIRER_ORIGIN: "https://api.sandbox.acquirer.example" })).charge, { kind: "origin", url: "https://api.sandbox.acquirer.example" });
  await refused(snapcards.replace(`broker: "https://id.bonisoft3.com"`, `broker: "id.example/$$"`), "broker");
});

// A layer's AI sink skipped capabilities.ai's checks, and a dev layer's
// bridge without a stand-in was emitted not deployed and failed at launch.
Deno.test("a layer reaches only the AI tiers capabilities.ai declares and the bridges its deployment runs", async () => {
  const perTarget = paymentProgram().replace("targets: []", `targets: ["docker"]`)
    .replace('sink: {origin: "https://api.acquirer.example", idempotent: true}', "sink: idempotent: true") +
    `app: meta: tiers: production: effects: charge: sink: origin: "https://api.acquirer.example"\n`;
  await refused(perTarget + `app: capabilities: ai: text: ["cheap"]\napp: meta: tiers: dev: effects: charge: sink: {ai: "text", tier: "heavy"}\n`, "tiers.dev: effect charge reaches AI text tier heavy, which is not declared in capabilities.ai.text");
  await refused(
    perTarget + `app: capabilities: hatches: transport: {kind: "container", note: "the acquirer"}\napp: state: bridges: fetch: {container: "transport", port: 3000}\n_cluster: surface: targets: transport: {activate: "", dockerfile: {from: name: "alpine:3.22"}, compose: {}}\napp: meta: tiers: dev: effects: charge: sink: bridge: "fetch"\n`,
    "deployment dev reaches bridge fetch for effect charge, which has no simulator",
  );
});

// A layer restating a shared AI sink without its tier was emitted the
// program's tier and checked on `ai` alone.
Deno.test("a layer restating a shared sink restates all of it, an AI sink's tier included", async () => {
  const shared = paymentProgram().replace("targets: []", `targets: ["docker"]`)
    .replace('sink: {origin: "https://api.acquirer.example", idempotent: true}', 'sink: {ai: "text", tier: "heavy", idempotent: true}') + `app: capabilities: ai: text: ["cheap", "heavy"]\n`;
  await refused(shared + `app: meta: tiers: production: effects: charge: sink: ai: "text"\n`, `deployment docker: effect charge's sink is the program's {\\"ai\\":\\"text\\",\\"tier\\":\\"heavy\\"}, which every deployment shares, and its layers state {\\"tier\\":\\"cheap\\",\\"ai\\":\\"text\\"}`);
  assertEquals((await config(shared + `app: meta: tiers: production: effects: charge: sink: {ai: "text", tier: "heavy"}\n`)).deployments.docker.effects, { charge: { ai: "text", tier: "heavy", url: "${TSBIFROST_URL:-http://tsbifrost:8090}" } });
});

// Codex on stage 4: a broker named by a reference reached config.json, which
// the auth service expands, and compose handed the auth service no such
// variable, so the operator's value never arrived.
Deno.test("the launched auth service is handed the variables its sign-in names", async () => {
  const brokered = snapcards + `app: meta: tiers: dev: identity: broker: "\${BROKER_ORIGIN:-https://id.example.test}"\n`;
  const res = await cue(["export", "-", "-e", "_cluster.surface.targets.auth.entrypoint.env", "--out", "json"], brokered);
  assert(res.success, res.stderr);
  assertEquals(JSON.parse(res.stdout).BROKER_ORIGIN, "${BROKER_ORIGIN:-}");
});

// verify@<k8s deployment> stating no domain checked meta.domain, the app's
// public host, while its release served the gateway at <name>.<domainSuffix>
// of the cluster environment it was handed, which verify does not know.
Deno.test("a k8s deployment states its domain, meta.targets' shorthand included", async () => {
  const { violations } = await evaluated(`providers: [], conversions: false, meta: {targets: ["k8s", "cloudflare"], deployments: {
    staging: {target: "k8s", tier: "sandbox"}, live: {target: "k8s", tier: "production", domain: "app.example"}}}`);
  assertEquals(violations, ["deployment staging states no domain, the host a k8s release serves its gateway at and its verify checks: state it with `domain`"]);
  // Codex: an empty domain passed, and the release fell back to the suffix's.
  const { violations: empty } = await evaluated(`providers: [], conversions: false, meta: {targets: ["k8s"], deployments: k8s: {target: "k8s", tier: "production", domain: ""}}`);
  assertEquals(empty, ["deployment k8s states no domain, the host a k8s release serves its gateway at and its verify checks: state it with `domain`"]);
  const { violations: shorthand } = await evaluated(`providers: [], conversions: false, meta: {targets: ["k8s"]}`);
  assertEquals(shorthand, ["deployment k8s states no domain, the host a k8s release serves its gateway at and its verify checks: declare it in meta.deployments with `domain`"]);
});

// Codex on stage 4: the k8s and gcp releases registered clients against a
// broker and served a domain before anything they ran could expand a
// reference, and a gcp release ignored the domain the rule handed it.
Deno.test("a k8s or gcp deployment names its broker and domain as they are, and gcp's domain is release.cue's", async () => {
  const on = (target: string, fields: string) =>
    snapcards.replace(`targets: ["cloudflare"]`, `targets: ["cloudflare", "${target}"]`)
      .replace("app: meta: deployments: {", `app: meta: deployments: {\n  live: {target: "${target}", tier: "sandbox", ${fields}}`);
  await refused(on("k8s", `with: identity: broker: "\${BROKER}"`), "deployments.live.identity.broker is a reference, which a k8s release");
  await refused(on("k8s", `domain: "\${HOST}"`), "deployments.live.domain is a reference, which a k8s release");
  await refused(on("gcp", `domain: "shop.example"`), "deployment live names a domain, which a gcp release maps from release.cue's GCP.domain");
  assertEquals((await config(on("k8s", `domain: "shop.example"`))).deployments.live.domain, "shop.example");
});

Deno.test("flag defaults belong to a deployment and must name declared variants", async () => {
  const flags = `
app: flagDefinitions: flags: banner: {state: "ENABLED", variants: {red: true, blue: false}, defaultVariant: "red"}
app: meta: tiers: sandbox: flags: banner: "blue"
`;
  const sections = (await config(snapcards + flags)).deployments;
  assertEquals(sections.production.flags, { banner: "red" });
  assertEquals(sections.cloudflare.flags, { banner: "blue" });
  await refused(snapcards + flags + 'app: meta: deployments: cloudflare: with: flags: banner: "red"', "tiers.sandbox states flags.banner");
  await refused(snapcards + flags + 'app: meta: tiers: production: flags: banner: "green"', "flag banner has no variant green");
  await refused(snapcards + flags + 'app: meta: tiers: dev: flags: missing: "red"', "unknown flag missing");
});

Deno.test("a layer says how many effects its deployment runs at once, and no SQL changes with it", async () => {
  const layer = (concurrency: string, tier = "dev") => `\napp: meta: tiers: ${tier}: airlock: concurrency: ${concurrency}\n`;
  const machines = async (code: string) => (await emitFiles(code))[".pronto/database/migrations/010_machines.sql"].text;
  assertEquals((await config(paymentProgram())).deployments.dev.airlock, undefined);
  assertEquals((await config(paymentProgram() + layer("4"))).deployments.dev.airlock, { concurrency: 4 });
  assertEquals(await machines(paymentProgram() + layer("4")), await machines(paymentProgram()));
  await refused(paymentProgram() + layer("11"), "concurrency");
  const cloudflare = paymentProgram().replace("targets: []", `targets: ["cloudflare"]`);
  await refused(cloudflare + layer("4", "production"), "deployment cloudflare sets airlock.concurrency, which cloudflare does not read: state it for the other deployments alone");
});
