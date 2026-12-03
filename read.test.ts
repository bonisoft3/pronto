// #App.#read is the entity's mode, so an author cannot state another: asked
// of cue over testdata/emit's #readCase, because a value that fails to unify
// cannot sit in the package `cue vet` holds.

const dir = new URL("./testdata/emit", import.meta.url);

async function goal(goal: string, field = "Goal"): Promise<{ ok: boolean; out: string }> {
  const expr = `(#readCase & {reads: [_view], goal: ${goal}}).app.state.entities.${field}.read`;
  const out = await new Deno.Command("cue", { args: ["export", "read-case.cue", "app-user.cue", "-e", expr], cwd: dir, stdout: "piped", stderr: "piped" }).output();
  return { ok: out.success, out: new TextDecoder().decode(out.success ? out.stdout : out.stderr).trim() };
}

function expect(name: string, got: { ok: boolean; out: string }, ok: boolean, match: RegExp): void {
  if (got.ok !== ok || !match.test(got.out)) throw new Error(`${name}: ${got.ok ? "exported" : "refused"} ${got.out}`);
}

Deno.test("an authored read mode the rule contradicts fails to unify", async () => {
  const [liveEager, offlineLazy] = await Promise.all([
    goal('{table: "goal", durability: "live", read: "eager"}'),
    goal('{table: "goal", durability: "offline", read: "lazy"}'),
  ]);
  expect("authored against the rule", liveEager, false, /conflicting values "lazy" and "eager"/);
  expect("offline lazy", offlineLazy, false, /conflicting values "eager" and "lazy"|conflicting values "lazy" and "eager"/);
});

Deno.test("a browser tier has no read mode to state", async () => {
  expect("a tab entity", await goal('{table: "goal", durability: "tab", read: "eager"}'), false, /explicit error \(_\|_ literal\)/);
});

Deno.test("an assembly screen requires its chart and control projections; authored markup alone has a bootstrap default", async () => {
  const screen = '{name: "board", title: "Board", route: "/", reads: [], writes: [], forms: [], states: [], files: {handlers: [], adapters: []}}';
  const results = await Promise.all(
    ([["", false, "charts"], [", charts: []", false, "controls"], [", charts: [], controls: []", true, "controls"], [', markup: "<main></main>"', true, "charts"], [', markup: "<main></main>"', true, "controls"]] as const)
      .map(async ([extra, success, field]) => {
        const expr = `(#Screen & ${screen.slice(0, -1)}${extra}}).${field}`;
        const output = await new Deno.Command("cue", { args: ["export", ".", "-e", expr], stdout: "piped", stderr: "piped" }).output();
        return [success, field, output] as const;
      }),
  );
  for (const [success, field, output] of results) {
    const message = new TextDecoder().decode(output.stderr);
    if (output.success !== success || (!success && !message.includes(field))) throw new Error(message || "a missing projection was admitted");
  }
});

Deno.test("restricted reads cannot opt into the runtime's partial private-lazy support", async () => {
  for (const read of ["_view", '#view & {limit: 41, orders: ["n"]}', '#view & {embeds: ["note"]}']) {
    const policy = '{table: "goal", durability: "live", access: {scope: "private", owner: "player_id"}}';
    for (const authored of [false, true]) {
      const entity = authored ? policy.slice(0, -1) + ', read: "lazy"}' : policy;
      const expr = `{let c = (#readCase & {reads: [${read}], goal: ${entity}}), mode: c.app.state.entities.Goal.read, reads: c.app.surface.screens.jogo.reads}`;
      const result = await new Deno.Command("cue", { args: ["export", "read-case.cue", "app-user.cue", "-e", expr], cwd: dir, stdout: "piped", stderr: "piped" }).output();
      expect(`private ${read}`, { ok: result.success, out: new TextDecoder().decode(result.success ? result.stdout : result.stderr) }, !authored,
        authored ? /conflicting values "eager" and "lazy"|conflicting values "lazy" and "eager"/ : /"eager"/);
    }
  }
});
