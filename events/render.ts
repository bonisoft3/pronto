// Writes what Vector's decoder and CUE read from shape.ts.
import { limits, vrl } from "./shape.ts";

const here = new URL(".", import.meta.url);
await Deno.writeTextFile(new URL("validate.vrl", here), vrl());
await Deno.writeTextFile(new URL("shape.json", here), limits());
