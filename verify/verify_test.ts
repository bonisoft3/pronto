import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.11";
import { airlockTarget, main, verifiedDeployment } from "./verify.ts";

Deno.test("verify CLI fails when target cannot be resolved", async () => {
  const originalAppUrl = Deno.env.get("APP_URL");
  try {
    Deno.env.delete("APP_URL");
    const tempDir = await Deno.makeTempDir();
    try {
      await assertRejects(
        async () => {
          await main([tempDir]);
        },
        Error,
        "Target URL could not be resolved"
      );
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  } finally {
    if (originalAppUrl) {
      Deno.env.set("APP_URL", originalAppUrl);
    }
  }
});

Deno.test("verify CLI fails when Cloudflare release hints and shell metadata are missing", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    await assertRejects(
      async () => {
        await main([tempDir, "--target=https://app.example.com", "--platform=cloudflare", `--mecha=${tempDir}`]);
      },
      Error,
      "missing .pronto/shell/index.json"
    );
    // The wrangler it asks for the dispatcher's secrets is the mecha root's, as publish's.
    await assertRejects(() => main([tempDir, "--target=https://app.example.com", "--platform=cloudflare"]), Error, "--mecha names");
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("verify CLI fails when shell metadata is missing for container platforms", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    await assertRejects(
      async () => {
        await main([tempDir, "--target=https://app.example.com", "--platform=k8s"]);
      },
      Error,
      "missing .pronto/shell/index.json"
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("Docker verification probes local container assets absent from the live entry", async () => {
  const app = await Deno.makeTempDir();
  const originalFetch = globalThis.fetch;
  const asset = `/_immutable-${"a".repeat(64)}-app.js`;
  let probed = false;
  try {
    await Deno.mkdir(`${app}/shell`);
    await Deno.writeTextFile(`${app}/shell/shell.json`, JSON.stringify({ routes: [{ path: "/", screen: "home" }] }));
    await Deno.mkdir(`${app}/served`);
    await Deno.writeTextFile(`${app}/served${asset}`, "");
    globalThis.fetch = async (input) => {
      const path = new URL(input instanceof Request ? input.url : input).pathname;
      if (path === "/") return new Response("<html></html>", { headers: { "Content-Type": "text/html" } });
      if (path !== asset) return new Response(null, { status: 404 });
      probed = true;
      return new Response(await Deno.readFile(`${app}/served${asset}`), { headers: { "Cache-Control": "max-age=31536000, immutable" } });
    };
    await main([app, "--platform=docker", "--target=http://localhost:8080", "--tier=1"]);
    assertEquals(probed, true);
  } finally {
    globalThis.fetch = originalFetch;
    await Deno.remove(app, { recursive: true });
  }
});

// Codex on stage 5: a deployment's domain referencing the environment
// reached verify as written and was refused as no host name.
Deno.test("verify expands the domain a deployment references from its environment", async () => {
  const mecha = new URL("../../../libraries/mecha", import.meta.url).pathname;
  const tempDir = await Deno.makeTempDir();
  try {
    await assertRejects(() => main([tempDir, "--platform=k8s", "--default-domain=${VERIFY_HOST}"]), Error, "--mecha names");
    await assertRejects(() => main([tempDir, "--platform=k8s", `--mecha=${mecha}`, "--default-domain=${VERIFY_HOST}"]), Error, "VERIFY_HOST is not set (--default-domain)");
    Deno.env.set("VERIFY_HOST", "shop.example");
    await assertRejects(() => main([tempDir, "--platform=k8s", `--mecha=${mecha}`, "--default-domain=${VERIFY_HOST}"]), Error, "missing .pronto/shell/index.json");
    Deno.env.delete("VERIFY_HOST");
    // Final review: the domain was expanded before --target was read, so a
    // domain referencing a release-only (SOPS) variable failed the verify CD
    // ran against the deployed URL.
    await assertRejects(() => main([tempDir, "--platform=k8s", "--target=https://shop.example", "--default-domain=${VERIFY_HOST}"]), Error, "missing .pronto/shell/index.json");
    await assertRejects(() => main([tempDir, "--platform=k8s", "--target=https://shop.example", "--default-domain=Not A Host"]), Error, "is no host name");
  } finally {
    Deno.env.delete("VERIFY_HOST");
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("verify CLI rejects unsupported verification tier", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    await assertRejects(
      async () => {
        await main([tempDir, "--target=https://app.example.com", "--tier=garbage"]);
      },
      Error,
      "Invalid verification tier 'garbage'"
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("verify CLI does not consult Cloudflare deployment URL for other platforms", async () => {
  const originalAppUrl = Deno.env.get("APP_URL");
  const originalProntoUrl = Deno.env.get("PRONTO_DEPLOYED_URL");
  try {
    Deno.env.delete("APP_URL");
    Deno.env.delete("PRONTO_DEPLOYED_URL");
    const tempDir = await Deno.makeTempDir();
    try {
      const cfDir = `${tempDir}/dist/cloudflare`;
      await Deno.mkdir(cfDir, { recursive: true });
      await Deno.writeTextFile(`${cfDir}/origin.txt`, "https://cf.workers.dev");

      await assertRejects(
        async () => {
          await main([tempDir, "--platform=gcp"]);
        },
        Error,
        "Target URL could not be resolved for platform 'gcp'"
      );
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  } finally {
    if (originalAppUrl) Deno.env.set("APP_URL", originalAppUrl);
    if (originalProntoUrl) Deno.env.set("PRONTO_DEPLOYED_URL", originalProntoUrl);
  }
});

Deno.test("verify CLI propagates non-NotFound errors when reading deployment metadata", async () => {
  const originalAppUrl = Deno.env.get("APP_URL");
  const originalProntoUrl = Deno.env.get("PRONTO_DEPLOYED_URL");
  try {
    Deno.env.delete("APP_URL");
    Deno.env.delete("PRONTO_DEPLOYED_URL");
    const tempDir = await Deno.makeTempDir();
    try {
      const cfDir = `${tempDir}/dist/cloudflare`;
      // Create origin.txt as a directory to trigger an EISDIR read failure
      await Deno.mkdir(`${cfDir}/origin.txt`, { recursive: true });

      await assertRejects(
        async () => {
          await main([tempDir, "--platform=cloudflare"]);
        },
        Error
      );
    } finally {
      await Deno.remove(tempDir, { recursive: true });
    }
  } finally {
    if (originalAppUrl) Deno.env.set("APP_URL", originalAppUrl);
    if (originalProntoUrl) Deno.env.set("PRONTO_DEPLOYED_URL", originalProntoUrl);
  }
});

Deno.test("verify CLI rejects custom verification modules with invalid exports", async () => {
  const tempDir = await Deno.makeTempDir();
  try {
    const testsDir = `${tempDir}/tests`;
    await Deno.mkdir(testsDir, { recursive: true });
    await Deno.writeTextFile(
      `${testsDir}/verify.ts`,
      "export const myTests = [];"
    );

    const shellDir = `${tempDir}/shell`;
    await Deno.mkdir(shellDir, { recursive: true });
    await Deno.writeTextFile(
      `${shellDir}/shell.json`,
      JSON.stringify({ routes: [{ path: "/", screen: "home" }] })
    );

    await assertRejects(
      async () => {
        await main([tempDir, "--target=https://app.example.com", "--platform=k8s", "--tier=2"]);
      },
      Error,
      "must export a 'journeys' or 'airlocks' array"
    );
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("verify CLI respects SAY_VERIFY_ARGS_TIER from environment", async () => {
  const originalTier = Deno.env.get("SAY_VERIFY_ARGS_TIER");
  try {
    Deno.env.set("SAY_VERIFY_ARGS_TIER", "unsupported");
    await assertRejects(
      async () => {
        await main(["--target=https://app.example.com", "--platform=k8s"]);
      },
      Error,
      "Invalid verification tier 'unsupported'"
    );
  } finally {
    if (originalTier !== undefined) {
      Deno.env.set("SAY_VERIFY_ARGS_TIER", originalTier);
    } else {
      Deno.env.delete("SAY_VERIFY_ARGS_TIER");
    }
  }
});

// Regression: the airlock was the last build's or `<app>-airlock`, so verifying
// production after a staging build asked staging's Worker for the secrets.
Deno.test("verify asks the named deployment's airlock for its secrets", () => {
  const config = "dist/cloudflare/airlock/wrangler.jsonc";
  assertEquals(airlockTarget("app", config, undefined), ["--name", "app-airlock"]);
  assertEquals(airlockTarget("app", config, "app-staging-airlock"), ["--name", "app-airlock"]);
  assertEquals(airlockTarget("app-staging", config, "app-staging-airlock"), ["--config", config]);
  assertEquals(airlockTarget("app", config, "app-database-airlock"), ["--config", config]);
});

Deno.test("verify refuses a Worker name given empty or malformed before asking anything", async () => {
  for (const name of ["", "Snap", "-x", "a".repeat(64)]) {
    await assertRejects(() => main([".", "--target=https://app.example.com", `--name=${name}`]), Error, "is no Worker name");
  }
});

// Staging's verify asked for the conversion keys its publish no longer
// holds: which effects a deployment reaches is its section's, so a verify
// names it, and only a cloudflare one reads it yet.
Deno.test("verify names the cloudflare deployment whose secrets it asks for, and no other target's", async () => {
  const app = await Deno.makeTempDir();
  try {
    await assertRejects(() => main([app, "--target=https://app.example.com", "--platform=k8s", "--deployment=k8s"]), Error, "k8s reads none yet");
    await Deno.mkdir(`${app}/.pronto/airlock`, { recursive: true });
    await Deno.mkdir(`${app}/shell`, { recursive: true });
    await Deno.writeTextFile(`${app}/shell/shell.json`, JSON.stringify({}));
    await Deno.writeTextFile(`${app}/.pronto/airlock/effects.json`, JSON.stringify({ effects: { pay: { secrets: ["PAY_KEY"] } } }));
    await Deno.writeTextFile(`${app}/config.json`, JSON.stringify({ deployments: { dev: { target: "compose" }, shop: { target: "cloudflare", effects: { pay: null } }, "shop-staging": { target: "cloudflare", effects: { pay: null } } } }));
    const mecha = new URL("../../../libraries/mecha", import.meta.url).pathname;
    await assertRejects(() => main([app, "--target=https://app.example.com", "--platform=cloudflare", `--mecha=${mecha}`, "--name=shop"]), Error, "one of shop, shop-staging");
    await assertRejects(() => main([app, "--target=https://app.example.com", "--platform=cloudflare", `--mecha=${mecha}`, "--name=shop", "--deployment=dev"]), Error, "runs on compose, not cloudflare");
  } finally {
    await Deno.remove(app, { recursive: true });
  }
});

// Codex on stage 4: the generated verify rules named the deployment and no
// longer its sign-in, which snapcards' and iris's journeys read from
// OIDC_BROKER, so a sandbox's verify took production's branch. A journey
// reads the section the verified deployment runs.
Deno.test("a journey is handed the section of the deployment it verifies", async () => {
  const app = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(`${app}/config.json`, JSON.stringify({ deployments: { cloudflare: { tier: "sandbox", target: "cloudflare", identity: { providers: ["email"], broker: "https://id.example.test" } } } }));
    assertEquals((await verifiedDeployment(app, "cloudflare")).identity, { providers: ["email"], broker: "https://id.example.test" });
    await assertRejects(() => verifiedDeployment(app, "production"), Error, "names no deployment production: one of cloudflare");
  } finally {
    await Deno.remove(app, { recursive: true });
  }
});
