// The door's event and its bound on one request, as data: the door enforces
// MAX_BYTES, Vector's decoder runs vrl() over everything else, and a Worker
// answering `/e` itself runs mecha's validate() with MAX_EVENTS. The event and
// its judgement are mecha's lake writer's (services/lake/event.ts), so the
// decoder refuses exactly what the writer would.
import { BODY, count, KEYS, MUST, RFC3339, TEXT, TYPES, UUID, validate as judge } from "@bonisoft3/mecha/services/lake/event.ts";

export { type Event, KEYS, TYPES } from "@bonisoft3/mecha/services/lake/event.ts";
export const MAX_EVENTS = 100;
export const MAX_BYTES = 64 * 1024;

const COUNT = count(MAX_EVENTS);

/** The batch's events, or an Error naming the first thing wrong with it. */
export const validate = (body: unknown) => judge(body, MAX_EVENTS);

const str = (s: string) => JSON.stringify(s);

/**
 * Vector's `vrl` decoder over the whole body, which is `.` in the source's Vector log namespace: it leaves one log
 * event per valid batch member, or fails, which the
 * http_server source answers with a 400 naming the failed assertion.
 */
export function vrl(): string {
  const checks: Record<typeof KEYS[number], string> = {
    message_id: `is_string(e.message_id) && match(string!(e.message_id), r'${UUID}')`,
    type: `includes(${JSON.stringify(TYPES)}, e.type)`,
    name: `is_string(e.name) && match(string!(e.name), r'${TEXT}')`,
    anonymous_id: `is_string(e.anonymous_id) && match(string!(e.anonymous_id), r'${TEXT}')`,
    user_id: `exists(e.user_id) && (is_null(e.user_id) || (is_string(e.user_id) && match(string!(e.user_id), r'${TEXT}')))`,
    at: `is_string(e.at) && match(string!(e.at), r'${RFC3339}') && !is_null(parse_timestamp(string!(e.at), "%+") ?? null)`,
    properties: `is_object(e.properties)`,
    flags: `!exists(e.flags) || is_object(e.flags)`,
  };
  const sorted = [...KEYS].sort();
  return [
    `body = parse_json!(string!(.))`,
    `assert!(is_object(body) && keys(object!(body)) == ["batch"] && is_array(body.batch) && length(array!(body.batch)) > 0, ${str(BODY)})`,
    `batch = array!(body.batch)`,
    `assert!(length(batch) <= ${MAX_EVENTS}, ${str(COUNT)})`,
    `for_each(batch) -> |n, raw| {`,
    `  i = to_string(n)`,
    `  assert!(is_object(raw), "batch[" + i + "] must be an object")`,
    `  e = object!(raw)`,
    `  for_each(keys(e)) -> |_, k| {`,
    `    assert!(includes(${JSON.stringify(sorted)}, k), "batch[" + i + "]." + k + " is not a field of an event")`,
    `  }`,
    ...KEYS.map((k) => `  assert!(${checks[k]}, "batch[" + i + "].${k} must be ${MUST[k].replaceAll('"', '\\"')}")`),
    `  assert!(e.type != "track" || e.name != "flag_override", "batch[" + i + "].name is reserved for operator changes")`,
    `  if exists(e.flags) { for_each(object!(e.flags)) -> |_, variant| { assert!(is_string(variant) && length(string!(variant)) > 0, "flags must hold variant names") } }`,
    `}`,
    `. = batch`,
    ``,
  ].join("\n");
}

/** What CUE reads: the door's bound and the batch's. */
export function limits(): string {
  return JSON.stringify({ maxBytes: MAX_BYTES, maxEvents: MAX_EVENTS }, null, 2) + "\n";
}
