// verify.ts — CLI entry point and post-release verification orchestrator across live deployments.
//
// Supports:
//   sayt verify@cloudflare
//   sayt verify@k8s
//   sayt verify@gcp
//   sayt verify@<target> --target=https://staging.example.com
//   APP_URL=https://... sayt verify@<target>

import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { admitsReaderImages, verifyHttp, type EdgeHints, type EdgeRoute } from "./http-sweep.ts";
import { verifyBrowser } from "./browser-sweep.ts";
import { dispatcherSecrets, requireSecrets, wranglerSecretNames } from "./secrets.ts";
import { appManifest, conversionsFlag } from "../bundle/edge-conversions.ts";

function parseArgs(args: string[]) {
  const flags: Record<string, string> = {};
  const positionals: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        const next = args[i + 1];
        if (next && !next.startsWith("--")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = "true";
        }
      }
    } else {
      positionals.push(arg);
    }
  }

  return { flags, positionals };
}

async function loadHints(appDir: string, platform: string): Promise<EdgeHints> {
  const entryHtml = await Deno.readTextFile(path.join(appDir, "shell/index.html")).catch((e) => {
    if (e instanceof Deno.errors.NotFound) return "";
    throw e;
  });
  const readerImages = admitsReaderImages(entryHtml);

  if (platform === "cloudflare") {
    const hintsPath = path.join(appDir, "dist/cloudflare/src/hints.json");
    try {
      const text = await Deno.readTextFile(hintsPath);
      return { ...(JSON.parse(text) as EdgeHints), readerImages };
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
      // Not present locally (e.g. verifying a remote live deployment); fall back to shell.json
    }
  }

  // Container releases (k8s, gcp, docker), static pages, and remote edge releases derive route and screen metadata from shell.json
  const shellPath = path.join(appDir, "shell/shell.json");
  try {
    const text = await Deno.readTextFile(shellPath);
    const shell = JSON.parse(text);
    const routes: EdgeRoute[] = (shell.routes ?? []).map((r: any) => {
      let screen = r.screen;
      if (!screen && r.files?.html) {
        screen = path.basename(r.files.html, ".html");
      }
      return {
        path: r.path,
        screen,
        screens: screen ? [screen] : (r.screens ?? []),
        paths: r.paths,
        links: [],
        files: r.files,
        access: r.access,
      };
    });
    const catalogues: Record<string, string> = {};
    if (platform !== "pages" && shell.i18n?.locales) {
      for (const loc of Object.keys(shell.i18n.locales)) {
        catalogues[loc] = `/messages/${loc}.json`;
      }
    }
    return {
      routes,
      catalogues,
      prefix: shell.prefix,
      readerImages,
      i18n: shell.i18n,
    };
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) {
      throw new Error(
        `Missing shell metadata: ${shellPath}. Expected Pronto app shell definition.`
      );
    }
    throw e;
  }
}

async function resolveTargetUrl(
  appDir: string,
  platform: string,
  flags: Record<string, string>
): Promise<string> {
  // A domain named empty or malformed is refused even where it is not read.
  if ("default-domain" in flags && !/^(https?:\/\/)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d+)?$/.test(flags["default-domain"])) {
    throw new Error(`--default-domain ${JSON.stringify(flags["default-domain"])} is no host name`);
  }
  // 1. Explicit --target flag
  if (flags.target) {
    return flags.target;
  }

  // 2. SAY_VERIFY_ARGS_TARGET from sayt forward
  const saytTarget = Deno.env.get("SAY_VERIFY_ARGS_TARGET");
  if (saytTarget) {
    return saytTarget;
  }

  // 3. APP_URL or PRONTO_DEPLOYED_URL environment variable
  const envUrl = Deno.env.get("APP_URL") ?? Deno.env.get("PRONTO_DEPLOYED_URL");
  if (envUrl) {
    return envUrl;
  }

  // 4. --default-domain: the verb's `--domain`, else the app's meta.domain
  // (distribution/config.cue's #DeploymentFlag)
  if ("default-domain" in flags) {
    const domain = flags["default-domain"];
    return domain.startsWith("http://") || domain.startsWith("https://")
      ? domain
      : `https://${domain}`;
  }

  // 5. Platform-specific saved deployment metadata
  if (platform === "cloudflare") {
    for (const candidate of [
      path.join(appDir, "dist/cloudflare/origin.txt"),
      path.join(appDir, ".bayt/cloudflare/origin.txt"),
    ]) {
      try {
        const saved = (await Deno.readTextFile(candidate)).trim();
        if (saved) return saved;
      } catch (e) {
        if (!(e instanceof Deno.errors.NotFound)) throw e;
      }
    }

    try {
      const wranglerText = await Deno.readTextFile(
        path.join(appDir, "dist/cloudflare/wrangler.jsonc")
      );
      const routesMatch = /"pattern":\s*"([^"]+)"/.exec(wranglerText);
      if (routesMatch) {
        const pattern = routesMatch[1].replace(/\/\*.*$/, "");
        return `https://${pattern}`;
      }
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
    }
  }

  throw new Error(
    `Target URL could not be resolved for platform '${platform}'. Specify --target=https://... or set APP_URL.`
  );
}

function mechaRoot(flags: Record<string, string>): string {
  if (!flags.mecha) throw new Error("--mecha names the mecha root the release published with");
  return path.resolve(flags.mecha);
}

const WORKER_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** The airlock whose secrets are asked for: the one dist/cloudflare was built
 * with when that build is this deployment's (it alone knows a separate
 * database's `<name>-database-airlock`), else the generated release's
 * `<name>-airlock`. A build of another deployment never names this one's. */
export function airlockTarget(name: string, configPath: string, built: string | undefined): string[] {
  return built === `${name}-airlock` || built === `${name}-database-airlock`
    ? ["--config", configPath]
    : ["--name", `${name}-airlock`];
}

/** The dispatcher Worker's secret names against those its effects declare; compose refuses
 * to start without them and the GCP release checks Secret Manager. */
async function verifyEdgeSecrets(appDir: string, mecha: string, name: string | undefined, manifest: string | null) {
  if (manifest === null) return;
  const { routedSettings } = await import(pathToFileURL(path.join(mecha, "services/airlock/ai-models.ts")).href);
  const { ai } = JSON.parse(await Deno.readTextFile(path.join(appDir, "shell/shell.json")));
  const declared = dispatcherSecrets(manifest, routedSettings(ai, "cloudflare"));
  if (declared.length === 0) return;
  if (name === undefined) throw new Error("--name names the deployment's Worker, whose airlock holds the effects' secrets");
  const workerd = path.join(mecha, "packages/pglite-workerd");
  const mise = Deno.env.get("SAYT_MISE_BIN") ?? "mise";
  await new Deno.Command(mise, { args: ["trust", "--yes", "--all"], cwd: workerd, stdin: "null" }).output();
  await new Deno.Command(mise, { args: ["install", "node", "npm:wrangler"], cwd: workerd, stdin: "null" }).output();
  // The wrangler publish-edge.ts deploys with, resolved the same way.
  const { wranglerTools } = await import(pathToFileURL(path.join(workerd, "wrangler-tools.ts")).href);
  const { wrangler, env } = await wranglerTools();
  const configPath = path.join(appDir, "dist/cloudflare/airlock/wrangler.jsonc");
  const built = await Deno.readTextFile(configPath).then((text) => JSON.parse(text).name as string, (e) => {
    if (e instanceof Deno.errors.NotFound) return undefined;
    throw e;
  });
  const targetArgs = airlockTarget(name, configPath, built);
  const listed = await new Deno.Command(wrangler, {
    args: ["secret", "list", ...targetArgs, "--format", "json"],
    env,
    stdin: "null",
    stdout: "piped",
    stderr: "inherit",
  }).output();
  if (!listed.success) throw new Error(`wrangler secret list exited ${listed.code}`);
  requireSecrets(declared, wranglerSecretNames(new TextDecoder().decode(listed.stdout)));
  console.log(`  - ${declared.length} declared dispatcher secrets are held`);
}

export async function main(argv = Deno.args) {
  const { flags, positionals } = parseArgs(argv);
  const appDir = positionals[0] ? path.resolve(positionals[0]) : Deno.cwd();
  const platform = flags.platform ?? Deno.env.get("SAYT_PLATFORM") ?? "cloudflare";
  const tier = flags.tier ?? Deno.env.get("SAY_VERIFY_ARGS_TIER") ?? "all";
  if (tier !== "all" && tier !== "1" && tier !== "2") {
    throw new Error(`Invalid verification tier '${tier}'. Valid options are 'all', '1', or '2'.`);
  }
  // A name given empty or malformed is refused before anything is asked.
  if ("name" in flags && !WORKER_NAME.test(flags.name)) throw new Error(`--name ${JSON.stringify(flags.name)} is no Worker name`);
  const conversions = conversionsFlag(flags.conversions ?? Deno.env.get("SAY_VERIFY_ARGS_CONVERSIONS"));
  if (conversions === "off" && platform !== "cloudflare") throw new Error(`--conversions off is a cloudflare deployment's, not ${platform}'s`);
  const manifest = platform === "cloudflare" ? await appManifest(appDir, conversions) : null;
  const targetUrl = await resolveTargetUrl(appDir, platform, flags);

  console.log(`Verifying deployment at ${targetUrl} (platform: ${platform})`);
  const startTime = Date.now();

  if (platform === "cloudflare") {
    await verifyEdgeSecrets(appDir, mechaRoot(flags), flags.name, manifest);
  }

  const hints = await loadHints(appDir, platform);
  let publicDir: string | undefined = undefined;
  if (platform === "pages") {
    const dir = path.join(appDir, "dist/browser");
    try {
      const stat = await Deno.stat(dir);
      if (!stat.isDirectory) throw new Error(`${dir} is not a directory`);
      publicDir = dir;
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) {
        throw new Error(
          `Missing Pages build artifacts at ${dir}. Run 'sayt release@pages' before verifying.`
        );
      }
      throw e;
    }
  } else if (platform === "cloudflare") {
    const dir = path.join(appDir, "dist/cloudflare/public");
    try {
      const stat = await Deno.stat(dir);
      if (!stat.isDirectory) throw new Error(`${dir} is not a directory`);
      publicDir = dir;
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
      // Not present locally; verifyHttp will harvest the asset matrix from the live entry document
    }
  } else if (platform === "k8s" || platform === "gcp") {
    for (const candidate of ["dist/container", "served", ".bayt/served"]) {
      const dir = path.join(appDir, candidate);
      try {
        const stat = await Deno.stat(dir);
        if (stat.isDirectory) {
          publicDir = dir;
          break;
        }
      } catch (e) {
        if (!(e instanceof Deno.errors.NotFound)) throw e;
        // Not present locally; verifyHttp will harvest the asset matrix from the live entry document
      }
    }
  }

  let screenRoutes: Map<string, string> | undefined = undefined;

  // Tier 1: Fast HTTP Asset and Cold-Cache Sweep
  if (tier === "all" || tier === "1") {
    console.log("\n[Tier 1] HTTP Cold-Cache & Asset Sweep...");
    const timeoutMs = flags.timeout ? Number(flags.timeout) : undefined;
    const httpResult = await verifyHttp(targetUrl, {
      hints,
      publicDir,
      appDir,
      platform,
      timeoutMs,
    });
    screenRoutes = httpResult.screenRoutes;

    console.log(
      `  - ${httpResult.assetsChecked} immutable assets checked (200 + max-age=31536000, immutable)`
    );
    console.log(`  - ${httpResult.cataloguesChecked} catalogues checked (200)`);
    console.log(`  - ${httpResult.routesChecked} document routes checked (200 text/html)`);
    console.log(
      `  - Negative 404 cache poisoning probe: ${httpResult.negativeProbeChecked ? "passed" : "failed"}`
    );

    if (!httpResult.passed) {
      console.error("\nTier 1 Verification Failed:");
      for (const err of httpResult.errors) {
        console.error(`  ✖ ${err}`);
      }
      Deno.exit(1);
    }
    console.log("  ✔ Tier 1 passed cleanly.");
  }

  // Tier 2: Browser User Journey Sweep
  if (tier === "all" || tier === "2") {
    console.log("\n[Tier 2] Browser User Journey Sweep...");

    // Check if custom verification journeys are defined in the app
    let customJourneys: any[] | undefined = undefined;
    const verifyScriptPath = path.join(appDir, "tests/verify.ts");
    let hasCustomScript = false;
    try {
      hasCustomScript = (await Deno.stat(verifyScriptPath)).isFile;
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
    }

    if (hasCustomScript) {
      const mod = await import(pathToFileURL(verifyScriptPath).href);
      if (Array.isArray(mod.journeys)) {
        customJourneys = mod.journeys;
      } else if (Array.isArray(mod.airlocks)) {
        customJourneys = mod.airlocks;
      } else {
        throw new Error(
          `Custom verification module at ${verifyScriptPath} must export a 'journeys' or 'airlocks' array`
        );
      }
    }

    const headlessFlag = flags.headless ?? Deno.env.get("SAY_VERIFY_ARGS_HEADLESS");
    const rawSession = flags.session ?? Deno.env.get("SAY_VERIFY_ARGS_SESSION");
    const session = rawSession ? JSON.parse(rawSession) : undefined;

    const screenTimeoutMs = flags.timeout ? Number(flags.timeout) : 45000;

    const browserResult = await verifyBrowser({
      targetUrl,
      hints,
      screenRoutes,
      journeys: customJourneys,
      headless: headlessFlag !== "false",
      platform,
      session,
      screenTimeoutMs,
    });

    console.log(`  - ${browserResult.journeysRun} user journeys executed`);
    console.log(`  - ${browserResult.screensChecked} unique screens verified`);

    if (!browserResult.passed) {
      console.error("\nTier 2 Verification Failed:");
      for (const err of browserResult.errors) {
        console.error(`  ✖ ${err}`);
      }
      Deno.exit(1);
    }
    console.log("  - Network trap: no HTTP failures, failed Electric recoveries, or transport errors");
    console.log("  ✔ Tier 2 passed cleanly.");
  }

  const elapsed = Date.now() - startTime;
  console.log(`\n✔ Verification successful on ${targetUrl} in ${elapsed}ms.`);
}

if (import.meta.main) {
  await main();
}
