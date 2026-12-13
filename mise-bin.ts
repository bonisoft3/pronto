/** The mise a pronto tool spawns: the one Sayt bootstrapped, else the
 * standalone installer's on Windows (whose PATH may not reach it), else PATH's. */
export function miseBin(): string {
  const sayt = Deno.env.get("SAYT_MISE_BIN");
  if (sayt) return sayt;
  if (Deno.build.os !== "windows") return "mise";
  const localAppData = Deno.env.get("LOCALAPPDATA");
  if (!localAppData) throw new Error("LOCALAPPDATA is required on Windows without SAYT_MISE_BIN");
  return `${localAppData}\\mise\\bin\\mise.exe`;
}
