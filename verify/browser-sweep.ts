/// <reference lib="dom" />

// Tier 2: Browser User Journey Sweep (Playwright)
//
// Runs in a headless browser against the target deployment:
// 1. One representative user journey per role / screen type.
// 2. Network error trap: an Electric must-refetch must recover; other 4xx/5xx fail.
// 3. Executes airlocked journeys with guaranteed compensating rollback.

import type { AirlockJourney, AirlockContext } from "./airlock.ts";
import { type EdgeHints, extractPrimaryScreen, resolveParameterizedRoutes, staticRoutePath } from "./http-sweep.ts";

export interface JourneyItem {
  screen: string;
  role?: string;
  path?: string;
  /** The journey stands in for the sweep's representative visit of its screen. */
  replaces?: boolean;
  run?: (page: any, ctx?: AirlockContext) => Promise<void>;
}

export function isAuthenticatedSession(tokenStr: string | null): boolean {
  if (!tokenStr) return false;
  try {
    const parsed = JSON.parse(tokenStr);
    if (parsed === null || typeof parsed !== "object") return false;
    if (parsed.user?.guest === true) return false;
    return Boolean(parsed.token || parsed.user);
  } catch {
    return true; // raw JWT string
  }
}

export interface NetworkTrap {
  errors: string[];
  detach: () => void;
  assertNoErrors: () => void;
  waitForPendingAssets: (timeoutMs?: number) => Promise<void>;
}

/** Electric resets one document has yet to recover from, by shape. */
type Recoveries = Map<string, { oldHandle: string; handle: string; url: string }>;

/**
 * Installs the zero-tolerance edge network error trap on a Playwright page.
 * A same-origin Electric must-refetch is held until its matching snapshot
 * completes; unresolved reset loops, other HTTP errors and page errors still fail.
 * A recovery is owed by the document that asked, and ends when that document is
 * replaced. The browser drops its bodies then, leaving only handles to judge.
 */
export function attachNetworkTrap(
  page: any,
  trapOptions?: { allowPagesDeepLink?: boolean; targetOrigin?: string; readerImages?: boolean }
): NetworkTrap {
  const errors: string[] = [];
  const pendingRequests = new Set<any>();
  const navigating = new Map<object, any>();
  const documents = new Map<object, Recoveries>();
  let responseChecks = Promise.resolve();
  let pendingChecks = 0;

  const isReaderImage = (req: any, fallbackUrl?: string) => {
    if (!trapOptions?.readerImages || !trapOptions.targetOrigin) return false;
    const type = typeof req?.resourceType === "function" ? req.resourceType() : req?.resourceType;
    if (type !== "image") return false;
    const raw = typeof req?.url === "function" ? req.url() : (req?.url ?? fallbackUrl ?? "");
    try {
      const parsed = new URL(raw);
      return parsed.protocol === "https:" && parsed.origin !== new URL(trapOptions.targetOrigin).origin;
    } catch {
      return false;
    }
  };

  const electricShape = (res: any): { url: URL; key: string } | null => {
    if (!trapOptions?.targetOrigin || res.request?.()?.method?.() !== "GET") return null;
    const url = new URL(res.url());
    if (url.origin !== new URL(trapOptions.targetOrigin).origin || url.pathname !== "/electric/v1/shape" || !url.searchParams.get("table")) return null;
    const identity = new URL(url);
    for (const name of ["handle", "offset", "live", "cursor", "cache-buster", "expired_handle"]) identity.searchParams.delete(name);
    identity.searchParams.sort();
    return { url, key: identity.href };
  };

  const requester = (req: any) => {
    // Service Worker requests throw on req.frame() and outlive the page's documents.
    const frame = (req.serviceWorker?.() ? null : req.frame?.()) ?? page;
    if (!documents.has(frame)) documents.set(frame, new Map());
    const recoveries = documents.get(frame)!;
    return { recoveries, replaced: () => documents.get(frame) !== recoveries };
  };

  const owed = () => [...documents.values()].flatMap((recoveries) => [...recoveries.values()]);

  const checkElectric = async (res: any, { recoveries, replaced }: ReturnType<typeof requester>, shape: { url: URL; key: string }, httpError: string) => {
    const { url, key } = shape;
    const readBody = async (): Promise<{ json: any } | null> => {
      let text: string;
      try {
        text = await res.text();
      } catch (error) {
        if (replaced()) return null;
        throw error;
      }
      return { json: JSON.parse(text) };
    };
    const headers = res.headers();
    const handle = headers["electric-handle"];
    if (res.status() === 409) {
      const read = await readBody();
      const body = read?.json;
      const oldHandle = url.searchParams.get("handle");
      if (!oldHandle || !handle || read && (!Array.isArray(body) || body.length !== 1 ||
        Object.keys(body[0] ?? {}).join() !== "headers" ||
        Object.keys(body[0]?.headers ?? {}).join() !== "control" || body[0].headers.control !== "must-refetch")) {
        errors.push(httpError);
        return;
      }
      const pending = recoveries.get(key);
      if (pending && (pending.oldHandle !== oldHandle || pending.handle !== handle || url.searchParams.get("expired_handle") === oldHandle)) {
        errors.push(`Electric repeated must-refetch on ${url}`);
        recoveries.delete(key);
        return;
      }
      recoveries.set(key, { oldHandle, handle, url: url.href });
      return;
    }
    const pending = recoveries.get(key);
    if (!pending || url.searchParams.get("expired_handle") !== pending.oldHandle ||
      url.searchParams.get("handle") !== pending.handle || handle !== pending.handle || url.searchParams.get("live") === "true") return;
    const read = await readBody();
    if (!read) return;
    const body = read.json;
    const subset = [...url.searchParams.keys()].some((name) => name.startsWith("subset__"));
    const valid = /^\d+_\d+$/.test(headers["electric-offset"] ?? "") && (subset
      ? body?.metadata && /^\d+$/.test(body.metadata.xmin) && /^\d+$/.test(body.metadata.xmax) &&
        Array.isArray(body.metadata.xip_list) && Number.isSafeInteger(body.metadata.snapshot_mark) &&
        /^\d+$/.test(body.metadata.database_lsn) && Array.isArray(body.data)
      : Array.isArray(body) && body.some((message: any) => message?.headers?.control === "up-to-date"));
    if (!valid) errors.push(`Electric refetch returned an invalid snapshot on ${url}`);
    recoveries.delete(key);
  };

  const isPersistentSync = (req: any) => {
    try {
      const url = typeof req.url === "function" ? req.url() : (req.url ?? "");
      const headers = typeof req.headers === "function" ? req.headers() : (req.headers ?? {});
      const accept = (headers["accept"] ?? "").toLowerCase();
      return (
        accept.includes("text/event-stream") ||
        url.includes("/events") ||
        url.includes("/stream") ||
        url.includes("/sync") ||
        url.includes("/v1/shape") ||
        url.includes("/electric/") ||
        url.includes("/crud/") ||
        url.includes("/auth/") ||
        url.includes("live=true")
      );
    } catch {
      return false;
    }
  };

  const isDeploymentAsset = (req: any) => {
    try {
      if (!trapOptions?.targetOrigin) return true;
      const url = typeof req.url === "function" ? req.url() : (req.url ?? "");
      return url.startsWith(trapOptions.targetOrigin) || url.startsWith("/");
    } catch {
      return true;
    }
  };

  const isPrefetch = (req: any) => {
    try {
      const headers = typeof req.headers === "function" ? req.headers() : (req.headers ?? {});
      if (
        headers["sec-purpose"]?.includes("prefetch") ||
        headers["purpose"]?.includes("prefetch") ||
        headers["x-pronto-prefetch"] === "1"
      ) {
        return true;
      }
      const type = typeof req.resourceType === "function" ? req.resourceType() : (req.resourceType ?? "");
      return type === "prefetch";
    } catch {
      return false;
    }
  };

  const onRequest = (req: any) => {
    if (req.isNavigationRequest?.()) navigating.set(req.frame(), req);
    if (!isPersistentSync(req) && !isPrefetch(req) && isDeploymentAsset(req)) {
      pendingRequests.add(req);
    }
  };

  const onRequestFinished = (req: any) => {
    pendingRequests.delete(req);
  };

  const onResponse = (res: any) => {
    try {
      const status = res.status();
      // On Pages, top-level document navigation to deep links returns HTTP 404 with 404.html
      const isNav404 =
        trapOptions?.allowPagesDeepLink &&
        status === 404 &&
        (typeof res.request?.()?.isNavigationRequest === "function"
          ? res.request().isNavigationRequest()
          : false);
      const ray = res.headers?.()?.["cf-ray"];
      const trace = typeof ray === "string" && /^[a-zA-Z0-9-]{1,80}$/.test(ray) ? ` ray=${ray}` : "";
      const httpError = `Edge HTTP ${status} ${res.statusText()} on ${res.url()} at ${new Date().toISOString()}${trace}`;
      const shape = (status === 409 || status === 200) ? electricShape(res) : null;
      if (shape) {
        const from = requester(res.request());
        pendingChecks++;
        responseChecks = responseChecks.then(() => checkElectric(res, from, shape, httpError))
          .catch((error) => { errors.push(`${httpError}: Electric response validation failed: ${error}`); })
          .finally(() => { pendingChecks--; });
      } else if (status >= 400 && !isNav404 && !isReaderImage(res.request?.(), res.url())) {
        errors.push(httpError);
      }
    } catch (error) {
      errors.push(`Edge response could not be verified: ${error}`);
    }
  };

  const onRequestFailed = (req: any) => {
    if (req.isNavigationRequest?.() && navigating.get(req.frame()) === req) navigating.delete(req.frame());
    pendingRequests.delete(req);
    try {
      const failure = req.failure();
      const errText = failure?.errorText ?? "unknown failure";
      // net::ERR_ABORTED is client-side cancellation (e.g. idle link prefetch or page teardown)
      if (errText !== "net::ERR_ABORTED" && !isReaderImage(req)) {
        errors.push(`Edge network aborted: ${errText} on ${req.url()}`);
      }
    } catch {
      // Ignored
    }
  };

  const pruneDetachedFrames = (detachedFrame?: any) => {
    for (const req of [...pendingRequests]) {
      try {
        const reqFrame = typeof req.frame === "function" ? req.frame() : null;
        if (
          reqFrame &&
          (reqFrame === detachedFrame ||
            (typeof reqFrame.isDetached === "function" && reqFrame.isDetached()))
        ) {
          pendingRequests.delete(req);
        }
      } catch {
        // Service Worker requests throw on req.frame(); keep tracking them.
      }
    }
  };

  const onFrameDetached = (frame: any) => {
    pruneDetachedFrames(frame);
    navigating.delete(frame);
    documents.delete(frame);
  };

  const onFrameNavigated = (frame: any) => {
    // history.pushState fires this too, but requests no document and keeps every body.
    if (navigating.delete(frame)) documents.delete(frame);
  };

  const onPageError = (err: Error) => {
    errors.push(`Browser unhandled page error: ${err.message}`);
  };

  page.on("request", onRequest);
  page.on("requestfinished", onRequestFinished);
  page.on("response", onResponse);
  page.on("requestfailed", onRequestFailed);
  page.on("framedetached", onFrameDetached);
  page.on("framenavigated", onFrameNavigated);
  page.on("pageerror", onPageError);

  return {
    errors,
    detach: () => {
      pendingRequests.clear();
      if (typeof page.off === "function") {
        page.off("request", onRequest);
        page.off("requestfinished", onRequestFinished);
        page.off("response", onResponse);
        page.off("requestfailed", onRequestFailed);
        page.off("framedetached", onFrameDetached);
        page.off("framenavigated", onFrameNavigated);
        page.off("pageerror", onPageError);
      }
    },
    assertNoErrors: () => {
      if (errors.length > 0) {
        throw new Error(
          `Zero-tolerance edge network trap detected ${errors.length} error(s):\n${errors.map((e) => `  - ${e}`).join("\n")}`
        );
      }
      if (pendingChecks || owed().length) {
        throw new Error(`Electric refetch has not completed: ${pendingChecks} response checks, ${owed().map((r) => r.url).join(", ")}`);
      }
    },
    waitForPendingAssets: async (timeoutMs = 45000) => {
      const deadline = Date.now() + timeoutMs;
      pruneDetachedFrames();
      while ((pendingRequests.size > 0 || pendingChecks > 0 || owed().length > 0) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
        pruneDetachedFrames();
      }
      if (pendingRequests.size > 0) {
        const urls = [...pendingRequests].map((r) =>
          typeof r.url === "function" ? r.url() : String(r.url ?? "unknown")
        );
        errors.push(
          `Asset requests timed out and failed to complete within ${timeoutMs}ms:\n${urls.map((u) => `  - ${u}`).join("\n")}`
        );
      }
    },
  };
}

export type StorageState = {
  cookies?: Array<Record<string, unknown>>;
  origins?: Array<{ origin: string; localStorage?: Array<{ name: string; value: string }> }>;
};

export function hasStorageStateSession(state: string | StorageState | undefined): boolean {
  if (!state || typeof state === "string") return false;
  if ((state.cookies?.length ?? 0) > 0) return true;
  for (const origin of state.origins ?? []) {
    for (const entry of origin.localStorage ?? []) {
      if (entry.name === "pronto-token" && isAuthenticatedSession(entry.value)) return true;
    }
  }
  return false;
}

export interface BrowserSweepOptions {
  targetUrl: string;
  hints?: EdgeHints;
  screenRoutes?: Map<string, string>;
  journeys?: (AirlockJourney<any> | JourneyItem)[];
  headless?: boolean;
  browser?: any;
  ctx?: AirlockContext;
  platform?: string;
  session?: unknown;
  storageState?: string | StorageState;
  screenTimeoutMs?: number;
}

export interface BrowserSweepResult {
  passed: boolean;
  screensChecked: number;
  journeysRun: number;
  errors: string[];
}

/**
 * Builds representative journeys from EdgeHints and resolved screenRoutes.
 * Visits one concrete route per unique primary screen type.
 */
export function buildRepresentativeJourneys(
  hints: EdgeHints,
  screenRoutes?: Map<string, string>,
  unresolvedScreens?: string[],
  options?: { hasSession?: boolean }
): JourneyItem[] {
  const journeys: JourneyItem[] = [];
  const seenScreens = new Set<string>();

  for (const route of hints.routes ?? []) {
    const primaryScreen = extractPrimaryScreen(route);
    if (seenScreens.has(primaryScreen)) continue;

    // Private routes are guarded by authentication; skip private routes in unauthenticated sweeps
    if (route.access === "private" && !options?.hasSession) {
      continue;
    }

    const concretePath =
      screenRoutes?.get(primaryScreen) ??
      staticRoutePath(route.path);

    if (concretePath) {
      seenScreens.add(primaryScreen);
      journeys.push({
        screen: primaryScreen,
        path: concretePath,
      });
    } else {
      unresolvedScreens?.push(
        `Screen '${primaryScreen}' (${route.path}) could not be resolved to a concrete URL and has no custom journey`
      );
    }
  }

  if (journeys.length === 0) {
    journeys.push({ screen: "root", path: "/" });
  }

  return journeys;
}

/**
 * Executes Tier 2 Browser User Journey Sweep.
 */
export async function verifyBrowser(
  options: BrowserSweepOptions
): Promise<BrowserSweepResult> {
  const parsedTarget = new URL(options.targetUrl);
  const baseUrl = parsedTarget.origin;
  const targetPath = parsedTarget.pathname;
  const targetSearch = parsedTarget.search;
  const errors: string[] = [];
  let journeysRun = 0;
  const screensChecked = new Set<string>();

  let browser = options.browser;
  let ownsBrowser = false;

  if (!browser) {
    const { chromium } = await import("npm:playwright@1.65.1");
    try {
      browser = await chromium.launch({
        headless: options.headless ?? true,
        args: ["--ignore-certificate-errors", "--no-sandbox"],
      });
    } catch (launchErr: any) {
      if (
        launchErr.message?.includes("npx playwright install") ||
        launchErr.message?.includes("Executable doesn't exist")
      ) {
        const cmd = new Deno.Command(Deno.execPath(), {
          args: ["run", "-A", "npm:playwright@1.65.1", "install", "chromium"],
          stdout: "inherit",
          stderr: "inherit",
        });
        const out = await cmd.output();
        if (!out.success) {
          throw new Error(`Failed to install Playwright browser: code ${out.code}`);
        }
        browser = await chromium.launch({
          headless: options.headless ?? true,
          args: ["--ignore-certificate-errors", "--no-sandbox"],
        });
      } else {
        throw launchErr;
      }
    }
    ownsBrowser = true;
  }

  const derivedPrefix =
    options.platform === "pages" || (targetPath.endsWith("/") && targetPath !== "/")
      ? targetPath.replace(/\/+$/, "")
      : "";

  const prefix = typeof options.hints?.prefix === "string"
    ? options.hints.prefix.replace(/\/+$/, "")
    : derivedPrefix;

  const toMountedPath = (appPath: string) => {
    const clean = appPath.startsWith("/") ? appPath : `/${appPath}`;
    return prefix ? `${prefix}${clean}` : clean;
  };

  const appBaseUrl = `${baseUrl}${prefix}`;

  try {
    const unresolved: string[] = [];
    const journeysToRun: (AirlockJourney<any> | JourneyItem)[] = [];
    const coveredScreens = new Set<string>();
    const customScreens = new Set<string>();

    let currentProntoToken: string | null = options.session
      ? (typeof options.session === "string" ? options.session : JSON.stringify(options.session))
      : options.ctx?.token
      ? (typeof options.ctx.token === "string" ? options.ctx.token : JSON.stringify(options.ctx.token))
      : options.ctx?.session
      ? (typeof options.ctx.session === "string" ? options.ctx.session : JSON.stringify(options.ctx.session))
      : null;

    // A journey that says it replaces the representative visit of its screen covers it:
    // a screen whose canonical entry is another screen (a deck opening at its first
    // card) reads a bare visit as a mismatch, and the journey is how it is reached.
    for (const j of options.journeys ?? []) {
      journeysToRun.push(j);
      const screen = "spec" in j ? j.spec.screen : j.screen;
      const replaces = "spec" in j ? j.spec.replaces === true : j.replaces === true;
      if ("run" in j && typeof j.run === "function") customScreens.add(screen);
      if (!("run" in j && typeof j.run === "function") || replaces) coveredScreens.add(screen);
    }

    const hasStorageSession = hasStorageStateSession(options.storageState);
    const representative = options.hints
      ? buildRepresentativeJourneys(options.hints, options.screenRoutes, unresolved, {
          hasSession: isAuthenticatedSession(currentProntoToken) || hasStorageSession,
        })
      : (options.journeys && options.journeys.length > 0 ? [] : [{ screen: "root", path: "/" }]);

    for (const j of representative) {
      const s = "spec" in j ? (j as any).spec.screen : j.screen;
      if (!coveredScreens.has(s)) {
        journeysToRun.push(j);
        coveredScreens.add(s);
      }
    }

    const targetAppRoute = prefix && targetPath.startsWith(prefix)
      ? targetPath.slice(prefix.length) || "/"
      : targetPath;

    if (
      targetAppRoute &&
      targetAppRoute !== "/" &&
      !journeysToRun.some((j) => "path" in j && (j.path === targetAppRoute || j.path === targetPath))
    ) {
      journeysToRun.unshift({ screen: "targeted-route", path: targetAppRoute });
    }

    const liveHarvestedLinks = new Set<string>();
    const queue: (AirlockJourney<any> | JourneyItem)[] = [...journeysToRun];
    const visitedPaths = new Set<string>();

    const context = typeof browser.newContext === "function"
      ? await browser.newContext({
          baseURL: appBaseUrl,
          bypassCSP: true,
          ...(options.storageState ? { storageState: options.storageState } : {}),
        })
      : null;
    if (context && typeof context.addInitScript === "function") {
      await context.addInitScript(() => {
        try {
          localStorage.removeItem("electric_up_to_date_tracker");
        } catch {
          // Ignore storage initialization failure
        }
      });
    }

    try {
      while (queue.length > 0) {
        const item = queue.shift()!;
        const isCustomJourney = "run" in item && typeof item.run === "function";

        if (!isCustomJourney) {
          const pathKey = "path" in item && item.path ? item.path : ("spec" in item ? item.spec.screen : item.screen);
          if (visitedPaths.has(pathKey)) continue;
          visitedPaths.add(pathKey);
        }

        const page = context ? await context.newPage() : await browser.newPage();
        if (currentProntoToken && typeof page.addInitScript === "function") {
          await page.addInitScript((token: string) => {
            try {
              if (!localStorage.getItem("pronto-token")) {
                localStorage.setItem("pronto-token", token);
              }
            } catch {
              // Ignore storage initialization failure
            }
          }, currentProntoToken);
        }

        const trap = attachNetworkTrap(page, {
          allowPagesDeepLink: options.platform === "pages",
          targetOrigin: baseUrl,
          readerImages: options.hints?.readerImages === true,
        });

        const screenName = "spec" in item ? item.spec.screen : item.screen;
        screensChecked.add(screenName);
        journeysRun++;

        const runCtx = {
          ...options.ctx,
          targetUrl: options.targetUrl,
          baseUrl: appBaseUrl,
          token: currentProntoToken ?? options.ctx?.token,
        };

        let routePath: string | undefined;
        try {
          if ("run" in item && typeof item.run === "function") {
            // Airlock journey or custom journey with run method
            if ("spec" in item) {
              await item.run(page, runCtx);
            } else {
              await item.run!(page, runCtx);
            }
          } else if ("path" in item && typeof item.path === "string" && item.path.trim().length > 0) {
            // Default screen journey: navigate to route and verify clean hydration
            const baseDestination = item.path.startsWith("http://") || item.path.startsWith("https://")
              ? item.path
              : `${baseUrl}${toMountedPath(item.path)}`;
            let target = baseDestination;
            if (targetSearch) {
              const targetUrlObj = new URL(baseDestination);
              const targetParams = new URLSearchParams(targetSearch);
              for (const [k, v] of targetParams.entries()) {
                if (!targetUrlObj.searchParams.has(k)) {
                  targetUrlObj.searchParams.set(k, v);
                }
              }
              target = targetUrlObj.toString();
            }
            routePath = new URL(target).pathname;
            const screenTimeout = options.screenTimeoutMs ?? 45000;
            const res = await page.goto(target, { waitUntil: "domcontentloaded", timeout: screenTimeout });
            const isPages = options.platform === "pages";
            const allowed = (status: number) => status === 200 || (isPages && status === 404);
            if (!res || !allowed(res.status())) {
              throw new Error(`Navigation returned HTTP ${res?.status() ?? "none"}`);
            }
            // Wait for observable application/screen hydration readiness with bounded timeout
            if (typeof page.waitForFunction === "function") {
              await page.waitForFunction(
                (expectedScreen: string) => {
                  const shellError = document.querySelector("[data-shell-error]");
                  if (shellError) {
                    throw new Error(`Shell reported fatal error: ${(shellError.textContent ?? "").trim() || "unknown"}`);
                  }
                  const loginGate = document.querySelector(".shell-login");
                  if (loginGate) {
                    throw new Error(loginGate.querySelector(".login-guest") ? "__SHELL_LOGIN_GUEST__" : "__SHELL_LOGIN__");
                  }
                  const shellScreen = document.querySelector(
                    "#app .shell-screen:not([hidden])"
                  );
                  if (!shellScreen) return false;
                  // Screen must have exited server-served state and client entering transition
                  if (
                    shellScreen.hasAttribute("data-served") ||
                    shellScreen.hasAttribute("data-entering")
                  ) {
                    return false;
                  }

                  const screenEl = shellScreen.querySelector(".screen");
                  if (!screenEl) return false;

                  const state = screenEl.getAttribute("data-state");
                  if (state === "loading") return false;
                  if (state === "network-error") {
                    throw new Error("Screen lifecycle reported network-error");
                  }

                  // All child regions must have finished hydration
                  if (
                    screenEl.querySelector("[data-hydrating]") ||
                    screenEl.querySelector("[data-state='loading']")
                  ) {
                    return false;
                  }

                  if (expectedScreen && expectedScreen !== "root" && expectedScreen !== "targeted-route") {
                    const actualScreen = screenEl.getAttribute("data-screen") ?? "";
                    const matches =
                      actualScreen === expectedScreen ||
                      screenEl.classList.contains(`screen-${expectedScreen}`);
                    if (!matches) {
                      throw new Error(
                        `Screen identity mismatch: expected '${expectedScreen}', got '${actualScreen || screenEl.className}'`
                      );
                    }
                  }
                  return true;
                },
                screenName,
                { timeout: options.screenTimeoutMs ?? 45000 }
              );
            }
          } else {
            throw new Error(
              `Journey for screen '${screenName}' must specify a non-empty 'path' or a callable 'run' method`
            );
          }

          // Refresh session token immediately after journey execution so downstream
          // link harvesting and private route enqueuing reflect authentication
          const hadSessionBefore = isAuthenticatedSession(currentProntoToken);
          if (typeof page.evaluate === "function") {
            try {
              const token = await page.evaluate(() => localStorage.getItem("pronto-token"));
              currentProntoToken = token ?? null;
            } catch {
              // Retain current session token if evaluate fails
            }
          }

          // If session just transitioned to authenticated, enqueue newly eligible private screens
          if (!hadSessionBefore && isAuthenticatedSession(currentProntoToken) && options.hints?.routes) {
            for (const r of options.hints.routes) {
              if (r.access === "private") {
                const screen = extractPrimaryScreen(r);
                const path = options.screenRoutes?.get(screen) ?? staticRoutePath(r.path);
                if (path && !coveredScreens.has(screen) && !visitedPaths.has(path)) {
                  coveredScreens.add(screen);
                  queue.push({ screen, path });
                }
              }
            }
          }

          // Airlock rollback may have removed the data behind the page's links.
          if (!("spec" in item) && options.hints?.routes && typeof page.$$eval === "function") {
            try {
              const liveHrefs: string[] = await page.$$eval("a[href]", (els: any[]) =>
                els.map((el) => {
                  const href = el.getAttribute("href");
                  if (!href) return null;
                  try {
                    const u = new URL(href, location.origin);
                    if (u.origin === location.origin) return u.pathname;
                  } catch {}
                  return href.startsWith("/") ? href : null;
                }).filter(Boolean)
              );
              let foundNewLinks = false;
              for (const h of liveHrefs) {
                if (!liveHarvestedLinks.has(h)) {
                  liveHarvestedLinks.add(h);
                  foundNewLinks = true;
                }
              }
              if (foundNewLinks) {
                const { screenRoutes: newScreenRoutes } = resolveParameterizedRoutes(
                  options.hints.routes,
                  liveHarvestedLinks,
                  prefix,
                  options.hints.i18n
                );
                for (const [screen, path] of newScreenRoutes.entries()) {
                  const targetRoute = options.hints.routes.find((r) => extractPrimaryScreen(r) === screen);
                  if (targetRoute?.access === "private" && !isAuthenticatedSession(currentProntoToken) && !hasStorageSession) {
                    continue;
                  }
                  if (!coveredScreens.has(screen) && !visitedPaths.has(path)) {
                    coveredScreens.add(screen);
                    queue.push({ screen, path });
                  }
                }
              }
            } catch {
              // Ignore detached evaluation
            }
          }

          await trap.waitForPendingAssets(options.screenTimeoutMs ?? 45000);
          trap.assertNoErrors();
        } catch (err) {
          let message = err instanceof Error ? err.message : String(err);
          const hasAnySession = isAuthenticatedSession(currentProntoToken) || hasStorageSession;
          if (message.includes("__SHELL_LOGIN_GUEST__")) {
            message = options.hints?.auth?.guests === false
              ? "Login gate rendered .login-guest when guests are disabled"
              : `Blocked by login gate (.shell-login): ${hasAnySession ? "session cookie/token was rejected or expired" : "pass --storage-state (or --session) or supply a custom tests/verify.ts journey"}`;
          } else if (message.includes("__SHELL_LOGIN__")) {
            message = `Blocked by login gate (.shell-login): ${hasAnySession ? "session cookie/token was rejected or expired" : "pass --storage-state (or --session) or supply a custom tests/verify.ts journey"}`;
          }
          errors.push(
            `Screen '${screenName}'${routePath ? ` (${routePath})` : ""} failed: ${message}`
          );
        } finally {
          trap.detach();
          await page.close();
        }
      }

      for (const u of unresolved) {
        const match = /Screen '([^']+)'/.exec(u);
        if (match && (coveredScreens.has(match[1]) || customScreens.has(match[1]))) continue;
        errors.push(u);
      }
    } finally {
      if (context) await context.close();
    }
  } finally {
    if (ownsBrowser && browser) {
      await browser.close();
    }
  }

  return {
    passed: errors.length === 0,
    screensChecked: screensChecked.size,
    journeysRun,
    errors,
  };
}
