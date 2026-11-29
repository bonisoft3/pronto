import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.11";
import { airlockTarget, main } from "./verify.ts";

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
      "Missing shell metadata"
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
      "Missing shell metadata"
    );
  } finally {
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

// Staging's verify asked for the conversion keys its publish no longer holds.
Deno.test("verify reads --conversions as the flag or SAY_VERIFY_ARGS_CONVERSIONS, and refuses what it cannot honour", async () => {
  const app = await Deno.makeTempDir();
  const original = Deno.env.get("SAY_VERIFY_ARGS_CONVERSIONS");
  try {
    for (const value of ["", "true", "OFF"]) {
      await assertRejects(() => main([app, "--target=https://app.example.com", `--conversions=${value}`]), Error, "--conversions must be on or off");
    }
    await assertRejects(() => main([app, "--target=https://app.example.com", "--platform=k8s", "--conversions=off"]), Error, "is a cloudflare deployment's, not k8s's");
    Deno.env.set("SAY_VERIFY_ARGS_CONVERSIONS", "off");
    await assertRejects(() => main([app, "--target=https://app.example.com", "--platform=pages"]), Error, "is a cloudflare deployment's, not pages's");
    // No effects.json, then one without conversions.
    await assertRejects(() => main([app, "--target=https://app.example.com", "--platform=cloudflare"]), Error, "declares no conversions to turn off");
    await Deno.mkdir(`${app}/services/airlock`, { recursive: true });
    await Deno.writeTextFile(`${app}/services/airlock/effects.json`, JSON.stringify({ effects: { pay: { secrets: ["PAY_KEY"] } } }));
    await assertRejects(() => main([app, "--target=https://app.example.com", "--platform=cloudflare"]), Error, "declares no conversions to turn off");
  } finally {
    if (original !== undefined) Deno.env.set("SAY_VERIFY_ARGS_CONVERSIONS", original);
    else Deno.env.delete("SAY_VERIFY_ARGS_CONVERSIONS");
    await Deno.remove(app, { recursive: true });
  }
});
