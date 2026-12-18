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
import { dispatcherSecrets, type References, requireSecrets, type SectionedDeployment, wranglerSecretNames } from "./secrets.ts";

type ExpandString = (s: string, env: Record<string, string | undefined>, at?: string) => string;
import { loadShell } from "../load-shell.ts";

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

  // Container releases (k8s, gcp, docker), static pages, and remote edge releases derive route and screen metadata from shell config
  const shell = await loadShell(appDir, { inlineSeed: false }) as {
    routes?: any[];
    i18n?: { default: string; locales: Record<string, { path: string }> };
    prefix?: string;
    auth?: { required?: boolean; guests?: boolean; admission?: boolean };
  };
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
    ...(shell.auth ? { auth: shell.auth } : {}),
  };
}

async function resolveTargetUrl(
  appDir: string,
  platform: string,
  flags: Record<string, string>
): Promise<string> {
  // A deployment's domain may reference the environment (its config.json
  // section's, pronto's #Expandable), expanded as its runtime expands the rest
  // and only where it is read: a release-only variable is absent at verify.
  const defaultDomain = async () => {
    const raw = flags["default-domain"];
    let domain = raw;
    if (raw.includes("$")) {
      const { expandString } = await import(pathToFileURL(path.join(mechaRoot(flags), "services/airlock/expand.ts")).href) as {
        expandString: ExpandString;
      };
      domain = expandString(raw, Deno.env.toObject(), "--default-domain");
    }
    if (!/^(https?:\/\/)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+(:\d+)?$/.test(domain)) {
      throw new Error(`--default-domain ${JSON.stringify(domain)} is no host name`);
    }
    return domain;
  };
  // A literal domain empty or malformed is refused even where it is not read.
  if ("default-domain" in flags && !flags["default-domain"].includes("$")) await defaultDomain();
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
    const domain = await defaultDomain();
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

/** The app's effects.json, or null where it declares no effects. */
async function appManifest(appDir: string): Promise<string | null> {
  return await Deno.readTextFile(path.join(appDir, ".pronto/airlock/effects.json")).catch((e) => {
    if (e instanceof Deno.errors.NotFound) return null;
    throw e;
  });
}

/** The cloudflare deployment `--deployment` names, as its Workers join it
 * (mecha's services/airlock/config.ts). */
export async function edgeDeployment(appDir: string, mecha: string, name: string | undefined): Promise<SectionedDeployment> {
  const { deploymentNamed, parseConfig } = await import(pathToFileURL(path.join(mecha, "services/airlock/config.ts")).href) as {
    parseConfig: (text: string, at: string) => { deployments: Record<string, { target: string }> };
    deploymentNamed: (config: unknown, name: string | undefined, target?: string) => SectionedDeployment;
  };
  const file = path.join(appDir, "config.json");
  const config = parseConfig(await Deno.readTextFile(file), file);
  if (name === undefined) {
    const onEdge = Object.entries(config.deployments).filter(([, d]) => d.target === "cloudflare").map(([n]) => n);
    throw new Error(`--deployment names the deployment verified, whose effects' secrets its airlock holds: one of ${onEdge.join(", ")}`);
  }
  return deploymentNamed(config, name, "cloudflare");
}

/** The section of config.json a journey checks its deployment against, its
 * sign-in among it, as `ctx.deployment`: the deployment PRONTO_DEPLOYMENT
 * names, as each generated verify rule sets it. */
export async function verifiedDeployment(appDir: string, name: string): Promise<Record<string, unknown>> {
  const file = path.join(appDir, "config.json");
  const deployments = JSON.parse(await Deno.readTextFile(file)).deployments as Record<string, Record<string, unknown>>;
  const section = deployments[name];
  if (section === undefined) throw new Error(`${file} names no deployment ${name}: one of ${Object.keys(deployments).join(", ")}`);
  return section;
}

/** The dispatcher Worker's secret names against those its deployment's effects
 * need; compose refuses to start without them and the GCP release checks
 * Secret Manager. */
async function verifyEdgeSecrets(appDir: string, mecha: string, name: string | undefined, manifest: string | null, deploymentName: string | undefined) {
  if (manifest === null) return;
  const { providerKeyGroups, routedSettings } = await import(pathToFileURL(path.join(mecha, "services/airlock/ai-models.ts")).href);
  const { references } = await import(pathToFileURL(path.join(mecha, "services/airlock/expand.ts")).href) as { references: References };
  const deployment = await edgeDeployment(appDir, mecha, deploymentName);
  const declared = dispatcherSecrets(manifest, routedSettings(deployment.section.ai, "cloudflare"), deployment, references).required;
  const providers = providerKeyGroups(deployment.section.ai, "cloudflare");
  if (declared.length === 0 && providers.length === 0) return;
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
  requireSecrets(declared, wranglerSecretNames(new TextDecoder().decode(listed.stdout)), providers);
  console.log(`  - deployment dispatcher credentials are held`);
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
  if ("deployment" in flags && platform !== "cloudflare") throw new Error(`--deployment names a cloudflare deployment, and ${platform} reads none yet`);
  const manifest = platform === "cloudflare" ? await appManifest(appDir) : null;
  const targetUrl = await resolveTargetUrl(appDir, platform, flags);

  console.log(`Verifying deployment at ${targetUrl} (platform: ${platform})`);
  const startTime = Date.now();

  if (platform === "cloudflare") {
    await verifyEdgeSecrets(appDir, mechaRoot(flags), flags.name, manifest, flags.deployment);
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
  } else if (platform === "docker" || platform === "k8s" || platform === "gcp") {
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

    if (customJourneys?.some(journey => journey.spec?.battery)) {
      const { batteryJourney } = await import(pathToFileURL(path.join(mechaRoot(flags), "packages/machine-test/journey.ts")).href);
      const directory = path.join(appDir, ".pronto/development/batteries");
      customJourneys = customJourneys.map(journey => journey.spec?.battery
        ? batteryJourney(journey, async (report: unknown) => {
          await Deno.mkdir(directory, { recursive: true });
          await Deno.writeTextFile(path.join(directory, `${encodeURIComponent(journey.spec.battery.id)}.json`), JSON.stringify(report, null, 2) + "\n");
        })
        : journey);
    }

    const headlessFlag = flags.headless ?? Deno.env.get("SAY_VERIFY_ARGS_HEADLESS");
    const rawSession = flags.session ?? Deno.env.get("SAY_VERIFY_ARGS_SESSION");
    const parsedSession = rawSession ? JSON.parse(rawSession) : undefined;
    const rawStorageState = flags["storage-state"] ?? Deno.env.get("SAY_VERIFY_ARGS_STORAGE_STATE");
    let storageState = rawStorageState
      ? JSON.parse(rawStorageState.trimStart().startsWith("{") ? rawStorageState : await Deno.readTextFile(rawStorageState))
      : undefined;
    let session = parsedSession;
    if (
      storageState === undefined &&
      parsedSession !== null &&
      typeof parsedSession === "object" &&
      (Array.isArray(parsedSession.cookies) || Array.isArray(parsedSession.origins))
    ) {
      storageState = parsedSession;
      session = undefined;
    }

    const screenTimeoutMs = flags.timeout ? Number(flags.timeout) : 45000;

    const deploymentName = flags.deployment ?? Deno.env.get("PRONTO_DEPLOYMENT");
    const browserResult = await verifyBrowser({
      targetUrl,
      ...(deploymentName ? { ctx: { deployment: await verifiedDeployment(appDir, deploymentName) } } : {}),
      hints,
      screenRoutes,
      journeys: customJourneys,
      headless: headlessFlag !== "false",
      platform,
      session,
      ...(storageState ? { storageState } : {}),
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
