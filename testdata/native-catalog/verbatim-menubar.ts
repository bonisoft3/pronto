import assert from "node:assert/strict";
import metadata from "npm:basecoat-css@1.4.5/package.json" with {
	type: "json",
};
import type { Browser, Page } from "npm:@playwright/test@1.61.1";

assert.equal(metadata.version, "1.4.5");
export const upstream = await Deno.readTextFile(
	new URL(import.meta.resolve("npm:basecoat-css@1.4.5/menubar")),
);
const start = 'root.addEventListener("keydown", ';
const end = ", { signal });";
const parts = upstream.split(start);
assert.equal(parts.length, 2, "expected one menubar keydown listener");
const stop = parts[1].indexOf(end);
assert.ok(stop > 0);
const listener = parts[1].slice(0, stop);

export const markup = '<div id="verbatim" class="menubar" role="menubar">' +
	["one", "two", "three"].map((id) =>
		`<div><button role="menuitem" id="v-${id}" aria-controls="vp-${id}">${id}</button><div data-popover role="menu" id="vp-${id}"><button role="menuitem">Entry</button></div></div>`
	).join("") + "</div>";

// Basecoat closes over the menu model. The terminal has already normalized the trigger
// and filtered the ordered handles before invoking a closed-menu arrows callback.
export const policy = `(key, rtl, current, items) => {
  const panels = new Map();
  let selected = null;
  let consumed = false;
  let target;
  for (const handle of items) {
    const item = {focus(options) {
      if (!consumed || selected !== null || options.preventScroll !== true) throw Error("unexpected focus request");
      selected = handle;
    }};
    panels.set(item, null);
    if (handle === current) target = item;
  }
  const root = {};
  const openTrigger = null;
  const triggerFor = value => value === target ? value : null;
  const available = item => panels.has(item);
  const getComputedStyle = element => {
    if (element !== root) throw Error("unknown style target");
    return {direction: rtl ? "rtl" : "ltr"};
  };
  const unsupported = () => { throw Error("outside the closed-menu focus probe"); };
  const ownsMenuKey = unsupported, close = unsupported, show = unsupported;
  const keydown = ${listener};
  keydown({key, target, defaultPrevented: false, preventDefault() { consumed = true; }});
  if (!consumed || selected === null) throw Error("expected one consumed focus request");
  return selected;
}`;

async function trace(page: Page) {
	const root = page.locator("#verbatim");
	await root.evaluate((node) => {
		node.addEventListener("focusin", () => {
			node.setAttribute(
				"data-count",
				String(Number(node.getAttribute("data-count")) + 1),
			);
		});
		node.addEventListener(
			"keydown",
			(event) =>
				node.setAttribute("data-consumed", String(event.defaultPrevented)),
		);
	});
	const results = [];
	for (const dir of ["ltr", "rtl"]) {
		for (const disabled of [false, true]) {
			await root.evaluate((node, config) => {
				node.setAttribute("dir", config.dir);
				node.querySelector<HTMLButtonElement>("#v-two")!.disabled =
					config.disabled;
			}, { dir, disabled });
			for (
				const from of disabled ? ["one", "three"] : ["one", "two", "three"]
			) {
				for (const key of ["ArrowLeft", "ArrowRight"]) {
					await page.locator("#v-" + from).focus();
					await root.evaluate((node) => node.setAttribute("data-count", "0"));
					await page.keyboard.press(key);
					const observed = await root.evaluate((node) => ({
						focused: node.ownerDocument.activeElement!.id,
						count: node.getAttribute("data-count"),
						consumed: node.getAttribute("data-consumed"),
					}));
					assert.equal(observed.count, "1");
					assert.equal(observed.consumed, "true");
					results.push({ dir, disabled, from, key, ...observed });
				}
			}
		}
	}
	return results;
}

export async function compareUpstream(browser: Browser, packaged: Page) {
	const reference = await browser.newPage();
	try {
		await reference.setContent(markup);
		await reference.addScriptTag({
			content:
				'window.basecoat = {register(name, profile) { profile.init(document.querySelector("#verbatim")); }};\n' +
				upstream,
		});
		assert.deepEqual(await trace(packaged), await trace(reference));
	} finally {
		await reference.close();
	}
}
