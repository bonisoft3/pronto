import { chromium } from "npm:@playwright/test@1.61.1";
import assert from "node:assert/strict";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildNative } from "./build-native.ts";
import { readInteractions } from "./interaction-components.ts";
import { prepareCatalogFixture } from "./testdata/native-catalog/prepare.ts";

Deno.test("native build joins authored and anonymous controls without touching the app or minting ids", async () => {
	const root = fileURLToPath(new URL("../../", import.meta.url));
	const app = await Deno.makeTempDir({ dir: root, prefix: "native-build-test-" });
	try {
		await prepareCatalogFixture(app);
		await Deno.writeTextFile(
			join(app, "mise.local.toml"),
			'[tools]\n"github:bonisoft3/omnishell" = "path:' + join(root, "plugins/omnishell") + '"\n',
		);
		const trust = await new Deno.Command("mise", { args: ["trust", "-q", app] }).output();
		assert.ok(trust.success, new TextDecoder().decode(trust.stderr));
		const cue = await Deno.readTextFile(new URL("./testdata/native-catalog/program.cue", import.meta.url));
		await Deno.writeTextFile(
			join(app, "program.cue"),
			cue + `
code: capabilities: hatches: native_components: {kind: "host-dom", note: "Compiled screen controls", src: "shell/hatches/native/components.js", files: ["shell/hatches/native/components.js", "shell/hatches/native/ownership.json", "shell/hatches/native/discover.html"]}
code: surface: interactions: save: {kind: "sdk-control", control: "button", element: "save", screen: "discover"}
`,
		);
		const html =
			'<section class="screen" data-screen="discover"><ui-button id="save"><button>Save</button></ui-button><ui-input><input aria-label="Name"></ui-input></section>';
		const source = join(app, "shell/screens/discover.html");
		await Deno.writeTextFile(source, html);
		const input = await readInteractions(app, ["."]);
		const hatches = await new Deno.Command("cue", {
			args: ["export", ".", "-e", "{hatches: code.capabilities.hatches, routes: out.routes}"],
			cwd: app,
		}).output();
		assert.ok(hatches.success, new TextDecoder().decode(hatches.stderr));
		const config = JSON.parse(new TextDecoder().decode(hatches.stdout));
		assert.deepEqual(Object.keys(config.hatches), ["native_components"]);
		const discover = config.routes.find((r: {screen: string}) => r.screen === "discover");
		assert.deepEqual(discover.hatches, ["native_components"]);
		assert.equal(discover.files.html, "shell/hatches/native/discover.html");
		assert.equal(config.routes.find((r: {screen: string}) => r.screen === "away").hatches, undefined);
		await buildNative(app, input);
		const output = join(app, "shell/hatches/native");
		const built = await Deno.readTextFile(join(output, "discover.html"));
		assert.match(built, /id="save"/);
		assert.match(built, /id="pronto-input-1"/);
		const bundle = await Deno.readTextFile(join(output, "components.js"));
		assert.match(bundle, /interaction_save/);
		assert.match(bundle, /nativeScreens/);
		const browser = await chromium.launch();
		try {
			const page = await browser.newPage();
			await page.route("http://controls.test/**", async (route) => {
				const path = new URL(route.request().url()).pathname;
				if (path === "/") return route.fulfill({ contentType: "text/html", body: built });
				if (path === "/shell/hatches/native/ownership.json") {
					return route.fulfill({ path: join(output, "ownership.json") });
				}
				const body = path === "/shell/hatches/native/_immutable-abc-components.js"
					? bundle
					: await Deno.readTextFile(join(root, "plugins/omnishell/interpreter", path));
				return route.fulfill({ contentType: "application/javascript", body });
			});
			await page.goto("http://controls.test/");
			await page.evaluate(async () => {
				const path = "/host-dom.js";
				const { hostDomScreen } = await import(path);
				const route = { screen: "discover", hatches: ["native_components"] };
				const native_components = { src: "shell/hatches/native/_immutable-abc-components.js", note: "controls" };
				const fixture = await hostDomScreen(route, location.href, { native_components }, {
					fixtures: true, readAsset: (url: URL) => fetch(url).then(r => r.text()),
				});
				const empty = document.createElement("section");
				let failure;
				try { fixture.prepare(empty); } catch (error) { failure = String(error); }
				if (!failure?.includes("interaction_save")) throw Error("Expected missing owner, got " + failure);
				fixture.start(document.querySelector("section"), {});
				if (document.querySelector("#save")!.hasAttribute("data-package-ready")) throw Error("Mounted in fixture");
				const controller = await hostDomScreen(route, location.href, { native_components });
				const section = document.querySelector("section")!;
				controller.prepare(section);
				controller.start(section, {});
				if (!section.querySelector("#save")!.hasAttribute("data-package-ready")) throw Error("Button did not mount");
				controller.stop();
			});
		} finally {
			await browser.close();
		}
		assert.equal(await Deno.readTextFile(source), html);
		for (const file of ["identity.json", "program_native_components.cue"]) {
			await assert.rejects(Deno.stat(join(app, file)), Deno.errors.NotFound);
		}
		const invalid = structuredClone(input);
		invalid.interactions.save.element = "pronto-button-1";
		await Deno.writeTextFile(source, html.replace(' id="save"', ""));
		await assert.rejects(buildNative(app, invalid), /expected one authored element with id=pronto-button-1/);
		await Deno.writeTextFile(
			source,
			html.replace("<ui-input>", '<label for="pronto-input-1">Invalid</label><ui-input>'),
		);
		await assert.rejects(buildNative(app, input), /expected one authored element with id=pronto-input-1/);
		assert.equal(await Deno.readTextFile(join(output, "components.js")), bundle);
		assert.equal(await Deno.readTextFile(join(output, "discover.html")), built);
		await Deno.writeTextFile(source, html.replace(/<ui-input>.*<\/ui-input>/, ""));
		await buildNative(app, input);
		assert.doesNotMatch(await Deno.readTextFile(join(output, "discover.html")), /pronto-input-1/);
		assert.doesNotMatch(await Deno.readTextFile(join(output, "components.js")), /pronto-input-1/);
	} finally {
		await Deno.remove(app, { recursive: true });
	}
});
