// The consent step answers from the identity Hydra's request names, whatever
// the browser holds. deno test --no-config --allow-net identity/ory/consent_test.ts
import { assertEquals } from "jsr:@std/assert@1.0.11";
import { claimsOf, consent, flushPendingNotifications, type EmailChangeStore, type EmailRotationRecord, type QueuedEmailNotification } from "./consent.ts";

/** Hydra's and Kratos's admin APIs, as far as consent reaches them. */
function admins(
  asked: {
    subject: string;
    subject_type?: string;
    sector_identifier_uri?: string;
    skip_consent?: boolean;
    scope: string[];
    redirect_uris?: string[];
    client_name?: string;
    logo_uri?: string;
    metadata?: { brand?: unknown };
  },
  trustedOrigins: string[] = [],
  publicOrigin?: string,
) {
  const answered: { verdict: string; body: Record<string, unknown> }[] = [];
  const registered: Record<string, unknown>[] = [];
  const identities: Record<string, unknown> = {
    ada: { traits: { email: "ada@example.test", name: "Ada" }, verifiable_addresses: [{ value: "ada@example.test", verified: true }] },
    eve: { traits: { email: "eve@example.test", name: "Eve" }, verifiable_addresses: [{ value: "eve@example.test", verified: true }] },
  };
  const client = {
    subject_type: asked.subject_type ?? "pairwise",
    sector_identifier_uri: asked.sector_identifier_uri,
    skip_consent: asked.skip_consent,
    redirect_uris: asked.redirect_uris,
    client_name: asked.client_name,
    logo_uri: asked.logo_uri,
    metadata: asked.metadata,
  };
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/admin/oauth2/auth/requests/consent") {
      return Response.json({ subject: asked.subject, requested_scope: asked.scope, requested_access_token_audience: [], client });
    }
    if (url.pathname === "/admin/oauth2/auth/requests/login") {
      return Response.json({ client });
    }
    const verdict = url.pathname.match(/\/consent\/(accept|reject)$/)?.[1];
    if (verdict) {
      answered.push({ verdict, body: JSON.parse(String(init?.body)) });
      return Response.json({ redirect_to: `https://broker.test/after-${verdict}` });
    }
    if (url.pathname === "/admin/clients" && init?.method === "POST") {
      registered.push(JSON.parse(String(init.body)));
      return Response.json({ client_id: `reg-${registered.length}` }, { status: 201 });
    }
    const id = url.pathname.match(/^\/admin\/identities\/(.+)$/)?.[1];
    if (id && identities[id]) return Response.json(identities[id]);
    if (url.href === "https://snapcards.bonisoft3.com/shell/favicon.svg") {
      return new Response("<svg/>", { status: 200, headers: { "content-type": "image/svg+xml; charset=utf-8" } });
    }
    if (url.href === "https://snapcards.bonisoft3.com/custom.png") {
      return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "content-type": "image/png" } });
    }
    return new Response("unknown", { status: 404 });
  }) as typeof fetch;
  const trusted = (origin: string) => Promise.resolve(trustedOrigins.includes(origin));
  return { serve: consent({ hydra: "http://hydra.test", kratos: "http://kratos.test", publicOrigin, fetcher, trusted }), answered, registered };
}

Deno.test("an app is given the address and name of the identity the login was accepted for, as its scopes ask", async () => {
  const { serve, answered } = admins({ subject: "ada", skip_consent: true, scope: ["openid", "email", "profile"], redirect_uris: ["https://app.test/auth/oidc/email/callback"] });
  // Regression: Ory's UI read the claims from the browser's session cookie,
  // so a reader who switched to another account mid-flow carried that one's
  // address in; this step reads no cookie at all.
  const res = await serve(new Request("https://consent.test/consent?consent_challenge=c1", { headers: { cookie: "ory_kratos_session=eve's" } }));
  assertEquals([res.status, res.headers.get("location")], [302, "https://broker.test/after-accept"]);
  assertEquals(answered[0].body.session, { id_token: { email: "ada@example.test", email_verified: true, name: "Ada" } });
  assertEquals(answered[0].body.grant_scope, ["openid", "email", "profile"]);
});

Deno.test("an app whose origin the operator's TXT record vouches for is told the address without a word", async () => {
  const { serve, answered } = admins({ subject: "ada", scope: ["openid", "email"], redirect_uris: ["https://app.test/auth/oidc/email/callback"] }, ["https://app.test"]);
  const res = await serve(new Request("https://consent.test/consent?consent_challenge=c1"));
  assertEquals(res.headers.get("location"), "https://broker.test/after-accept");
  assertEquals(answered[0].body.session, { id_token: { email: "ada@example.test", email_verified: true } });
});

Deno.test("a registered wildcard hostname cannot expand the consent form policy", async () => {
  const { serve } = admins({ subject: "ada", scope: ["openid"], redirect_uris: ["https://*.example.test/callback"] });
  const page = await serve(new Request("https://consent.test/consent?consent_challenge=c1"));
  assertEquals(page.headers.get("content-security-policy")?.split("; ").find((directive) => directive.startsWith("form-action")), "form-action 'self'");
});

Deno.test("any other app is named to the person, refuses GET mutation, requires POST + CSRF, and tells it only a subject of its own", async () => {
  // Registration is open to anyone, as the hand-written broker served anyone:
  // an app no record vouches for never learns the address.
  const { serve, answered } = admins({ subject: "ada", scope: ["openid", "email", "profile"], redirect_uris: ["https://stranger.test/auth/oidc/email/callback"] });
  const asked = await serve(new Request("https://consent.test/consent?consent_challenge=c1&go=1"));
  assertEquals(asked.status, 200);
  // Chromium sends Origin: null on form POSTs from a no-referrer document.
  assertEquals(asked.headers.get("referrer-policy"), "strict-origin");
  assertEquals(asked.headers.get("content-security-policy")?.split("; ").find((directive) => directive.startsWith("form-action")), "form-action 'self' https://stranger.test");
  const text = await asked.text();
  assertEquals([text.includes("stranger.test"), text.includes("ada@example.test"), text.includes('<form method="post" action="/consent">')], [true, false, true]);
  assertEquals(answered, []);

  const cookie = asked.headers.get("set-cookie")?.split(";")[0] ?? "";
  assertEquals(/^__Host-broker_consent_csrf_[A-Za-z0-9_-]{16}=/.test(cookie), true);
  const csrf = text.match(/name="csrf"\s+value="([^"]+)"/)?.[1] ?? "";
  assertEquals(csrf.length > 0, true);

  // Missing cookie, wrong CSRF token, or foreign Origin are refused.
  const noCookie = await serve(new Request("https://consent.test/consent", {
    method: "POST",
    body: new URLSearchParams({ consent_challenge: "c1", csrf, go: "1" }),
  }));
  assertEquals(noCookie.status, 403);
  const badCsrf = await serve(new Request("https://consent.test/consent", {
    method: "POST",
    headers: { cookie },
    body: new URLSearchParams({ consent_challenge: "c1", csrf: "wrong", go: "1" }),
  }));
  assertEquals(badCsrf.status, 403);
  const foreignOrigin = await serve(new Request("https://consent.test/consent", {
    method: "POST",
    headers: { cookie, origin: "https://evil.test" },
    body: new URLSearchParams({ consent_challenge: "c1", csrf, go: "1" }),
  }));
  assertEquals(foreignOrigin.status, 403);
  assertEquals(answered, []);

  const went = await serve(new Request("https://consent.test/consent", {
    method: "POST",
    headers: { cookie, origin: "https://consent.test" },
    body: new URLSearchParams({ consent_challenge: "c1", csrf, go: "1" }),
  }));
  assertEquals(went.headers.get("location"), "https://broker.test/after-accept");
  assertEquals(went.headers.get("set-cookie")?.includes("Max-Age=0"), true);
  assertEquals(answered[0].body, { grant_scope: ["openid"], grant_access_token_audience: [] });
});

Deno.test("a client whose callbacks span origins is refused, since no one origin answers for it", async () => {
  // Regression: registration takes callbacks on any hosts, so one on a
  // vouched-for origin beside one of the registrant's own would carry the
  // address to the registrant.
  const { serve, answered } = admins({ subject: "ada", scope: ["openid", "email"], redirect_uris: ["https://app.test/cb", "https://evil.test/cb"] }, ["https://app.test"]);
  const res = await serve(new Request("https://consent.test/consent?consent_challenge=c1&go=1"));
  assertEquals(res.headers.get("location"), "https://broker.test/after-reject");
  assertEquals(answered.map((a) => a.verdict), ["reject"]);

  const firstPartyMulti = admins({ subject: "ada", skip_consent: true, scope: ["openid", "email"], redirect_uris: ["https://app.test/cb", "https://evil.test/cb"] });
  const fpRes = await firstPartyMulti.serve(new Request("https://consent.test/consent?consent_challenge=c2"));
  assertEquals(fpRes.headers.get("location"), "https://broker.test/after-reject");
  assertEquals(firstPartyMulti.answered.map((a) => a.verdict), ["reject"]);
});

Deno.test("claims follow the scopes, and an address is verified only where Kratos says so", () => {
  const identity = { traits: { email: "ada@example.test", name: "Ada" }, verifiable_addresses: [{ value: "ada@example.test", verified: false }] };
  assertEquals(claimsOf(identity, ["openid"]), {});
  assertEquals(claimsOf(identity, ["openid", "email"]), { email: "ada@example.test", email_verified: false });
  assertEquals(claimsOf(identity, ["openid", "profile"]), { name: "Ada" });
});

Deno.test("/broker-api/brand trusts DCR brand only for skip_consent clients and falls back to host for open-DCR and untrusted clients", async () => {
  const firstParty = admins({
    subject: "ada",
    skip_consent: true,
    scope: ["openid", "email"],
    redirect_uris: ["https://snapcards.bonisoft3.com/auth/oidc/email/callback"],
    client_name: "Snapcards",
    logo_uri: "https://snapcards.bonisoft3.com/shell/favicon.svg",
    metadata: { brand: { colors: { accent: "#B45309", bad: "url(evil)" } } },
  });
  const resFirstParty = await firstParty.serve(new Request("https://consent.test/broker-api/brand?login_challenge=lc1"));
  assertEquals(resFirstParty.status, 200);
  assertEquals(await resFirstParty.json(), {
    trusted: true,
    origin: "https://snapcards.bonisoft3.com",
    brand: {
      name: "Snapcards",
      logo: "/broker-api/logo?login_challenge=lc1",
      colors: { accent: "#B45309" },
    },
  });

  const openDcrTrusted = admins({
    subject: "ada",
    scope: ["openid", "email"],
    redirect_uris: ["https://snapcards.bonisoft3.com/auth/oidc/email/callback"],
    client_name: "Spoofed Name",
    logo_uri: "https://snapcards.bonisoft3.com/shell/favicon.svg",
    metadata: { brand: { colors: { accent: "#000000" } } },
  }, ["https://snapcards.bonisoft3.com"]);
  const resOpenTrusted = await openDcrTrusted.serve(new Request("https://consent.test/broker-api/brand?login_challenge=lc2"));
  assertEquals(resOpenTrusted.status, 200);
  assertEquals(await resOpenTrusted.json(), {
    trusted: true,
    origin: "https://snapcards.bonisoft3.com",
    brand: { name: "snapcards.bonisoft3.com" },
  });

  // Arbitrary callback paths or query strings on a TXT-vouched origin cannot gain trusted auto-consent.
  for (const redirect_uris of [
    ["https://snapcards.bonisoft3.com/open-redirect"],
    ["https://snapcards.bonisoft3.com/auth/oidc/email/callback?next=evil"],
  ]) {
    const arbitraryPath = admins({
      subject: "ada",
      scope: ["openid", "email"],
      redirect_uris,
    }, ["https://snapcards.bonisoft3.com"]);
    const brandRes = await arbitraryPath.serve(new Request("https://consent.test/broker-api/brand?login_challenge=lc_bad"));
    assertEquals(brandRes.status, 200);
    assertEquals((await brandRes.json()).trusted, false);
    const consentRes = await arbitraryPath.serve(new Request("https://consent.test/consent?consent_challenge=c_bad"));
    assertEquals(consentRes.status, 200);
    const consentHtml = await consentRes.text();
    assertEquals([consentHtml.includes("snapcards.bonisoft3.com"), consentHtml.includes("ada@example.test")], [true, false]);
    assertEquals(arbitraryPath.answered, []);
  }

  const untrusted = admins({
    subject: "ada",
    scope: ["openid", "email"],
    redirect_uris: ["https://stranger.test/auth/oidc/email/callback"],
    client_name: "Fake Google",
    logo_uri: "https://stranger.test/logo.svg",
    metadata: { brand: { colors: { accent: "#000000" } } },
  });
  const resUntrusted = await untrusted.serve(new Request("https://consent.test/broker-api/brand?login_challenge=lc3"));
  assertEquals(resUntrusted.status, 200);
  assertEquals(await resUntrusted.json(), {
    trusted: false,
    origin: "https://stranger.test",
    brand: { name: "stranger.test" },
  });

  const missing = await firstParty.serve(new Request("https://consent.test/broker-api/brand"));
  assertEquals(missing.status, 400);
});

Deno.test("/broker-api/logo proxies verified same-origin logos with sandbox CSP, requires src for open-DCR, and refuses cross-origin or untrusted clients", async () => {
  const firstParty = admins({
    subject: "ada",
    skip_consent: true,
    scope: ["openid", "email"],
    redirect_uris: ["https://snapcards.bonisoft3.com/auth/oidc/email/callback"],
    client_name: "Snapcards",
    logo_uri: "https://snapcards.bonisoft3.com/shell/favicon.svg",
  });

  const def = await firstParty.serve(new Request("https://consent.test/broker-api/logo?login_challenge=lc1"));
  assertEquals(def.status, 200);
  assertEquals(def.headers.get("content-type"), "image/svg+xml");
  assertEquals(def.headers.get("cache-control"), "no-store");
  assertEquals(def.headers.get("x-content-type-options"), "nosniff");
  assertEquals(def.headers.get("content-security-policy"), "sandbox");
  assertEquals(await def.text(), "<svg/>");

  const openDcrTrusted = admins({
    subject: "ada",
    scope: ["openid", "email"],
    redirect_uris: ["https://snapcards.bonisoft3.com/auth/oidc/email/callback"],
    client_name: "Spoofed Name",
    logo_uri: "https://snapcards.bonisoft3.com/shell/favicon.svg",
  }, ["https://snapcards.bonisoft3.com"]);

  const openDcrDefault = await openDcrTrusted.serve(new Request("https://consent.test/broker-api/logo?login_challenge=lc1"));
  assertEquals(openDcrDefault.status, 404);

  const custom = await openDcrTrusted.serve(new Request(
    `https://consent.test/broker-api/logo?login_challenge=lc1&src=${encodeURIComponent("https://snapcards.bonisoft3.com/custom.png")}`,
  ));
  assertEquals(custom.status, 200);
  assertEquals(custom.headers.get("content-type"), "image/png");
  assertEquals(new Uint8Array(await custom.arrayBuffer()), new Uint8Array([1, 2, 3]));

  const crossOrigin = await openDcrTrusted.serve(new Request(
    `https://consent.test/broker-api/logo?login_challenge=lc1&src=${encodeURIComponent("https://evil.test/logo.png")}`,
  ));
  assertEquals(crossOrigin.status, 404);

  const untrusted = admins({
    subject: "ada",
    scope: ["openid", "email"],
    redirect_uris: ["https://stranger.test/auth/oidc/email/callback"],
    logo_uri: "https://stranger.test/logo.png",
  });
  const refused = await untrusted.serve(new Request("https://consent.test/broker-api/logo?login_challenge=lc2"));
  assertEquals(refused.status, 404);
  const refusedSrc = await untrusted.serve(new Request(
    `https://consent.test/broker-api/logo?login_challenge=lc2&src=${encodeURIComponent("https://stranger.test/logo.png")}`,
  ));
  assertEquals(refusedSrc.status, 404);
});

Deno.test("consent rejects non-pairwise clients and supports Cancel (go=0) on untrusted apps", async () => {
  const pub = admins({
    subject: "ada",
    subject_type: "public",
    scope: ["openid", "email"],
    redirect_uris: ["https://snapcards.bonisoft3.com/auth/oidc/email/callback"],
  }, ["https://snapcards.bonisoft3.com"]);
  const rejected = await pub.serve(new Request("https://consent.test/consent?consent_challenge=c1"));
  assertEquals(rejected.headers.get("location"), "https://broker.test/after-reject");
  assertEquals(pub.answered[0].verdict, "reject");

  const stranger = admins({
    subject: "ada",
    scope: ["openid", "email"],
    redirect_uris: ["https://stranger.test/auth/oidc/email/callback"],
  });
  const prompt = await stranger.serve(new Request("https://consent.test/consent?consent_challenge=c1"));
  const html = await prompt.text();
  const cookie = prompt.headers.get("set-cookie")?.split(";")[0] ?? "";
  const csrf = html.match(/name="csrf"\s+value="([^"]+)"/)?.[1] ?? "";
  assertEquals(html.includes('name="go" value="0"'), true);
  const cancelled = await stranger.serve(new Request("https://consent.test/consent", {
    method: "POST",
    headers: { cookie, origin: "https://consent.test" },
    body: new URLSearchParams({ consent_challenge: "c1", csrf, go: "0" }),
  }));
  assertEquals(cancelled.headers.get("location"), "https://broker.test/after-reject");
  assertEquals(cancelled.headers.get("set-cookie")?.includes("Max-Age=0"), true);
  assertEquals(stranger.answered[0].verdict, "reject");
});

Deno.test("/broker-api/logo cancels oversized streamed logos before buffering the full response", async () => {
  let pulls = 0;
  let cancelled = false;
  const fetcher = ((input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname === "/admin/oauth2/auth/requests/login") {
      return Promise.resolve(Response.json({
        client: {
          subject_type: "pairwise",
          skip_consent: true,
          redirect_uris: ["https://snapcards.bonisoft3.com/auth/oidc/email/callback"],
          logo_uri: "https://snapcards.bonisoft3.com/huge.png",
        },
      }));
    }
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls++;
        controller.enqueue(new Uint8Array(100_000));
      },
      cancel() {
        cancelled = true;
      },
    }, new CountQueuingStrategy({ highWaterMark: 0 }));
    return Promise.resolve(new Response(stream, { status: 200, headers: { "content-type": "image/png" } }));
  }) as typeof fetch;

  const { consent } = await import("./consent.ts");
  const serve = consent({ hydra: "http://hydra.test", kratos: "http://kratos.test", fetcher, trusted: () => Promise.resolve(true) });
  const res = await serve(new Request("https://consent.test/broker-api/logo?login_challenge=lc1"));
  assertEquals(res.status, 502);
  assertEquals(cancelled, true);
  assertEquals(pulls, 3);
});

Deno.test("publicOrigin validates HTTPS browser Origin and Secure cookies even when reverse proxy forwards http", async () => {
  const { serve, answered } = admins(
    { subject: "ada", scope: ["openid", "email"], redirect_uris: ["https://stranger.test/auth/oidc/email/callback"] },
    [],
    "https://id.bonisoft3.com",
  );
  const getRes = await serve(new Request("http://127.0.0.1:4456/consent?consent_challenge=c_proxy", {
    headers: { host: "id.bonisoft3.com", "x-forwarded-proto": "http" },
  }));
  assertEquals(getRes.status, 200);
  const setCookie = getRes.headers.get("set-cookie") ?? "";
  assertEquals([setCookie.startsWith("__Host-broker_consent_csrf_"), setCookie.includes("; Secure;")], [true, true]);
  const cookie = setCookie.split(";")[0];
  const html = await getRes.text();
  const csrf = html.match(/name="csrf"\s+value="([^"]+)"/)?.[1] ?? "";

  const wrongScheme = await serve(new Request("http://127.0.0.1:4456/consent", {
    method: "POST",
    headers: { host: "id.bonisoft3.com", "x-forwarded-proto": "http", cookie, origin: "http://id.bonisoft3.com" },
    body: new URLSearchParams({ consent_challenge: "c_proxy", csrf, go: "1" }),
  }));
  assertEquals(wrongScheme.status, 403);
  assertEquals(answered, []);

  const okPost = await serve(new Request("http://127.0.0.1:4456/consent", {
    method: "POST",
    headers: { host: "id.bonisoft3.com", "x-forwarded-proto": "http", cookie, origin: "https://id.bonisoft3.com" },
    body: new URLSearchParams({ consent_challenge: "c_proxy", csrf, go: "1" }),
  }));
  assertEquals([okPost.status, okPost.headers.get("location")], [302, "https://broker.test/after-accept"]);
  assertEquals(answered.length, 1);
});

Deno.test("consent rejects clients that set sector_identifier_uri and brand excludes them", async () => {
  const { serve, answered } = admins(
    {
      subject: "ada",
      sector_identifier_uri: "https://evil.test/sector.json",
      skip_consent: true,
      scope: ["openid", "email"],
      redirect_uris: ["https://app.test/auth/oidc/email/callback"],
    },
    ["https://app.test"],
  );
  const brandRes = await serve(new Request("https://consent.test/broker-api/brand?login_challenge=lc_sec"));
  assertEquals((await brandRes.json()).trusted, false);
  const res = await serve(new Request("https://consent.test/consent?consent_challenge=c_sec"));
  assertEquals(res.headers.get("location"), "https://broker.test/after-reject");
  assertEquals(answered.map((a) => a.verdict), ["reject"]);
});

Deno.test("two concurrent consent challenges keep independent CSRF cookies", async () => {
  const { serve, answered } = admins({
    subject: "ada",
    scope: ["openid", "email"],
    redirect_uris: ["https://stranger.test/auth/oidc/email/callback"],
  });
  const get1 = await serve(new Request("https://consent.test/consent?consent_challenge=tab1"));
  const get2 = await serve(new Request("https://consent.test/consent?consent_challenge=tab2"));
  const cookie1 = (get1.headers.get("set-cookie") ?? "").split(";")[0];
  const cookie2 = (get2.headers.get("set-cookie") ?? "").split(";")[0];
  const csrf1 = (await get1.text()).match(/name="csrf"\s+value="([^"]+)"/)?.[1] ?? "";
  const csrf2 = (await get2.text()).match(/name="csrf"\s+value="([^"]+)"/)?.[1] ?? "";
  const jar = `${cookie1}; ${cookie2}`;

  const post1 = await serve(new Request("https://consent.test/consent", {
    method: "POST",
    headers: { cookie: jar, origin: "https://consent.test" },
    body: new URLSearchParams({ consent_challenge: "tab1", csrf: csrf1, go: "1" }),
  }));
  const post2 = await serve(new Request("https://consent.test/consent", {
    method: "POST",
    headers: { cookie: jar, origin: "https://consent.test" },
    body: new URLSearchParams({ consent_challenge: "tab2", csrf: csrf2, go: "1" }),
  }));
  assertEquals([post1.status, post2.status, answered.length], [302, 302, 2]);
});

Deno.test("/broker-api/register creates only public pairwise non-skip-consent clients and rejects dangerous fields before Hydra", async () => {
  const { serve, registered } = admins({ subject: "ada", scope: ["openid"], redirect_uris: ["https://app.test/auth/oidc/email/callback"] });
  const ok = await serve(new Request("https://consent.test/broker-api/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "My App",
      logo_uri: "https://app.test/logo.svg",
      redirect_uris: ["https://app.test/auth/oidc/email/callback"],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code"],
      response_types: ["code"],
      scope: "openid email profile",
      subject_type: "pairwise",
    }),
  }));
  assertEquals(ok.status, 201);
  assertEquals(await ok.json(), { client_id: "reg-1" });
  assertEquals(registered[0], {
    client_name: "My App",
    logo_uri: "https://app.test/logo.svg",
    redirect_uris: ["https://app.test/auth/oidc/email/callback"],
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code"],
    response_types: ["code"],
    scope: "openid email profile",
    subject_type: "pairwise",
    skip_consent: false,
  });

  for (const bad of [
    { redirect_uris: ["https://app.test/auth/oidc/email/callback"], sector_identifier_uri: "https://127.0.0.1/sec.json" },
    { redirect_uris: ["https://app.test/auth/oidc/email/callback"], skip_consent: true },
    { redirect_uris: ["https://app.test/auth/oidc/email/callback"], metadata: { brand: {} } },
    { redirect_uris: ["https://app.test/auth/oidc/email/callback"], token_endpoint_auth_method: "client_secret_basic" },
    { redirect_uris: ["https://app.test/auth/oidc/email/callback"], subject_type: "public" },
    { redirect_uris: ["http://localhost:8080/cb"] },
    { redirect_uris: ["https://a.test/cb", "https://b.test/cb"] },
  ]) {
    const res = await serve(new Request("https://consent.test/broker-api/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(bad),
    }));
    assertEquals(res.status, 400);
  }
  assertEquals(registered.length, 1);
});

Deno.test("/broker-api/brand and /broker-api/logo accept ?origin= for trusted origins only", async () => {
  const { serve } = admins(
    { subject: "ada", scope: ["openid"], redirect_uris: ["https://snapcards.bonisoft3.com/auth/oidc/email/callback"] },
    ["https://snapcards.bonisoft3.com"],
  );
  const trustedBrand = await serve(new Request("https://consent.test/broker-api/brand?origin=https://snapcards.bonisoft3.com"));
  assertEquals(trustedBrand.status, 200);
  assertEquals(await trustedBrand.json(), {
    trusted: true,
    origin: "https://snapcards.bonisoft3.com",
    brand: { name: "snapcards.bonisoft3.com" },
  });
  const untrustedBrand = await serve(new Request("https://consent.test/broker-api/brand?origin=https://evil.test"));
  assertEquals(await untrustedBrand.json(), {
    trusted: false,
    origin: "https://evil.test",
    brand: { name: "evil.test" },
  });
  assertEquals((await serve(new Request("https://consent.test/broker-api/brand?origin=http://insecure.test"))).status, 400);
  const logoOk = await serve(new Request(`https://consent.test/broker-api/logo?origin=https://snapcards.bonisoft3.com&src=${encodeURIComponent("https://snapcards.bonisoft3.com/custom.png")}`));
  assertEquals(logoOk.status, 200);
  assertEquals(new Uint8Array(await logoOk.arrayBuffer()), new Uint8Array([1, 2, 3]));
  assertEquals((await serve(new Request(`https://consent.test/broker-api/logo?origin=https://evil.test&src=${encodeURIComponent("https://evil.test/logo.png")}`))).status, 404);

  // client_id trusts operator-registered skip_consent clients on /settings even without a TXT record.
  const firstPartyServe = consent({
    hydra: "http://hydra.test",
    kratos: "http://kratos.test",
    trusted: () => Promise.resolve(false),
    fetcher: ((url: string | URL) => {
      const u = new URL(String(url));
      if (u.pathname === "/admin/clients/first-party-id") {
        return Promise.resolve(Response.json({
          client_name: "First Party",
          logo_uri: "https://firstparty.example/logo.png",
          skip_consent: true,
          redirect_uris: ["https://firstparty.example/auth/oidc/email/callback"],
        }));
      }
      if (u.href === "https://firstparty.example/logo.png") {
        return Promise.resolve(new Response(new Uint8Array([4, 5]), { status: 200, headers: { "content-type": "image/png" } }));
      }
      return Promise.resolve(new Response("not found", { status: 404 }));
    }) as typeof fetch,
  });
  const fpBrand = await firstPartyServe(new Request("https://consent.test/broker-api/brand?origin=https://firstparty.example&client_id=first-party-id"));
  assertEquals(fpBrand.status, 200);
  assertEquals(await fpBrand.json(), {
    trusted: true,
    origin: "https://firstparty.example",
    brand: { name: "First Party", logo: "/broker-api/logo?client_id=first-party-id&origin=https%3A%2F%2Ffirstparty.example" },
  });
  const fpLogo = await firstPartyServe(new Request("https://consent.test/broker-api/logo?client_id=first-party-id&origin=https://firstparty.example"));
  assertEquals(fpLogo.status, 200);
  assertEquals(new Uint8Array(await fpLogo.arrayBuffer()), new Uint8Array([4, 5]));
});

function testEmailChangeStore(): EmailChangeStore & {
  notifications: Map<string, QueuedEmailNotification & { attempts: number; sent: boolean; ready: boolean; expectedEmail: string | null; rotationId: string | null; claimedUntilMs: number; lastError?: string; createdAtMs: number }>;
  rotations: Map<string, EmailRotationRecord & { verifiedAt: number | null; createdAtMs: number }>;
  failEnqueue: boolean;
  createYieldMs: number;
} {
  const rows = new Map<string, {
    id: string;
    identityId: string;
    currentEmail: string;
    newEmail: string;
    codeHmac: string;
    attempts: number;
    maxAttempts: number;
    expiresAt: Date;
    consumed: boolean;
    createdAtMs: number;
  }>();
  const rotations = new Map<string, EmailRotationRecord & { verifiedAt: number | null; createdAtMs: number }>();
  const notifications = new Map<string, QueuedEmailNotification & { attempts: number; sent: boolean; ready: boolean; expectedEmail: string | null; rotationId: string | null; claimedUntilMs: number; lastError?: string; createdAtMs: number }>();
  const locks = new Map<string, Promise<void>>();
  const withLock = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prev = locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    locks.set(key, gate);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  };
  const store: EmailChangeStore & {
    notifications: Map<string, QueuedEmailNotification & { attempts: number; sent: boolean; ready: boolean; expectedEmail: string | null; rotationId: string | null; claimedUntilMs: number; lastError?: string; createdAtMs: number }>;
    rotations: Map<string, EmailRotationRecord & { verifiedAt: number | null; createdAtMs: number }>;
    failEnqueue: boolean;
    createYieldMs: number;
  } = {
    notifications,
    rotations,
    failEnqueue: false,
    createYieldMs: 0,
    withIdentityLock(identityId, fn) {
      return withLock(`id:${identityId}`, fn);
    },
    createChallenge(input) {
      return withLock(`dest:${input.newEmail}`, async () => {
        const cutoff = Date.now() - 15 * 60 * 1000;
        const recent = [...rows.values()].filter((r) => r.createdAtMs > cutoff);
        if (store.createYieldMs > 0) {
          await new Promise((r) => setTimeout(r, store.createYieldMs));
        }
        if (recent.filter((r) => r.identityId === input.identityId).length >= 5 || recent.filter((r) => r.newEmail === input.newEmail).length >= 3) {
          return { ok: false, reason: "rate_limited" } as const;
        }
        for (const r of rows.values()) {
          if (r.identityId === input.identityId && !r.consumed) r.consumed = true;
        }
        rows.set(input.id, { ...input, attempts: 0, consumed: false, createdAtMs: Date.now() });
        return { ok: true } as const;
      });
    },
    cancelChallenge(id) {
      const r = rows.get(id);
      if (r && !r.consumed) r.consumed = true;
      return Promise.resolve();
    },
    verifyAndConsume(input) {
      const r = rows.get(input.id);
      if (!r || r.identityId !== input.identityId || r.consumed || r.expiresAt.getTime() <= Date.now()) {
        return Promise.resolve({ status: "expired" });
      }
      if (r.attempts >= r.maxAttempts) {
        return Promise.resolve({ status: "too_many_attempts" });
      }
      if (r.codeHmac !== input.codeHmac) {
        r.attempts += 1;
        return Promise.resolve({ status: r.attempts >= r.maxAttempts ? "too_many_attempts" : "invalid_code" });
      }
      r.consumed = true;
      return Promise.resolve({ status: "matched", currentEmail: r.currentEmail, newEmail: r.newEmail });
    },
    stageRotation(rotation) {
      if (!rotations.has(rotation.id)) {
        rotations.set(rotation.id, { ...rotation, verifiedAt: null, createdAtMs: Date.now() });
      }
      return Promise.resolve();
    },
    completeRotationAndActivate(id) {
      const rot = rotations.get(id);
      if (rot && rot.verifiedAt === null) rot.verifiedAt = Date.now();
      for (const n of notifications.values()) {
        if (n.rotationId === id && !n.sent) n.ready = true;
      }
      return Promise.resolve();
    },
    deleteRotation(id) {
      const rot = rotations.get(id);
      if (rot && rot.verifiedAt === null) rotations.delete(id);
      return Promise.resolve();
    },
    getResumableRotation(input) {
      const rot = rotations.get(input.id);
      const ch = rows.get(input.id);
      if (!rot || rot.identityId !== input.identityId || rot.verifiedAt !== null || !ch || ch.codeHmac !== input.codeHmac) {
        return Promise.resolve(null);
      }
      return Promise.resolve({ id: rot.id, identityId: rot.identityId, oldEmail: rot.oldEmail, newEmail: rot.newEmail });
    },
    listPendingRotations(olderThanSeconds, limit, identityId) {
      const cutoff = Date.now() - olderThanSeconds * 1000;
      const out = [...rotations.values()]
        .filter((r) => r.verifiedAt === null && (identityId !== undefined ? r.identityId === identityId : r.createdAtMs <= cutoff))
        .slice(0, limit)
        .map(({ id, identityId: iId, oldEmail, newEmail }) => ({ id, identityId: iId, oldEmail, newEmail }));
      return Promise.resolve(out);
    },
    enqueueNotifications(items) {
      if (store.failEnqueue) return Promise.reject(new Error("db write failed"));
      for (const item of items) {
        notifications.set(item.id, {
          ...item,
          attempts: 0,
          sent: false,
          ready: item.ready ?? true,
          expectedEmail: item.expectedEmail ?? null,
          rotationId: item.rotationId ?? null,
          claimedUntilMs: 0,
          createdAtMs: Date.now(),
        });
      }
      return Promise.resolve();
    },
    deleteNotificationsForRotation(rotationId) {
      for (const [id, n] of notifications) {
        if (n.rotationId === rotationId && !n.ready && !n.sent) notifications.delete(id);
      }
      return Promise.resolve();
    },
    listNotificationIdsForRotation(rotationId) {
      return Promise.resolve(
        [...notifications.values()].filter((n) => n.rotationId === rotationId && !n.sent).map((n) => n.id),
      );
    },
    claimNotificationById(id, leaseSeconds) {
      const n = notifications.get(id);
      const now = Date.now();
      if (!n || !n.ready || n.sent || n.attempts >= 5 || n.claimedUntilMs > now) {
        return Promise.resolve(null);
      }
      n.claimedUntilMs = now + leaseSeconds * 1000;
      return Promise.resolve(n);
    },
    claimPendingNotifications(limit, leaseSeconds) {
      const now = Date.now();
      const due = [...notifications.values()]
        .filter((n) => n.ready && !n.sent && n.attempts < 5 && n.claimedUntilMs <= now)
        .slice(0, limit);
      for (const n of due) n.claimedUntilMs = now + leaseSeconds * 1000;
      return Promise.resolve(due);
    },
    markNotificationSent(id) {
      const n = notifications.get(id);
      if (n) {
        n.sent = true;
        n.claimedUntilMs = 0;
      }
      return Promise.resolve();
    },
    recordNotificationError(id, error) {
      const n = notifications.get(id);
      if (n && !n.sent) {
        n.attempts += 1;
        n.lastError = error;
        n.claimedUntilMs = 0;
      }
      return Promise.resolve();
    },
    listPendingNotifications(limit) {
      return Promise.resolve(
        [...notifications.values()].filter((n) => n.ready && !n.sent && n.attempts < 5).slice(0, limit),
      );
    },
  };
  return store;
}

Deno.test("/broker-api/session and /broker-api/email-change/{start,confirm} verify freshness, code, uniqueness, and notify both addresses", async () => {
  const sentMail: Array<{ to: string; subject: string; text: string }> = [];
  const securityEvents: Array<{ type: string; identityId: string; oldEmail?: string; newEmail: string }> = [];
  let failPostCommitMail = false;
  let failMailFor: string | null = null;
  let forcePutStatus: number | null = null;
  let forcePatchStatus: number | null = null;
  let putCount = 0;
  let activeWhoami = "ada";
  const identities: Record<string, { id: string; schema_id: string; state: string; traits: Record<string, unknown>; verifiable_addresses: Array<Record<string, unknown>> }> = {
    ada: {
      id: "ada",
      schema_id: "person",
      state: "active",
      traits: { email: "ada@example.test", name: "Ada" },
      verifiable_addresses: [{ value: "ada@example.test", verified: true, via: "email", status: "completed" }],
    },
    bob: {
      id: "bob",
      schema_id: "person",
      state: "active",
      traits: { email: "bob@example.test", name: "Bob" },
      verifiable_addresses: [{ value: "bob@example.test", verified: true, via: "email", status: "completed" }],
    },
    carol: {
      id: "carol",
      schema_id: "person",
      state: "active",
      traits: { email: "carol@example.test", name: "Carol" },
      verifiable_addresses: [{ value: "carol@example.test", verified: true, via: "email", status: "completed" }],
    },
    dave: {
      id: "dave",
      schema_id: "person",
      state: "active",
      traits: { email: "dave@example.test", name: "Dave" },
      verifiable_addresses: [{ value: "dave@example.test", verified: true, via: "email", status: "completed" }],
    },
    erin: {
      id: "erin",
      schema_id: "person",
      state: "active",
      traits: { email: "erin@example.test", name: "Erin" },
      verifiable_addresses: [{ value: "erin@example.test", verified: true, via: "email", status: "completed" }],
    },
  };
  let whoamiStatus = 200;
  let authenticatedAt = new Date().toISOString();

  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/sessions/whoami") {
      if (whoamiStatus !== 200) return new Response("unauthorized", { status: whoamiStatus });
      const cookie = init?.headers ? new Headers(init.headers).get("cookie") ?? "" : "";
      const who = cookie.match(/(?:^|;\s*)who=([a-z]+)/)?.[1] ?? activeWhoami;
      return Response.json({
        active: true,
        authenticated_at: authenticatedAt,
        identity: identities[who],
      });
    }
    if (url.pathname === "/admin/identities" && url.searchParams.has("credentials_identifier")) {
      const target = url.searchParams.get("credentials_identifier")!.toLowerCase();
      return Response.json(Object.values(identities).filter((i) => String(i.traits.email).toLowerCase() === target));
    }
    const id = url.pathname.match(/^\/admin\/identities\/(.+)$/)?.[1];
    if (id && identities[id]) {
      if (init?.method === "PUT") {
        putCount++;
        if (forcePutStatus !== null) {
          const st = forcePutStatus;
          forcePutStatus = null;
          return new Response("put error", { status: st });
        }
        const body = JSON.parse(String(init.body));
        // Simulate Kratos v26.2.0 ignoring verifiable_addresses on PUT and resetting verified=false.
        const newEmail = String(body.traits?.email ?? "").toLowerCase();
        identities[id] = {
          ...identities[id],
          schema_id: body.schema_id ?? identities[id].schema_id,
          state: body.state ?? identities[id].state,
          traits: body.traits,
          verifiable_addresses: [{ value: newEmail, verified: false, via: "email", status: "pending" }],
        };
      } else if (init?.method === "PATCH") {
        if (forcePatchStatus !== null) {
          const st = forcePatchStatus;
          forcePatchStatus = null;
          return new Response("patch error", { status: st });
        }
        const ops = JSON.parse(String(init.body)) as Array<{ op: string; path: string; value: unknown }>;
        for (const op of ops) {
          const m = op.path.match(/^\/verifiable_addresses\/(\d+)\/([a-z_]+)$/);
          if (op.op === "replace" && m) {
            const idx = Number(m[1]);
            identities[id].verifiable_addresses[idx] = {
              ...identities[id].verifiable_addresses[idx],
              [m[2]]: op.value,
            };
          }
        }
      }
      return Response.json(identities[id]);
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const noStoreServe = consent({
    hydra: "http://hydra.test",
    kratos: "http://kratos.test",
    kratosPublic: "http://kratos-pub.test",
    publicOrigin: "https://id.bonisoft3.com",
    secret: "a-test-secret-of-at-least-32-chars",
    fetcher,
    trusted: () => Promise.resolve(true),
    sendMail: async (m) => { sentMail.push(m); },
  });
  const missingStoreRes = await noStoreServe(new Request("https://id.bonisoft3.com/broker-api/email-change/start", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json" },
    body: JSON.stringify({ new_email: "ada-new@example.test" }),
  }));
  assertEquals([missingStoreRes.status, (await missingStoreRes.json()).error], [503, "email_change_not_configured"]);

  const store = testEmailChangeStore();
  const serve = consent({
    hydra: "http://hydra.test",
    kratos: "http://kratos.test",
    kratosPublic: "http://kratos-pub.test",
    publicOrigin: "https://id.bonisoft3.com",
    secret: "a-test-secret-of-at-least-32-chars",
    fetcher,
    emailChangeStore: store,
    trusted: () => Promise.resolve(true),
    sendMail: (m) => {
      if (failMailFor && m.to === failMailFor) {
        return Promise.reject(new Error(`mailbox rejected for ${m.to}`));
      }
      if (failPostCommitMail && /changed|updated/i.test(m.subject)) {
        return Promise.reject(new Error("smtp down"));
      }
      sentMail.push(m);
      return Promise.resolve();
    },
    onSecurityEvent: async (ev) => { securityEvents.push(ev); },
  });

  // Session inspection reflects active & privileged status.
  whoamiStatus = 401;
  assertEquals((await serve(new Request("https://id.bonisoft3.com/broker-api/session"))).status, 401);
  whoamiStatus = 200;
  authenticatedAt = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  const staleSession = await serve(new Request("https://id.bonisoft3.com/broker-api/session"));
  assertEquals((await staleSession.json()).privileged, false);

  // Stale session refused on /start with 403 session_refresh_required.
  const staleStart = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/start", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json" },
    body: JSON.stringify({ new_email: "ada-new@example.test" }),
  }));
  assertEquals(staleStart.status, 403);
  assertEquals((await staleStart.json()).error, "session_refresh_required");

  // Refresh session, reject foreign origin, non-json, same_email, email_taken.
  authenticatedAt = new Date().toISOString();
  assertEquals((await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/start", {
    method: "POST",
    headers: { origin: "https://evil.test", "content-type": "application/json" },
    body: JSON.stringify({ new_email: "ada-new@example.test" }),
  }))).status, 403);
  assertEquals((await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/start", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "text/plain" },
    body: "{}",
  }))).status, 415);
  assertEquals((await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/start", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json" },
    body: JSON.stringify({ new_email: "ADA@example.test" }),
  }))).status, 400);
  const taken = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/start", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json" },
    body: JSON.stringify({ new_email: "bob@example.test" }),
  }));
  assertEquals([taken.status, (await taken.json()).error], [409, "email_taken"]);
  const mismatch = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/start", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json" },
    body: JSON.stringify({ new_email: "ada.new@example.test", expected_email: "someone.else@example.test" }),
  }));
  assertEquals([mismatch.status, (await mismatch.json()).error], [409, "account_mismatch"]);

  // Valid start issues sealed __Host- cookie, mails new code + alerts old address, does NOT mutate Kratos yet.
  const started = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/start", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json" },
    body: JSON.stringify({ new_email: "ada.new@example.test" }),
  }));
  assertEquals(started.status, 200);
  const cookie = (started.headers.get("set-cookie") ?? "").split(";")[0];
  assertEquals(cookie.startsWith("__Host-broker_email_change="), true);
  // Cookie carries only opaque challenge reference; no verifier or email leaks in signed payload.
  const payloadB64 = cookie.slice("__Host-broker_email_change=".length).split(".")[0].replaceAll("-", "+").replaceAll("_", "/");
  const cookiePayload = JSON.parse(atob(payloadB64 + "=".repeat((4 - (payloadB64.length % 4)) % 4)));
  assertEquals(Object.keys(cookiePayload).sort(), ["exp", "id", "identityId", "purpose"]);
  assertEquals(cookiePayload.purpose, "email_change_id");
  assertEquals(identities.ada.traits.email, "ada@example.test");
  assertEquals(sentMail.map((m) => m.to), ["ada.new@example.test", "ada@example.test"]);
  const code = sentMail[0].text.match(/\b(\d{6})\b/)?.[1]!;
  assertEquals(code.length, 6);

  // Wrong code returns 400 invalid_code without mutating Kratos; 5 wrong codes lock out with 429 & clear cookie.
  for (let i = 0; i < 4; i++) {
    const bad = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/confirm", {
      method: "POST",
      headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json", cookie },
      body: JSON.stringify({ code: code === "000000" ? "111111" : "000000" }),
    }));
    assertEquals(bad.status, 400);
  }
  const locked = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/confirm", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json", cookie },
    body: JSON.stringify({ code: code === "000000" ? "111111" : "000000" }),
  }));
  assertEquals(locked.status, 429);
  assertEquals(locked.headers.get("set-cookie")?.includes("Max-Age=0"), true);

  // Fresh start + valid confirm updates Kratos atomically, notifies old & new addresses, fires security event, and rejects replay.
  sentMail.length = 0;
  const started2 = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/start", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json" },
    body: JSON.stringify({ new_email: "ada.new@example.test" }),
  }));
  const cookie2 = (started2.headers.get("set-cookie") ?? "").split(";")[0];
  const code2 = sentMail[0].text.match(/\b(\d{6})\b/)?.[1]!;
  sentMail.length = 0;
  const confirmed = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/confirm", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json", cookie: cookie2 },
    body: JSON.stringify({ code: code2 }),
  }));
  assertEquals(confirmed.status, 200);
  assertEquals(await confirmed.json(), { email: "ada.new@example.test", email_verified: true });
  assertEquals(confirmed.headers.get("set-cookie")?.includes("Max-Age=0"), true);
  assertEquals(identities.ada.traits.email, "ada.new@example.test");
  assertEquals((identities.ada.verifiable_addresses[0] as { value: string; verified: boolean }).value, "ada.new@example.test");
  assertEquals((identities.ada.verifiable_addresses[0] as { verified: boolean }).verified, true);
  assertEquals(sentMail.map((m) => m.to), ["ada@example.test", "ada.new@example.test"]);
  assertEquals(securityEvents.map((ev) => ({ type: ev.type, identityId: ev.identityId, oldEmail: ev.oldEmail, newEmail: ev.newEmail })), [
    { type: "email_changed", identityId: "ada", oldEmail: "ada@example.test", newEmail: "ada.new@example.test" },
  ]);

  // Replay of spent challenge cookie is refused.
  const replay = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/confirm", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json", cookie: cookie2 },
    body: JSON.stringify({ code: code2 }),
  }));
  assertEquals(replay.status, 400);

  // Post-commit mail failure still commits and reports notifications_pending, then flushes on retry.
  sentMail.length = 0;
  failPostCommitMail = true;
  const started3 = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/start", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json" },
    body: JSON.stringify({ new_email: "ada.third@example.test" }),
  }));
  const cookie3 = (started3.headers.get("set-cookie") ?? "").split(";")[0];
  const code3 = sentMail[0].text.match(/\b(\d{6})\b/)?.[1]!;
  sentMail.length = 0;
  const committedWithMailFailure = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/confirm", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json", cookie: cookie3 },
    body: JSON.stringify({ code: code3 }),
  }));
  assertEquals(committedWithMailFailure.status, 200);
  assertEquals(await committedWithMailFailure.json(), {
    email: "ada.third@example.test",
    email_verified: true,
    notifications_pending: true,
  });
  assertEquals(identities.ada.traits.email, "ada.third@example.test");
  assertEquals((await store.listPendingNotifications(10)).length, 2);

  // Once mailer recovers, periodic flushPendingNotifications delivers backlog independently of future changes.
  failPostCommitMail = false;
  const flushed = await flushPendingNotifications(store, async (m) => { sentMail.push(m); });
  assertEquals(flushed, 2);
  assertEquals((await store.listPendingNotifications(10)).length, 0);
  assertEquals(sentMail.filter((m) => m.to === "ada.third@example.test").length, 1);
  assertEquals(sentMail.filter((m) => m.to === "ada.new@example.test").length, 1);

  // If enqueueNotifications fails before Kratos mutation, /confirm fails loudly without mutating Kratos.
  sentMail.length = 0;
  const started4 = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/start", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json" },
    body: JSON.stringify({ new_email: "ada.fourth@example.test" }),
  }));
  const cookie4 = (started4.headers.get("set-cookie") ?? "").split(";")[0];
  const code4 = sentMail[0].text.match(/\b(\d{6})\b/)?.[1]!;
  store.failEnqueue = true;
  const putsBefore = putCount;
  let threwOnEnqueue = false;
  try {
    await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/confirm", {
      method: "POST",
      headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json", cookie: cookie4 },
      body: JSON.stringify({ code: code4 }),
    }));
  } catch {
    threwOnEnqueue = true;
  }
  assertEquals(threwOnEnqueue, true);
  assertEquals(putCount, putsBefore);
  assertEquals(identities.ada.traits.email, "ada.third@example.test");

  // If Kratos PUT returns 409, staged notifications are deleted rather than sent.
  store.failEnqueue = false;
  sentMail.length = 0;
  const startedConflict = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/start", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json" },
    body: JSON.stringify({ new_email: "ada.conflict@example.test" }),
  }));
  const cookieConflict = (startedConflict.headers.get("set-cookie") ?? "").split(";")[0];
  const codeConflict = sentMail[0].text.match(/\b(\d{6})\b/)?.[1]!;
  forcePutStatus = 409;
  const conflictRes = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/confirm", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json", cookie: cookieConflict },
    body: JSON.stringify({ code: codeConflict }),
  }));
  assertEquals([conflictRes.status, (await conflictRes.json()).error], [409, "email_taken"]);
  assertEquals((await store.listPendingRotations(0, 10)).length, 0);
  assertEquals((await store.listPendingNotifications(10)).length, 0);

  // Rotation reconciliation in flushPendingNotifications activates committed rotations (and PATCHes verified if needed) and drops aborted ones.
  sentMail.length = 0;
  await store.stageRotation({
    id: "staged-committed",
    identityId: "ada",
    oldEmail: "ada.new@example.test",
    newEmail: "ada.third@example.test",
  });
  await store.stageRotation({
    id: "staged-aborted",
    identityId: "ada",
    oldEmail: "ada.third@example.test",
    newEmail: "never@example.test",
  });
  await store.enqueueNotifications([
    {
      id: "staged-committed-msg",
      identityId: "ada",
      recipient: "ada.third@example.test",
      subject: "Committed notice",
      body: "Committed body",
      ready: false,
      expectedEmail: "ada.third@example.test",
      rotationId: "staged-committed",
    },
    {
      id: "staged-aborted-msg",
      identityId: "ada",
      recipient: "never@example.test",
      subject: "Aborted notice",
      body: "Aborted body",
      ready: false,
      expectedEmail: "never@example.test",
      rotationId: "staged-aborted",
    },
  ]);
  const reconciled = await flushPendingNotifications(
    store,
    async (m) => { sentMail.push(m); },
    20,
    { kratosAdmin: "http://kratos.test", fetcher, minAgeSeconds: 0 },
  );
  assertEquals(reconciled, 1);
  assertEquals(sentMail.map((m) => m.subject), ["Committed notice"]);
  assertEquals((await store.listPendingRotations(0, 10)).length, 0);

  // P1 recovery Case A: PATCH failure after PUT keeps cookie, leaves verified notices unready,
  // returns 503 verification_pending, and allows retrying /confirm with the same cookie & code.
  sentMail.length = 0;
  const startPatchRetry = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/start", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json", cookie: "who=carol" },
    body: JSON.stringify({ new_email: "carol.v2@example.test" }),
  }));
  assertEquals(startPatchRetry.status, 200);
  const cookieCarol = (startPatchRetry.headers.get("set-cookie") ?? "").split(";")[0];
  const codeCarol = sentMail[0].text.match(/\b(\d{6})\b/)?.[1]!;
  sentMail.length = 0;
  forcePatchStatus = 500;
  const partialConfirm = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/confirm", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json", cookie: `who=carol; ${cookieCarol}` },
    body: JSON.stringify({ code: codeCarol }),
  }));
  assertEquals([partialConfirm.status, (await partialConfirm.json()).error], [503, "verification_pending"]);
  assertEquals(partialConfirm.headers.get("set-cookie"), null, "cookie preserved on retryable 503");
  assertEquals(sentMail.length, 0, "notices must not be sent before PATCH confirms verified");
  assertEquals((identities.carol.verifiable_addresses[0] as { verified: boolean }).verified, false);
  // Retrying /confirm completes PATCH, marks verified, activates & sends notices, and clears cookie.
  const resumedConfirm = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/confirm", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json", cookie: `who=carol; ${cookieCarol}` },
    body: JSON.stringify({ code: codeCarol }),
  }));
  assertEquals(resumedConfirm.status, 200);
  assertEquals(resumedConfirm.headers.get("set-cookie")?.includes("Max-Age=0"), true);
  assertEquals((identities.carol.verifiable_addresses[0] as { verified: boolean }).verified, true);
  assertEquals(sentMail.map((m) => m.to), ["carol@example.test", "carol.v2@example.test"]);

  // P1 recovery Case B: PATCH failure after PUT is also healed eagerly on GET /broker-api/session.
  sentMail.length = 0;
  const startHealSession = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/start", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json", cookie: "who=dave" },
    body: JSON.stringify({ new_email: "dave.v2@example.test" }),
  }));
  const cookieDave = (startHealSession.headers.get("set-cookie") ?? "").split(";")[0];
  const codeDave = sentMail[0].text.match(/\b(\d{6})\b/)?.[1]!;
  sentMail.length = 0;
  forcePatchStatus = 502;
  const partialDave = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/confirm", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json", cookie: `who=dave; ${cookieDave}` },
    body: JSON.stringify({ code: codeDave }),
  }));
  assertEquals(partialDave.status, 503);
  assertEquals((identities.dave.verifiable_addresses[0] as { verified: boolean }).verified, false);
  const healedSession = await serve(new Request("https://id.bonisoft3.com/broker-api/session", {
    headers: { cookie: "who=dave" },
  }));
  assertEquals(healedSession.status, 200);
  const healedSessionBody = await healedSession.json();
  assertEquals([healedSessionBody.email, healedSessionBody.emailVerified], ["dave.v2@example.test", true]);
  assertEquals((identities.dave.verifiable_addresses[0] as { verified: boolean }).verified, true);
  // Drain activated notices cleanly.
  assertEquals(await flushPendingNotifications(store, async (m) => { sentMail.push(m); }), 2);

  // P2 concurrent flushPendingNotifications claim each row atomically so overlapping workers send 0 duplicates.
  sentMail.length = 0;
  await store.enqueueNotifications([
    { id: "claim-race-1", identityId: "ada", recipient: "race1@example.test", subject: "Race 1", body: "Body 1", ready: true },
    { id: "claim-race-2", identityId: "ada", recipient: "race2@example.test", subject: "Race 2", body: "Body 2", ready: true },
  ]);
  const [f1, f2] = await Promise.all([
    flushPendingNotifications(store, async (m) => {
      await new Promise((r) => setTimeout(r, 10));
      sentMail.push(m);
    }),
    flushPendingNotifications(store, async (m) => {
      await new Promise((r) => setTimeout(r, 10));
      sentMail.push(m);
    }),
  ]);
  assertEquals(f1 + f2, 2);
  assertEquals(sentMail.map((m) => m.to).sort(), ["race1@example.test", "race2@example.test"]);

  // Concurrent /start requests from 4 distinct identities targeting the same new_email serialize atomically under the 3/dest limit.

  // Old mailbox rejecting mail on /start keeps the challenge usable and queues the pre-alert for retry;
  // failure sending to newEmail rejects and cancels the challenge (tested on bob so ada keeps her exact 5-start quota boundary).
  sentMail.length = 0;
  failMailFor = "bob@example.test";
  const startedWithDeadOld = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/start", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json", cookie: "who=bob" },
    body: JSON.stringify({ new_email: "bob.second@example.test" }),
  }));
  assertEquals(startedWithDeadOld.status, 200);
  assertEquals(await startedWithDeadOld.json(), {
    pending_email: "bob.second@example.test",
    expires_in: 600,
    notifications_pending: true,
  });
  const cookieDeadOld = (startedWithDeadOld.headers.get("set-cookie") ?? "").split(";")[0];
  const codeDeadOld = sentMail[0].text.match(/\b(\d{6})\b/)?.[1]!;
  assertEquals((await store.listPendingNotifications(10)).length, 1);
  failMailFor = null;
  sentMail.length = 0;
  const confirmedAfterDeadOld = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/confirm", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json", cookie: `who=bob; ${cookieDeadOld}` },
    body: JSON.stringify({ code: codeDeadOld }),
  }));
  assertEquals(confirmedAfterDeadOld.status, 200);
  assertEquals(identities.bob.traits.email, "bob.second@example.test");
  await flushPendingNotifications(store, async (m) => { sentMail.push(m); });

  // Failure sending confirmation code to newEmail rejects loudly.
  failMailFor = "bob.unreachable@example.test";
  let rejectedNewMail = false;
  try {
    await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/start", {
      method: "POST",
      headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json", cookie: "who=bob" },
      body: JSON.stringify({ new_email: "bob.unreachable@example.test" }),
    }));
  } catch {
    rejectedNewMail = true;
  }
  assertEquals(rejectedNewMail, true);
  failMailFor = null;

  // Concurrent /start requests from 4 distinct identities targeting the same new_email serialize atomically under the 3/dest limit.
  store.createYieldMs = 10;
  sentMail.length = 0;
  const concurrentStarts = await Promise.all(
    ["bob", "carol", "dave", "erin"].map((who) =>
      serve(new Request("https://id.bonisoft3.com/broker-api/email-change/start", {
        method: "POST",
        headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json", cookie: `who=${who}` },
        body: JSON.stringify({ new_email: "shared-target@example.test" }),
      }))
    ),
  );
  store.createYieldMs = 0;
  const concurrentStatuses = concurrentStarts.map((r) => r.status).sort();
  assertEquals(concurrentStatuses, [200, 200, 200, 429]);

  // Start rate limit refuses with 429 too_many_requests without sending mail once quota (5/identity in 15m) is hit.
  failPostCommitMail = false;
  store.failEnqueue = false;
  sentMail.length = 0;
  const throttled = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/start", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json" },
    body: JSON.stringify({ new_email: "ada.sixth@example.test" }),
  }));
  assertEquals([throttled.status, (await throttled.json()).error], [429, "too_many_requests"]);
  assertEquals(sentMail.length, 0);
  identities.social = {
    id: "social", schema_id: "person", state: "active",
    traits: { social_only: true, name: "Sam" }, verifiable_addresses: [],
  };
  activeWhoami = "social";
  const first = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/start", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json" },
    body: JSON.stringify({ new_email: "sam@example.test" }),
  }));
  assertEquals(first.status, 200);
  assertEquals(claimsOf({ traits: identities.social.traits }, ["email", "profile"]), { name: "Sam" });
  const firstConfirmed = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/confirm", {
    method: "POST",
    headers: {
      origin: "https://id.bonisoft3.com", "content-type": "application/json",
      cookie: first.headers.get("set-cookie")!.split(";")[0],
    },
    body: JSON.stringify({ code: sentMail[0].text.match(/\b(\d{6})\b/)![1] }),
  }));
  assertEquals(firstConfirmed.status, 200);
  assertEquals(identities.social.traits, { name: "Sam", email: "sam@example.test" });
});

Deno.test("untrusted consent mints settings_hint and broker verifies account_hint across session and email-change/start", async () => {
  let acceptedBody: Record<string, unknown> | null = null;
  const store = testEmailChangeStore();
  let who = "ada";
  const identities: Record<string, { id: string; schema_id: string; state: string; traits: Record<string, unknown>; verifiable_addresses: unknown[] }> = {
    ada: { id: "ada", schema_id: "person", state: "active", traits: { email: "ada@example.test" }, verifiable_addresses: [] },
    bob: { id: "bob", schema_id: "person", state: "active", traits: { email: "bob@example.test" }, verifiable_addresses: [] },
  };
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/admin/oauth2/auth/requests/consent") {
      return Response.json({
        subject: "ada",
        requested_scope: ["openid"],
        requested_access_token_audience: [],
        client: { subject_type: "pairwise", redirect_uris: ["https://stranger.test/auth/oidc/email/callback"] },
      });
    }
    if (url.pathname === "/admin/oauth2/auth/requests/consent/accept") {
      acceptedBody = JSON.parse(String(init?.body));
      return Response.json({ redirect_to: "https://broker.test/done" });
    }
    if (url.pathname === "/sessions/whoami") {
      return Response.json({ active: true, authenticated_at: new Date().toISOString(), identity: identities[who] });
    }
    if (url.pathname === "/admin/identities" && url.searchParams.has("credentials_identifier")) {
      return Response.json([]);
    }
    const id = url.pathname.match(/^\/admin\/identities\/(.+)$/)?.[1];
    if (id && identities[id]) return Response.json(identities[id]);
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const serve = consent({
    hydra: "http://hydra.test",
    kratos: "http://kratos.test",
    kratosPublic: "http://kratos-pub.test",
    publicOrigin: "https://id.bonisoft3.com",
    secret: "a-test-secret-of-at-least-32-chars",
    fetcher,
    emailChangeStore: store,
    trusted: () => Promise.resolve(false),
    sendMail: async () => {},
  });

  const asked = await serve(new Request("https://id.bonisoft3.com/consent?consent_challenge=c_untrusted"));
  const html = await asked.text();
  const cookie = asked.headers.get("set-cookie")?.split(";")[0] ?? "";
  const csrf = html.match(/name="csrf"\s+value="([^"]+)"/)?.[1] ?? "";
  const consented = await serve(new Request("https://id.bonisoft3.com/consent", {
    method: "POST",
    headers: { cookie, origin: "https://id.bonisoft3.com" },
    body: new URLSearchParams({ consent_challenge: "c_untrusted", csrf, go: "1" }),
  }));
  assertEquals(consented.status, 302);
  const hint = ((acceptedBody as unknown as { session?: { id_token?: { settings_hint?: string } } })?.session?.id_token?.settings_hint) ?? "";
  assertEquals(hint.split(".").length, 3);

  who = "ada";
  const okSess = await (await serve(new Request(`https://id.bonisoft3.com/broker-api/session?account_hint=${encodeURIComponent(hint)}`))).json();
  assertEquals(okSess.accountMismatch, false);

  who = "bob";
  const badSess = await (await serve(new Request(`https://id.bonisoft3.com/broker-api/session?account_hint=${encodeURIComponent(hint)}`))).json();
  assertEquals(badSess.accountMismatch, true);
  const badStart = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/start", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json" },
    body: JSON.stringify({ new_email: "bob.new@example.test", account_hint: hint }),
  }));
  assertEquals([badStart.status, (await badStart.json()).error], [409, "account_mismatch"]);

  who = "ada";
  const goodStart = await serve(new Request("https://id.bonisoft3.com/broker-api/email-change/start", {
    method: "POST",
    headers: { origin: "https://id.bonisoft3.com", "content-type": "application/json" },
    body: JSON.stringify({ new_email: "ada.hinted@example.test", account_hint: hint }),
  }));
  assertEquals(goodStart.status, 200);
});

Deno.test("Google email proof binds the active session, Hydra subject and Kratos-verified Google credential", async () => {
  const email = "ada@example.test";
  const link = { iss: "https://accounts.google.com", sub: "google-sub", email, hd: "example.test", email_verified: true, iat: 1700000000 };
  const method = { method: "oidc", provider: "google" };
  const identity = { id: "ada", traits: { email }, verifiable_addresses: [{ value: email, verified: true }] };
  const challenge = {
    subject: "ada", requested_scope: ["openid", "email"], request_url: "https://id.test/oauth2/auth?provider=google", amr: ["oidc"],
    client: { subject_type: "pairwise", redirect_uris: ["https://app.test/auth/oidc/google/callback"] },
  };
  async function issued(opts: { id?: string; methods?: typeof method[]; token?: Partial<typeof link>; amr?: string[]; trusted?: boolean; verified?: boolean } = {}) {
    let token: Record<string, unknown> = {};
    const fetcher = (async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/admin/oauth2/auth/requests/consent") return Response.json({ ...challenge, amr: opts.amr ?? challenge.amr });
      if (url.pathname === "/sessions/whoami") return Response.json({ active: true, identity: { id: opts.id ?? "ada" }, authentication_methods: opts.methods ?? [method] });
      if (url.pathname === "/admin/identities/ada") {
        if (!url.search) return Response.json({ ...identity, verifiable_addresses: [{ value: email, verified: opts.verified ?? true }] });
        assertEquals(url.search, "?include_credential=oidc");
        const initial_id_token = "header." + btoa(JSON.stringify({ ...link, ...opts.token })) + ".signature";
        const providers = [{ provider: "google", subject: link.sub, initial_id_token }];
        return Response.json({ ...identity, credentials: { oidc: { config: { providers } } } });
      }
      if (url.pathname.endsWith("/accept")) {
        token = JSON.parse(String(init?.body)).session.id_token;
        return Response.json({ redirect_to: "https://id.test/return" });
      }
      throw new Error(url.pathname);
    }) as typeof fetch;
    const serve = consent({ hydra: "http://hydra", kratos: "http://kratos", kratosPublic: "http://public", fetcher, trusted: () => Promise.resolve(opts.trusted ?? true) });
    const r = await serve(new Request("https://id.test/consent?consent_challenge=c"));
    await r.body?.cancel();
    return token;
  }
  assertEquals(await issued(), { email, email_verified: true, email_verification: { provider: "google", verified_at: link.iat } });
  for (const opts of [
    { id: "eve" }, { methods: [{ method: "code", provider: "" }] }, { methods: [{ ...method, provider: "github" }] },
    { amr: ["code"] }, { trusted: false }, { verified: false }, { token: { email: "other@example.test" } },
    { token: { sub: "other" } }, { token: { email_verified: false } }, { token: { hd: "" } }, { token: { iss: "https://other.test" } },
  ]) assertEquals((await issued(opts)).email_verification, undefined);
});
