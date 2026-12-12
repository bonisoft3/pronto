import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { APP_USER, cue, emitFiles, renderedEndpoints } from "./effects-fixtures.ts";

function aiProgram({
  ai = `{text: ["device", "cheap", "heavy"], image: ["device", "cheap", "heavy"]}`,
  sink = `{ai: "text", tier: "cheap", idempotent: true}`,
  vendored = "",
  targets = `["pages", "cloudflare"]`,
  clocks = `["cloudflare"]`,
} = {}): string {
  return `
package test

import "github.com/bonisoft3/pronto"

app: pronto.#App & {
  meta: {
    name: "test-ai"
    description: "test"
    ir: sha256: ""
    targets: ${targets}
    clocks: ${clocks}
    decisions: {}
    tests: {}
  }
  state: {
    entities: {
      Draft: {
        table: "draft"
        durability: "server"
        fields: [
          {name: "id", type: "uuid", pk: true},
          {name: "status", type: "string"},
          {name: "topic", type: "string"},
          {name: "failure", type: "string"},
        ]
      }
      BrowserDraft: {
        table: "browser_draft"
        durability: "device"
        uniques: [{name: "uq_browser_draft_topic", cols: ["topic"]}]
        fields: [
          {name: "id", type: "string", pk: true},
          {name: "topic", type: "string"},
          {name: "w0", type: "string"},
        ]
      }
      ${APP_USER}
    }
    mecha: rows: DraftMachine: {
      name: "DraftMachine"
      entity: "Draft"
      field: "status"
      initial: "idle"
      states: {
        idle: on: generate: "drafting"
        drafting: invoke: {
          src: "draft"
          onDone: "done"
          onError: {target: "failed", actions: [{assign: {failure: {raw: "outcome->>'kind'"}}}]}
        }
        done: type: "final"
        failed: on: retry: "idle"
      }
    }
    effects: draft: {
      input: {topic: "NEW.topic"}
      sink: ${sink}
      note: "tsbifrost AI gateway is idempotent for deterministic prompt generation"
    }
  }
  capabilities: {
    hatches: {}
    vendored: {${vendored}}
    ${ai ? `ai: ${ai}` : ""}
  }
  surface: {
    screens: board: {
      title: "Board"
      route: "/"
      markup: "<main></main>"
      reads: [{table: "draft", kind: "live", nested: false, lists: [], route: "whole", clauses: [], embeds: [], orders: []}]
      forms: []
      states: []
    }
    handlers: {}
    design: {colors: {primary: "#111111", secondary: "#555555", accent: "#0055aa", danger: "#aa0000", neutral: "#fafafa", surface: "#ffffff", border: "#dddddd", "surface-muted": "#efefef"}, dark: {primary: "#f5f5f5", secondary: "#aaaaaa", accent: "#66aaff", danger: "#ff6666", neutral: "#111111", surface: "#1a1a1a", border: "#333333", "surface-muted": "#242424"}, shell: nav: "topbar"}
    flows: {}
  }
}

_terminal: (pronto.#DefaultTerminal & {code: app}).out
_cluster: (pronto.#DefaultCluster & {code: app, statics: []}).out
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
}

type Sections = Record<string, { ai?: { text?: string[]; image?: string[]; models?: Record<string, Record<string, unknown>> } }>;
const sections = async (code: string) => ((await emitFiles(code))["config.json"] as unknown as { data: { deployments: Sections } }).data.deployments;

Deno.test("capabilities.ai with model overrides and agent browser unit compiles and emits tsbifrost Dapr binding", async () => {
  const code = aiProgram({
    ai: `{
      text: ["device", "cheap", "heavy"]
      image: ["device", "cheap", "heavy"]
      models: text: heavy: {model: "gemma4:26b-custom"}
    }`,
    vendored: `
      "ai-browser": {
        isolation: "agent"
        ports: {reads: ["Draft"], raises: {draft_ready: {}}}
        memo: {entity: "BrowserDraft", key: ["topic"]}
        src: "shell/units/ai-browser/unit.js"
        files: ["shell/units/ai-browser/unit.js"]
        note: "Tier 0 browser AI worker"
      }
    `,
  });
  const vet = await cue(["vet", "-c", "-"], code);
  assert(vet.success, vet.stderr);
  const files = await emitFiles(code) as unknown as Record<string, { data: Record<string, unknown> }>;
  assertEquals((await renderedEndpoints(files)).draft, "http://tsbifrost:8090");
  const shell = files[".pronto/shell/index.json"].data as { ai: { text: string[] } };
  assertEquals(shell.ai.text, ["device", "cheap", "heavy"]);
});

// ai.targets set a release target's models for every deployment of it, and
// AI_MODELS handed the whole capability to every gateway: a sandbox and
// production of one target could not differ. Each deployment's models are
// its section's: the program's for every deployment, its layers' its own.
Deno.test("each deployment's section carries its models: the program's and its layers'", async () => {
  const code = aiProgram({ ai: `{text: ["cheap", "heavy"], image: ["cheap", "heavy"], models: text: heavy: "gemma4:26b-custom"}` }) +
    `app: meta: deployments: staging: {target: "cloudflare", tier: "sandbox", with: ai: image: heavy: {model: "@cf/black-forest-labs/flux-2-klein-9b", steps: 4}}\n` +
    `app: meta: tiers: dev: ai: text: cheap: "gemma3:4b"\n`;
  const vet = await cue(["vet", "-c", "-"], code);
  assert(vet.success, vet.stderr);
  const got = await sections(code);
  assertEquals(got.dev.ai, { text: ["cheap", "heavy"], image: ["cheap", "heavy"], models: { text: { cheap: "gemma3:4b", heavy: "gemma4:26b-custom" } } });
  assertEquals(got.staging.ai, { text: ["cheap", "heavy"], image: ["cheap", "heavy"], models: { text: { heavy: "gemma4:26b-custom" }, image: { heavy: { model: "@cf/black-forest-labs/flux-2-klein-9b", steps: 4 } } } });
  assertEquals(got.pages.ai?.models, { text: { heavy: "gemma4:26b-custom" } });
  const restated = await cue(["vet", "-c", "-"], code + `app: meta: tiers: sandbox: ai: text: heavy: "gemma4:e4b"\n`);
  assertEquals(restated.success, false);
  assertStringIncludes(restated.stderr, "deployment staging: ai.text.heavy is capabilities.ai.models', which every deployment shares, and its layers state another");
  const undeclared = await cue(["vet", "-c", "-"], code + `app: meta: tiers: sandbox: ai: text: device: "SmolLM2"\n`);
  assertEquals(undeclared.success, false);
  assertStringIncludes(undeclared.stderr, "tiers.sandbox: ai.text.device is not declared in capabilities.ai.text");
});

// Only the edge's dispatcher reads its environment per call, so a routed tier
// is a cloudflare deployment's alone: a stack's would be fixed at its start.
Deno.test("a routed AI tier is a cloudflare deployment's, emitted as declared, and refused elsewhere", async () => {
  const routed = `{secret: "AI_IMAGE_HEAVY", routes: {google: {provider: "google", model: "gemini-3.1-flash-lite-image"}, cloudflare: "@cf/black-forest-labs/flux-1-schnell"}}`;
  const code = aiProgram({ ai: `{text: ["cheap"], image: ["cheap", "heavy"]}` }) + `app: meta: deployments: live: {target: "cloudflare", tier: "production", with: ai: image: heavy: ${routed}}\n`;
  const vet = await cue(["vet", "-c", "-"], code);
  assert(vet.success, vet.stderr);
  assertEquals((await sections(code)).live.ai?.models?.image.heavy, {
    secret: "AI_IMAGE_HEAVY",
    routes: { google: { provider: "google", model: "gemini-3.1-flash-lite-image" }, cloudflare: "@cf/black-forest-labs/flux-1-schnell" },
  });
  const request = code.replace('secret: "AI_IMAGE_HEAVY"', 'requestRoute: "google"');
  const explicit = await cue(["vet", "-c", "-"], request);
  assert(explicit.success, explicit.stderr);
  const unknown = await cue(["vet", "-c", "-"], request.replace('requestRoute: "google"', 'requestRoute: "missing"'));
  assertEquals(unknown.success, false);
  assertStringIncludes(unknown.stderr, "has no default route missing");
  const ambiguous = await cue(["vet", "-c", "-"], request.replace('requestRoute: "google"', 'requestRoute: "google", secret: "AI_IMAGE_HEAVY"'));
  assertEquals(ambiguous.success, false);
  const pages = await cue(["vet", "-c", "-"], aiProgram({ ai: `{text: ["cheap"], image: ["cheap", "heavy"]}` }) + `app: meta: tiers: production: ai: image: heavy: ${routed}\n`);
  assertEquals(pages.success, false);
  assertStringIncludes(pages.stderr, "deployment pages routes ai.image.heavy by AI_IMAGE_HEAVY, and only a cloudflare deployment's dispatcher reads a setting per call");
});

Deno.test("an AI effect without capabilities.ai or with an undeclared tier is refused", async () => {
  const noCap = await cue(["vet", "-c", "-"], aiProgram({ ai: "" }));
  assertEquals(noCap.success, false);
  assertStringIncludes(noCap.stderr, "effect draft reaches AI modality text without capabilities.ai declared");

  const missingTier = await cue(
    ["vet", "-c", "-"],
    aiProgram({ ai: `{text: ["device", "cheap"]}`, sink: `{ai: "text", tier: "heavy", idempotent: true}` }),
  );
  assertEquals(missingTier.success, false);
  assertStringIncludes(missingTier.stderr, "effect draft reaches AI text tier heavy, which is not declared in capabilities.ai.text");
});
