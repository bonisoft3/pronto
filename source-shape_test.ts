import { assertEquals } from "jsr:@std/assert@1.0.11";
import { sourceShape } from "./source-shape.ts";

Deno.test("a saved file reaches a held poll as a source row, once the file is readable", async () => {
  const root = await Deno.realPath(await Deno.makeTempDir());
  await Deno.mkdir(`${root}/srv/shell/screens`, { recursive: true });
  await Deno.mkdir(`${root}/omnishell/interpreter`, { recursive: true });
  const card = `${root}/srv/shell/screens/card.css`;
  await Deno.writeTextFile(card, "a{}");
  await Deno.writeTextFile(`${root}/omnishell/interpreter/shell.js`, "1");
  const shape = await sourceShape({ [`${root}/srv`]: "", [`${root}/omnishell`]: "/omnishell" }, { holdMs: 5000 });
  const ask = async (query: Record<string, string>) => {
    const res = await shape.handle(new Request(`http://door/pronto/source?${new URLSearchParams({ table: "source", ...query })}`));
    const messages = await res.json();
    return {
      status: res.status,
      handle: res.headers.get("electric-handle")!,
      offset: res.headers.get("electric-offset")!,
      rows: messages.flatMap((m: { value?: { path: string }; headers: { operation: string } }) => m.value ? [[m.headers.operation, m.value.path]] : []),
      control: messages.at(-1).headers.control,
    };
  };
  try {
    const whole = await ask({ offset: "-1" });
    assertEquals(whole.rows.sort(), [["insert", "/omnishell/interpreter/shell.js"], ["insert", "/shell/screens/card.css"]]);
    const now = await ask({ offset: "now" });
    assertEquals([now.rows, now.control], [[], "up-to-date"]);

    // The same bytes written again are no change: Compose's initial sync rewrites every file.
    await Deno.writeTextFile(card, "a{}");
    await new Promise((resolve) => setTimeout(resolve, 200));
    const held = ask({ live: "true", handle: now.handle, offset: now.offset });
    await Deno.writeTextFile(card, "a{color:red}");
    const saved = await held;
    assertEquals(saved.rows, [["update", "/shell/screens/card.css"]]);

    // A page that was not listening reads what it missed.
    await Deno.remove(card);
    const missed = await ask({ live: "true", handle: now.handle, offset: saved.offset });
    assertEquals(missed.rows, [["delete", "/shell/screens/card.css"]]);

    const stale = await ask({ live: "true", handle: "another", offset: saved.offset });
    assertEquals([stale.status, stale.control], [409, "must-refetch"]);
  } finally {
    await shape.close();
    await Deno.remove(root, { recursive: true });
  }
});
