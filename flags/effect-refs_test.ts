import { assertThrows } from "@std/assert";
import { checkEffectFlags } from "./effect-refs.js";

Deno.test("effect flag references respect the exported handler's parameter binding", () => {
  const allowed = new Set(["charge"]);
  const check = (src: string) => checkEffectFlags(src, allowed, "effects/charge.js");
  check("export function issue(i,s,k,flags){ function other(flags){return flags.other} return flags.charge; }");
  assertThrows(() => check("export const issue = (i,s,k,f) => f['banner'];"), Error, "no server flag");
  assertThrows(() => check("export function issue(i,s,k,f = {}) {return f.banner}"), Error, "no server flag");
  assertThrows(() => check("export function issue(i,s,k,{banner} = {}) {return banner}"), Error, "no server flag");
  assertThrows(() => check("const run = (i,s,k,{banner: b}) => b; export {run as issue};"), Error, "no server flag");
});
