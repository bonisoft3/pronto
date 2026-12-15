import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium } from "npm:@playwright/test@1.61.1";
import { materializeCatalogStyles } from "./catalog-styles.ts";

// One observable declaration per upstream component sheet, including state-dependent selectors.
const samples = {
	alert:"border-style", aura:"--aura-padding", avatar:"display", badge:"display", breadcrumbs:"padding-block-start",
	btn:"--btn-p", cally:"font-size", card:"display", carousel:"scroll-snap-type", chat:"--mask-chat",
	checkbox:"cursor", collapse:"display", countdown:"display", diff:"user-select", divider:"display",
	dock:"position", drawer:"display", dropdown:"position", fab:"position", fieldset:"display",
	"file-input":"cursor", filter:"display", footer:"display", hero:"display", "hover-3d":"perspective",
	"hover-gallery":"--items", indicator:"display", input:"background-color", kbd:"border-radius", label:"white-space",
	link:"cursor", list:"display", loading:"mask-image", mask:"mask-size", megamenu:"--mm-anchor",
	menu:"--menu-active-bg", "mockup-code":"background-color", modal:"position", navbar:"display", otp:"cursor",
	progress:"height", "radial-progress":"--thickness", radio:"cursor", range:"--range-thumb", rating:"display",
	select:"appearance", skeleton:"animation-name", stack:"display", stats:"display", status:"aspect-ratio",
	steps:"display", swap:"display", tabs:"display", table:"--tw-border-spacing-x", textarea:"background-color",
	"text-rotate":"white-space", timeline:"display", toast:"position", toggle:"cursor", tooltip:"--tt-off", validator:"--input-color",
};

Deno.test("all pinned daisyUI component families apply styles only to opted-in screens", async () => {
	assert.equal(Object.keys(samples).length, 61);
	const app = await Deno.makeTempDir();
	const browser = await chromium.launch();
	try {
		const screens = join(app, "shell/screens");
		await Deno.mkdir(screens, {recursive:true});
		await Deno.writeTextFile(join(screens, "on.css"), "");
		await materializeCatalogStyles(app, ["on"], "daisyui", () =>
			Deno.readTextFile(new URL("../omnishell/components/daisyui/screen.css", import.meta.url)));
		const page = await browser.newPage();
		await page.setContent('<section class="screen" data-screen="on"></section><section class="screen" data-screen="off"></section>');
		await page.addStyleTag({content: await Deno.readTextFile(join(app, "shell/shared/daisyui-native.css"))});
		const failures = await page.evaluate(samples => {
			const failures = [];
			for (const screen of document.querySelectorAll(".screen")) {
				for (const [name, prop] of Object.entries(samples)) {
					const element = document.createElement(name === "select" ? "select" : "div");
					screen.append(element);
					if (name === "validator") element.setAttribute("aria-invalid", "true");
					const before = getComputedStyle(element).getPropertyValue(prop);
					element.className = name;
					const styled = getComputedStyle(element).getPropertyValue(prop);
					if ((styled !== before) !== (screen.getAttribute("data-screen") === "on")) failures.push({name, prop, before, styled});
					element.remove();
				}
			}
			return failures;
		}, samples);
		assert.deepEqual(failures, []);
	} finally {
		await browser.close();
		await Deno.remove(app, {recursive:true});
	}
});
