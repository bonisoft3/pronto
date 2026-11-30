// A page over server rows mints a guest session on load (omnishell's
// mintGuest), so the cluster that serves those rows runs the auth service
// that mints it. A program with a live table and no capabilities.auth once
// emitted a cluster without one: every visitor saw "Guest auth failed with
// status 502" and integrate's visual check failed on POST /auth/guest.

import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL("./testdata/emit", import.meta.url));

type Planes = { auth: boolean; server: boolean; authTarget: boolean; shell: { server: boolean; chrome: boolean } };

async function planes(): Promise<Record<"plain" | "accessed" | "local", Planes>> {
  const out = await new Deno.Command("cue", {
    args: [
      "export", "optional.cue", "server-auth.cue", "app-user.cue", "-e",
      "{for k, v in serverAuth {(k): {auth: v.auth, server: v.server, authTarget: v.authTarget, shell: v.shell}}}",
    ],
    cwd: dir, stdout: "piped", stderr: "piped",
  }).output();
  assert(out.success, new TextDecoder().decode(out.stderr));
  return JSON.parse(new TextDecoder().decode(out.stdout));
}

const all = planes();

Deno.test("a server entity runs the auth service without capabilities.auth, and draws no sign-in chrome", async () => {
  const { plain, accessed } = await all;
  for (const p of [plain, accessed]) {
    assert.deepEqual(p, { auth: true, server: true, authTarget: true, shell: { server: true, chrome: false } });
  }
});

Deno.test("a program of browser durabilities alone runs no auth service", async () => {
  const { local } = await all;
  assert.deepEqual(local, { auth: false, server: false, authTarget: false, shell: { server: false, chrome: false } });
});
