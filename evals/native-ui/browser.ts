import { chromium, expect } from "npm:@playwright/test@1.61.1";

interface Invoice {
	id: string;
	due: string;
	status: string;
}
declare global {
	interface Window {
		__prontoStore: {
			answer(table: string): Invoice[];
			tabSnapshot(): Promise<unknown>;
			patch(
				table: string,
				edits: { key: string; changes: Partial<Invoice> }[],
			): void;
		};
		pilotEvents: { sends: number; commits: number };
	}
}
type Cropper = HTMLElement & { crop?: { rotation: number } };
const [file, task, actions = "[]"] = Deno.args;
const html = await Deno.readTextFile(file);
const svg =
	'<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160"><rect width="240" height="160" fill="navy"/></svg>';
const server = Deno.serve(
	{ hostname: "127.0.0.1", port: 0, onListen() {} },
	(req) =>
		new URL(req.url).pathname.endsWith("/cover.svg")
			? new Response(svg, { headers: { "content-type": "image/svg+xml" } })
			: new Response(html, { headers: { "content-type": "text/html" } }),
);
const browser = await chromium.launch();
const page = await browser.newPage();
await page.route(
	/^https?:/,
	(route) =>
		new URL(route.request().url()).origin ===
				"http://127.0.0.1:" + server.addr.port
			? route.continue()
			: route.abort(),
);
const errors: string[] = [];
const checks: Record<string, boolean> = {};
const report: Record<string, unknown> = { checks, errors };
page.on("pageerror", (e) => errors.push(e.message));
page.setDefaultTimeout(1800);
try {
	await page.goto("http://127.0.0.1:" + server.addr.port);
	await page.waitForFunction(() =>
		window.__prontoStore?.answer("invoice")?.length
	);
	const view = page.locator("section.screen[data-screen=discover]");
	const state = () =>
		page.evaluate(() => window.__prontoStore.answer("invoice")[0]);
	const snapshot = () =>
		page.evaluate(async () =>
			JSON.stringify(await window.__prontoStore.tabSnapshot())
		);
	const initial = await state(), before = await snapshot();
	await page.evaluate(() => {
		window.pilotEvents = { sends: 0, commits: 0 };
		document.addEventListener(
			"command-archive",
			() => window.pilotEvents.sends++,
			true,
		);
		document.addEventListener("change", (e) => {
			if (
				e.target instanceof Element && e.target.id.startsWith("interaction-") &&
				e.target.id.endsWith("-commit")
			) window.pilotEvents.commits++;
		}, true);
	});
	const restore = () =>
		page.evaluate(
			(saved) =>
				window.__prontoStore.patch("invoice", [{
					key: "current",
					changes: { status: saved.status, due: saved.due },
				}]),
			initial,
		);
	const trip = async () => {
		await page.getByText("Leave screen", { exact: true }).click();
		await page.getByText("Return to invoice", { exact: true }).click();
		await expect(view).toBeVisible({ timeout: 4000 });
	};
	if (task === "preview") {
		for (const action of JSON.parse(actions)) {
			const i = action.indexOf(":"),
				op = action.slice(0, i),
				arg = action.slice(i + 1);
			if (op === "press") await page.keyboard.press(arg);
			else if (op === "focus") await page.locator(arg).first().focus();
			else if (op === "click") await page.locator(arg).first().click();
			else if (op === "wait-visible") {
				await page.locator(arg).first().waitFor({ state: "visible" });
			} else if (op === "wait-hidden") {
				await page.locator(arg).first().waitFor({ state: "hidden" });
			} else if (op === "fill") {
				const split = arg.lastIndexOf("=");
				await page.locator(arg.slice(0, split)).first().fill(
					arg.slice(split + 1),
				);
			} else throw Error("Unknown browser action " + op);
		}
	} else if (task === "accordion") {
		const shipping = view.getByText("Ships on Tuesdays", { exact: false })
				.last(),
			returns = view.getByText("Return within 14 days", { exact: false })
				.last();
		checks.initial = await shipping.isVisible() && !(await returns.isVisible());
		await view.locator("summary,button,[role=button],ui-accordion-trigger")
			.filter({ hasText: /returns/i }).last().press("Enter");
		await expect(returns).toBeVisible({ timeout: 2000 });
		checks.keyboard = true;
		checks.transient = before === await snapshot();
	} else if (task === "command") {
		const open = view.locator("button,summary").filter({ visible: true })
			.first();
		await open.press("Enter");
		const item = view.getByText("Archive draft", { exact: true }).first();
		await expect(item).toBeVisible({ timeout: 1700 });
		await page.keyboard.press("Escape");
		await expect(item).toBeHidden({ timeout: 2000 });
		checks.dismiss = (await state()).status === "draft" &&
			(await page.evaluate(() => window.pilotEvents.sends)) === 0;
		await open.press("Enter");
		await page.keyboard.press("ArrowDown");
		await page.keyboard.press("Enter");
		await expect.poll(async () => (await state()).status, { timeout: 1700 })
			.toBe("archived");
		checks.oneSend = await page.evaluate(() => window.pilotEvents.sends === 1);
		await restore();
		await expect.poll(async () => (await state()).status).toBe("draft");
		checks.restore = await page.evaluate(() => window.pilotEvents.sends === 1);
	} else if (task === "toast") {
		const open = view.getByRole("button", { name: "Show notice", exact: true });
		const notice = view.getByText("Draft copied", { exact: true });
		await open.press("Enter");
		await expect(notice).toBeVisible({ timeout: 1700 });
		checks.show = true;
		const dismiss = view.getByRole("button", { name: /dismiss|close/i })
			.first();
		await dismiss.press("Enter");
		await expect(notice).toBeHidden({ timeout: 2000 });
		checks.dismiss = true;
		await open.press("Enter");
		await expect(notice).toBeVisible();
		await trip();
		checks.disposed = !(await notice.isVisible());
		checks.transient = before === await snapshot();
	} else if (task === "date") {
		const input = view.locator("input:not([type=hidden]):visible").first();
		const read = () => input.inputValue();
		const original = await read();
		checks.initial = !!original;
		const trigger = view.locator(
			".date-picker button:visible, ui-date-picker-trigger button:visible",
		).first();
		if (await trigger.count()) await trigger.press("Enter");
		else if (await input.getAttribute("type") === "date") {
			await input.fill("2030-04-19");
			await input.press("Tab");
		} else await input.press("Enter");
		const day = view.locator(
			'.flatpickr-day[aria-label="April 19, 2030"], [data-date="2030-04-19"], [aria-label*="April 19"][aria-label*="2030"]',
		).filter({ visible: true }).first();
		if (await day.count()) await day.click();
		else if ((await state()).due === initial.due) {
			await view.getByText("19", { exact: true }).filter({ visible: true })
				.first().click();
		}
		await expect.poll(
			async () => String((await state()).due).replaceAll('"', ""),
			{ timeout: 2000 },
		).toBe("2030-04-19");
		checks.edit = true;
		const writes = await page.evaluate(() => window.pilotEvents.commits);
		await restore();
		await expect.poll(read, { timeout: 2000 }).toBe(original);
		checks.restore = (await state()).due === initial.due &&
			await page.evaluate(() => window.pilotEvents.commits) === writes;
	} else if (task === "crop") {
		const root = view.locator("ui-image-cropper");
		await expect.poll(
			() => root.evaluate((el) => (el as Cropper).crop?.rotation),
			{ timeout: 2200 },
		).toBe(0);
		await view.getByRole("button", { name: /rotate/i }).first().press("Enter");
		await expect.poll(
			() => root.evaluate((el) => (el as Cropper).crop?.rotation),
			{ timeout: 1700 },
		).not.toBe(0);
		checks.rotate = true;
	} else throw Error("Unknown task");
} catch (e) {
	report.error = String(e).split("\n").slice(0, 9).join("\n");
} finally {
	report.tree = (await page.locator("body").ariaSnapshot()).slice(0, 6000);
	report.row = await page.evaluate(() =>
		window.__prontoStore?.answer("invoice")?.[0]
	);
	report.events = await page.evaluate(() => window.pilotEvents);
	console.log(JSON.stringify(report));
	await browser.close();
	await server.shutdown();
}
