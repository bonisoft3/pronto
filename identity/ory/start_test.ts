// deno test --no-config identity/ory/start_test.ts
import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { start } from "./start.ts";

const hydra = (request_url: string, skip = false) => (async () => Response.json({ request_url, skip })) as unknown as typeof fetch;
const serve = (request_url: string, skip = false) =>
  start({ hydra: "http://hydra.test", kratos: "https://id.test", providers: ["google", "github", "facebook"], fetcher: hydra(request_url, skip) });
const at = new Request("https://id.test/start?login_challenge=c1");
const flow = "https://id.test/self-service/login/browser?login_challenge=c1";

Deno.test("the broker starts the provider the reader chose in the app", async () => {
  for (const provider of ["google", "github", "facebook"]) {
    const res = await serve(`https://id.test/oauth2/auth?client_id=a&provider=${provider}`)(at);
    assertEquals(res.status, 200);
    const page = await res.text();
    assertStringIncludes(page, JSON.stringify(flow));
    assertStringIncludes(page, `const provider = "${provider}"`);
  }
});

Deno.test("a sign-in naming no provider of Kratos's, or one Kratos knows already, goes to Kratos's own flow", async () => {
  for (const res of [
    await serve("https://id.test/oauth2/auth?client_id=a&provider=email")(at),
    await serve("https://id.test/oauth2/auth?client_id=a")(at),
    await serve("https://id.test/oauth2/auth?client_id=a&provider=google", true)(at),
    await serve("https://id.test/oauth2/auth?client_id=a&prompt=login&max_age=0", true)(at),
  ]) assertEquals([res.status, res.headers.get("location")], [302, flow]);
});

Deno.test("OIDC prompt=login or max_age passes refresh=true to Kratos when skip is false", async () => {
  for (const query of ["prompt=login", "max_age=0", "prompt=select_account+login&max_age=300"]) {
    const res = await serve(`https://id.test/oauth2/auth?client_id=a&${query}`)(at);
    assertEquals([res.status, res.headers.get("location")], [302, `${flow}&refresh=true`]);
  }
  const social = await serve("https://id.test/oauth2/auth?client_id=a&provider=google&prompt=login&max_age=0")(at);
  assertEquals(social.status, 200);
  const page = await social.text();
  assertStringIncludes(page, JSON.stringify(`${flow}&refresh=true`));
  assertStringIncludes(page, `const provider = "google"`);
});
