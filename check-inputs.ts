import { isSharedInputs } from "./verification-files.ts";
import type { TypeTable } from "./portable-types.ts";

export type HandlerExample = {
  state: Record<string, unknown>;
  event: Record<string, unknown>;
  params?: Record<string, unknown>;
  expect?: string;
  throws?: string;
};

export type HandlerContract = {
  reads?: string[];
  writes?: string[];
  requires?: string;
  ensures?: Record<string, string>;
  examples?: HandlerExample[];
};

export type StateInvariant = {
  sql: string;
  note: string;
};

export type EffectAnswer =
  | { status: number; body?: unknown }
  | { throw: string };

export type EffectExample = {
  input: Record<string, unknown>;
  secrets?: Record<string, string>;
  flags?: Record<string, unknown>;
  key?: string;
  origin?: string;
  at?: string;
  blobs?: Record<string, string>;
  answers?: EffectAnswer[];
  expect?: string;
  throws?: string;
};

export type EffectDecl = {
  name?: string;
  request?: { method: string; path: string };
  key?: string[];
  sink?: {
    origin?: string;
    bridge?: string;
    ai?: string;
    tier?: string;
    idempotent?: boolean;
    credential?: { header?: string; scheme?: string; secret: string };
    contentType?: string;
  };
  endowments?: string[];
  precondition?: { sql: string; skip?: string };
  ensures?: Record<string, string>;
  examples?: EffectExample[];
};

export type BridgeSimDecl = {
  simulatorSrc: string;
  port?: number;
};

export type SignalDecl = {
  machine: string;
  event: string;
  id: { path: true } | { body: string[] };
  count: string;
};

export type EffectScenarioStep =
  | {
    effect: string;
    input: Record<string, unknown>;
    inputCel?: Record<string, string>;
    secrets?: Record<string, string>;
    flags?: Record<string, unknown>;
    key?: string;
    saveBlobs?: Record<string, string>;
    expect?: string;
    throws?: string;
  }
  | {
    bridge: string;
    method?: string;
    path?: string;
    pathCel?: string;
    headers?: Record<string, string>;
    body?: unknown;
    expect?: string;
  };

export type EffectScenario = {
  origin?: string;
  at?: string;
  blobs?: Record<string, string>;
  steps: EffectScenarioStep[];
  expect?: string;
};

export type CheckInputs<Entity = unknown, Hatch = unknown, DuckStream = unknown, Machine = unknown> = {
  version: 1 | 2;
  terminal?: boolean;
  flags?: string[];
  effects?: Record<string, EffectDecl>;
  bridges?: Record<string, BridgeSimDecl>;
  effectBridges?: Record<string, string>;
  signals?: Record<string, SignalDecl>;
  effectScenarios?: Record<string, EffectScenario>;
  invariants?: Record<string, StateInvariant>;
  handlers?: Record<string, HandlerContract>;
  types: TypeTable;
  entities: Record<string, Entity>;
  reducers?: Record<string, Machine>;
  hatches: Record<string, Hatch>;
  rawMigrations: { name: string; src: string }[];
  duckstreams: Record<string, DuckStream>;
};

export async function readCheckInputs<Entity = unknown, Hatch = unknown, DuckStream = unknown, Machine = unknown>(
  appDir: string,
): Promise<CheckInputs<Entity, Hatch, DuckStream, Machine>> {
  const path = `${appDir}/.pronto/check-inputs.json`;
  const value = JSON.parse(await Deno.readTextFile(path));
  const record = (item: unknown) => item !== null && typeof item === "object" && !Array.isArray(item);
  const validInvariants = value?.invariants === undefined || (
    record(value.invariants) &&
    Object.values(value.invariants as Record<string, unknown>).every((item) =>
      record(item) &&
      typeof (item as Record<string, unknown>).sql === "string" &&
      ((item as Record<string, unknown>).sql as string).length > 0 &&
      typeof (item as Record<string, unknown>).note === "string" &&
      ((item as Record<string, unknown>).note as string).length > 0
    )
  );
  if (!record(value) || (value.terminal !== undefined && typeof value.terminal !== "boolean") || !record(value.entities) || !record(value.hatches) ||
    (value.version === 1 ? !record(value.reducers) : !isSharedInputs(value)) ||
    !Array.isArray(value.rawMigrations) || !record(value.duckstreams) ||
    !record(value.types) || !record(value.types.types) || !record(value.types.aliases) || !validInvariants) {
    throw new Error(`${path}: invalid checker inputs; regenerate the application`);
  }
  return value;
}
