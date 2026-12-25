import { assertEquals, assertRejects, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { findingsOf, followEdits, report } from "./watch-lint.ts";

const encode = (text: string) => new TextEncoder().encode(text);

Deno.test("a check's errors are its findings, and its advice is not", () => {
  const error = { severity: "error", path: "shell/screens/home.html", message: "reads \"nothing\"" };
  assertEquals(findingsOf("markup", {
    stdout: encode(JSON.stringify([error, { severity: "advisory", path: "a", message: "b" }])),
    stderr: encode("check-markup: 1 screen(s) read; 2 finding(s).\n"),
  }), [error]);
});

Deno.test("a check that dies says why instead of reading as clean", () => {
  const [finding, ...rest] = findingsOf("handlers", { stdout: encode(""), stderr: encode("error: no such tool\n") });
  assertEquals(rest, []);
  assertEquals(finding.path, "omnishell check handlers");
  assertEquals(finding.message, "error: no such tool");
});

Deno.test("the terminal names each problem's file, and says when they are gone", () => {
  assertStringIncludes(report([{ severity: "error", path: "shell/a.html", message: "is wrong" }]), "shell/a.html: is wrong");
  assertStringIncludes(report([]), "clean");
});

async function edited(run: (file: string, stop: AbortController) => Promise<void>) {
  const dir = await Deno.realPath(await Deno.makeTempDir());
  const stop = new AbortController();
  try {
    await Deno.writeTextFile(`${dir}/home.html`, "saved before");
    await run(`${dir}/home.html`, stop);
  } finally {
    stop.abort();
    await Deno.remove(dir, { recursive: true });
  }
}

const until = async (done: () => boolean) => {
  const deadline = performance.now() + 10_000;
  while (!done()) {
    if (performance.now() > deadline) throw new Error("nothing came of the edit");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

// What is told is written to a file Compose Watch syncs, and Compose holds every
// save back until its files have been quiet: told on the heels of a save, a
// finding delays the save it is about.
Deno.test("nothing is told while saves are still being made", () => edited(async (file, stop) => {
  const told: string[] = [];
  const following = followEdits([file], async (signal) => {
    const text = await Deno.readTextFile(file);
    if (text === "saved after") {
      await Deno.writeTextFile(file, "saved during a check");
      // As a handler that loops would: only the save that mends it ends this.
      await until(() => signal.aborted);
    }
    return text;
  }, (text) => {
    told.push(text);
    return Promise.resolve();
  }, stop.signal, 50);
  await until(() => told.length === 1);
  await Deno.writeTextFile(file, "saved after");
  await until(() => told.length === 2);
  assertEquals(told, ["saved before", "saved during a check"]);
  stop.abort();
  await following;
}));

Deno.test("a save beside the followed files is not looked at", () => edited(async (file, stop) => {
  let looks = 0;
  const following = followEdits([file], () => Promise.resolve(++looks), () => Promise.resolve(), stop.signal, 50);
  const quiet = () => new Promise((resolve) => setTimeout(resolve, 300));
  await until(() => looks > 0);
  await quiet();
  const before = looks;
  await Deno.writeTextFile(`${file}.swp`, "ignored");
  await quiet();
  assertEquals(looks, before);
  stop.abort();
  await following;
}));

// Left to itself the rejection is nobody's, and ends the launcher before it can
// stop its stack.
Deno.test("a check that cannot run ends the following", () => edited(async (file, stop) => {
  await assertRejects(
    () => followEdits([file], () => Promise.reject(new Error("no such tool")), () => Promise.resolve(), stop.signal, 50),
    Error,
    "no such tool",
  );
}));
