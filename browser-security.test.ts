import { assert, assertEquals, assertStringIncludes, assertThrows } from "jsr:@std/assert@1.0.11";
import { cue, emitFiles, paymentProgram } from "./effects-fixtures.ts";

Deno.test("the door emits the terminal fence with only declared resource sources", async () => {
  const files = await emitFiles(paymentProgram() + `
app: capabilities: resources: {
  map: {kind: "frame", source: "https://www.openstreetmap.org", note: "the map presents club locations"}
  pictures: {kind: "img", source: "https:", note: "readers choose image hosts"}
}
`);
  const caddy = files[".pronto/docker/Caddyfile"].text;
  assertStringIncludes(files["shell/index.html"].text, 'http-equiv="Content-Security-Policy"');
  assertEquals(metaPolicy(files["shell/index.html"].text).includes("frame-ancestors"), false);
  assertStringIncludes(caddy, "require-trusted-types-for 'script'");
  assertStringIncludes(caddy, "frame-src 'self' https://www.openstreetmap.org;");
  assertStringIncludes(caddy, "frame-ancestors 'none'");
  assertStringIncludes(caddy, 'header @terminal X-Frame-Options "DENY"');
  assertStringIncludes(caddy, 'request>uri regexp "\\?.*" ""');
  assertStringIncludes(caddy, 'request>headers>Referer regexp "\\?.*" ""');
  assertStringIncludes(caddy, 'resp_headers>Location regexp "\\?.*" ""');
  assertStringIncludes(caddy, "img-src 'self' data: blob: https:;");
  assertStringIncludes(caddy, "connect-src 'self';");
  assertStringIncludes(caddy, "font-src 'self' data:;");
  assertStringIncludes(caddy, "script-src-attr 'none';");
});

const sha256 = async (text: string) =>
  `'sha256-${btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))))}'`;
const inlineScript = (html: string) => /<script>([\s\S]*?)<\/script>/.exec(html)![1];
const metaPolicy = (html: string) => /http-equiv="Content-Security-Policy" content="([^"]*)"/.exec(html)![1].replaceAll("&#39;", "'");
const consentDeclaration = `app: meta: privacy: policy: {url: "https://shop.example/privacy", version: "3"}`;
const googleTagProgram = paymentProgram() + `
app: meta: ads: buy: google: {id: "AW-123", hosts: ["shop.example"]}
${consentDeclaration}
`;

// The tag runs in a frame because in the app's own realm remarketing cannot:
// measured in Chromium, googleads.g.doubleclick.net's viewthroughconversion
// script is refused by the terminal's Trusted Types, and with Google's goog#html
// policy admitted it throws null into SES's uncaught handler.
Deno.test("a Google tag leaves the terminal's policy Google-free and runs in a frame of its own policy", async () => {
  const files = await emitFiles(googleTagProgram);
  const entry = files["shell/index.html"].text;
  const frame = files["shell/tag.html"].text;
  const caddy = files[".pronto/docker/Caddyfile"].text;
  const terminal = metaPolicy(entry);
  for (const where of [terminal, caddy.split("\n").find((l) => l.includes("header @terminal"))!]) {
    assertStringIncludes(where, await sha256(inlineScript(entry)));
    assertEquals(/google|doubleclick|pronto-google-tag/.test(where), false, where);
  }
  assertStringIncludes(terminal, "frame-src 'self'");
  assertStringIncludes(caddy, "@terminal not path /docs/* /shell/tag.html");

  const policy = metaPolicy(frame);
  const directive = (name: string) => policy.split("; ").find((d) => d.split(" ")[0] === name)!;
  assertStringIncludes(directive("script-src"), `${await sha256(inlineScript(frame))} https://www.googletagmanager.com https://googleads.g.doubleclick.net`);
  assertEquals(directive("default-src"), "default-src 'none'");
  assertEquals(directive("img-src"), "img-src https:");
  assertEquals(policy.includes("trusted-types"), false);
});

const granted = { ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted", analytics_storage: "granted" };
const denied = { ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied", analytics_storage: "denied" };
const signup = { send_to: "AW-123/BAXr", transaction_id: "u1" };

Deno.test("the app's bridge mounts the frame with the terminal's consent on a declared host alone, and tells it the page, its click ids and each route", async () => {
  const bridge = inlineScript((await emitFiles(googleTagProgram))["shell/index.html"].text);
  const run = (href: string) => {
    const sent: unknown[] = [];
    const listeners: Record<string, (event: any) => void> = {};
    const body: unknown[] = [];
    const contentWindow = { postMessage: (message: unknown, origin: string) => sent.push([message, origin]) };
    const frame: Record<string, unknown> = { contentWindow, setAttribute: (k: string, v: string) => (frame[k] = v) };
    const window: Record<string, any> = {};
    const navigation = { addEventListener: (_: string, f: (event: any) => void) => (listeners.route = f) };
    const location = new URL(href);
    const document = { referrer: "https://search.example/", createElement: () => frame, body: { append: (node: unknown) => body.push(node) } };
    const addEventListener = (_: string, f: (event: any) => void) => (listeners.message = f);
    new Function("window", "document", "location", "addEventListener", "globalThis", bridge)(window, document, location, addEventListener, { navigation });
    return { window, frame, body, sent, listeners, location };
  };

  const elsewhere = run("http://localhost:8443/?gclid=x");
  elsewhere.window.gtag("consent", "update", granted);
  elsewhere.window.gtag("event", "conversion", signup);
  assertEquals([elsewhere.body, elsewhere.sent, elsewhere.listeners.route], [[], [], undefined]);

  const app = run("https://shop.example/?gclid=G1&wbraid=W1&utm_source=ads");
  // A tag configured before the reader's consent is stated would run under
  // Google's regional default, which grants wherever Google's own geolocation
  // disagrees with the door's.
  assertThrows(() => app.window.gtag("event", "conversion"), Error, "states the reader's consent before any other command");
  assertEquals(app.body, []);
  app.location.href = "https://shop.example/explore";
  app.listeners.route({ navigationType: "push" });
  app.window.gtag("consent", "update", denied);
  assertEquals(app.body, [app.frame]);
  assertEquals([app.frame.src, app.frame.hidden, app.frame.referrerPolicy], ["/shell/tag.html", true, "no-referrer"]);
  app.window.gtag("consent", "update", granted);
  assertEquals(app.sent, []);
  app.listeners.message({ origin: "https://elsewhere.example", source: app.frame.contentWindow, data: { kind: "ready" } });
  assertEquals(app.sent, []);
  app.listeners.message({ origin: "https://shop.example", source: app.frame.contentWindow, data: { kind: "ready" } });
  assertEquals(app.sent, [
    [{ kind: "init", consent: denied, page_location: "https://shop.example/?gclid=G1&wbraid=W1&utm_source=ads", page_referrer: "https://search.example/", click: { gclid: "G1", wbraid: "W1" } }, "https://shop.example"],
    [{ kind: "page_view", page_location: "https://shop.example/explore", page_referrer: "https://shop.example/?gclid=G1&wbraid=W1&utm_source=ads" }, "https://shop.example"],
    [{ kind: "gtag", args: ["consent", "update", granted] }, "https://shop.example"],
  ]);
  app.location.href = "https://shop.example/pt/explore";
  app.listeners.route({ navigationType: "replace" });
  assertEquals(app.sent.length, 3);
  assertThrows(() => app.window.gtag("config", "AW-123"), TypeError, "consent and event commands");
  app.window.gtag("event", "conversion", signup);
  assertEquals(app.sent.at(-1), [{ kind: "gtag", args: ["event", "conversion", signup] }, "https://shop.example"]);
});

Deno.test("a declared signup reaches the terminal as its send_to, and a label Google would not issue is refused", async () => {
  const declared = (signup: string) => googleTagProgram + `app: meta: ads: buy: google: conversions: signup: ${JSON.stringify(signup)}\n`;
  assertEquals((await emitFiles(declared("BAXr-C_28")))[".pronto/shell/index.json"].data.conversions, { signup: "AW-123/BAXr-C_28" });
  assertEquals("conversions" in (await emitFiles(googleTagProgram))[".pronto/shell/index.json"].data, false);
  // A label pasted with its id, or with the snippet's quoting, would send to
  // a conversion action that does not exist, which Google drops unreported.
  for (const program of [declared("AW-123/BAXr"), declared("BAXr'"), declared(""), googleTagProgram + `app: meta: ads: buy: google: conversions: purchase: "BAXr"\n`]) {
    const res = await cue(["export", "-", "-e", "app"], program);
    assertEquals(res.success, false, program.split("\n").at(-2));
    assertStringIncludes(res.stderr, "ads.buy.google.conversions");
  }
});

Deno.test("a declared link conversion reaches the terminal as its send_to, beside signup, and a name or label it cannot carry is refused", async () => {
  const declared = (name: string, label: string) => googleTagProgram + `app: meta: ads: buy: google: conversions: links: ${JSON.stringify(name)}: ${JSON.stringify(label)}\n`;
  assertEquals((await emitFiles(declared("github", "WcE5-C_x")))[".pronto/shell/index.json"].data.conversions, { links: { github: "AW-123/WcE5-C_x" } });
  assertEquals(
    (await emitFiles(declared("github", "WcE5") + `app: meta: ads: buy: google: conversions: signup: "BAXr"\n`))[".pronto/shell/index.json"].data.conversions,
    { signup: "AW-123/BAXr", links: { github: "AW-123/WcE5" } },
  );
  // A name is what a link's data-conversion spells, so it is an attribute
  // value check markup can match; a label is signup's.
  for (const program of [declared("GitHub", "WcE5"), declared("", "WcE5"), declared("github", "AW-123/WcE5"), declared("github", "")]) {
    const res = await cue(["export", "-", "-e", "app"], program);
    assertEquals(res.success, false, program.split("\n").at(-2));
    assertStringIncludes(res.stderr, "ads.buy.google.conversions.links");
  }
});

Deno.test("the tag frame answers its parent alone, and states consent before it configures the page it is told", async () => {
  const script = inlineScript((await emitFiles(googleTagProgram))["shell/tag.html"].text);
  const run = (hostname: string, framed: boolean) => {
    const window: Record<string, any> = {};
    const parent = framed ? { postMessage: (m: unknown, o: string) => posted.push([m, o]) } : window;
    const posted: unknown[] = [];
    const appended: unknown[] = [];
    const replaced: string[] = [];
    let listener: (event: any) => void = () => {};
    const location = { hostname, origin: `https://${hostname}` };
    const document = { createElement: () => ({}), head: { append: (node: unknown) => appended.push(node) } };
    const history = { replaceState: (_: unknown, __: string, url: string) => replaced.push(url) };
    const addEventListener = (_: string, f: (event: any) => void) => (listener = f);
    const dataLayer = () => (window.dataLayer as ArrayLike<unknown>[]).map((args) => Array.from(args));
    const send = (data: unknown, origin = location.origin, source: unknown = parent) => listener({ data, origin, source });
    new Function("window", "parent", "document", "location", "history", "addEventListener", script)(window, parent, document, location, history, addEventListener);
    return { posted, appended, replaced, dataLayer, send };
  };
  assertThrows(() => run("shop.example", false), Error, "framed by the app");
  assertThrows(() => run("localhost", true), Error, "on a declared host");

  const frame = run("shop.example", true);
  assertEquals(frame.posted, [[{ kind: "ready" }, "https://shop.example"]]);
  assertEquals(frame.dataLayer(), [["consent", "default", denied], ["set", "ads_data_redaction", true]]);
  const init = { kind: "init", consent: granted, page_location: "https://shop.example/?gclid=G1", page_referrer: "https://search.example/", click: { gclid: "G1" } };
  frame.send(init, "https://elsewhere.example");
  frame.send(init, "https://shop.example", {});
  assertEquals(frame.appended, []);
  frame.send(init);
  assertEquals(frame.replaced, ["?gclid=G1"]);
  assertEquals(frame.appended, [{ async: true, src: "https://www.googletagmanager.com/gtag/js?id=AW-123" }]);
  assertEquals(frame.dataLayer().slice(2).map((c) => c[0] === "js" ? ["js"] : c), [
    ["consent", "update", granted],
    ["js"],
    ["config", "AW-123", { page_location: "https://shop.example/?gclid=G1", page_referrer: "https://search.example/" }],
  ]);
  frame.send({ kind: "page_view", page_location: "https://shop.example/explore", page_referrer: "https://shop.example/?gclid=G1" });
  assertEquals(frame.dataLayer().at(-1), ["event", "page_view", { send_to: "AW-123", page_location: "https://shop.example/explore", page_referrer: "https://shop.example/?gclid=G1" }]);
  frame.send({ kind: "gtag", args: ["consent", "update", denied] });
  assertEquals(frame.dataLayer().at(-1), ["consent", "update", denied]);
  assertThrows(() => frame.send({ kind: "other" }), TypeError, "not a tag frame message");
});

Deno.test("a Google tag that names no host, or asks no consent, is refused, as is consent with no tag to govern or a mode none that states nothing", async () => {
  const tag = `app: meta: ads: buy: google: {id: "AW-123", hosts: ["shop.example"]}`;
  const policy = `app: meta: privacy: policy: {url: "https://shop.example/privacy", version: "3"}`;
  for (const [declared, refusal] of [
    [`app: meta: ads: buy: google: {id: "AW-123", hosts: []}\n${consentDeclaration}`, "meta.ads.buy.google.hosts must name the hosts whose readers the tag measures"],
    [tag, "meta.ads.buy.google stores Google's cookies only with the reader's consent: declare meta.privacy"],
    [consentDeclaration, "meta.privacy governs what the ads.buy destinations are sent, and the app declares none: declare meta.ads.buy.google or meta.ads.buy.meta"],
    [`${tag}\n${policy}\napp: meta: privacy: consent: "none"`, "meta.privacy.consent none asks nobody, so it states what everyone gets: write none.advertising"],
    [`${tag}\n${policy}\napp: meta: privacy: none: advertising: "denied"`, "meta.privacy.none is what consent none states; the bar asks instead"],
  ]) {
    const res = await cue(["export", "-", "-e", "app"], paymentProgram() + "\n" + declared);
    assertEquals(res.success, false, declared);
    assertStringIncludes(res.stderr, refusal);
  }
});

Deno.test("consent hands the terminal its mode, policy and whether a tag hears it, and nothing of where a reader is", async () => {
  const files = await emitFiles(googleTagProgram);
  assertEquals(files[".pronto/shell/index.json"].data.consent, { mode: "bar", policy: { url: "https://shop.example/privacy", version: "3" }, tag: true });
  // Reopened from the nav's Privacy choices, never a control floating over the page.
  assertStringIncludes(files["shell/design.css"].text, "body > nav > .shell-privacy");
  assertEquals(files["shell/design.css"].text.includes(".shell-consent-open"), false);
  const none = await emitFiles(googleTagProgram + `app: meta: privacy: {consent: "none", none: advertising: "granted"}\n`);
  assertEquals(none[".pronto/shell/index.json"].data.consent.none, { advertising: "granted" });
  assertEquals(none["shell/design.css"].text.includes(".shell-consent"), false);
});

Deno.test("meta.events hands the terminal whether actions are sent, and an app without it carries no events key", async () => {
  const events = (decl: string) =>
    emitFiles(paymentProgram().replace("ir: sha256: \"\"", `ir: sha256: ""\n    ${decl}`).replace("capabilities: {hatches: {},", "capabilities: {auth: {required: false, service: \"/auth\"}, hatches: {},"));
  assertEquals((await events("events: {}"))[".pronto/shell/index.json"].data.events, { actions: true });
  assertEquals((await events("events: {actions: false}"))[".pronto/shell/index.json"].data.events, { actions: false });
  assertEquals("events" in (await emitFiles(paymentProgram()))[".pronto/shell/index.json"].data, false);
});

// Consent was refused without Google's tag, so an app whose one destination
// is Meta's server-side conversions could not declare it, and the bar, which
// drew only on the tag's hosts, never asked its readers.
Deno.test("a Meta destination alone takes consent: the bar asks, with no tag to tell", async () => {
  const files = await emitFiles(paymentProgram() + `\napp: meta: ads: buy: meta: pixel: "987654321"\n${consentDeclaration}`);
  assertEquals(files[".pronto/shell/index.json"].data.consent, { mode: "bar", policy: { url: "https://shop.example/privacy", version: "3" }, tag: false });
  assertStringIncludes(files["shell/design.css"].text, "body > nav > .shell-privacy");
});

Deno.test("resource declarations cannot relax scripts, omit a reason or broaden non-image origins", async () => {
  for (const fields of [
    'kind: "script", source: "https://example.org", note: "code"',
    'kind: "frame", source: "https:", note: "any frame"',
    'kind: "connect", source: "https://example.org/path", note: "a path"',
    'kind: "img", source: "https://example.org"',
    'kind: "img", source: "https://example.org", note: ""',
  ]) {
    const res = await cue(["export", "-", "-e", "app"], paymentProgram() + `\napp: capabilities: resources: bad: {${fields}}`);
    assertEquals(res.success, false, fields);
  }
});

Deno.test("the terminal fence excludes the ladder and a declared realm's served files", async () => {
  const files = await emitFiles(paymentProgram({ vendored: `map: {
    isolation: "realm", ports: {reads: [], raises: {}}, note: "a sandboxed presenter",
    src: "shell/units/map/index.html", files: ["shell/units/map/index.html", "shell/units/map/map.js"]
  }` }));
  assertStringIncludes(files[".pronto/docker/Caddyfile"].text,
    "@terminal not path /docs/* /shell/units/map/index.html /shell/units/map/map.js\n  header @terminal Content-Security-Policy");
});

Deno.test("a presenter's worker script answers with the presenter's policy, and the page connects to its pinned scripts", async () => {
  const babylon = "https://cdn.jsdelivr.net/npm/babylonjs@9.31.0/babylon.js";
  const files = await emitFiles(paymentProgram({ vendored: `painter: {
    isolation: "agent", ports: {reads: [], raises: {}}, note: "paints the kinetic plane", scripts: ["${babylon}"],
    src: "shell/units/painter/unit.js", files: ["shell/units/painter/unit.js"]
  }` }));
  const caddy = files[".pronto/docker/Caddyfile"].text;
  assertStringIncludes(caddy, "@terminal not path /docs/* /omnishell/interpreter/presenter.js\n  header @terminal Content-Security-Policy");
  assertStringIncludes(caddy, `@presenter path /omnishell/interpreter/presenter.js\n  header @presenter Content-Security-Policy "default-src 'none'; script-src 'self' 'unsafe-eval'; connect-src blob:; worker-src 'self'"`);
  assertStringIncludes(caddy, `connect-src 'self' ${babylon};`);
  // The worker's script-src 'self' admits a module import of any path here,
  // a credentialed GET; an upstream's may act (a sign-in callback), so the
  // door answers a script's fetch from its own files or not at all.
  assertStringIncludes(caddy, `  @scripted {\n    header_regexp Sec-Fetch-Dest ^(script|worker|sharedworker|serviceworker)$\n    not file {\n      root {$PRONTO_SRV_ROOT:/srv}\n    }\n  }\n  handle @scripted {\n    respond "" 403\n  }\n`);
  assert(caddy.indexOf("handle @scripted") < caddy.indexOf("handle /crud/*"), "the refusal precedes every upstream");
});

Deno.test("a door with no presenter answers a script's fetch as it answers any", async () => {
  const caddy = (await emitFiles(paymentProgram({ vendored: "" })))[".pronto/docker/Caddyfile"].text;
  assert(!caddy.includes("@scripted"));
});

const hostDom = `
app: capabilities: hatches: dealer: {
  kind: "host-dom", note: "trusted browser and DOM access",
  src: "shell/hatches/dealer.js", files: ["shell/hatches/dealer.js"]
}
app: surface: screens: board: hatches: ["dealer"]
`;

Deno.test("host-DOM hatches are explicit screen capabilities served under the terminal fence", async () => {
  const files = await emitFiles(paymentProgram() + hostDom) as unknown as Record<string, { text: string; data: any }>;
  assertEquals(files[".pronto/shell/index.json"].data.hostDom, {
    dealer: { src: "shell/hatches/dealer.js", note: "trusted browser and DOM access" },
  });
  const firstRoute = Object.entries(files).find(([k]) => k.startsWith(".pronto/shell/routes/"))?.[1];
  assertEquals(firstRoute?.data.hatches, ["dealer"]);
  assertStringIncludes(files[".pronto/docker/Caddyfile"].text, "script-src-attr 'none'");
  assertEquals(files[".pronto/docker/Caddyfile"].text.includes("@terminal not path /shell/hatches"), false);
});

Deno.test("projected emission refuses undeclared, unserved and malformed host-DOM hatches", async () => {
  for (const change of [
    hostDom.replace('hatches: ["dealer"]', 'hatches: ["missing"]'),
    hostDom.replace('hatches: ["dealer"]', 'hatches: ["dealer", "dealer"]'),
    hostDom.replace('kind: "host-dom"', 'kind: "sql"').replace('src: "shell/hatches/dealer.js", ', ''),
    hostDom.replace('note: "trusted browser and DOM access",', ''),
    hostDom.replace('note: "trusted browser and DOM access"', 'note: ""'),
    hostDom.replace('files: ["shell/hatches/dealer.js"]', 'files: ["shell/hatches/other.js"]'),
    hostDom.replaceAll('shell/hatches/dealer.js', 'https://example.org/dealer.js'),
    hostDom.replaceAll('shell/hatches/dealer.js', 'shell/hatches/../dealer.js'),
  ]) {
    const result = await cue(["export", "-", "-e", "out", "--out", "json"], paymentProgram() + change);
    assertEquals(result.success, false, change);
  }
});

// An app whose program said `hatches: {}` ran hundreds of lines from its boot
// module, and two of its bugs were in them with every gate green.
Deno.test("an app's own boot code is a declared hatch with a reason", async () => {
  const emit = async (change: string) => await cue(["export", "-", "-e", "out", "--out", "json"], paymentProgram().replace(
    "(pronto.#DefaultTerminal & {code: app}).out", `(pronto.#DefaultTerminal & {code: app${change.includes("BOOT") ? ', boot: "own()"' : ""}}).out`) + change.replace("BOOT", ""));
  const declared = (name: string, note = "loads a wasm engine") => `\napp: capabilities: hatches: ${name}: {kind: "boot", note: ${JSON.stringify(note)}}\n`;

  const own = await emit(`BOOT${declared("engine")}`);
  assertEquals(own.success, true, own.stderr);
  for (const [change, refusal] of [
    ["BOOT", "which no hatch declares"],
    [declared("engine"), "boot hatch engine is declared, but the terminal boots its own code"],
    [`BOOT${declared("engine")}${declared("other")}`, "one boot hatch declares the app's boot code, not 2"],
    [`BOOT${declared("engine", "")}`, "note"],
  ]) {
    const result = await emit(change);
    assertEquals(result.success, false, change);
    assertStringIncludes(result.stderr, refusal);
  }
});

Deno.test("a Google Ads customer and login are the ten digits Google shows, and nothing looser", async () => {
  const accounts = (customer: string, login: string) => googleTagProgram + `app: meta: ads: buy: google: {customer: ${JSON.stringify(customer)}, login: ${JSON.stringify(login)}}\n`;
  assertEquals((await cue(["export", "-", "-e", "app"], accounts("1234567890", "0987654321"))).success, true);
  for (const bad of [accounts("123-456-7890", "0987654321"), accounts("1234567890", "98765")]) {
    assertEquals((await cue(["export", "-", "-e", "app"], bad)).success, false, bad);
  }
});
