// Platform-owned #Design schema invariants tested independently of any external
// component catalogue.

const assert = (ok: unknown, msg: string) => {
  if (!ok) throw new Error(msg);
};

const HERE = new URL("./", import.meta.url);
const probe = (expr: string) =>
  `package probe\n\nimport pronto "github.com/bonisoft3/pronto"\n\n#Design: pronto.#Design\n#Base: pronto.#Design & {\n\tcolors: {for n in pronto.#colorRoles {(n): *"#000000" | string}}\n\tdark: {for n in pronto.#colorRoles {(n): *"#000000" | string}}\n\tshell: nav: *"topbar" | "tabbar" | "sidebar" | "dock" | "custom" | "none"\n}\n#App: pronto.#App\n\nout: ${expr}\n`;

async function cue(args: string[], stdin?: string): Promise<{ ok: boolean; out: string }> {
  const proc = new Deno.Command("cue", {
    args,
    cwd: HERE,
    stdin: stdin === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  if (stdin !== undefined) {
    const writer = proc.stdin.getWriter();
    await writer.write(new TextEncoder().encode(stdin));
    await writer.close();
  }
  const res = await proc.output();
  return {
    ok: res.success,
    out: new TextDecoder().decode(res.success ? res.stdout : res.stderr),
  };
}

Deno.test("a newly declared color requires a dark counterpart", async () => {
  const bare = await cue(
    ["export", "-", "-e", "out", "--out", "json"],
    probe('#Base & {colors: {"platform-probe": "#123456"}}'),
  );
  assert(!bare.ok, "expected untwinned color to fail");
  assert(
    /dark\."?platform-probe"?: incomplete value/.test(bare.out),
    `unexpected error for untwinned color: ${bare.out}`,
  );

  const twinned = await cue(
    ["export", "-", "-e", "out", "--out", "json"],
    probe('#Base & {colors: {"platform-probe": "#123456"}, dark: {"platform-probe": "#654321"}}'),
  );
  assert(twinned.ok, `expected twinned color to pass:\n${twinned.out}`);
});

Deno.test("design presets are absent and preset field is refused", async () => {
  const presets = await cue(["export", ".", "-e", "#designPresets", "--out", "json"]);
  assert(!presets.ok, `#designPresets should be absent: ${presets.out}`);

  const field = await cue(
    ["export", "-", "-e", "out", "--out", "json"],
    probe('#Base & {preset: "press"}'),
  );
  assert(!field.ok, "expected preset field on #Design to fail");
  assert(
    /preset: field not allowed/.test(field.out),
    `unexpected error for preset field: ${field.out}`,
  );
});

Deno.test("bare #Design is non-concrete, third appearance bucket is refused, and sibling theme map is rejected", async () => {
  const bare = await cue(["export", ".", "-e", "#Design", "--out", "json"]);
  assert(!bare.ok, "bare #Design must require explicit colors, dark, and shell.nav");

  const third = await cue(
    ["export", "-", "-e", "out", "--out", "json"],
    probe('#Base & {dim: {primary: "#000000"}}'),
  );
  assert(!third.ok, "expected third appearance bucket to fail");
  assert(
    /dim: field not allowed/.test(third.out),
    `unexpected error for third appearance bucket: ${third.out}`,
  );

  const siblings = await cue(
    ["export", "-", "-e", "out", "--out", "json"],
    probe("#App.surface & {design: {press: #Base, dracula: #Base}}"),
  );
  assert(!siblings.ok, "expected #App.surface.design sibling map to fail");
});
