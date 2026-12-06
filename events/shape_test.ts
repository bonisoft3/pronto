import { assertEquals, assertThrows } from "@std/assert";
import { KEYS, limits, MAX_BYTES, MAX_EVENTS, TYPES, validate, vrl } from "./shape.ts";
import { createEventSender, MAX_BYTES as TERMINAL_BYTES, MAX_EVENTS as TERMINAL_EVENTS } from "../../omnishell/interpreter/events.js";

const event = (over: Record<string, unknown> = {}) => ({
  message_id: "0b7e6f0e-4a8e-4f7e-9c1e-2f1d0a3b4c5d",
  type: "page",
  name: "/decks",
  anonymous_id: "guest-1",
  user_id: null,
  at: "2026-11-27T12:00:00.000-03:00",
  properties: {},
  ...over,
});

Deno.test("the shape is the lake writer's event: optional flag variants and two types", () => {
  assertEquals(KEYS, ["message_id", "type", "name", "anonymous_id", "user_id", "at", "properties", "flags"]);
  assertEquals(TYPES, ["page", "track"]);
  assertEquals([MAX_EVENTS, MAX_BYTES], [100, 64 * 1024]);
});

Deno.test("a batch of valid events passes whole", () => {
  const batch = [event(), event({ type: "track", name: "deck_created", user_id: "u-1", at: "2026-11-27T15:00:00Z" })];
  assertEquals(validate({ batch }) as unknown[], batch);
});

Deno.test("each refusal names the first bad field", () => {
  const refused = (body: unknown, message: string) => assertThrows(() => validate(body), Error, message);
  refused({ batch: [event({type: "track", name: "flag_override"})] }, "reserved for operator changes");
  refused([event()], "body must be {batch: [event, ...]}");
  refused({ batch: [] }, "body must be {batch: [event, ...]}");
  refused({ batch: [event()], extra: 1 }, "body must be {batch: [event, ...]}");
  refused({ batch: Array.from({ length: 101 }, () => event()) }, "at most 100 events");
  refused({ batch: [event(), event({ message_id: "x" })] }, "batch[1].message_id must be a UUID");
  refused({ batch: [event({ type: "identify" })] }, `batch[0].type must be "page" or "track"`);
  refused({ batch: [event({ name: "" })] }, "batch[0].name must be a non-empty string without NUL");
  refused({ batch: [event({ user_id: "" })] }, "batch[0].user_id must be a non-empty string without NUL or null");
  refused({ batch: [event({ at: "2026-11-27T12:00:00" })] }, "batch[0].at must be RFC 3339 with an offset");
  // The writer's DuckDB refuses a date the calendar lacks; the door refuses it first.
  refused({ batch: [event({ at: "2026-02-31T12:00:00Z" })] }, "batch[0].at must be RFC 3339 with an offset");
  refused({ batch: [event({ properties: [] })] }, "batch[0].properties must be an object");
  refused({ batch: [{ ...event(), context: {} }] }, "batch[0].context is not a field of an event");
  const { user_id: _, ...absent } = event();
  refused({ batch: [absent] }, "batch[0].user_id must be a non-empty string without NUL or null");
});

// Vector and CUE read the rendered files, which nothing regenerates at build:
// `deno run events/render.ts` writes them, and this holds them to the module.
Deno.test("the committed VRL and limits are this module's render", async () => {
  const here = new URL(".", import.meta.url);
  assertEquals(await Deno.readTextFile(new URL("validate.vrl", here)), vrl());
  assertEquals(await Deno.readTextFile(new URL("shape.json", here)), limits());
});

// The terminal's mirror of the door's bounds and shape, held here because the
// door is pronto's and omnishell imports nothing of it: a batch the terminal
// builds is one the door accepts.
Deno.test("the terminal keeps the door's bounds and builds events the door validates", async () => {
  assertEquals(TERMINAL_EVENTS, MAX_EVENTS);
  assertEquals(TERMINAL_BYTES, MAX_BYTES);
  const posted: unknown[][] = [];
  let n = 0;
  const sender = createEventSender({
    post: async (batch: unknown[]) => void posted.push(batch),
    owner: async () => ({ anonymous_id: JSON.stringify(["subject", "guest-1"]), user_id: null }),
    now: () => Date.UTC(2026, 10, 27, 12),
    uuid: () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`,
    storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    timers: { setTimeout: (() => 0) as unknown as typeof setTimeout, clearTimeout: (() => {}) as unknown as typeof clearTimeout },
  });
  sender.page("/cart", "/");
  sender.track("cart.create", { params: {}, fields: ["qty"] });
  await sender.flush();
  assertEquals(validate({ batch: posted[0] }).length, 2);
});
