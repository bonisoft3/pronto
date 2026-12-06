// The decoder's VRL and mecha's validate() judge one table of edge cases alike,
// run on the Vector the cluster pins. Vector merges what its decoder passed
// into batches of up to 1000 and the writer judges each event again: an event
// the VRL took and validate() refused (second 60, a year below 1000, read as
// 19xx by Date.UTC) once failed every event merged with it.
import { assertEquals } from "jsr:@std/assert@1.0.11";
import { validate, vrl } from "./shape.ts";

const cluster = await Deno.readTextFile(new URL("../../../libraries/mecha/cluster.cue", import.meta.url));
const image = cluster.match(/^#VectorImage: "([^"]+)"$/m)?.[1];
if (!image) throw new Error("cluster.cue pins no #VectorImage");

const event = (over: Record<string, unknown> = {}) => ({
  message_id: "0b7e6f0e-4a8e-4f7e-9c1e-2f1d0a3b4c5d",
  type: "page",
  name: "/decks",
  anonymous_id: "guest-1",
  user_id: null,
  at: "2026-11-27T12:00:00.000Z",
  properties: {},
  ...over,
});

const CASES: [string, Record<string, unknown>][] = [
  ["valid", event()],
  ["reserved operator event", event({ type: "track", name: "flag_override" })],
  ["second 60", event({ at: "2026-11-27T12:00:60Z" })],
  ["year 0050", event({ at: "0050-01-01T00:00:00Z" })],
  ["year 0999", event({ at: "0999-12-31T23:59:59Z" })],
  ["year 1000", event({ at: "1000-01-01T00:00:00Z" })],
  ["offset +05:30", event({ at: "2026-11-27T12:00:00+05:30" })],
  ["offset -15:59", event({ at: "2026-11-27T12:00:00-15:59" })],
  ["offset +16:00", event({ at: "2026-11-27T12:00:00+16:00" })],
  ["offset -23:59", event({ at: "2026-11-27T12:00:00-23:59" })],
  ["offset +24:00", event({ at: "2026-11-27T12:00:00+24:00" })],
  ["offset +05:60", event({ at: "2026-11-27T12:00:00+05:60" })],
  ["nine fraction digits", event({ at: "2026-11-27T12:00:00.123456789Z" })],
  ["ten fraction digits", event({ at: "2026-11-27T12:00:00.1234567891Z" })],
  ["no offset", event({ at: "2026-11-27T12:00:00" })],
  ["lowercase t and z", event({ at: "2026-11-27t12:00:00z" })],
  ["February 29 of 2026", event({ at: "2026-02-29T00:00:00Z" })],
  ["February 29 of 2024", event({ at: "2024-02-29T00:00:00Z" })],
  ["hour 24", event({ at: "2026-11-27T24:00:00Z" })],
  ["minute 60", event({ at: "2026-11-27T12:60:00Z" })],
  ["uppercase UUID", event({ message_id: "0B7E6F0E-4A8E-4F7E-9C1E-2F1D0A3B4C5D" })],
  ["NUL in name", event({ name: "a\u0000b" })],
  ["NUL in anonymous_id", event({ anonymous_id: "\u0000" })],
  ["NUL in user_id", event({ user_id: "u\u0000" })],
  ["NUL in a property", event({ properties: { q: "a\u0000b" } })],
  ["user_id absent", (({ user_id: _, ...rest }) => rest)(event())],
];

Deno.test("the decoder's VRL and validate() accept and refuse the same events", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${dir}/validate.vrl`, vrl());
    // The decoder's `.` is the request body as a string. `vector vrl` exits 0
    // on a failed assertion and prints nothing on stdout for it.
    for (const [i, [, e]] of CASES.entries()) await Deno.writeTextFile(`${dir}/${i}.json`, JSON.stringify(JSON.stringify({ batch: [e] })) + "\n");
    const each = CASES.map((_, i) => `[ -n "$(vector vrl -q -p /w/validate.vrl -i /w/${i}.json -o 2>/dev/null)" ] && echo accept || echo refuse`);
    const out = await new Deno.Command("docker", {
      args: ["run", "--rm", "-v", `${dir}:/w:ro`, "--entrypoint", "sh", image, "-c", each.join("; ")],
      stdout: "piped",
      stderr: "piped",
    }).output();
    if (!out.success) throw new Error(new TextDecoder().decode(out.stderr));
    const lines = new TextDecoder().decode(out.stdout).trim().split("\n");
    assertEquals(lines.length, CASES.length, lines.join("\n"));
    const vector = CASES.map(([name], i) => [name, lines[i] === "accept"]);
    const judged = CASES.map(([name, e]) => {
      try {
        validate({ batch: [e] });
        return [name, true];
      } catch {
        return [name, false];
      }
    });
    assertEquals(vector, judged);
    assertEquals(Object.fromEntries(judged)["valid"], true);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
