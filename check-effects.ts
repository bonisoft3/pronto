import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import fc from "fast-check";
import { celEnv, isCelError, parse as parseCel, plan as planCel } from "@bufbuild/cel";
import {
  type BridgeSimDecl,
  type EffectAnswer,
  type EffectDecl,
  type EffectExample,
  readCheckInputs,
  type SignalDecl,
} from "./check-inputs.ts";

type MechaTools = {
  Pdf: unknown;
  Crypto: unknown;
  MULTIPART: string;
  multipartBody: (
    body: unknown,
    read: (key: string) => Promise<Uint8Array>,
  ) => Promise<{ bytes: Uint8Array<ArrayBuffer>; contentType: string }>;
  encodedBody: (contentType: string | undefined, body: unknown) => string | Uint8Array<ArrayBuffer>;
  sinkPath: (path: unknown) => string;
  sinkMethod: (method: unknown, body: unknown) => string;
  sinkHeaders: (headers: unknown, host?: string[]) => Record<string, string>;
  sinkCallTimeout: (timeoutMs: unknown) => number;
  resolveSeed: (input: {
    args?: readonly string[];
    env: (name: string) => string | undefined;
    fresh?: () => string;
  }) => { seed: string; source: string };
  deriveStream: (seed: string, purpose: string, ...identity: string[]) => { seed32(): number };
};

const mechaCache = new Map<string, Promise<MechaTools>>();

// Load Mecha helpers dynamically from --mecha so installed Pronto contains no
// static cross-tree imports outside its own directory (installed_test.ts).
function loadMechaTools(mechaDir: string): Promise<MechaTools> {
  const root = resolve(mechaDir);
  let cached = mechaCache.get(root);
  if (!cached) {
    cached = (async () => {
      const [pdfMod, cryptoMod, multipartMod, reentryMod, seedMod] = await Promise.all([
        import(pathToFileURL(resolve(root, "services/airlock/pdf.ts")).href),
        import(pathToFileURL(resolve(root, "services/compute/crypto.ts")).href),
        import(pathToFileURL(resolve(root, "services/airlock/multipart.ts")).href),
        import(pathToFileURL(resolve(root, "services/airlock/reentry.ts")).href),
        import(pathToFileURL(resolve(root, "packages/machine-test/seed.ts")).href),
      ]);
      return {
        Pdf: pdfMod.Pdf,
        Crypto: cryptoMod.Crypto,
        MULTIPART: multipartMod.MULTIPART,
        multipartBody: multipartMod.multipartBody,
        encodedBody: reentryMod.encodedBody,
        sinkPath: reentryMod.sinkPath,
        sinkMethod: reentryMod.sinkMethod,
        sinkHeaders: reentryMod.sinkHeaders,
        sinkCallTimeout: reentryMod.sinkCallTimeout,
        resolveSeed: seedMod.resolveSeed,
        deriveStream: seedMod.deriveStream,
      };
    })();
    mechaCache.set(root, cached);
  }
  return cached;
}


// A blob the check stores for the run, as the airlock's plane gives it back.
const stored = (blobs: Map<string, { bytes: Uint8Array<ArrayBuffer> }>, k: string) => {
  const entry = blobs.get(k);
  return entry ? Promise.resolve(entry.bytes) : Promise.reject(new Error(`no blob ${k}`));
};

export type Finding = { severity: "error" | "advisory"; path: string; message: string };
export type ExercisedEffect = { path: string; name: string; runs: number; error?: string };
export type ExercisedScenario = { path: string; name: string; steps: number; error?: string };
export type EffectReport = {
  seed: string;
  fcSeed: number;
  findings: Finding[];
  effects: ExercisedEffect[];
  scenarios: ExercisedScenario[];
};

type CelJson = null | boolean | number | string | Uint8Array | CelJson[] | { [key: string]: CelJson };
const CEL_ENV = celEnv();
const isPlainRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Uint8Array);
const said = (err: unknown): string =>
  err instanceof Error
    ? (err.cause !== undefined ? `${err.message}\n${said(err.cause)}` : err.message)
    : String(err);

function celJson(value: unknown): CelJson {
  if (value === undefined || value === null || typeof value === "boolean" || typeof value === "string") {
    return value ?? null;
  }
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value instanceof Uint8Array) return value;
  if (Array.isArray(value)) return value.map(celJson);
  if (typeof value === "object") {
    const out: { [key: string]: CelJson } = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) out[k] = celJson(v);
    }
    return out;
  }
  return String(value);
}

function evalCel(expr: string, vars: Record<string, CelJson>): unknown {
  const fn = planCel(CEL_ENV, parseCel(expr));
  const res = fn(vars);
  if (isCelError(res)) throw res;
  return res;
}

function base64Decode(b64: string): Uint8Array<ArrayBuffer> {
  const raw = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

function mimeFromKey(key: string): string {
  const lower = key.toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".pdf")) return "application/pdf";
  return "application/octet-stream";
}

function isValidOutcome(value: unknown): { ok: true } | { ok: false; reason: string } {
  if (!isPlainRecord(value)) return { ok: false, reason: `outcome ${JSON.stringify(value)} is not an object` };
  const keys = Object.keys(value);
  if (keys.length !== 1) return { ok: false, reason: `outcome keys ${JSON.stringify(keys)}: expected 1 of done|failed|retry` };
  const k = keys[0];
  if (k === "done" || k === "failed") return { ok: true };
  if (k === "retry") {
    return typeof value.retry === "string" && value.retry.length > 0
      ? { ok: true }
      : { ok: false, reason: `{retry} must be a non-empty string` };
  }
  return { ok: false, reason: `outcome key ${JSON.stringify(k)}: expected done|failed|retry` };
}

async function withEndowments<T>(
  names: readonly string[] | undefined,
  mecha: Pick<MechaTools, "Pdf" | "Crypto">,
  fn: () => Promise<T>,
): Promise<T> {
  const installed: [string, PropertyDescriptor | undefined][] = [];
  for (const name of names ?? []) {
    if (name === "Pdf" || name === "Crypto") {
      installed.push([name, Object.getOwnPropertyDescriptor(globalThis, name)]);
      Object.defineProperty(globalThis, name, {
        value: name === "Pdf" ? mecha.Pdf : mecha.Crypto,
        configurable: true,
        writable: false,
      });
    } else if (name === "TextEncoder" || name === "TextDecoder" || name === "URL" || name === "URLSearchParams") {
      // Standard Deno globals already exist cleanly.
    } else {
      throw new Error(`unknown effect endowment ${JSON.stringify(name)}`);
    }
  }
  try {
    return await fn();
  } finally {
    for (const [name, prev] of installed.reverse()) {
      if (prev === undefined) delete (globalThis as Record<string, unknown>)[name];
      else Object.defineProperty(globalThis, name, prev);
    }
  }
}

type SimulatorHandle = {
  fetch: (req: Request) => Promise<Response> | Response;
  settled?: () => Promise<void>;
};

type DoorEntry = { path: string; method: string; body: unknown; signalId?: string };

function readPath(root: unknown, parts: readonly string[]): unknown {
  let cur = root;
  for (const part of parts) {
    if (!isPlainRecord(cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function makeDoor(
  initialBlobs: Record<string, string> | undefined,
  signals: Record<string, SignalDecl> | undefined,
) {
  const blobs = new Map<string, { bytes: Uint8Array<ArrayBuffer>; type: string }>();
  for (const [key, b64] of Object.entries(initialBlobs ?? {})) {
    blobs.set(key, { bytes: base64Decode(b64), type: mimeFromKey(key) });
  }
  const log: DoorEntry[] = [];
  let mailSeq = 0;

  async function doorFetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const pathname = url.pathname;
    if (req.method === "GET" && pathname.startsWith("/blobs/mecha-objects/")) {
      const key = pathname.slice("/blobs/mecha-objects/".length);
      const entry = blobs.get(key);
      if (!entry) return new Response("not found", { status: 404 });
      return new Response(entry.bytes, { headers: { "content-type": entry.type } });
    }
    if (req.method === "POST" && pathname === "/mailpit/api/v1/send") {
      const body = await req.json();
      log.push({ path: pathname, method: "POST", body });
      return Response.json({ ID: `m${++mailSeq}` });
    }
    if (req.method === "POST" && pathname.startsWith("/signal/")) {
      const rest = pathname.slice("/signal/".length);
      const slash = rest.indexOf("/");
      const sigName = slash >= 0 ? rest.slice(0, slash) : rest;
      const pathId = slash >= 0 ? rest.slice(slash + 1) : "";
      const text = await req.text();
      const body = text === "" ? null : JSON.parse(text);
      const sig = signals?.[sigName];
      let signalId: string | undefined;
      if (sig !== undefined) {
        if ("path" in sig.id && sig.id.path) {
          if (pathId === "") throw new Error(`signal ${sigName}: missing path id on ${pathname}`);
          signalId = pathId;
        } else if ("body" in sig.id) {
          const val = readPath(body, sig.id.body);
          if (typeof val !== "string" || val === "") {
            throw new Error(`signal ${sigName}: missing body id at ${sig.id.body.join(".")}`);
          }
          signalId = val;
        }
      }
      log.push({ path: pathname, method: "POST", body, ...(signalId === undefined ? {} : { signalId }) });
      return Response.json({});
    }
    throw new Error(`doorFetch: unsupported route ${req.method} ${pathname}`);
  }

  return { blobs, log, doorFetch };
}

function credentialHeaders(decl: EffectDecl): Record<string, string> {
  const cred = decl.sink?.credential;
  if (!cred) return {};
  const header = cred.header ?? "Authorization";
  const value = cred.scheme ? `${cred.scheme} simulator` : "simulator";
  return { [header]: value };
}

type CallRecord = {
  path: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
  status?: number;
  response?: unknown;
  thrown?: string;
};

type SinkInit = {
  method?: unknown;
  body?: unknown;
  headers?: unknown;
  timeoutMs?: unknown;
};

type SinkValidationTools = Pick<
  MechaTools,
  "MULTIPART" | "multipartBody" | "encodedBody" | "sinkPath" | "sinkMethod" | "sinkHeaders" | "sinkCallTimeout"
>;

async function validateSinkRequest(
  path: unknown,
  init: SinkInit,
  declaredContentType: string | undefined,
  hostHeaders: string[],
  readBlob: (k: string) => Promise<Uint8Array>,
  mecha: SinkValidationTools,
): Promise<{
  path: string;
  method: string;
  headers: Record<string, string>;
  reqBody?: string | Uint8Array<ArrayBuffer>;
  reqContentType?: string;
}> {
  const sinkAt = mecha.sinkPath(path);
  const method = mecha.sinkMethod(init?.method ?? "GET", init?.body);
  const headers = mecha.sinkHeaders(init?.headers, hostHeaders);
  if (init?.timeoutMs !== undefined) mecha.sinkCallTimeout(init.timeoutMs);
  let reqBody: string | Uint8Array<ArrayBuffer> | undefined;
  let reqContentType: string | undefined;
  if (init?.body !== undefined) {
    if (declaredContentType === mecha.MULTIPART) {
      const encoded = await mecha.multipartBody(init.body, readBlob);
      reqBody = encoded.bytes;
      reqContentType = encoded.contentType;
    } else {
      reqBody = mecha.encodedBody(declaredContentType, init.body);
      reqContentType = declaredContentType ?? "application/json";
    }
  }
  return { path: sinkAt, method, headers, reqBody, reqContentType };
}

function makeScriptedSink(
  answers: readonly EffectAnswer[],
  decl: EffectDecl,
  key: string,
  origin: string,
  at: string,
  blobs: Map<string, { bytes: Uint8Array<ArrayBuffer>; type: string }>,
  repeatLast: boolean,
  mecha: SinkValidationTools,
) {
  const calls: CallRecord[] = [];
  const hostHeaders = Object.keys(credentialHeaders(decl));
  const declaredContentType = decl.sink?.contentType === "application/json" ? undefined : decl.sink?.contentType;
  let idx = 0;
  const sink = {
    key,
    origin,
    at,
    blob: async (k: string) => new Blob([await stored(blobs, k)]),
    async fetch(path: string, init: SinkInit = {}) {
      const req = await validateSinkRequest(
        path,
        init,
        declaredContentType,
        hostHeaders,
        (k) => stored(blobs, k),
        mecha,
      );
      if (idx >= answers.length && !repeatLast) {
        throw new Error(`sink.fetch(${req.path}) called ${idx + 1} times, scripted answers only provide ${answers.length}`);
      }
      const answer = answers[Math.min(idx, answers.length - 1)];
      idx++;
      if ("throw" in answer) {
        calls.push({
          path: req.path,
          method: req.method,
          headers: req.headers,
          ...(init?.body === undefined ? {} : { body: init.body }),
          thrown: answer.throw,
        });
        throw new TypeError(answer.throw);
      }
      const response = answer.body === undefined ? null : answer.body;
      calls.push({
        path: req.path,
        method: req.method,
        headers: req.headers,
        ...(init?.body === undefined ? {} : { body: init.body }),
        status: answer.status,
        response,
      });
      return { status: answer.status, body: response };
    },
  };
  return { sink, calls };
}

function makeSimulatorSink(
  sim: SimulatorHandle,
  decl: EffectDecl,
  key: string,
  origin: string,
  at: string,
  blobs: Map<string, { bytes: Uint8Array<ArrayBuffer>; type: string }>,
  mecha: SinkValidationTools,
) {
  const calls: CallRecord[] = [];
  const headersBase = credentialHeaders(decl);
  const hostHeaders = Object.keys(headersBase);
  const declaredContentType = decl.sink?.contentType === "application/json" ? undefined : decl.sink?.contentType;
  const sink = {
    key,
    origin,
    at,
    blob: async (k: string) => new Blob([await stored(blobs, k)]),
    async fetch(path: string, init: SinkInit = {}) {
      const req = await validateSinkRequest(
        path,
        init,
        declaredContentType,
        hostHeaders,
        (k) => stored(blobs, k),
        mecha,
      );
      const reqHeaders: Record<string, string> = {
        ...req.headers,
        ...headersBase,
        "Idempotency-Key": key,
        ...(req.reqContentType === undefined ? {} : { "Content-Type": req.reqContentType }),
      };
      const res = await sim.fetch(new Request(`http://sink${req.path}`, {
        method: req.method,
        headers: reqHeaders,
        ...(req.reqBody === undefined ? {} : { body: req.reqBody }),
      }));
      await sim.settled?.();
      const text = await res.text();
      const body = (res.headers.get("content-type") ?? "").includes("json") && text !== "" ? JSON.parse(text) : text;
      calls.push({
        path: req.path,
        method: req.method,
        headers: req.headers,
        ...(init?.body === undefined ? {} : { body: init.body }),
        status: res.status,
        response: body,
      });
      return { status: res.status, body };
    },
  };
  return { sink, calls };
}

const faultArbitrary = fc.array(
  fc.oneof(
    fc.constant<EffectAnswer>({ status: 429, body: { error: "slow down" } }),
    fc.constant<EffectAnswer>({ status: 500, body: "server error" }),
    fc.constant<EffectAnswer>({ status: 502, body: "bad gateway" }),
    fc.constant<EffectAnswer>({ status: 503, body: "busy" }),
    fc.constant<EffectAnswer>({ status: 504, body: "timeout" }),
    fc.constant<EffectAnswer>({ status: 503, body: { error: "3040: Capacity temporarily exceeded, please try again." } }),
    fc.constant<EffectAnswer>({ status: 503, body: { error: "8007: Input prompt contains NSFW content." } }),
    fc.constant<EffectAnswer>({ status: 400, body: { error: "bad prompt" } }),
    fc.constant<EffectAnswer>({ status: 401, body: { error: "unauthorized" } }),
    fc.constant<EffectAnswer>({ status: 403, body: { error: "forbidden" } }),
    fc.constant<EffectAnswer>({ status: 404, body: { error: "not found" } }),
    fc.constant<EffectAnswer>({ status: 422, body: { error: "unprocessable" } }),
    fc.constant<EffectAnswer>({ status: 200, body: { data: [], choices: [{ message: { content: "  " } }] } }),
    fc.constant<EffectAnswer>({ throw: "connection reset" }),
    fc.constant<EffectAnswer>({ throw: "fetch failed" }),
  ),
  { minLength: 1, maxLength: 3 },
);

async function loadSimulatorFactory(
  appDir: string,
  decl: BridgeSimDecl,
): Promise<(env: { origin: string; at: string; now: () => number; doorFetch: (req: Request) => Promise<Response> }) => SimulatorHandle> {
  const mod = await import(pathToFileURL(resolve(appDir, decl.simulatorSrc)).href);
  if (typeof mod.createLocalSimulator !== "function") {
    throw new Error(`${decl.simulatorSrc}: missing exported createLocalSimulator`);
  }
  return mod.createLocalSimulator;
}

type IssueFn = (input: unknown, sink: unknown, secrets?: Record<string, string>, flags?: Record<string, unknown>) => Promise<unknown>;

async function loadEffectIssue(appDir: string, name: string): Promise<IssueFn> {
  const mod = await import(pathToFileURL(resolve(appDir, `effects/${name}.js`)).href);
  if (typeof mod.issue !== "function") {
    throw new Error(`effects/${name}.js: missing exported issue function`);
  }
  return mod.issue as IssueFn;
}

export async function checkApp(
  appDir: string,
  options: { only?: string; numRuns?: number; seed?: number | string; mechaDir?: string } = {},
): Promise<EffectReport> {
  if (!options.mechaDir) {
    throw new Error("check-effects requires mechaDir (--mecha <dir>)");
  }
  const mecha = await loadMechaTools(options.mechaDir);
  const resolvedApp = resolve(appDir);
  const resolvedSeed = options.seed !== undefined
    ? String(options.seed)
    : mecha.resolveSeed({ args: Deno.args, env: (name) => Deno.env.get(name) }).seed;
  const fcSeed = typeof options.seed === "number"
    ? (options.seed | 0)
    : mecha.deriveStream(resolvedSeed, "check-effects").seed32();
  const numRuns = options.numRuns ?? 25;

  const inputs = await readCheckInputs(resolvedApp);
  const findings: Finding[] = [];
  const exercisedEffects: ExercisedEffect[] = [];
  const exercisedScenarios: ExercisedScenario[] = [];
  const simFactories = new Map<string, Awaited<ReturnType<typeof loadSimulatorFactory>>>();

  const getSimFactory = async (bridgeName: string) => {
    const existing = simFactories.get(bridgeName);
    if (existing !== undefined) return existing;
    const decl = inputs.bridges?.[bridgeName];
    if (!decl) throw new Error(`missing bridges.${bridgeName}.simulatorSrc in .pronto/check-inputs.json`);
    const loaded = await loadSimulatorFactory(resolvedApp, decl);
    simFactories.set(bridgeName, loaded);
    return loaded;
  };

  for (const [name, decl] of Object.entries(inputs.effects ?? {})) {
    if (options.only !== undefined && options.only !== name) continue;
    if (decl.request !== undefined) continue;
    if (decl.ensures === undefined && (decl.examples === undefined || decl.examples.length === 0)) continue;
    const path = `effects/${name}.js`;
    let runs = 0;
    try {
      const issue = await loadEffectIssue(resolvedApp, name);
      const runOneExample = async (ex: EffectExample, idx: number) => {
        const origin = ex.origin ?? "https://app.example";
        const at = ex.at ?? "2026-01-01T00:00:00Z";
        const key = ex.key ?? `${name}:ex-${idx}`;
        const secrets = ex.secrets ?? {};
        const flags = ex.flags ?? {};
        const door = makeDoor(ex.blobs, inputs.signals);
        let sim: SimulatorHandle | undefined;
        let sinkBundle: { sink: unknown; calls: CallRecord[] };
        if (ex.answers !== undefined) {
          sinkBundle = makeScriptedSink(ex.answers, decl, key, origin, at, door.blobs, false, mecha);
        } else {
          const bridgeName = inputs.effectBridges?.[name];
          if (bridgeName) {
            const makeSim = await getSimFactory(bridgeName);
            sim = makeSim({ origin, at, now: () => Date.parse(at), doorFetch: door.doorFetch });
            sinkBundle = makeSimulatorSink(sim, decl, key, origin, at, door.blobs, mecha);
          } else {
            sinkBundle = makeScriptedSink(ex.answers ?? [], decl, key, origin, at, door.blobs, false, mecha);
          }
        }

        let res: unknown;
        let thrown: string | undefined;
        await withEndowments(decl.endowments, mecha, async () => {
          try {
            res = await issue(ex.input, sinkBundle.sink, secrets, flags);
          } catch (err) {
            thrown = said(err);
          }
          await sim?.settled?.();
        });
        runs++;

        if (ex.throws !== undefined) {
          if (thrown === undefined) {
            throw new Error(`example ${idx}: expected throw containing ${JSON.stringify(ex.throws)}, returned ${JSON.stringify(res)}`);
          }
          if (!thrown.includes(ex.throws)) {
            throw new Error(`example ${idx}: expected throw containing ${JSON.stringify(ex.throws)}, got ${JSON.stringify(thrown)}`);
          }
          if (ex.expect !== undefined) {
            const ok = evalCel(ex.expect, {
              input: celJson(ex.input),
              secrets: celJson(secrets),
              flags: celJson(flags),
              result: null,
              calls: celJson(sinkBundle.calls),
              door: celJson(door.log),
              thrown,
            });
            if (ok !== true) {
              throw new Error(`example ${idx}: expect ${JSON.stringify(ex.expect)} was false; thrown=${JSON.stringify(thrown)} calls=${JSON.stringify(sinkBundle.calls)}`);
            }
          }
          return;
        }
        if (thrown !== undefined) {
          throw new Error(`example ${idx}: threw unexpectedly: ${thrown}`);
        }
        const envCheck = isValidOutcome(res);
        if (!envCheck.ok) {
          throw new Error(`example ${idx}: ${envCheck.reason}`);
        }
        const celVars = {
          input: celJson(ex.input),
          secrets: celJson(secrets),
          flags: celJson(flags),
          result: celJson(res),
          calls: celJson(sinkBundle.calls),
          door: celJson(door.log),
          thrown: "",
        };
        if (ex.expect !== undefined && evalCel(ex.expect, celVars) !== true) {
          throw new Error(`example ${idx}: expect ${JSON.stringify(ex.expect)} was false; result=${JSON.stringify(res)} calls=${JSON.stringify(sinkBundle.calls)}`);
        }
        for (const [eName, expr] of Object.entries(decl.ensures ?? {})) {
          if (evalCel(expr, celVars) !== true) {
            throw new Error(`example ${idx}: ensures ${JSON.stringify(eName)} (${expr}) was false; result=${JSON.stringify(res)}`);
          }
        }
      };

      for (const [idx, ex] of (decl.examples ?? []).entries()) {
        await runOneExample(ex, idx);
      }

      const hasEnsures = decl.ensures !== undefined && Object.keys(decl.ensures).length > 0;
      const faultTemplates = (decl.examples ?? []).filter((ex) => ex.throws === undefined);
      if (hasEnsures && faultTemplates.length === 0) {
        throw new Error("effect declares ensures without any non-throwing example to exercise them");
      }
      if (hasEnsures) {
        await fc.assert(
          fc.asyncProperty(
            fc.constantFrom(...faultTemplates),
            faultArbitrary,
            async (ex, faults) => {
              const origin = ex.origin ?? "https://app.example";
              const at = ex.at ?? "2026-01-01T00:00:00Z";
              const secrets = ex.secrets ?? {};
              const flags = ex.flags ?? {};
              const door = makeDoor(ex.blobs, inputs.signals);
              const cappedFaults = faults.slice(0, 6);
              const { sink, calls } = makeScriptedSink(cappedFaults, decl, `${name}:fc`, origin, at, door.blobs, true, mecha);
              let res: unknown = null;
              let thrown = "";
              await withEndowments(decl.endowments, mecha, async () => {
                try {
                  res = await issue(ex.input, sink, secrets, flags);
                } catch (err) {
                  thrown = said(err);
                }
              });
              runs++;
              if (thrown === "") {
                const envCheck = isValidOutcome(res);
                if (!envCheck.ok) {
                  throw new Error(`fault run: ${envCheck.reason} on faults=${JSON.stringify(cappedFaults)}`);
                }
              }
              const celVars = {
                input: celJson(ex.input),
                secrets: celJson(secrets),
                flags: celJson(flags),
                result: thrown === "" ? celJson(res) : null,
                calls: celJson(calls),
                door: [],
                thrown,
              };
              for (const [eName, expr] of Object.entries(decl.ensures ?? {})) {
                if (evalCel(expr, celVars) !== true) {
                  throw new Error(
                    `fault run: ensures ${JSON.stringify(eName)} (${expr}) failed on faults=${JSON.stringify(cappedFaults)} result=${JSON.stringify(res)} thrown=${JSON.stringify(thrown)}`,
                  );
                }
              }
            },
          ),
          { seed: fcSeed, numRuns },
        );
      }

      exercisedEffects.push({ path, name, runs });
    } catch (err) {
      const message = said(err);
      exercisedEffects.push({ path, name, runs, error: message });
      findings.push({ severity: "error", path, message });
    }
  }

  for (const [name, scenario] of Object.entries(inputs.effectScenarios ?? {})) {
    if (options.only !== undefined && options.only !== name) continue;
    const path = `.pronto/check-inputs.json#effectScenarios.${name}`;
    let stepCount = 0;
    try {
      const origin = scenario.origin ?? "https://app.example";
      const at = scenario.at ?? "2026-01-01T00:00:00Z";
      const door = makeDoor(scenario.blobs, inputs.signals);
      const activeSims = new Map<string, SimulatorHandle>();
      const simFor = async (bridgeName: string) => {
        const existing = activeSims.get(bridgeName);
        if (existing !== undefined) return existing;
        const makeSim = await getSimFactory(bridgeName);
        const sim = makeSim({ origin, at, now: () => Date.parse(at), doorFetch: door.doorFetch });
        activeSims.set(bridgeName, sim);
        return sim;
      };
      const settleAll = async () => {
        for (const sim of activeSims.values()) await sim.settled?.();
      };
      const steps: Record<string, unknown>[] = [];

      for (const [idx, step] of scenario.steps.entries()) {
        stepCount++;
        if ("effect" in step) {
          const decl = inputs.effects?.[step.effect];
          if (!decl || decl.request !== undefined) {
            throw new Error(`step ${idx}: unknown or read-only effect ${JSON.stringify(step.effect)}`);
          }
          const bridgeName = inputs.effectBridges?.[step.effect];
          if (!bridgeName) {
            throw new Error(`step ${idx}: effect ${JSON.stringify(step.effect)} has no dev bridge simulator`);
          }
          const sim = await simFor(bridgeName);
          const issue = await loadEffectIssue(resolvedApp, step.effect);
          const mergedInput: Record<string, unknown> = { ...step.input };
          for (const [field, expr] of Object.entries(step.inputCel ?? {})) {
            mergedInput[field] = evalCel(expr, { steps: celJson(steps), door: celJson(door.log) });
          }
          const key = step.key ?? `${step.effect}:${name}:${idx}`;
          const secrets = step.secrets ?? {};
          const flags = step.flags ?? {};
          const { sink, calls } = makeSimulatorSink(sim, decl, key, origin, at, door.blobs, mecha);

          let res: unknown;
          let thrown: string | undefined;
          await withEndowments(decl.endowments, mecha, async () => {
            try {
              res = await issue(mergedInput, sink, secrets, flags);
            } catch (err) {
              thrown = said(err);
            }
            await settleAll();
          });

          if (step.throws !== undefined) {
            if (thrown === undefined) {
              throw new Error(`step ${idx} (${step.effect}): expected throw containing ${JSON.stringify(step.throws)}, returned ${JSON.stringify(res)}`);
            }
            if (!thrown.includes(step.throws)) {
              throw new Error(`step ${idx} (${step.effect}): expected throw containing ${JSON.stringify(step.throws)}, got ${JSON.stringify(thrown)}`);
            }
            steps.push({ effect: step.effect, key, input: mergedInput, result: null, calls, thrown });
            if (step.expect !== undefined) {
              const ok = evalCel(step.expect, {
                steps: celJson(steps),
                door: celJson(door.log),
                result: null,
                calls: celJson(calls),
                input: celJson(mergedInput),
                thrown,
              });
              if (ok !== true) {
                throw new Error(`step ${idx} (${step.effect}): expect ${JSON.stringify(step.expect)} was false; thrown=${JSON.stringify(thrown)} calls=${JSON.stringify(calls)}`);
              }
            }
            continue;
          }
          if (thrown !== undefined) {
            throw new Error(`step ${idx} (${step.effect}): threw unexpectedly: ${thrown}`);
          }
          const envCheck = isValidOutcome(res);
          if (!envCheck.ok) {
            throw new Error(`step ${idx} (${step.effect}): ${envCheck.reason}`);
          }
          for (const [field, blobKey] of Object.entries(step.saveBlobs ?? {})) {
            const done = (res as { done?: Record<string, unknown> }).done;
            const value = done?.[field];
            let bytes: Uint8Array | undefined;
            let contentType = mimeFromKey(blobKey);
            if (value instanceof Uint8Array) {
              bytes = value;
            } else if (isPlainRecord(value) && isPlainRecord(value.$blob)) {
              if (value.$blob.bytes instanceof Uint8Array) bytes = value.$blob.bytes;
              else if (typeof value.$blob.base64 === "string") bytes = base64Decode(value.$blob.base64);
              if (typeof value.$blob.type === "string" && value.$blob.type !== "") contentType = value.$blob.type;
            }
            if (bytes === undefined) {
              throw new Error(`step ${idx} (${step.effect}): saveBlobs[${JSON.stringify(field)}] found no blob/bytes in done.${field}`);
            }
            const copy = new Uint8Array(new ArrayBuffer(bytes.length));
            copy.set(bytes);
            door.blobs.set(blobKey, { bytes: copy, type: contentType });
          }
          const rec = { effect: step.effect, key, input: mergedInput, result: res, calls, thrown: "" };
          steps.push(rec);
          if (step.expect !== undefined) {
            const ok = evalCel(step.expect, {
              steps: celJson(steps),
              door: celJson(door.log),
              result: celJson(res),
              calls: celJson(calls),
              input: celJson(mergedInput),
            });
            if (ok !== true) {
              throw new Error(`step ${idx} (${step.effect}): expect ${JSON.stringify(step.expect)} was false; result=${JSON.stringify(res)}`);
            }
          }
        } else {
          const sim = await simFor(step.bridge);
          const resolvedPath = step.pathCel !== undefined
            ? String(evalCel(step.pathCel, { steps: celJson(steps), door: celJson(door.log) }))
            : step.path!;
          const method = step.method ?? "POST";
          const headers = { ...(step.headers ?? {}) };
          let bodyPayload: string | Uint8Array<ArrayBuffer> | undefined;
          if (step.body !== undefined) {
            if (typeof step.body === "string") {
              bodyPayload = step.body;
            } else {
              if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
                headers["content-type"] = "application/json";
              }
              bodyPayload = mecha.encodedBody(undefined, step.body);
            }
          }
          const response = await sim.fetch(new Request(`http://bridge${resolvedPath}`, {
            method,
            headers,
            ...(bodyPayload === undefined ? {} : { body: bodyPayload }),
          }));
          await settleAll();
          const text = await response.text();
          const parsed = (response.headers.get("content-type") ?? "").includes("json") && text !== "" ? JSON.parse(text) : text;
          const rec = { bridge: step.bridge, method, path: resolvedPath, status: response.status, body: parsed };
          steps.push(rec);
          if (step.expect !== undefined) {
            const ok = evalCel(step.expect, {
              steps: celJson(steps),
              door: celJson(door.log),
              status: response.status,
              body: celJson(parsed),
            });
            if (ok !== true) {
              throw new Error(`step ${idx} (${step.bridge} ${resolvedPath}): expect ${JSON.stringify(step.expect)} was false; status=${response.status} body=${JSON.stringify(parsed)}`);
            }
          }
        }
      }

      if (scenario.expect !== undefined) {
        const ok = evalCel(scenario.expect, { steps: celJson(steps), door: celJson(door.log) });
        if (ok !== true) {
          throw new Error(`scenario expect ${JSON.stringify(scenario.expect)} was false`);
        }
      }
      exercisedScenarios.push({ path, name, steps: stepCount });
    } catch (err) {
      const message = said(err);
      exercisedScenarios.push({ path, name, steps: stepCount, error: message });
      findings.push({ severity: "error", path, message });
    }
  }

  if (options.only !== undefined && exercisedEffects.length === 0 && exercisedScenarios.length === 0) {
    findings.push({
      severity: "error",
      path: ".pronto/check-inputs.json",
      message: `--only ${JSON.stringify(options.only)} matched no exercisable effect or scenario`,
    });
  }

  return { seed: resolvedSeed, fcSeed, findings, effects: exercisedEffects, scenarios: exercisedScenarios };
}

export async function run(args: string[]): Promise<number> {
  if (args.length === 0 || args[0].startsWith("--")) {
    console.error("usage: check-effects.ts <appDir> --mecha <mechaDir> [--only <name>] [--runs <n>] [--seed <seed>]");
    return 2;
  }
  const appDir = args[0];
  let only: string | undefined;
  let numRuns: number | undefined;
  let seed: string | undefined;
  let mechaDir: string | undefined;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--only" && i + 1 < args.length) only = args[++i];
    else if (args[i] === "--runs" && i + 1 < args.length) numRuns = Number(args[++i]);
    else if (args[i] === "--seed" && i + 1 < args.length) seed = args[++i];
    else if (args[i].startsWith("--seed=")) seed = args[i].slice("--seed=".length);
    else if (args[i] === "--mecha" && i + 1 < args.length) mechaDir = args[++i];
    else if (args[i].startsWith("--mecha=")) mechaDir = args[i].slice("--mecha=".length);
    else {
      console.error(`unknown option: ${args[i]}`);
      return 2;
    }
  }
  const report = await checkApp(appDir, { only, numRuns, seed, mechaDir });
  console.log(JSON.stringify(report.findings, null, 2));
  for (const eff of report.effects) {
    console.error(`check-effects: ${eff.path} (${eff.runs} run(s))${eff.error === undefined ? "" : " FAILED"}`);
  }
  for (const sc of report.scenarios) {
    console.error(`check-effects: scenario ${sc.name} (${sc.steps} step(s))${sc.error === undefined ? "" : " FAILED"}`);
  }
  console.error(
    `check-effects: ${report.effects.length} effect(s), ${report.scenarios.length} scenario(s) exercised (seed=${report.seed}); ${report.findings.length} finding(s).`,
  );
  return report.findings.length > 0 ? 1 : 0;
}

if (import.meta.main) {
  Deno.exitCode = await run(Deno.args);
}
