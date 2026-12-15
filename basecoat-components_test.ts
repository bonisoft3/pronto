import {Buffer} from "node:buffer";
import {
	addUpstreamSnippets,
	checkUpstreamSnippets,
} from "./testdata/native-catalog/upstream-snippets.ts";
import {
	checkCommandRoster,
	commandRosterCue,
	commandRosterMarkup,
} from "./testdata/native-catalog/command-roster.ts";
import {
	compareUpstream,
	markup as verbatimMarkup,
	policy as verbatimPolicy,
} from "./testdata/native-catalog/verbatim-menubar.ts";
import {
	checkChoices,
	checkDialogs,
	checkLayout,
	checkMenus,
	choicesMarkup,
	dialogsMarkup,
	layoutMarkup,
	menusMarkup,
} from "./native-roster-fixtures.ts";
import { materializeInteractions } from "./interaction-components.ts";
import { prepareCatalogFixture } from "./testdata/native-catalog/prepare.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium, expect } from "npm:@playwright/test@1.61.1";
import { materializeBasecoat } from "./basecoat-components.ts";

type BookingValues = Record<
	| "date"
	| "price"
	| "room"
	| "code"
	| "tab"
	| "layout"
	| "city"
	| "faq"
	| "teams"
	| "trace"
	| "archive_phase"
	| "travel_dates"
	| "deployment"
	| "alert_opened"
	| "open_panels"
	| "node"
	| "color"
	| "pin",
	string
>;

interface BookingPage extends Window {
	__prontoStore: {
		tabSnapshot(): Promise<unknown>;
		pose(table: string, row: Record<string,string>): Promise<unknown>;
		answer(
			table: "booking",
		): BookingValues[];
		patch(
			table: "booking",
			changes: {
				key: string;
				changes: Partial<
					BookingValues
				>;
			}[],
		): void;
	};
}

Deno.test("Basecoat native markup is styled on declared screens and generation is reversible", async () => {
	const app = await Deno.makeTempDir();
	const browser = await chromium.launch();
	try {
		const screens = join(app, "shell/screens");
		await Deno.mkdir(screens, { recursive: true });
		const css = '@charset "UTF-8";\n.screen { color: inherit; }\n';
		const template = '<template data-name="details"><template><div class="grid gap-4 md:grid-cols-2 max-w-[38rem] animate-spin"></div></template></template>';
		for (const name of ["home", "away"]) {
			await Deno.writeTextFile(join(screens, name + ".css"), css);
			await Deno.writeTextFile(join(screens, name + ".html"), template);
		}
		const styles = () =>
			Deno.readTextFile(
				new URL("../omnishell/components/basecoat/tailwind.css", import.meta.url),
			);
		const build = (names: string[]) => materializeBasecoat(app, names, styles);
		await build(["home"]);
		const active = await Deno.readTextFile(join(screens, "home.css"));
		assert.match(active, /^@charset "UTF-8";\n\/\* pronto:basecoat/);
		await build(["home"]);
		assert.equal(await Deno.readTextFile(join(screens, "home.css")), active);
		const page = await browser.newPage();
		const button =
			'<ui-checkbox default-checked aria-label="Breakfast"><ui-checkbox-indicator>✓</ui-checkbox-indicator></ui-checkbox><ui-switch aria-label="Lights"><ui-switch-thumb></ui-switch-thumb></ui-switch><ui-toggle><button>Star</button></ui-toggle><ui-input><input aria-label="Guest"></ui-input><ui-textarea><textarea aria-label="Notes"></textarea></ui-textarea><ui-separator orientation="vertical"></ui-separator><button class="btn">Apply</button>';
		await page.setContent(
			["home", "away"].map((name) =>
				'<section class="screen" data-screen="' + name + '">' + button + template +
				"</section>"
			).join(""),
		);
		await page.addStyleTag({
			content: await Deno.readTextFile(
				join(app, "shell/shared/basecoat-native.css"),
			),
		});
		const values = await page.locator(".btn").evaluateAll((buttons) =>
			buttons.map((button) => ({
				display: getComputedStyle(button).display,
				primary: getComputedStyle(button).getPropertyValue("--primary").trim(),
			}))
		);
		assert.equal(values[0].display, "inline-flex");
		assert.ok(values[0].primary);
		assert.notEqual(values[1].display, "inline-flex");
		assert.equal(values[1].primary, "");
		await page.evaluate(() => {
			for (const section of document.querySelectorAll("section")) {
				const details = section.querySelector<HTMLTemplateElement>('template[data-name="details"]')!;
				section.append(details.content.querySelector("template")!.content.cloneNode(true));
			}
		});
		const layout = page.locator(".screen > .grid");
		for (const [width, columns] of [[480, 1], [1000, 2]]) {
			await page.setViewportSize({width, height: 800});
			const styles = await layout.evaluateAll(nodes => nodes.map(el => {
				const css = getComputedStyle(el);
				return [css.display, css.gap, css.maxWidth, css.gridTemplateColumns.split(" ").length];
			}));
			assert.deepEqual(styles[0], ["grid", "16px", "608px", columns]);
			assert.equal(styles[1][0], "block");
			assert.equal(styles[1][1], "normal");
		}
		const outside = layout.last();
		await outside.evaluate(el => { (el as HTMLElement).style.animation = "spin 5s infinite"; });
		assert.equal(await outside.evaluate(el => el.getAnimations().length), 0);
		assert.equal(await outside.evaluate(el => getComputedStyle(el).getPropertyValue("--resizable-size")), "");
		assert.equal(await layout.first().evaluate(el => el.getAnimations().length), 1);
		await Deno.writeTextFile(join(screens,"home.html"), '<div class="gap-{size}"></div>');
		await assert.rejects(() => build(["home"]), /Tailwind cannot compile the partial class "gap-\{size\}"/);
		await build(["away"]);
		assert.equal(await Deno.readTextFile(join(screens, "home.css")), css);
		await build([]);
		assert.equal(await Deno.readTextFile(join(screens, "away.css")), css);
		await assert.rejects(
			() => Deno.stat(join(app, "shell/shared/basecoat-native.css")),
			Deno.errors.NotFound,
		);
	} finally {
		await browser.close();
		await Deno.remove(app, { recursive: true });
	}
});

Deno.test("native controllers run on a packaged route and release the old screen", async () => {
	const repo = new URL("../../", import.meta.url).pathname;
	const app = await Deno.makeTempDir({
		dir: repo,
		prefix: "native-catalog-test-",
	});
	const shell = join(app, "shell");
	const browser = await chromium.launch();
	try {
		async function run(bin: string, args: string[], cwd: string) {
			const result = await new Deno.Command(bin, {
				args,
				cwd,
				stderr: "piped",
				stdout: "piped",
			}).output();
			assert.equal(
				result.success,
				true,
				new TextDecoder().decode(result.stderr),
			);
			return new TextDecoder().decode(result.stdout);
		}
		await prepareCatalogFixture(app);
		await Deno.writeTextFile(
			join(app, "mise.local.toml"),
			'[tools]\n"github:bonisoft3/omnishell" = "path:' +
				join(repo, "plugins/omnishell") + '"\n',
		);
		await run("mise", ["trust", "-q", app], app);
		await Deno.copyFile(
			join(repo, "plugins/pronto/testdata/native-catalog/program.cue"),
			join(app, "program.cue"),
		);
		const tabs =
			'<div class="tabs" id="page-tabs"><div role="tablist"><button role="tab" aria-controls="one">One</button><button role="tab" aria-controls="two">Two</button></div><div role="tabpanel" id="one">One panel</div><div role="tabpanel" id="two">Two panel<button type="button" id="from-tab">Pin from tab</button></div></div>';
		const otp =
			'<div class="input-otp" id="passcode"><input aria-label="Code" type="text" maxlength="2"><div><div><span></span><span></span></div></div></div>';
		const menu =
			'<div id="options" class="dropdown-menu"><button>Options</button><div data-popover><div role="menu"><button role="menuitem" id="pin-item"><span>Pin from menu</span></button><button role="menuitemcheckbox" aria-checked="false">Favorite</button></div></div></div>';
		const machine = {
			field: "pin",
			initial: "off",
			states: {
				off: { on: { "command-pin": "on" } },
				on: { on: { "command-pin": "off", "command-unpin": "off" } },
			},
		};
		const menuMarkup =
			'<ui-menu id="tools"><ui-menu-trigger><button type="button">Tools</button></ui-menu-trigger><ui-menu-content hidden side="right" align="start" side-offset="8" align-offset="-4" collision-padding="24"><ui-menu-item value="pin" id="tool-pin"><ui-menu-item-icon mirror><svg aria-hidden="true" viewBox="0 0 24 24"><path d="m3 12 9-9"/></svg></ui-menu-item-icon>Pin tool</ui-menu-item><ui-menu-item value="unused" close-on-select="true">Unused tool</ui-menu-item></ui-menu-content></ui-menu>';
		const contextMarkup =
			'<div class="context-menu" id="context"><div id="context-target" tabindex="0" aria-controls="context-panel">Context actions</div><div id="context-panel" aria-labelledby="context-target" role="menu" popover="manual" hidden><div role="menuitem" id="context-pin">Pin here</div></div></div>';
		const deployment = {
			field: "deployment",
			initial: "idle",
			states: {
				idle: { on: { "command-deploy": "sending" } },
				sending: { after: { "350": "error" } },
				error: { on: { "command-deploy": "retrying" } },
				retrying: { after: { "350": "done" } },
				done: { on: { "command-deploy": "retrying" } },
			},
		};
		const commandMarkup = menuMarkup + contextMarkup +
			`<button type="button" class="btn" id="deploy-again">Deploy again</button><button type="button" commandfor="deploy-dialog" command="show-modal">Deployment commands</button><dialog id="deploy-dialog"><ui-command id="deploy-palette" filter="startsWith"><ui-command-input><input aria-label="Deployment actions"></ui-command-input><ui-command-list><ui-command-group><ui-command-item value="deploy" shortcut="mod+d">Deploy<ui-command-shortcut></ui-command-shortcut></ui-command-item></ui-command-group><ui-command-item value="billing" disabled>Billing</ui-command-item></ui-command-list></ui-command></dialog><div id="deploy-machine" data-live="booking" data-filter="id=eq.main" data-machine='${
				JSON.stringify(deployment)
			}'></div>` +
			`<ui-button id="pin-button"><button type="button">Pin from button</button></ui-button><div id="pin-machine" data-live="booking" data-filter="id=eq.main" data-machine='${
				JSON.stringify(machine)
			}'></div>`;
		const popover =
			'<div class="popover"><button aria-expanded="false">Details</button><div data-popover aria-hidden="true">Room details</div></div>';
		const combo =
			'<div class="combobox" id="city-choice"><input aria-label="City" role="combobox" aria-controls="cities"><div data-popover><div role="listbox" id="cities"><div role="option" data-value="crete">Crete</div></div></div><input type="hidden"></div>';
		const clearable =
			'<div class="combobox" id="airports"><div class="input-group"><input role="combobox" aria-label="Airport" aria-controls="airport-list"><span role="group"><button type="button" data-clear aria-label="Clear airport">Clear</button><button type="button" aria-haspopup="listbox" aria-expanded="false" aria-label="Show airports">Open</button></span></div><div data-popover><div role="listbox" id="airport-list"><div role="option" data-value="opo">Porto</div></div></div><input type="hidden"></div>';
		const picker =
			'<div id="followup" class="date-picker"><input type="date" hidden><input aria-label="Follow-up date" data-date-format="Y-m-d"><div class="popover"><button type="button" aria-expanded="false">Choose date</button><div data-popover aria-hidden="true"><div class="calendar"></div></div></div></div>';
		await Deno.writeTextFile(
			join(app, "booking.cue"),
			`package test
code: {
 state: entities: Booking: {id:"0x9234567890abcdef", table:"booking", durability:"tab", fields:[{ordinal:1,name:"id",type:"string",pk:true},{ordinal:2,name:"date",type:"string"},{ordinal:3,name:"room",type:"string"},{ordinal:4,name:"price",type:"string"},{ordinal:5,name:"code",type:"string"},{ordinal:6,name:"tab",type:"string"},{ordinal:7,name:"layout",type:"string"},{ordinal:8,name:"city",type:"string"},{ordinal:9,name:"faq",type:"string"},{ordinal:10,name:"pin",type:"string"},{ordinal:11,name:"opened",type:"string"},{ordinal:12,name:"alert_opened",type:"string"},{ordinal:13,name:"drawer_opened",type:"string"},{ordinal:14,name:"deployment",type:"string"},{ordinal:15,name:"teams",type:"string"},{ordinal:16,name:"open_panels",type:"string"},{ordinal:17,name:"node",type:"string"},{ordinal:18,name:"color",type:"string"},{ordinal:19,name:"travel_dates",type:"string"},{ordinal:20,name:"trace",type:"string"},{ordinal:21,name:"archive_phase",type:"string"}], seed:[{id:"main",archive_phase:"draft",trace:"[]",travel_dates:"[]",node:"null",color:${
				JSON.stringify(JSON.stringify("#ff0000"))
			},teams:"[]",open_panels:"[]",date:"",room:"",price:"50",code:"",tab:"one",layout:"50",city:"",faq:"first-detail",pin:"off",opened:"false",alert_opened:"false",drawer_opened:"false",deployment:"idle"}]}
 surface: screens: away: {daisyui:true,commands:archive:{source:"archive-confirm",target:"archive-machine"}}
 surface: preferences: "data-pref-pin": {table:"booking",id:"main",field:"pin",values:["on","off"]}
 surface: interactions: trace: {kind:"sdk-control", control:"waterfall", screen:"discover",element:"trace",input:{table:"booking",id:"main",field:"trace"}}
 surface: interactions: options: {kind:"basecoat-control",control:"dropdown-menu",screen:"discover",element:"options",commands:{pin:{source:"pin-item",target:"pin-machine"}}}
 surface: interactions: tools: {kind:"sdk-control",control:"menu",screen:"discover",element:"tools",commands:{pin:{source:"tool-pin",target:"pin-machine"}}}
 surface: interactions: context: {kind:"basecoat-control",control:"context-menu",screen:"discover",element:"context",commands:{pin:{source:"context-pin",target:"pin-machine"}}}
 ${commandRosterCue}
 surface: interactions: redeploy: {kind:"basecoat-control",control:"button",screen:"discover",element:"deploy-again",commands:{deploy:{source:"deploy-again",target:"deploy-machine",completion:{success:"done",failure:"error"}}}}
 surface: interactions: deploy: {kind:"sdk-control",control:"command",screen:"discover",element:"deploy-palette",commands:{deploy:{value:"deploy",target:"deploy-machine",completion:{success:"done",failure:"error"}}}}
 surface: interactions: pinbutton: {kind:"sdk-control",control:"button",screen:"discover",element:"pin-button",commands:{pin:{source:"pin-button",target:"pin-machine"}}}
 surface: interactions: verbatim: {kind:"basecoat-control",control:"menubar",screen:"discover",element:"verbatim",arrows:{src:"shell/callbacks/verbatim.js"}}
 surface: interactions: tree_choice: {kind:"sdk-control",control:"tree",screen:"discover",element:"tree-choice",output:{table:"booking",id:"main",field:"node"}}
 surface: interactions: brand: {kind:"sdk-control",control:"color-picker",screen:"discover",element:"brand",output:{table:"booking",id:"main",field:"color"}}
 surface: interactions: stay_dates: {kind:"basecoat-control",control:"date-picker",screen:"discover",element:"stay-dates",output:{table:"booking",id:"main",field:"travel_dates"}}
 surface: interactions: teams: {kind:"basecoat-control",control:"select",screen:"discover",element:"teams",output:{table:"booking",id:"main",field:"teams"}}
 surface: interactions: panels: {kind:"basecoat-control",control:"accordion",screen:"discover",element:"panels",output:{table:"booking",id:"main",field:"open_panels"}}
 surface: interactions: room: {kind:"basecoat-control",control:"select",screen:"discover",element:"room-choice",output:{table:"booking",id:"main",field:"room"}}
 surface: interactions: budget: {kind:"sdk-control",control:"slider",screen:"discover",element:"budget",config:{min:0,max:100,step:1},output:{table:"booking",id:"main",field:"price"}}
 surface: interactions: price: {kind:"basecoat-control",control:"range",screen:"discover",element:"price",output:{table:"booking",id:"main",field:"price"}}
 surface: interactions: code: {kind:"basecoat-control",control:"input-otp",screen:"discover",element:"passcode",output:{table:"booking",id:"main",field:"code"}}
 surface: interactions: tab: {kind:"basecoat-control",control:"tabs",screen:"discover",element:"page-tabs",commands:{pin:{source:"from-tab",target:"pin-machine"}},output:{table:"booking",id:"main",field:"tab"}}
 surface: interactions: layout: {kind:"basecoat-control",control:"resizable",screen:"discover",element:"split",output:{table:"booking",id:"main",field:"layout"}}
 surface: interactions: city: {kind:"basecoat-control",control:"combobox",screen:"discover",element:"city-choice",output:{table:"booking",id:"main",field:"city"}}
 surface: interactions: faq: {kind:"basecoat-control",control:"accordion",screen:"discover",element:"faq",commands:{pin:{source:"from-detail",target:"pin-machine"}},output:{table:"booking",id:"main",field:"faq"}}
 surface: interactions: jumps: {kind:"basecoat-control",control:"menubar",screen:"discover",element:"jumps",arrows:{src:"shell/callbacks/jump.js"}}
 surface: interactions: followup: {kind:"basecoat-control",control:"date-picker",screen:"discover",element:"followup",output:{table:"booking",id:"main",field:"date"}}
}`,
		);
		await Deno.mkdir(join(shell, "callbacks"), { recursive: true });
		await Deno.writeTextFile(
			join(shell, "callbacks/jump.js"),
			'(key, rtl, current, items) => key === "ArrowRight" ? items[items.length - 1] : null',
		);
		await Deno.writeTextFile(
			join(shell, "callbacks/verbatim.js"),
			verbatimPolicy,
		);
		const faq =
			'<div class="accordion" id="faq"><details open id="first-detail"><summary>First</summary>One<button type="button" id="from-detail">Pin from detail</button></details><details id="second-detail"><summary>Second</summary>Two</details></div>';
		await Deno.writeTextFile(
			join(shell, "screens/discover.html"),
			'<section class="screen" data-screen="discover">' + faq + tabs + otp +
				commandRosterMarkup + commandMarkup + verbatimMarkup + choicesMarkup + '<div class="chart" id="usage-chart" style="width:240px;height:140px"><canvas aria-label="Requests" data-chart-legend="true" data-chart-data=\'{"labels":["GET","POST"],"datasets":[{"label":"Requests","data":[4,2]}]}\'></canvas></div>' +
				['bc-notices','sdk-notices','host-notices'].map(id => `<button type="button" commandfor="${id}" command="--notify" data-title="Saved ${id}" data-duration="30000">Notify ${id}</button>`).join('') +
				'<ol class="toaster" id="bc-notices"></ol><ui-toast-region id="sdk-notices" aria-label="Updates"></ui-toast-region><ui-overlay-host id="host-notices"></ui-overlay-host>' +
				'<button type="button" aria-controls="sample-sidebar">Toggle navigation</button><aside id="sample-sidebar" class="sidebar" data-initial-open="false"><nav><a href="#attachments">Attachments</a></nav></aside>' +
				'<ui-image-cropper aria-label="Cover photo" src="cover-test.svg"><ui-image-cropper-viewport style="width:240px;height:160px"><ui-image-cropper-image><img alt="Test cover"></ui-image-cropper-image><ui-image-cropper-selection></ui-image-cropper-selection><ui-image-cropper-handle position="se"></ui-image-cropper-handle></ui-image-cropper-viewport><ui-image-cropper-rotate><button>Rotate cover</button></ui-image-cropper-rotate></ui-image-cropper>' +
				'<ui-preferences>Preferences</ui-preferences><ui-waterfall aria-label="Trace" id="trace"><ui-waterfall-header-row><ui-waterfall-column-header>Request</ui-waterfall-column-header><ui-waterfall-column-header><ui-waterfall-axis max-ticks="3"></ui-waterfall-axis></ui-waterfall-column-header></ui-waterfall-header-row></ui-waterfall>' +
				'<ui-file-input id="attachments" name="attachments" accept=".txt"><ui-file-input-dropzone><ui-file-input-trigger><button>Browse files</button></ui-file-input-trigger></ui-file-input-dropzone><ui-file-input-list aria-label="Attachments"><template><ui-file-input-item><span data-file="name"></span><ui-file-input-item-remove><button type="button">Remove</button></ui-file-input-item-remove></ui-file-input-item></template></ui-file-input-list></ui-file-input>' +
				'<ui-otp-input id="grouped-otp" max-length="2" aria-label="Ticket digits"><ui-otp-input-group><ui-otp-input-slot></ui-otp-input-slot></ui-otp-input-group><ui-otp-input-separator>–</ui-otp-input-separator><ui-otp-input-group><ui-otp-input-slot></ui-otp-input-slot></ui-otp-input-group></ui-otp-input>' +
				'<div class="code-block" id="sample-code"><pre><code>first\nsecond</code></pre><button type="button" data-copy>Copy example</button></div>' +
				await Deno.readTextFile(
					new URL(
						"testdata/native-catalog/basecoat-multiple-select.html",
						import.meta.url,
					),
				) +
				'<div id="stay-dates" class="date-picker"><input type="date" hidden><input type="date" hidden><div class="popover"><button type="button" aria-expanded="false">Travel dates</button><div data-popover aria-hidden="true"><div class="calendar"><input type="text" data-date-format="Y-m-d"></div></div></div></div>' +
				'<ui-tree id="tree-choice" aria-label="Topics"><ui-tree-item value="trips"><ui-tree-item-label>Trips</ui-tree-item-label></ui-tree-item></ui-tree><ui-color-picker id="brand"><ui-color-picker-input><input aria-label="Brand"></ui-color-picker-input></ui-color-picker>' +
				'<div class="accordion" id="panels" data-multiple><details id="notes"><summary>Project notes</summary>Notes</details><details id="files"><summary>Project files</summary>Files</details></div>' +
				'<div data-live="booking" data-filter="id=eq.main"><template data-item><div id="booking-layout" data-city="{city}" class="grid gap-2 data-[city=crete]:gap-6"></div></template></div>' +
				dialogsMarkup +
				menusMarkup +
				layoutMarkup + menu +
				popover + combo +
				clearable +
				picker +
				'<ui-slider id="budget"><ui-slider-value></ui-slider-value><ui-slider-control><ui-slider-track><ui-slider-range></ui-slider-range></ui-slider-track><ui-slider-thumb></ui-slider-thumb></ui-slider-control></ui-slider><form id="price-form"><input class="input" id="price" type="range" min="0" max="100" value="50"></form><ui-checkbox default-checked aria-label="Breakfast"><ui-checkbox-indicator>✓</ui-checkbox-indicator></ui-checkbox><ui-switch aria-label="Lights"><ui-switch-thumb></ui-switch-thumb></ui-switch><ui-toggle><button>Star</button></ui-toggle><ui-input><input aria-label="Guest"></ui-input><ui-textarea><textarea aria-label="Notes"></textarea></ui-textarea><ui-separator orientation="vertical"></ui-separator><button class="btn">Apply</button><a id="away-link" data-route="away">Leave</a></section>',
		);
		await Deno.writeTextFile(
			join(shell, "screens/away.html"),
			'<section class="screen" data-screen="away"><button shortcut="mod+k" popovertarget="help-panel">Help</button><div popover id="help-panel"><button autofocus popovertarget="help-panel" popovertargetaction="hide">Inside help</button></div><a id="back-link" data-route="discover">Return</a>' + await Deno.readTextFile(new URL("./testdata/native-catalog/daisyui.html", import.meta.url)) + "</section>",
		);
		for (const screen of ["discover", "away"]) {
			await Deno.writeTextFile(join(shell, "screens", screen + ".css"), "");
		}
		await addUpstreamSnippets(app);
		await materializeInteractions(app);
		const generated = await Deno.readTextFile(
			join(app, "program_native_components.cue"),
		);
		assert.doesNotMatch(generated, /"element": "link-nav"/);
		assert.match(generated, /"element": "mixed-nav"/);
		await materializeInteractions(app);
		assert.equal(
			await Deno.readTextFile(join(app, "program_native_components.cue")),
			generated,
		);
		const cfg = JSON.parse(
			await run("cue", ["export", ".", "-e", "out"], app),
		);
		const { routes, hostDom } = cfg;
		for (
			const [component, source] of [["options", "pin-item"], [
				"pinbutton",
				"pin-button",
			]]
		) {
			assert.deepEqual(
				hostDom["interaction_" + component].dom.effects.commands,
				[
					{ name: "pin", source, target: "pin-machine" },
				],
			);
		}
		const cfgPath = join(shell, "shell.json");
		assert.deepEqual(
			routes.find((route: { screen: string }) => route.screen === "away")
				.hatches ?? [],
			[],
		);
		await Deno.writeTextFile(cfgPath, JSON.stringify(cfg));
		const dist = join(app, "site");
		await run(Deno.execPath(), [
			"run",
			"-A",
			"--config",
			"plugins/pronto/bundle/deno.json",
			"plugins/pronto/bundle/bundle.ts",
			app,
			"--omnishell",
			"plugins/omnishell",
			"--mecha",
			"libraries/mecha",
			"--out",
			dist,
		], repo);
		const html = await Deno.readTextFile(join(dist, "index.html"));
		const server = Deno.serve(
			{ port: 0, hostname: "127.0.0.1", onListen() {} },
			request => new URL(request.url).pathname === "/shell/cover-test.svg"
				? new Response('<svg xmlns="http://www.w3.org/2000/svg" width="240" height="160"><rect width="240" height="160" fill="blue"/></svg>',{headers:{"content-type":"image/svg+xml"}})
				: new Response(html, { headers: { "content-type": "text/html" } }),
		);
		try {
			const page = await browser.newPage();
			page.setDefaultTimeout(10000);
			const errors: string[] = [];
			page.on("pageerror", (error) => errors.push(error.message));
			const violations: string[] = [];
			page.on("console", (message) => {
				if (/TrustedHTML|TrustedTypePolicy/.test(message.text())) {
					violations.push(message.text());
				}
			});
			await page.goto("http://127.0.0.1:" + server.addr.port);
			await expect(page.locator("#options > button")).toHaveAttribute("data-host-dom", "interaction_options").catch(async error => {
				throw new Error([error.message, ...errors, ...violations, await page.locator("body").innerText()].join("\n"));
			});
			await expect(page.locator("#followup .popover > button")).toHaveAttribute("data-host-dom", /^interaction_native_/);
			assert.equal(await page.locator("#options [role=menuitemcheckbox]").getAttribute("data-host-dom"), null);
			await expect(page.locator("#faq")).toHaveAttribute(
				"data-accordion-initialized",
				"true",
			);
			await expect(page.locator("ui-separator")).toHaveAttribute(
				"aria-orientation",
				"vertical",
			);
			await expect(page.getByRole("button", { name: "Apply", exact: true }))
				.toHaveCSS("display", "inline-flex");
			const bookingLayout = page.locator("#booking-layout");
			await expect(bookingLayout).toHaveCSS("gap", "8px");
			await page.getByText("Second", { exact: true }).click();
			await expect(page.locator("details").first()).not.toHaveAttribute(
				"open",
				"",
			);
			const check = page.getByRole("checkbox", { name: "Breakfast" });
			await expect(check).toBeChecked();
			await check.press("Space");
			await expect(check).not.toBeChecked();
			const light = page.getByRole("switch", { name: "Lights" });
			await light.click();
			await expect(light).toBeChecked();
			const star = page.locator("ui-toggle").filter({ hasText: /^Star$/ })
				.getByRole("button");
			await star.click();
			await expect(star).toHaveAttribute("aria-pressed", "true");
			for (const label of ["Guest", "Notes"]) {
				const input = page.getByRole("textbox", { name: label });
				await input.fill("Alex");
				await expect(input).toHaveValue("Alex");
			}
			await page.getByRole("tab", { name: "One" }).press("ArrowRight");
			await expect(page.locator("#two")).toBeVisible();
			await expect(page.locator("#one")).toBeHidden();
			await page.getByRole("textbox", { name: "Code", exact: true }).fill("42");
			await expect(page.locator(".input-otp span")).toHaveText(["4", "2"]);
			const pinState = () =>
				page.evaluate(() =>
					(window as unknown as BookingPage).__prontoStore.answer("booking")[0]
						.pin
				);
			await expect.poll(pinState).toBe("off");
			await page.locator("#from-tab").click();
			await expect.poll(pinState).toBe("on");
			await page.locator("#from-detail").press("Enter");
			await expect.poll(pinState).toBe("off");
			const deploy = page.locator("#deploy-palette");
			const deployItem = deploy.locator('[value="deploy"]');
			const deployInput = deploy.getByRole("combobox");
			await deploy.evaluate((el) => {
				el.addEventListener("commandoutcome", (e) => {
					const status = (e as CustomEvent).detail.status;
					el.setAttribute(
						"data-outcomes",
						(el.getAttribute("data-outcomes") ?? "") + status + " ",
					);
				});
			});
			const openDeployment = page.getByRole("button", {
				name: "Deployment commands",
			});
			await openDeployment.press("ControlOrMeta+d");
			await expect(deploy).not.toHaveAttribute("data-outcomes", /./);
			await openDeployment.click();
			await expect(deployItem).toHaveAttribute(
				"aria-keyshortcuts",
				/^(Meta|Control)\+D$/,
			);
			await expect(deployItem.locator("ui-command-shortcut")).toContainText(
				/D/,
			);
			await deployInput.fill("ploy");
			await expect(deployItem).toBeHidden();
			await deployInput.fill("Dep");
			await expect(deployItem).toBeVisible();
			await deployInput.fill("Billing");
			await expect(deployItem).toBeHidden();
			await expect(deploy.getByText("Billing")).toBeVisible();
			await deployItem.evaluate((item) =>
				item.addEventListener("select", (event) => event.preventDefault(), {
					once: true,
				})
			);
			await deployInput.press("ControlOrMeta+d");
			await expect(deployItem).not.toHaveAttribute("aria-busy", "true");
			await deployInput.press("ControlOrMeta+d");
			await expect(deployItem).toHaveAttribute("aria-busy", "true");
			await deployInput.press("ControlOrMeta+d");
			await expect(deploy).toHaveAttribute("data-outcomes", "failed ");
			await expect(deployInput).toHaveValue("Billing");
			await deployInput.fill("Deploy");
			await deployInput.press("Enter");
			await expect(deployItem).toHaveAttribute("aria-busy", "true");
			await deployInput.press("Enter");
			await expect(deploy).toHaveAttribute(
				"data-outcomes",
				"failed succeeded ",
			);
			await page.locator("#deploy-dialog").evaluate((dialog) =>
				(dialog as HTMLDialogElement).close()
			);
			await openDeployment.press("ControlOrMeta+d");
			await expect(deployItem).not.toHaveAttribute("aria-busy", "true");
			const redeploy = page.locator("#deploy-again");
			await redeploy.evaluate((el) => {
				el.addEventListener(
					"commandoutcome",
					(e) =>
						el.setAttribute(
							"data-outcomes",
							(el.getAttribute("data-outcomes") ?? "") +
								(e as CustomEvent).detail.status + " ",
						),
				);
				(el as HTMLButtonElement).click();
				(el as HTMLButtonElement).click();
			});
			await expect(redeploy).toHaveAttribute(
				"data-outcomes",
				"declined succeeded ",
			);
			await checkUpstreamSnippets(page, pinState);
			await checkCommandRoster(page, pinState);
			const alert = page.locator("#sdk-alert-dialog");
			const restoreQuestion = () => page.evaluate(() =>
				(window as unknown as BookingPage).__prontoStore.patch("booking", [{
					key: "main", changes: {alert_opened: "true"},
				}])
			);
			await restoreQuestion();
			await expect(alert.getByRole("alertdialog")).toBeVisible();
			await expect.poll(pinState).toBe("off");
			await alert.getByRole("button", {name: "Cancel pin"}).click();
			await expect(alert.getByRole("alertdialog")).toBeHidden();
			await expect.poll(pinState).toBe("off");
			await restoreQuestion();
			await alert.getByRole("button", {name: "Pin and close"}).click();
			await expect.poll(pinState).toBe("on");
			await expect(alert.getByRole("alertdialog")).toBeHidden();
			await restoreQuestion();
			await expect(alert.getByRole("alertdialog")).toBeVisible();
			await expect.poll(pinState).toBe("on");
			await alert.getByRole("button", {name: "Pin and close"}).click();
			await expect.poll(pinState).toBe("off");
			await page.evaluate(() => (window as unknown as BookingPage).__prontoStore.patch("booking", [{
				key: "main", changes: {deployment: "idle", alert_opened: "true"},
			}]));
			const deployAnswer = alert.getByRole("button", {name: "Confirm deployment"});
			const deploymentState = () => page.evaluate(() =>
				(window as unknown as BookingPage).__prontoStore.answer("booking")[0].deployment
			);
			await deployAnswer.click();
			await expect.poll(deploymentState).toBe("error");
			await expect(deployAnswer).toBeVisible();
			await deployAnswer.click();
			await expect.poll(deploymentState).toBe("done");
			await expect(alert.getByRole("alertdialog")).toBeHidden();
			const pinButton = page.getByRole("button", { name: "Pin from button" });
			const options = page.getByRole("button", { name: "Options" });
			await expect.poll(pinState).toBe("off");
			const tools = page.getByRole("button", { name: "Tools", exact: true });
			const context = page.locator("#context-target");
			await tools.press("ArrowDown");
			const panel = page.locator("#tools ui-menu-content");
			await expect(panel).toHaveAttribute("data-side", "right");
			await expect(panel).toHaveAttribute("data-align", "start");
			const pinTool = page.getByRole("menuitem", {
				name: "Pin tool",
				exact: true,
			});
			await expect(pinTool).toHaveAttribute("data-has-icon", "");
			await expect(panel).toHaveAttribute("data-has-icons", "");
			await expect(pinTool.locator("ui-menu-item-icon")).toHaveAttribute(
				"data-mirror",
				"",
			);
			await pinTool.click();
			await expect.poll(pinState).toBe("on");
			await tools.click();
			await page.getByRole("menuitem", { name: "Unused tool" }).click();
			await expect.poll(pinState).toBe("on");
			await context.press("Shift+F10");
			await page.keyboard.press("Enter");
			await expect.poll(pinState).toBe("off");
			await context.click({ button: "right" });
			await expect(page.getByRole("menuitem", { name: "Pin here" }))
				.toBeVisible();
			await page.keyboard.press("Escape");
			await expect(context).toBeFocused();
			await expect.poll(pinState).toBe("off");
			await pinButton.click();
			await expect.poll(pinState).toBe("on");
			await pinButton.press("Enter");
			await expect.poll(pinState).toBe("off");
			await options.press("ArrowDown");
			await page.keyboard.press("Escape");
			await expect.poll(pinState).toBe("off");
			await options.press("ArrowDown");
			await page.keyboard.press("Enter");
			await expect.poll(pinState).toBe("on");
			await options.click();
			await page.getByText("Pin from menu").click();
			await expect.poll(pinState).toBe("off");
			await page.locator("#pin-button").evaluate((root) =>
				root.addEventListener("action", (e) => e.preventDefault(), {
					once: true,
				})
			);
			await pinButton.click();
			await expect.poll(pinState).toBe("off");
			await page.getByRole("button", { name: "Options" }).click();
			await page.getByRole("menuitemcheckbox", { name: "Favorite" }).click();
			await expect(page.locator('#options [role="menuitemcheckbox"]'))
				.toHaveAttribute(
					"aria-checked",
					"true",
				);
			await page.getByRole("button", { name: "Details", exact: true }).click();
			await expect(page.getByText("Room details")).toBeVisible();
			await page.keyboard.press("Escape");
			await expect(page.getByRole("button", { name: "Details", exact: true }))
				.toBeFocused();
			const city = page.getByRole("combobox", { name: "City" });
			await city.fill("Cre");
			await city.press("ArrowDown");
			await city.press("Enter");
			await expect(city.locator("..").locator("input[type=hidden]"))
				.toHaveValue(
					"crete",
				);
			await checkLayout(page);
			const block = page.locator("#sample-code");
			const copy = block.getByRole("button", {name:"Copy example"});
			const writes: string[] = [];
			await page.exposeFunction("recordClipboard", (value: string) => {
				writes.push(value);
				if (writes.length === 2) throw Error("Clipboard permission denied");
			});
			await page.evaluate(() => {
				const sink = window as unknown as {recordClipboard: (value: string) => Promise<void>};
				Object.defineProperty(navigator, "clipboard", {value: {writeText: sink.recordClipboard}});
			});
			await copy.dispatchEvent("click");
			assert.deepEqual(writes, []);
			await copy.press("Enter");
			await expect(block.locator("output")).toHaveText("Copied to clipboard.");
			assert.deepEqual(writes, ["first\nsecond"]);
			await copy.click();
			await expect(block.locator("output")).toContainText("Could not copy");
			await expect(copy).not.toHaveAttribute("data-copied", "true");
			for (const id of ["bc-notices","sdk-notices","host-notices"]) {
				const region = page.locator("#" + id);
				await page.getByRole("button",{name:"Notify " + id}).click();
				await expect(region.getByText("Saved " + id,{exact:true})).toBeVisible();
				await region.getByRole("button",{name:"Dismiss"}).click();
				await expect(region.getByText("Saved " + id,{exact:true})).toHaveCount(0);
			}
			const chart = page.locator("#usage-chart");
			await expect(chart.locator("canvas")).toHaveAttribute("data-chart-initialized", "true");
			await expect(chart.locator(".chart-legend")).toContainText("Requests");
			const sideButton = page.getByRole("button",{name:"Toggle navigation"});
			await expect(sideButton).toHaveAttribute("aria-expanded","false");
			await sideButton.click();
			await expect(page.locator("#sample-sidebar")).toHaveAttribute("aria-hidden","false");
			await sideButton.click();
			await expect(page.locator("#sample-sidebar")).toHaveAttribute("inert","");
			const desktop = page.viewportSize()!;
			await page.setViewportSize({width: 600, height: desktop.height});
			await sideButton.click();
			await expect(page.locator("#sample-sidebar nav a")).toBeFocused();
			await page.keyboard.press("Escape");
			await expect(sideButton).toBeFocused();
			await expect(sideButton).toHaveAttribute("aria-expanded", "false");
			await page.setViewportSize(desktop);
			const cropper = page.locator("ui-image-cropper");
			const rotation = () => cropper.evaluate(el => (el as HTMLElement & {crop?: {rotation:number}}).crop?.rotation);
			await expect.poll(rotation).toBe(0);
			await cropper.getByRole("button",{name:"Rotate cover"}).click();
			await expect.poll(rotation).toBe(90);
			const trace = page.getByRole("treegrid", {name: "Trace"});
			const writeTrace = (items: unknown[]) => page.evaluate(trace => (window as unknown as BookingPage).__prontoStore.patch("booking", [
				{key:"main",changes:{trace}},
			]), JSON.stringify(items));
			const spans = [{value:"build",label:"Build",start:0,duration:12,children:[{value:"lint",label:"Lint",start:2,duration:5}]}];
			await writeTrace(spans);
			const build = trace.locator('ui-waterfall-row[value="build"]');
			await expect(build).toHaveAttribute("aria-expanded","false");
			await build.press("ArrowRight");
			await expect(trace.getByRole("rowheader", {name:"Lint"})).toBeVisible();
			await writeTrace([]);
			await expect(trace.locator("ui-waterfall-row")).toHaveCount(0);
			await writeTrace(spans);
			await expect(trace.getByRole("rowheader", {name:"Build"})).toBeVisible();
			const grouped = page.locator("#grouped-otp");
			await grouped.getByRole("textbox", {name: "Ticket digits"}).fill("42");
			await expect(grouped.locator("ui-otp-input-slot")).toHaveText(["4", "2"]);
			await expect(grouped.locator("ui-otp-input-separator")).toHaveAttribute("aria-hidden", "true");
			await checkChoices(page);
			await checkDialogs(page);
			await checkMenus(page);
			await compareUpstream(browser, page);
			const airports = page.locator("#airports");
			const trigger = airports.getByRole("button", { name: "Show airports" });
			const clear = airports.locator("[data-clear]");
			await expect(clear).toBeHidden();
			await trigger.click();
			await expect(trigger).toHaveAttribute("aria-expanded", "true");
			await airports.getByRole("option", { name: "Porto" }).click();
			await expect(airports.locator("input[type=hidden]")).toHaveValue("opo");
			await clear.click();
			await expect(airports.getByRole("combobox")).toHaveValue("");
			await expect(airports.locator("input[type=hidden]")).toHaveValue("");
			await expect(clear).toBeHidden();
			await page.evaluate(() => {
				document.body.dataset.dateWrites = "0";
				document.addEventListener("change", (event) => {
					if ((event.target as Element).id === "interaction-followup-commit") {
						document.body.dataset.dateWrites = String(
							Number(document.body.dataset.dateWrites) + 1,
						);
					}
				});
			});
			const date = page.getByRole("textbox", { name: "Follow-up date" });
			await date.fill("2028-02-29");
			await date.press("Enter");
			const canonical = page.locator("#followup input[type=date]");
			await expect(canonical).toHaveValue("2028-02-29");
			await page.getByRole("button", { name: "Choose date" }).click();
			await page.locator("#followup").getByRole("button", {
				name: "Next month",
			}).click();
			await page.locator("#followup").getByRole("button", {
				name: "Previous month",
			}).click();
			await page.locator(
				'#followup .flatpickr-day[aria-label="February 22, 2028"]',
			)
				.click();
			await expect(canonical).toHaveValue("2028-02-22");
			const stored = () =>
				page.evaluate(() =>
					(window as unknown as BookingPage).__prontoStore.answer("booking")[0]
						.date
				);
			await expect.poll(stored).toBe("2028-02-22");
			await date.fill("invalid");
			await date.press("Enter");
			assert.equal(await stored(), "2028-02-22");
			await page.evaluate(() =>
				(window as unknown as BookingPage).__prontoStore.patch("booking", [{
					key: "main",
					changes: { date: "2028-03-05" },
				}])
			);
			await expect(date).toHaveValue("2028-03-05");
			await expect(page.locator("body")).toHaveAttribute(
				"data-date-writes",
				"2",
			);

			assert.equal(
				await page.evaluate(() => Object.hasOwn(window, "flatpickr")),
				false,
			);
			const range = page.locator("#price");
			await range.press("ArrowRight");
			await expect.poll(() =>
				range.evaluate((node) => node.style.getPropertyValue("--slider-value"))
			).toBe("51%");
			const booking = () =>
				page.evaluate(() =>
					(window as unknown as BookingPage).__prontoStore.answer("booking")[0]
				);
			const stayDates = page.locator("#stay-dates");
			await stayDates.getByRole("button", { name: "Travel dates" }).click();
			const days = stayDates.locator(".dayContainer").first().locator(
				".flatpickr-day:not(.prevMonthDay):not(.nextMonthDay)",
			);
			const rangeCommits = page.locator("#interaction-stay_dates-commit");
			await rangeCommits.evaluate(el => {
				el.addEventListener("change", () => {
					el.setAttribute("data-commits", String(Number(el.getAttribute("data-commits")) + 1));
				});
			});
			await days.nth(4).click();
			await expect.poll(async () =>
				JSON.parse((await booking()).travel_dates).length
			).toBe(1);
			await days.nth(7).click();
			await expect.poll(async () =>
				JSON.parse((await booking()).travel_dates).length
			).toBe(2);
			await expect(rangeCommits).toHaveAttribute("data-commits", "2");
			const brand = page.getByRole("textbox", { name: "Brand", exact: true });
			await expect(brand).toHaveValue("#ff0000");
			await brand.fill("#00ff00");
			await brand.press("Enter");
			const trips = page.locator("#tree-choice").getByRole("treeitem", {
				name: "Trips",
			});
			await trips.press("Enter");
			await expect.poll(booking).toMatchObject({
				node: '"trips"',
				color: '"#00ff00"',
			});
			const teams = page.locator("#teams");
			await teams.getByRole("combobox").click();
			await teams.getByRole("option", { name: "Engineering" }).click();
			await teams.getByRole("option", { name: "Design" }).click();
			await page.keyboard.press("Escape");
			await page.getByText("Project files", { exact: true }).click();
			await page.getByText("Project notes", { exact: true }).click();
			await expect.poll(booking).toMatchObject({
				teams: '["design","eng"]',
				open_panels: '["notes","files"]',
			});
			await expect.poll(booking).toMatchObject({
				room: "suite",
				price: "51",
				code: "42",
				tab: "two",
				layout: "5",
				city: "crete",
				faq: "second-detail",
			});
			await expect(page.locator("#from-detail")).toBeHidden();
			const beforeRestore = await pinState();
			await page.locator("#from-detail").dispatchEvent("click", { button: 0 });
			assert.equal(await pinState(), beforeRestore);
			await page.evaluate(() => {
				document.body.dataset.controlWrites = "0";
				document.addEventListener("change", (event) => {
					if (
						/^interaction-(room|price|budget|code|tab|layout|city|faq|teams|panels)-commit$/
							.test(
								(event.target as Element).id,
							)
					) {
						document.body.dataset.controlWrites = String(
							Number(document.body.dataset.controlWrites) + 1,
						);
					}
				});
				(window as unknown as BookingPage).__prontoStore.patch("booking", [{
					key: "main",
					changes: {
						travel_dates: '["2028-02-05","2028-02-08"]',
						node: "null",
						color: '"#0000ff"',
						teams: '["eng"]',
						open_panels: '["files"]',
						room: "",
						price: "24",
						code: "17",
						tab: "one",
						layout: "75",
						city: "",
						faq: "first-detail",
					},
				}]);
			});
			await expect(page.locator("#one")).toBeVisible();
			await expect(page.locator("#from-tab")).toBeHidden();
			await page.locator("#from-tab").dispatchEvent("click", { button: 0 });
			assert.equal(await pinState(), beforeRestore);
			await expect(page.locator("#split [role=separator]")).toHaveAttribute(
				"aria-valuenow",
				"75",
			);
			await expect(city).toHaveValue("");
			await expect(page.locator("#first-detail")).toHaveAttribute("open", "");
			await expect(page.locator("#room-choice input")).toHaveValue("");
			await expect(stayDates.locator("input[type=date]").nth(1)).toHaveValue(
				"2028-02-08",
			);
			await expect(brand).toHaveValue("#0000ff");
			await expect(trips).toHaveAttribute("aria-selected", "false");
			await expect(teams.getByRole("combobox")).toContainText("Engineering");
			await expect(teams.locator("input[type=hidden]")).toHaveValue('["eng"]');
			await expect(page.locator("#files")).toHaveAttribute("open", "");
			await expect(page.locator("#notes")).not.toHaveAttribute("open", "");
			await expect(page.locator("#passcode span")).toHaveText(["1", "7"]);
			await expect.poll(() =>
				range.evaluate((node) => node.style.getPropertyValue("--slider-value"))
			).toBe("24%");
			await expect(page.locator("body")).toHaveAttribute(
				"data-control-writes",
				"0",
			);
			await range.press("ArrowRight");
			await expect.poll(booking).toMatchObject({
				room: "",
				price: "25",
				code: "17",
			});
			await expect(page.locator("body")).toHaveAttribute(
				"data-control-writes",
				"1",
			);
			const budget = page.locator("#budget input[type=range]");
			await expect(budget).toHaveValue("25");
			await budget.press("ArrowRight");
			await expect.poll(booking).toMatchObject({ price: "26" });
			await expect(range).toHaveValue("26");
			await expect(page.locator("body")).toHaveAttribute(
				"data-control-writes",
				"2",
			);
			await page.locator("#price-form").evaluate((form) =>
				(form as HTMLFormElement).reset()
			);
			await expect.poll(booking).toMatchObject({ price: "50" });
			await expect(budget).toHaveValue("50");
			await expect(page.locator("body")).toHaveAttribute(
				"data-control-writes",
				"3",
			);
			for (const menu of ["tools", "recent-files", "context"]) {
				const root = page.locator("#" + menu);
				await expect(root).toHaveAttribute(
					menu !== "context"
						? "data-package-ready"
						: "data-context-menu-initialized",
					"true",
				);
				if (menu === "tools") {
					await page.getByRole("button", {name: "Notify host-notices"}).click();
					await expect(page.locator("#host-notices ui-toast")).toBeVisible();
				}
				const detached = await root.elementHandle();
				if (menu === "tools") await tools.press("ArrowDown");
				else if (menu === "context") {
					await context.scrollIntoViewIfNeeded();
					await context.evaluate(element => new Promise<void>(resolve => {
						(element as HTMLElement).focus({ preventScroll: true });
						requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
					}));
					await page.keyboard.press("Shift+F10");
				}
				else {
					await root.getByRole("button").press("ArrowDown");
					await page.keyboard.press("ArrowRight");
					await page.keyboard.press("ArrowDown");
					await page.keyboard.press("ArrowRight");
					await expect(
						root.getByRole("menuitem", { name: "Archive", exact: true }),
					).toBeFocused();
				}
				await expect(root.getByRole("menu").first()).toBeVisible();
				await page.locator("#away-link").dispatchEvent("click");
				await expect(page.locator("#back-link")).toBeVisible();
				await detached!.evaluate((element) => {
					if (element.localName === "ui-menu") {
						element.dispatchEvent(
							new CustomEvent("action", {
								detail: {
									value: element.id === "recent-files" ? "project" : "pin",
								},
							}),
						);
					} else {
						element.querySelector<HTMLElement>("[role=menuitem]")!
							.click();
					}
				});
				await expect.poll(pinState).toBe("off");
				await page.locator("#back-link").click();
				await expect(root).toBeAttached();
				if (menu === "tools") {
					await expect.poll(rotation).toBe(0);
					await expect(page.locator("#host-notices ui-toast")).toHaveCount(0);
					await expect(chart.locator(".chart-legend")).toHaveCount(1);
				}
				await expect(root.getByRole("menu")).toHaveCount(0);
			}
			const old = await range.elementHandle();
			const oldButton = await page.locator("#pin-button").elementHandle();
			const retiredMenu = await page.locator("#jumps button").first()
				.elementHandle();
			const retiredDate = await canonical.elementHandle();
			const picker = page.locator("#attachments");
			const pick = async (name: string) => {
				const [chooser] = await Promise.all([page.waitForEvent("filechooser"), picker.getByRole("button", {name: "Browse files"}).click()]);
				await chooser.setFiles({name, mimeType: "text/plain", buffer: Buffer.from("sample")});
			};
			const snapshot = () => page.evaluate(() => (window as unknown as BookingPage).__prontoStore.tabSnapshot());
			const beforePicking = await snapshot();
			const transferFile = (target: ReturnType<typeof page.locator>, kind: "drop" | "paste", name: string) =>
				target.evaluate((el, {kind, name}) => {
					const files = new DataTransfer();
					files.items.add(new File(["sample"], name, {type: "text/plain"}));
					const event = kind === "drop"
						? new DragEvent("drop", {bubbles:true, cancelable:true, dataTransfer:files})
						: new ClipboardEvent("paste", {bubbles:true, cancelable:true, clipboardData:files});
					return el.dispatchEvent(event);
				}, {kind, name});
			for (const kind of ["drop", "paste"] as const) {
				assert.equal(await transferFile(page.locator("body"), kind, "outside.txt"), true);
				await expect(picker.getByRole("listitem")).toHaveCount(0);
				assert.equal(await transferFile(picker.locator("ui-file-input-dropzone"), kind, "inside.txt"), false);
				await expect(picker.getByText("inside.txt")).toBeVisible();
				await picker.getByRole("button", {name:"Remove"}).click();
			}
			await pick("first.txt");
			await expect(picker.getByText("first.txt")).toBeVisible();
			await picker.getByRole("button", {name:"Remove"}).click();
			await expect(picker.getByRole("listitem")).toHaveCount(0);
			await pick("second.txt");
			await expect(picker.getByText("second.txt")).toBeVisible();
			assert.deepEqual(await snapshot(), beforePicking);
			const retiredPicker = await picker.elementHandle();
			const savedPin = await pinState();
			await page.locator("#from-detail").press("Enter");
			await expect(page.locator("html")).toHaveAttribute("data-pref-pin", "on");
			await page.getByRole("button", { name: "Choose date" }).click();
			await page.locator("#away-link").click();
			await expect(page.locator("#back-link")).toBeVisible();
			await expect(page.locator("html")).toHaveAttribute("data-pref-pin", "on");
			await page.evaluate(pin => (window as unknown as BookingPage).__prontoStore.patch("booking", [
				{key: "main", changes: {pin}},
			]), savedPin);
			await expect(page.locator("html")).toHaveAttribute("data-pref-pin", savedPin);
			await expect.poll(() => retiredPicker!.evaluate(root => (root as HTMLElement & {value: File[]}).value.length)).toBe(0);
			await oldButton!.evaluate((el) =>
				el.dispatchEvent(new CustomEvent("action", { cancelable: true }))
			);
			await expect.poll(pinState).toBe("off");
			const help = page.getByRole("button", { name: "Help", exact: true });
			const previousFocus = page.locator(
				".shell-screen:not([inert]) #back-link",
			);
			await previousFocus.focus();
			await expect(previousFocus).toBeFocused();
			await page.keyboard.press("ControlOrMeta+k");
			await expect(page.getByRole("button", { name: "Inside help" }))
				.toBeFocused();
			await page.keyboard.press("Escape");
			await expect(page.locator("#help-panel")).toBeHidden();
			await expect(previousFocus).toBeFocused();
			await help.click();
			await expect(page.getByRole("button", { name: "Inside help" }))
				.toBeFocused();
			await page.keyboard.press("Escape");
			await expect(help).toBeFocused();
			assert.equal(
				await retiredMenu!.evaluate((node) =>
					node.dispatchEvent(
						new KeyboardEvent("keydown", {
							bubbles: true,
							cancelable: true,
							key: "ArrowRight",
						}),
					)
				),
				true,
			);
			await expect(help).toBeFocused();
			assert.equal(
				await old!.evaluate((node) =>
					node.hasAttribute("data-range-initialized")
				),
				false,
			);
			await retiredDate!.evaluate((field) => {
				(field as HTMLInputElement).value = "2031-01-01";
				field.dispatchEvent(new Event("change", { bubbles: true }));
			});
			assert.equal(await stored(), "2028-03-05");
			const destinations = page.getByRole("button", {name:"Destinations"});
			const themeSize = (el: Element) => getComputedStyle(el).getPropertyValue("--size-field").trim();
			assert.equal(await destinations.evaluate(themeSize), "0.25rem");
			assert.equal(await destinations.evaluate(el => getComputedStyle(el).getPropertyValue("--btn-p").trim()), "1rem");
			const beforePopover = await snapshot();
			await destinations.press("Enter");
			await expect(page.locator("#destinations")).toBeVisible();
			await page.keyboard.press("Tab");
			await expect(page.getByRole("link", {name:"Explore destinations"})).toBeFocused();
			await page.keyboard.press("Escape");
			await expect(page.locator("#destinations")).toBeHidden();
			await expect(destinations).toBeFocused();
			const disclosure = page.locator("details.collapse");
			await disclosure.locator("summary").press("Space");
			await expect(disclosure).toHaveAttribute("open", "");
			await expect(disclosure.locator(".badge")).toBeVisible();
			await disclosure.locator("summary").press("Enter");
			await expect(disclosure).not.toHaveAttribute("open", "");
			assert.deepEqual(await snapshot(), beforePopover);
			const destination = page.getByRole("combobox", {name:"Destination",exact:true});
			const initialCity = await destination.inputValue();
			const nativeCounts = await page.evaluateHandle(() => {
				const counts = {submits:0, commands:0};
				document.querySelector('[data-screen="away"]')!.addEventListener("submit", () => counts.submits++);
				document.getElementById("archive-machine")!.addEventListener("command-archive", () => counts.commands++);
				return counts;
			});
			const cityValue = initialCity === "lisbon" ? "crete" : "lisbon";
			await destination.press(cityValue === "lisbon" ? "l" : "c");
			await expect.poll(async () => (await booking()).city).toBe(cityValue);
			assert.deepEqual(await nativeCounts.jsonValue(), {submits:1, commands:0});
			const dialog = page.getByRole("dialog", {name:"Archive draft"});
			const archive = page.getByRole("button", {name:"Archive draft", exact:true});
			await archive.press("Enter");
			const cancel = dialog.getByRole("button", {name:"Cancel"});
			await expect(cancel).toBeFocused();
			await cancel.press("Enter");
			await expect(dialog).toBeHidden();
			await archive.press("Enter");
			await page.keyboard.press("Escape");
			await expect(archive).toBeFocused();
			await expect(dialog).toBeHidden();
			assert.equal((await booking()).archive_phase, "draft");
			assert.deepEqual(await nativeCounts.jsonValue(), {submits:1, commands:0});
			await archive.press("Enter");
			await page.keyboard.press("Tab");
			await expect(dialog.getByRole("button", {name:"Archive",exact:true})).toBeFocused();
			await page.keyboard.press("Enter");
			await expect.poll(async () => (await booking()).archive_phase).toBe("archived");
			await page.evaluate(city => (window as unknown as BookingPage).__prontoStore.pose("booking", {id:"main", city, archive_phase:"draft"}), initialCity);
			await expect(destination).toHaveValue(initialCity);
			await expect.poll(async () => (await booking()).archive_phase).toBe("draft");
			assert.deepEqual(await nativeCounts.jsonValue(), {submits:1, commands:1});
			const crete = page.getByRole("radio", {name:"Crete", exact:true});
			const lisbon = page.getByRole("radio", {name:"Lisbon", exact:true});
			await crete.press("ArrowRight");
			await expect(lisbon).toBeChecked();
			await expect(destination).toHaveValue("lisbon");
			assert.deepEqual(await nativeCounts.jsonValue(), {submits:2, commands:1});
			await page.evaluate(() => (window as unknown as BookingPage).__prontoStore.pose("booking", {id:"main", city:"crete"}));
			await expect(crete).toBeChecked();
			await expect(destination).toHaveValue("crete");
			assert.deepEqual(await nativeCounts.jsonValue(), {submits:2, commands:1});
			await nativeCounts.dispose();
			await archive.click();
			await expect(dialog).toBeVisible();
			await page.locator("#back-link").evaluate(link => (link as HTMLElement).click());
			await expect(bookingLayout).toHaveCSS("gap", "24px");
			await expect(date).toHaveValue("2028-03-05");
			await page.locator("#away-link").click();
			await expect(page.locator("#back-link")).toBeVisible();
			await expect(dialog).toBeHidden();
			assert.equal((await booking()).archive_phase, "draft");
			await page.locator("#back-link").click();
			await expect(date).toHaveValue("2028-03-05");
			assert.equal(await page.locator("#deploy-again").evaluate(themeSize), "");
			await pinButton.click();
			await expect.poll(pinState).toBe("on");
			await expect(range).toHaveAttribute("data-range-initialized", "true");
			assert.deepEqual(violations, []);
			assert.deepEqual(errors, []);
		} finally {
			await server.shutdown();
		}
		const declarationPath = join(app, "booking.cue");
		const valid = await Deno.readTextFile(declarationPath);
		for (const field of ["teams", "open_panels"]) {
			const seed = field + ':"[]"';
			assert.ok(valid.includes(seed));
			await Deno.writeTextFile(
				declarationPath,
				valid.replace(seed, field + ':"null"'),
			);
			await assert.rejects(
				() => materializeInteractions(app),
				/array of selection keys/,
			);
		}
		const mapping = ',completion:{success:"done",failure:"error"}';
		assert.ok(valid.includes(mapping));
		await Deno.writeTextFile(declarationPath, valid.replaceAll(mapping, ""));
		await materializeInteractions(app);
		const emitted = JSON.parse(await run("cue", ["export", ".", "-e", "out.hostDom"], app));
		await Deno.writeTextFile(cfgPath, JSON.stringify({ ...cfg, hostDom: emitted }));
		const lint = await new Deno.Command(Deno.execPath(), {
			cwd: repo,
			args: ["run", "--no-lock", "-A", "--config", "plugins/omnishell/test/deno.json", "plugins/omnishell/check-markup.ts", app],
		}).output();
		assert.equal(lint.code, 1, new TextDecoder().decode(lint.stderr));
		const findings: { path: string; message: string }[] = JSON.parse(new TextDecoder().decode(lint.stdout));
		assert.deepEqual(findings.filter(f => f.path.endsWith("away.html")), []);
		for (const hatch of ["interaction_deploy", "interaction_redeploy"]) {
			assert.ok(findings.some(f => f.path.endsWith("discover.html") &&
				f.message.includes(hatch + ".commands.deploy targeting #deploy-machine") &&
				f.message.includes("starts deferred work")), JSON.stringify(findings));
		}
		await Deno.writeTextFile(cfgPath, JSON.stringify(cfg));
		await Deno.writeTextFile(declarationPath, valid.replace(mapping, ',completion:{success:"missing",failure:"error"}'));
		await assert.rejects(() => materializeInteractions(app), /distinct success and failure states/);
		await Deno.writeTextFile(declarationPath, valid);
		const policyPath = join(shell, "callbacks/jump.js");
		const validPolicy = await Deno.readTextFile(policyPath);
		await Deno.writeTextFile(policyPath, "() => document.activeElement");
		await assert.rejects(
			() => materializeInteractions(app),
			/callback must be a confined function/,
		);
		await Deno.writeTextFile(policyPath, validPolicy);
		const markupPath = join(shell, "screens/discover.html");
		const markup = await Deno.readTextFile(markupPath);
		for (
			const [from, to, message] of [
				[
					"</section>",
					'<div class="date-picker"><input type="date"></div></section>',
					/formatted editor[\s\S]*use this inner HTML:[\s\S]*data-date-format="Y-m-d"[\s\S]*data-popover/,
				],
				[
					"</section>",
					'<button command="--notify" commandfor="missing-receiver" data-title="Saved">Notify</button></section>',
					/commandfor naming a notification region/,
				],
				[
					"</section>",
					'<ui-overlay-host><button>Global</button></ui-overlay-host></section>',
					/empty local queue/,
				],
				[
					">Cancel pin</button>",
					'>Cancel pin</button></ui-alert-dialog-close><ui-alert-dialog-close value="confirm"><button>Duplicate</button>',
					/distinct static source/,
				],
				[
					"</section>",
					'<div class="code-block"><button data-copy>Copy</button></div></section>',
					/single local pre > code/,
				],
				[
					"</section>",
					'<canvas data-chart-data="[]"></canvas></section>',
					/chart renderer/,
				],
				[
					"</section>",
					'<ol class="toaster"><li>Unmanaged</li></ol></section>',
					/empty queue/,
				],
				[
					"</section>",
					'<aside class="sidebar"></aside></section>',
					/sidebar requires/,
				],
				[
					">Profile</ui-command-item-text>",
					"><mark>Profile</mark></ui-command-item-text>",
					/plain text label/,
				],
				['filter="startsWith"', 'filter="words"', /Invalid static filter/],
				[
					'd="m3 12 9-9"',
					'tabindex="0" d="m3 12 9-9"',
					/decorative SVG shapes/,
				],
				['side-offset="8"', 'side-offset="far"', /attribute side-offset/],
				[
					'id="bc-popover-pin"',
					'commandfor="bc-sheet" id="bc-popover-pin"',
					/distinct static source/,
				],
				['id="pin-item"', 'id="other-item"', /distinct static source/],
				['id="pin-machine"', 'id="other-machine"', /same-screen machine/],
				["command-pin", "command-other", /machine handling command-pin/],
				[
					'<a href="#start">',
					'<button type="button">Open</button><a href="#start">',
					/local panel per trigger/,
				],
				['value="archive"', 'value="project"', /unique values/],
				['value="unpin"', 'value="pin"', /unique values/],
				[
					"<ui-menu-separator",
					"<ui-menu-group-label>Files</ui-menu-group-label><ui-menu-separator",
					/first child of its group/,
				],
				[
					"ui-menu-sub-content",
					"ui-menu-content",
					/Submenu requires one static local trigger/,
				],
				[
					'id="bc-group-pin"',
					'id="other-group-item"',
					/distinct static source/,
				],
				['id="toolbar-pin"', 'id="other-tool"', /distinct static source/],
				[
					'value="unused"',
					'value="pin"',
					/static text items with unique values/,
				],
				['popover="manual"', 'popover="auto"', /manual menu popover/],
			] as const
		) {
			const invalid = markup.replaceAll(from, to);
			assert.notEqual(invalid, markup);
			await Deno.writeTextFile(markupPath, invalid);
			await assert.rejects(() => materializeInteractions(app), message);
		}
		const summarySource = markup.replace(
			/<button[^>]*id="from-detail"[^>]*>[^<]*<\/button>/,
			"",
		).replace(
			"</summary>",
			'<button type="button" id="from-detail">Pin</button></summary>',
		);
		assert.notEqual(summarySource, markup);
		await Deno.writeTextFile(markupPath, summarySource);
		await assert.rejects(
			() => materializeInteractions(app),
			/distinct static source/,
		);
		const nestedSource = markup.replace(
			/<button[^>]*id="bc-popover-pin"[^>]*>Pin<\/button>/,
			(button) => '<div class="button-group">' + button + "</div>",
		);
		assert.notEqual(nestedSource, markup);
		await Deno.writeTextFile(markupPath, nestedSource);
		await assert.rejects(
			() => materializeInteractions(app),
			/distinct static source/,
		);
		const extraAction = markup.replace(
			"</ui-drawer-close>",
			'</ui-drawer-close><ui-drawer-close action id="save-copy"><button>Save copy</button></ui-drawer-close>',
		);
		assert.notEqual(extraAction, markup);
		await Deno.writeTextFile(markupPath, extraAction);
		await assert.rejects(
			() => materializeInteractions(app),
			/Unwired ui-drawer-close.*source: "save-copy"/,
		);
		const competing = markup.replace(
			'id="price"',
			'id="price" data-value="other"',
		);
		assert.notEqual(competing, markup);
		await Deno.writeTextFile(markupPath, competing);
		await assert.rejects(
			() => materializeInteractions(app),
			/conflicts with a declarative value binding/,
		);
		const conflict = markup.replace(
			/<button[^>]*aria-label="Show airports"[^>]*>/,
			(tag) => tag.replace('aria-expanded="false"', 'aria-expanded="{open}"'),
		);
		assert.notEqual(markup, conflict);
		await Deno.writeTextFile(markupPath, conflict);
		await assert.rejects(
			() => materializeInteractions(app),
			/presentation attribute aria-expanded conflicts with a binding/,
		);
		await Deno.remove(join(app, "booking.cue"));
		await Deno.writeTextFile(
			join(shell, "screens/discover.html"),
			'<section class="screen" data-screen="discover"></section>',
		);
		await materializeInteractions(app);
		await assert.rejects(
			() => Deno.stat(join(app, "program_native_components.cue")),
			Deno.errors.NotFound,
		);
		const removed = JSON.parse(
			await run("cue", ["export", ".", "-e", "code.capabilities.hatches"], app),
		);
		assert.deepEqual(removed, {});
	} finally {
		await browser.close();
		await Deno.remove(app, { recursive: true });
	}
});

Deno.test("menubar focus handles expire after each dispatch and mount", async () => {
	const bridge = await Deno.readTextFile(
		new URL(
			"../omnishell/components/basecoat/menubar-focus.js",
			import.meta.url,
		),
	);
	const browser = await chromium.launch();
	try {
		const page = await browser.newPage();
		await page.route("http://menubar.test/**", (route) =>
			route.fulfill(
				route.request().url().endsWith("/bridge.js")
					? { contentType: "application/javascript", body: bridge }
					: {
						contentType: "text/html",
						body:
							'<div class="menubar"><div><button role="menuitem">First</button></div></div><div class="menubar"><div><button role="menuitem">Second</button></div></div>',
					},
			));
		await page.goto("http://menubar.test/");
		const results = await page.evaluate(async () => {
			const url = "/bridge.js";
			const { moveMenubarFocus } = await import(url);
			const [first, second] = document.querySelectorAll<HTMLButtonElement>(
				"button",
			);
			const mount = new AbortController();
			const call = (
				button: HTMLButtonElement,
				signal: AbortSignal,
				choose: (
					key: string,
					rtl: boolean,
					current: symbol,
					items: readonly symbol[],
				) => unknown,
			) => {
				const event = new KeyboardEvent("keydown", {
					key: "ArrowRight",
					cancelable: true,
				});
				moveMenubarFocus(
					button.closest(".menubar"),
					signal,
					event,
					button,
					[button],
					(node: HTMLButtonElement) => !node.disabled,
					choose,
				);
				return event.defaultPrevented;
			};
			let retained: symbol;
			const firstHandled = call(
				first,
				mount.signal,
				(_key, _rtl, current) => retained = current,
			);
			const replay = (button: HTMLButtonElement, signal: AbortSignal) => {
				try {
					call(button, signal, () => retained);
				} catch (error) {
					return (error as Error).message;
				}
				return "accepted";
			};
			const sibling = replay(second, mount.signal);
			const nextEvent = replay(first, mount.signal);
			mount.abort();
			const retired = call(first, mount.signal, () => {
				throw Error("retired policy ran");
			});
			const nextMount = replay(second, new AbortController().signal);
			return {
				firstHandled,
				sibling,
				nextEvent,
				retired,
				nextMount,
				focused: document.activeElement?.textContent,
			};
		});
		const rejected = "Menubar focus needs a handle from this key event";
		assert.deepEqual(results, {
			firstHandled: true,
			sibling: rejected,
			nextEvent: rejected,
			retired: false,
			nextMount: rejected,
			focused: "First",
		});
	} finally {
		await browser.close();
	}
});
