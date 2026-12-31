import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseHTML } from "npm:linkedom@0.18.4";
import { interactionSchema } from "./interaction-schema.ts";
import { controlCodecURL, materializeSDKComponents, syncSDKStyles } from "./sdk-components.ts";

const runtime = fileURLToPath(new URL("../omnishell", import.meta.url));
const screen =
	`<section class="screen" data-screen="compose"><ui-token-input id="composer"><ui-token-input-editor aria-label="Message"></ui-token-input-editor><template><ui-token-input-token data-kind="{kind}"><strong data-text="{label}"></strong><small data-text="{badge}"></small><ui-token-input-token-remove aria-label="Remove {label}"></ui-token-input-token-remove></ui-token-input-token></template><ui-trigger-menu id="mentions"><ui-trigger-menu-content><ui-trigger-menu-list><div data-live="people"><template data-item><ui-trigger-menu-item></ui-trigger-menu-item></template></div></ui-trigger-menu-list></ui-trigger-menu-content></ui-trigger-menu></ui-token-input></section>`;

const entities = {
	people: {
		table: "people",
		durability: "tab",
		fields: ["id", "label", "badge"].map((name) => ({ name, type: "string" })),
	},
	draft: {
		table: "draft",
		durability: "tab",
		fields: [{ name: "id", type: "string" }, {
			name: "content",
			type: "string",
		}],
		seed: [{ id: "main", content: "[]" }],
	},
	interaction_message_state: {
		table: "interaction_message_state",
		durability: "tab",
		fields: [{ name: "id", type: "string" }, { name: "phase", type: "string" }],
		seed: [{ id: "main", phase: "ready" }],
	},
};

const declaration = {
	name: "message",
	kind: "token-editor",
	state: { table: "interaction_message_state", id: "main" },
	screen: "compose",
	element: "composer",
	dom: {
		profile: "ui-sdk/token-editor-v1",
		opaque: [{ root: "composer", part: "ui-token-input-editor" }],
	},
	options: { table: "people" },
	output: { table: "draft", id: "main", field: "content" },
	mentions: {
		element: "mentions",
		filter: { src: "shell/callbacks/people.js" },
		char: "@",
		type: "person",
		limit: 7,
	},
};

async function fixture(
	source = "(item, query) => item.label.toLowerCase().startsWith(query)",
) {
	const root = await Deno.makeTempDir();
	const app = join(root, "app");
	await Deno.mkdir(join(app, "shell/screens"), { recursive: true });
	await Deno.mkdir(join(app, "shell/callbacks"), { recursive: true });
	await Deno.writeTextFile(
		join(app, "mise.local.toml"),
		`[tools]\n"github:bonisoft3/omnishell" = "path:${runtime}"\n`,
	);
	const trust = await new Deno.Command("mise", {
		args: ["trust", "-q", app],
		cwd: app,
		stdout: "piped",
		stderr: "piped",
	}).output();
	assert.equal(trust.success, true, new TextDecoder().decode(trust.stderr));
	await Deno.writeTextFile(join(app, "shell/screens/compose.html"), screen);
	await Deno.writeTextFile(
		join(app, "shell/screens/compose.css"),
		'@charset "UTF-8";\n@import "shared/theme.css";\n.screen { color: var(--ink); }\n',
	);
	await Deno.writeTextFile(join(app, "shell/callbacks/people.js"), source);
	await Deno.writeTextFile(
		join(app, "ir.html"),
		"<html><body><main></main></body></html>",
	);
	return { root, app };
}

Deno.test("token editor materialization copies the runtime, binds bounded authored rows, and is idempotent", async () => {
	const subject = await fixture();
	try {
		await materializeSDKComponents(
			subject.app,
			{ message: declaration },
			entities,
		);
		const files = [
			"shell/screens/compose.html",
			"shell/hatches/interaction_message.js",
			"shell/hatches/ui-sdk-runtime.js",
			"ir.html",
			"shell/shared/ui-sdk.css",
			"shell/screens/compose.css",
		];
		const first = await Promise.all(
			files.map((file) => Deno.readTextFile(join(subject.app, file))),
		);
		assert.equal(
			first[4],
			await Deno.readTextFile(join(runtime, "components/ui-sdk/runtime.css")),
		);
		assert.equal(
			first[5],
			'@charset "UTF-8";\n/* pronto:ui-sdk-style */\n@import url("shared/ui-sdk.css");\n@import "shared/theme.css";\n.screen { color: var(--ink); }\n',
		);
		const document = parseHTML(first[0]).document;
		assert.deepEqual(
			[...document.querySelectorAll("[data-ui-sdk-style]")].map((element) =>
				element.id
			),
			["composer"],
		);
		assert.match(first[0], /data-filter="limit=7"/);
		assert.match(first[0], /data-order="id\.asc"/);
		assert.match(first[0], /id="interaction-message-commit"/);
		assert.match(first[0], /id="interaction-message-error"/);
		assert.match(first[0], /data-live="interaction_message_state"/);
		assert.match(first[0], /data-filter="id=eq\.main"/);
		assert.match(
			first[1],
			/import \{mountPackage\} from '\.\/ui-sdk-runtime\.js'/,
		);
		assert.match(first[1], /"name":"message"/);
		assert.match(first[1], /"limit":7/);
		assert.match(first[2], /mountPackage/);
		assert.equal((first[3].match(/id="interaction_message"/g) ?? []).length, 1);
		await materializeSDKComponents(
			subject.app,
			{ message: declaration },
			entities,
		);
		assert.deepEqual(
			await Promise.all(
				files.map((file) => Deno.readTextFile(join(subject.app, file))),
			),
			first,
		);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("specialized SDK roots and template parts cannot redirect their owner or target", async () => {
	const subject = await fixture();
	const file = join(subject.app, "shell/screens/compose.html");
	try {
		for (
			const tag of [
				"ui-token-input",
				"ui-token-input-editor",
				"ui-token-input-token",
				"ui-token-input-token-remove",
				"ui-trigger-menu",
				"ui-trigger-menu-content",
				"ui-trigger-menu-item",
			]
		) {
			for (const attribute of ["for", "as-child"]) {
				const markup = screen.replace(
					new RegExp(`<${tag}(?=[ >])`),
					`<${tag} ${attribute}="foreign-owner"`,
				);
				await Deno.writeTextFile(file, markup);
				await assert.rejects(
					() =>
						materializeSDKComponents(
							subject.app,
							{ message: declaration },
							entities,
						),
					new RegExp(`does not support ${tag} attribute ${attribute}`),
				);
				assert.equal(await Deno.readTextFile(file), markup);
			}
		}
		for (const attribute of ["for", "as-child"]) {
			const markup = calendarScreen.replace(
				"<ui-calendar ",
				`<ui-calendar ${attribute}="foreign-owner" `,
			);
			await Deno.writeTextFile(file, markup);
			await assert.rejects(
				() =>
					materializeSDKComponents(subject.app, { travel: calendar }, entities),
				new RegExp(`does not support ui-calendar attribute ${attribute}`),
			);
			assert.equal(await Deno.readTextFile(file), markup);
		}
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("removing SDK declarations clears only generated style imports and markers across screens", async () => {
	const subject = await fixture();
	const removeMarkup = async (name: string) => {
		const file = join(subject.app, `shell/screens/${name}.html`);
		const document = parseHTML(await Deno.readTextFile(file)).document;
		const root = document.querySelector("ui-token-input")!;
		const replacement = document.createElement("div");
		for (const attribute of root.attributes) {
			replacement.setAttribute(attribute.name, attribute.value);
		}
		root.replaceWith(replacement);
		await Deno.writeTextFile(file, document.toString());
	};
	try {
		const originalCss =
			(await Deno.readTextFile(join(subject.app, "shell/screens/compose.css")))
				.replace(
					'@import "shared/theme.css";',
					'@import "shared/theme.css";\n@import "./shared/ui-sdk.css";\n/* @import url("shared/ui-sdk.css"); */',
				);
		const originalHtml = screen.replace(
			"</section>",
			'<div id="authored" data-ui-sdk-style></div></section>',
		);
		for (const name of ["compose", "archive"]) {
			await Deno.writeTextFile(
				join(subject.app, `shell/screens/${name}.css`),
				originalCss,
			);
			await Deno.writeTextFile(
				join(subject.app, `shell/screens/${name}.html`),
				originalHtml.replace('data-screen="compose"', `data-screen="${name}"`),
			);
		}
		const archive = { ...declaration, screen: "archive" };
		await materializeSDKComponents(subject.app, {
			message: declaration,
			archive,
		}, entities);
		for (const name of ["compose", "archive"]) {
			const css = await Deno.readTextFile(
				join(subject.app, `shell/screens/${name}.css`),
			);
			assert.equal((css.match(/pronto:ui-sdk-style/g) ?? []).length, 1);
			assert.match(
				css,
				/pronto:ui-sdk-style \*\/\n@import url\("shared\/ui-sdk.css"\);/,
			);
		}
		await assert.rejects(
			() => materializeSDKComponents(subject.app, { archive }, entities),
			/no declared interaction owner/,
		);
		await removeMarkup("compose");
		await materializeSDKComponents(subject.app, { archive }, entities);
		assert.equal(
			await Deno.readTextFile(join(subject.app, "shell/screens/compose.css")),
			originalCss,
		);
		assert.match(
			await Deno.readTextFile(join(subject.app, "shell/screens/archive.css")),
			/pronto:ui-sdk-style/,
		);
		assert.doesNotMatch(
			await Deno.readTextFile(join(subject.app, "shell/screens/compose.html")),
			/data-ui-sdk-style-generated/,
		);
		await assert.rejects(
			() => materializeSDKComponents(subject.app, {}, entities),
			/no declared interaction owner/,
		);
		await removeMarkup("archive");
		await materializeSDKComponents(subject.app, {}, entities);
		for (const name of ["compose", "archive"]) {
			assert.equal(
				await Deno.readTextFile(join(subject.app, `shell/screens/${name}.css`)),
				originalCss,
			);
			const html = await Deno.readTextFile(
				join(subject.app, `shell/screens/${name}.html`),
			);
			assert.doesNotMatch(html, /data-ui-sdk-style-generated/);
			assert.deepEqual(
				[...parseHTML(html).document.querySelectorAll("[data-ui-sdk-style]")]
					.map((root) => root.id),
				["authored"],
			);
		}
		await materializeSDKComponents(subject.app, {}, entities);
		assert.equal(
			await Deno.readTextFile(join(subject.app, "shell/screens/archive.css")),
			originalCss,
		);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("token editor materialization admits its seeded output through a bounded hidden read", async () => {
	const subject = await fixture();
	const outputId = "draft key/1";
	const declared = {
		...declaration,
		output: { ...declaration.output, id: outputId },
	};
	const declaredEntities = structuredClone(entities);
	declaredEntities.draft.seed = [{ id: outputId, content: "[]" }];
	try {
		await materializeSDKComponents(
			subject.app,
			{ message: declared },
			declaredEntities,
		);
		const markup = await Deno.readTextFile(
			join(subject.app, "shell/screens/compose.html"),
		);
		const admission = markup.match(/<div[^>]*data-live="draft"[^>]*><\/div>/)
			?.[0];
		assert.ok(admission);
		assert.match(admission, /hidden/);
		assert.match(admission, /data-token-editor-generated="message"/);
		assert.match(admission, /data-filter="id=eq\.draft%20key%2F1&limit=1"/);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("token editor materialization updates its emitted limit but refuses an authored mismatch", async () => {
	const subject = await fixture();
	const next = {
		...declaration,
		mentions: { ...declaration.mentions, limit: 12 },
	};
	try {
		await materializeSDKComponents(
			subject.app,
			{ message: declaration },
			entities,
		);
		await materializeSDKComponents(subject.app, { message: next }, entities);
		const generated = await Deno.readTextFile(
			join(subject.app, "shell/screens/compose.html"),
		);
		assert.match(generated, /data-filter="limit=12"/);
		assert.match(generated, /data-token-editor-filter="limit=12"/);
		assert.match(
			await Deno.readTextFile(
				join(subject.app, "shell/hatches/interaction_message.js"),
			),
			/"limit":12/,
		);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
	const authored = await fixture();
	try {
		const file = join(authored.app, "shell/screens/compose.html");
		await Deno.writeTextFile(
			file,
			(await Deno.readTextFile(file)).replace(
				'data-live="people"',
				'data-live="people" data-filter="limit=3"',
			),
		);
		await assert.rejects(
			() =>
				materializeSDKComponents(
					authored.app,
					{ message: declaration },
					entities,
				),
			/list must match the declared limit and id\.asc order/,
		);
	} finally {
		await Deno.remove(authored.root, { recursive: true });
	}
});

Deno.test("token editor materialization rejects callbacks with ambient authority", async () => {
	const subject = await fixture("() => fetch('/people')");
	try {
		await assert.rejects(
			() =>
				materializeSDKComponents(
					subject.app,
					{ message: declaration },
					entities,
				),
			/confined function; received arrow, references fetch/,
		);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("token editor materialization rejects a callback symlink that crosses the app boundary", async () => {
	const subject = await fixture();
	try {
		const outside = join(dirname(subject.app), "outside.js");
		await Deno.writeTextFile(outside, "(item, query) => true");
		const callback = join(subject.app, declaration.mentions.filter.src);
		await Deno.remove(callback);
		await Deno.symlink(outside, callback);
		await assert.rejects(
			() =>
				materializeSDKComponents(
					subject.app,
					{ message: declaration },
					entities,
				),
			/callback must stay inside the app/,
		);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("SDK combobox shares the bridge and admission but requires its declared dialog", async () => {
	const subject = await fixture();
	const combo = {
		...declaration,
		kind: "sdk-combobox",
		dom: {
			profile: "ui-sdk/combobox-dialog-v1",
			opaque: [],
			effects: {
				focus: [{ root: "chooser" }],
				presentation: [{ root: "picker" }],
			},
		},
		element: "picker",
		dialog: { element: "chooser" },
		options: {
			table: "people",
			filter: { src: "shell/callbacks/people.js" },
			limit: 7,
		},
	};
	const rows = {
		...entities,
		draft: { ...entities.draft, seed: [{ id: "main", content: "" }] },
	};
	const html =
		'<section class="screen" data-screen="compose"><ui-dialog id="chooser"><ui-dialog-trigger><button>Choose</button></ui-dialog-trigger><ui-dialog-backdrop hidden></ui-dialog-backdrop><ui-dialog-content><ui-dialog-title>Choose a reviewer</ui-dialog-title><ui-combobox id="picker"><ui-combobox-label>Reviewer</ui-combobox-label><ui-combobox-input><input></ui-combobox-input><ui-combobox-content><ui-combobox-empty>No match</ui-combobox-empty><ui-combobox-list data-live="people"><template data-item><ui-combobox-item value="{id}" label="{label}"></ui-combobox-item></template></ui-combobox-list></ui-combobox-content></ui-combobox><ui-dialog-close><button>Done</button></ui-dialog-close></ui-dialog-content></ui-dialog></section>';
	try {
		for (
			const tag of [
				"ui-dialog",
				"ui-dialog-trigger",
				"ui-dialog-content",
				"ui-dialog-close",
				"ui-combobox",
				"ui-combobox-input",
				"ui-combobox-item",
			]
		) {
			for (const attribute of ["for", "as-child"]) {
				const markup = html.replace(
					new RegExp(`<${tag}(?=[ >])`),
					`<${tag} ${attribute}="foreign-owner"`,
				);
				const file = join(subject.app, "shell/screens/compose.html");
				await Deno.writeTextFile(file, markup);
				await assert.rejects(
					() => materializeSDKComponents(subject.app, { message: combo }, rows),
					new RegExp(`does not support ${tag} attribute ${attribute}`),
				);
				assert.equal(await Deno.readTextFile(file), markup);
			}
		}
		await Deno.writeTextFile(
			join(subject.app, "shell/screens/compose.html"),
			html,
		);
		await materializeSDKComponents(subject.app, { message: combo }, rows);
		const generated = await Deno.readTextFile(
			join(subject.app, "shell/hatches/interaction_message.js"),
		);
		assert.match(generated, /"kind":"sdk-combobox"/);
		await assert.rejects(
			() =>
				materializeSDKComponents(subject.app, {
					message: { ...combo, output: { ...combo.output, field: "id" } },
				}, rows),
			/non-key string field/,
		);
		assert.doesNotMatch(generated, /"filter":"shell\/callbacks/);
		await assert.rejects(
			() =>
				materializeSDKComponents(subject.app, {
					message: combo,
					duplicate: { ...combo, output: { ...combo.output, id: "other" } },
				}, rows),
			/already owned/,
		);
		assert.match(generated, /"dialog":\{"element":"chooser"\}/);
		assert.match(
			generated,
			/"binding":\{"table":"draft","key":"main","field":"content"\}/,
		);
		const emitted = await Deno.readTextFile(
			join(subject.app, "shell/screens/compose.html"),
		);
		assert.deepEqual(
			[...parseHTML(emitted).document.querySelectorAll("[data-ui-sdk-style]")]
				.map((element) => element.id),
			["chooser"],
		);
		assert.match(emitted, /data-live="draft"/);
		assert.match(emitted, /change@interaction-message-commit/);
		assert.match(emitted, /data-host-modal="interaction_message"/);
		assert.equal(
			(emitted.match(/data-host-dom="interaction_message"/g) ?? []).length,
			2,
		);
		await materializeSDKComponents(subject.app, { message: combo }, rows);
		assert.equal(
			await Deno.readTextFile(join(subject.app, "shell/screens/compose.html")),
			emitted,
		);
		await Deno.writeTextFile(
			join(subject.app, "shell/screens/compose.html"),
			html.replace("<ui-dialog-content>", "<div>").replace(
				"</ui-dialog-content>",
				"</div>",
			),
		);
		await assert.rejects(
			() => materializeSDKComponents(subject.app, { message: combo }, rows),
			/declared dialog content/,
		);
		await Deno.writeTextFile(
			join(subject.app, "shell/screens/compose.html"),
			html.replace("<input>", ""),
		);
		await assert.rejects(
			() => materializeSDKComponents(subject.app, { message: combo }, rows),
			/ui-combobox-input input/,
		);
		await Deno.writeTextFile(
			join(subject.app, "shell/screens/compose.html"),
			html.replace("<ui-combobox id=", "<ui-combobox multiple id="),
		);
		await assert.rejects(
			() => materializeSDKComponents(subject.app, { message: combo }, rows),
			/single selection/,
		);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("SDK declarations add their stylesheet to route, SSR and build assets without changing authored shared lists", async () => {
	for (
		const kind of [
			"token-editor",
			"sdk-combobox",
			"sdk-calendar",
			"sdk-control",
		]
	) {
		for (const explicit of [false, true]) {
			const authored = [
				"shell/shared/theme.css",
				...(explicit ? ["shell/shared/ui-sdk.css"] : []),
			];
			const component = {
				kind,
				screen: "compose",
				element: "composer",
				output: { table: "draft", id: "main", field: "content" },
				...(kind === "sdk-control"
					? { control: "checkbox" }
					: kind === "sdk-calendar"
					? {
						calendar: {
							mode: "range",
							today: "2026-10-17",
							month: "2026-10",
							locale: "en-US",
							timeZone: "UTC",
							weekStartsOn: 1,
						},
					}
					: kind === "token-editor"
					? {
						options: { table: "people" },
						mentions: {
							element: "mentions",
							filter: { src: "shell/callbacks/people.js" },
						},
					}
					: {
						options: {
							table: "people",
							filter: { src: "shell/callbacks/people.js" },
						},
						dialog: { element: "chooser" },
					}),
			};
			const source = `package test
import "github.com/bonisoft3/pronto"
app: pronto.#App & {
 meta: {name: "sdk-delivery", description: "SDK stylesheet delivery", ir: sha256: "", targets: [], clocks: [], decisions: {}, tests: {}}
 state: {entities: {}, pipelines: {}}
 capabilities: {hatches: {}, vendored: {}}
 surface: {
  screens: {
   compose: {title: "Compose", route: "/", ssr: "ssr", markup: "<main></main>", reads: [], forms: [], states: [], files: shared: ${
				JSON.stringify(authored)
			}}
   plain: {title: "Plain", route: "/plain", markup: "<main></main>", reads: [], forms: [], states: [], files: shared: ["shell/shared/theme.css"]}
  }
  interactions: message: ${JSON.stringify(component)}
  handlers: {}, flows: {}
 }
}
terminal: (pronto.#DefaultTerminal & {code: app}).out
out: {hatches: app.capabilities.hatches, hostDom: (pronto.#shellConfig & {code: app}).out.hostDom, authored: app.surface.screens.compose.files.shared, screens: terminal.surface.screens, shared: terminal.surface.shared, statics: [for s in terminal.surface.statics if s.file == "shell/shared/ui-sdk.css" {s}], routes: (pronto.#shellConfig & {code: app}).out.routes}
`;
			const child = new Deno.Command("cue", {
				args: ["export", "-", "-e", "out", "--out", "json"],
				cwd: fileURLToPath(new URL("../..", import.meta.url)),
				stdin: "piped",
				stdout: "piped",
				stderr: "piped",
			}).spawn();
			const writer = child.stdin.getWriter();
			await writer.write(new TextEncoder().encode(source));
			await writer.close();
			const result = await child.output();
			assert.equal(
				result.success,
				true,
				new TextDecoder().decode(result.stderr),
			);
			const emitted = JSON.parse(new TextDecoder().decode(result.stdout));
			const dom = emitted.hostDom.interaction_message.dom;
			const assets = JSON.parse(
				await Deno.readTextFile(
					new URL(
						"../omnishell/components/ui-sdk/asset-manifest.json",
						import.meta.url,
					),
				),
			);
			const files = kind === "sdk-control"
				? assets.controls.checkbox.files
				: assets.runtime;
			assert.deepEqual(emitted.hatches.interaction_message.files, [
				"shell/hatches/interaction_message.js",
				...files.map((file: string) =>
					`shell/hatches/${
						file === "runtime.js"
							? "ui-sdk-runtime.js"
							: file === "control-runtime.js"
							? "ui-sdk-control-runtime.js"
							: file
					}`
				),
			]);
			assert.equal(
				dom.profile,
				kind === "token-editor"
					? "ui-sdk/token-editor-v1"
					: kind === "sdk-control"
					? "ui-sdk/control-checkbox-v1"
					: kind === "sdk-calendar"
					? "ui-sdk/calendar-v1"
					: "ui-sdk/combobox-dialog-v1",
			);
			assert.deepEqual(
				dom.opaque,
				kind === "token-editor"
					? [{ root: "composer", part: "ui-token-input-editor" }]
					: kind === "sdk-calendar"
					? [{ root: "composer" }]
					: [],
			);
			assert.deepEqual(dom.effects.output, [{
				...component.output,
				bridge: "interaction-message-commit",
			}]);
			assert(dom.effects.document.includes("ui-sdk-shared-styles"));
			const expected = ["shell/shared/theme.css", "shell/shared/ui-sdk.css"];
			assert.deepEqual(emitted.authored, authored);
			assert.deepEqual(emitted.shared, expected);
			assert.deepEqual(
				emitted.screens.find((screen: { name: string }) =>
					screen.name === "compose"
				).shared,
				expected,
			);
			assert.deepEqual(
				emitted.routes.find((route: { screen: string }) =>
					route.screen === "compose"
				).files.shared,
				expected,
			);
			assert.equal(
				emitted.routes.find((route: { screen: string }) =>
					route.screen === "compose"
				).ssr,
				"ssr",
			);
			assert.deepEqual(
				emitted.routes.find((route: { screen: string }) =>
					route.screen === "plain"
				).files.shared,
				["shell/shared/theme.css"],
			);
			assert.deepEqual(emitted.statics, [{
				file: "shell/shared/ui-sdk.css",
				target: "/srv/shell/shared/ui-sdk.css",
				watch: true,
			}]);
		}
	}
});

Deno.test("SDK generation refuses opaque bindings, dynamic ownership, and unsupported popup effects", async () => {
	const subject = await fixture();
	try {
		for (
			const [html, error] of [
				[
					screen.replace(
						"</ui-token-input-editor>",
						'<span data-text="{label}"></span></ui-token-input-editor>',
					),
					/conflicts with binding/,
				],
				[
					screen.replace(
						'<ui-token-input id="composer">',
						'<ui-token-input id="composer" data-live="draft">',
					),
					/static roots/,
				],
				[
					screen.replace(
						"<ui-trigger-menu-content>",
						'<ui-trigger-menu-content container="body">',
					),
					/unsupported|does not support popup override container/,
				],
			] as const
		) {
			await Deno.writeTextFile(
				join(subject.app, "shell/screens/compose.html"),
				html,
			);
			await assert.rejects(
				() =>
					materializeSDKComponents(
						subject.app,
						{ message: declaration },
						entities,
					),
				error,
			);
		}
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

const calendar = {
	name: "travel",
	kind: "sdk-calendar",
	screen: "compose",
	element: "travel-calendar",
	state: { table: "interaction_travel_state", id: "main" },
	output: { table: "draft", id: "main", field: "content" },
	calendar: {
		mode: "range",
		today: "2026-10-17",
		month: "2026-10",
		locale: "en-US",
		timeZone: "UTC",
		weekStartsOn: 1,
		maxDays: 7,
	},
	dom: { profile: "ui-sdk/calendar-v1", opaque: [{ root: "travel-calendar" }] },
};
const calendarScreen =
	'<section class="screen" data-screen="compose"><ui-calendar id="travel-calendar" aria-label="Travel dates"></ui-calendar></section>';

Deno.test("calendar materialization needs only a tab output, admits it through the shared machine, and owns no authored descendants", async () => {
	const subject = await fixture();
	const rows = {
		draft: {
			...entities.draft,
			seed: [{ id: "main", content: '["2026-10-18","2026-10-22"]' }],
		},
	};
	try {
		await Deno.writeTextFile(
			join(subject.app, "shell/screens/compose.html"),
			calendarScreen,
		);
		await Deno.writeTextFile(
			join(subject.app, "program.cue"),
			'package app\nimport "github.com/bonisoft3/pronto"\n',
		);
		await interactionSchema(subject.app, { travel: calendar }, rows);
		const schema = await Deno.readTextFile(
			join(subject.app, "program_interactions.cue"),
		);
		assert.match(schema, /interaction_travel_state/);
		assert.doesNotMatch(schema, /Options|draft:/);
		await materializeSDKComponents(subject.app, { travel: calendar }, rows);
		const file = join(subject.app, "shell/screens/compose.html");
		const generated = await Deno.readTextFile(file);
		const document = parseHTML(generated).document;
		assert.equal(document.querySelector("ui-calendar")!.children.length, 0);
		assert.equal(
			document.querySelector("[data-ui-sdk-style]")!.id,
			"travel-calendar",
		);
		assert.equal(
			document.querySelector('[data-live="draft"]')!.getAttribute(
				"data-filter",
			),
			"id=eq.main&limit=1",
		);
		assert.match(generated, /change@interaction-travel-commit/);
		const hatch = await Deno.readTextFile(
			join(subject.app, "shell/hatches/interaction_travel.js"),
		);
		assert.match(hatch, /callbacks=\{\}/);
		assert.match(hatch, /"kind":"sdk-calendar"/);
		assert.match(hatch, /"maxDays":7/);
		await materializeSDKComponents(subject.app, { travel: calendar }, rows);
		assert.equal(await Deno.readTextFile(file), generated);
		for (
			const value of [
				'["2026-10-18"]',
				'["2026-02-30","2026-03-02"]',
				'["2026-10-18","2026-10-30"]',
			]
		) {
			await assert.rejects(
				() =>
					materializeSDKComponents(subject.app, { travel: calendar }, {
						draft: { ...rows.draft, seed: [{ id: "main", content: value }] },
					}),
				/Invalid calendar range/,
			);
		}
		for (
			const [markup, error] of [
				[
					calendarScreen.replace(
						"</ui-calendar>",
						"<span>Authored</span></ui-calendar>",
					),
					/empty calendar root/,
				],
				[
					calendarScreen.replace("aria-label=", 'mode="single" aria-label='),
					/configuration belongs in its declaration/,
				],
				[
					calendarScreen.replace(
						"aria-label=",
						'data-live="draft" aria-label=',
					),
					/static roots/,
				],
			] as const
		) {
			await Deno.writeTextFile(file, markup);
			await assert.rejects(
				() => materializeSDKComponents(subject.app, { travel: calendar }, rows),
				error,
			);
		}
		await Deno.writeTextFile(file, calendarScreen);
		await assert.rejects(
			() =>
				materializeSDKComponents(subject.app, { travel: calendar }, {
					draft: { ...rows.draft, durability: "server" },
				}),
			/requires declared tab/,
		);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

const controlCases = {
	checkbox: {
		value: false,
		body: "<ui-checkbox-indicator>✓</ui-checkbox-indicator>",
	},
	switch: { value: false, body: "<ui-switch-thumb></ui-switch-thumb>" },
	toggle: { value: false, body: "<button>Toggle</button>" },
	"radio-group": {
		value: "a",
		body: '<ui-radio value="a">A</ui-radio><ui-radio value="b">B</ui-radio>',
	},
	"segmented-control": {
		value: "a",
		body: '<ui-segmented-control-item value="a">A</ui-segmented-control-item>',
	},
	tabs: {
		value: "a",
		body:
			'<ui-tabs-list><ui-tabs-tab value="a"><button>A</button></ui-tabs-tab></ui-tabs-list><ui-tabs-panel value="a"><p data-text="{label}"></p><button id="application-action">Action</button></ui-tabs-panel>',
	},
	accordion: {
		value: [],
		body:
			'<ui-accordion-item value="a"><ui-accordion-trigger><button>A</button></ui-accordion-trigger><ui-accordion-panel><p>Body</p></ui-accordion-panel></ui-accordion-item>',
	},
	collapsible: {
		value: false,
		body:
			"<ui-collapsible-trigger><button>Expand</button></ui-collapsible-trigger><ui-collapsible-panel><p>Body</p></ui-collapsible-panel>",
	},
	"number-input": {
		value: 3,
		body: "<ui-number-input-control><input></ui-number-input-control>",
	},
	slider: {
		value: 20,
		body:
			"<ui-slider-value></ui-slider-value><ui-slider-control><ui-slider-track><ui-slider-range></ui-slider-range></ui-slider-track><ui-slider-thumb></ui-slider-thumb></ui-slider-control>",
	},
	rating: { value: 3, body: "" },
	pagination: {
		value: 1,
		body:
			"<ui-pagination-list><template><ui-pagination-item><ui-pagination-link><button>Page</button></ui-pagination-link></ui-pagination-item></template></ui-pagination-list>",
	},
	input: { value: "", body: '<input id="authored-input">' },
	textarea: { value: "", body: "<textarea></textarea>" },
	"password-input": {
		value: "",
		body:
			"<input><ui-password-input-toggle><button>Show</button></ui-password-input-toggle>",
	},
	"otp-input": {
		value: "",
		body:
			"<ui-otp-input-control><input></ui-otp-input-control><ui-otp-input-slot index=0></ui-otp-input-slot>",
	},
	listbox: {
		value: null,
		body:
			'<div data-live="people" data-filter="limit=40"><template data-item><ui-listbox-item value="{id}"><span data-text="{label}"></span></ui-listbox-item></template></div>',
	},
	select: {
		value: null,
		body:
			'<ui-select-trigger><button><ui-select-value>Choose</ui-select-value></button></ui-select-trigger><ui-select-content hidden><ui-select-list data-live="people" data-filter="limit=40"><template data-item><ui-select-item value="{id}"><span data-text="{label}"></span></ui-select-item></template></ui-select-list></ui-select-content>',
	},
	progress: {
		value: 40,
		body:
			"<ui-progress-value></ui-progress-value><ui-progress-track><ui-progress-indicator></ui-progress-indicator></ui-progress-track>",
	},
	meter: {
		value: 40,
		body:
			"<ui-meter-value></ui-meter-value><ui-meter-track><ui-meter-indicator></ui-meter-indicator></ui-meter-track>",
	},
};

async function exportedControls(changes: Record<string, unknown> = {}) {
	const controls = Object.fromEntries(
		Object.keys(controlCases).map((control) => {
			const name = control.replaceAll("-", "_");
			return [name, {
				kind: "sdk-control",
				control,
				screen: "compose",
				element: `control-${control}`,
				[control === "progress" || control === "meter" ? "input" : "output"]: {
					table: "draft",
					id: name,
					field: "content",
				},
				...(changes[control] as object ?? {}),
			}];
		}),
	);
	return exportedSDKComponents(controls);
}

async function exportedSDKComponents(components: Record<string, unknown>) {
	const source = `package pronto\nvalues: {${
		Object.entries(components).map(([name, spec]) =>
			`${name}: #InteractionComponent & {name: ${JSON.stringify(name)}, ${
				JSON.stringify(spec).slice(1, -1)
			}}`
		).join("\n")
	}}`;
	const child = new Deno.Command("cue", {
		args: [
			"export",
			fileURLToPath(new URL("./interaction-components.cue", import.meta.url)),
			fileURLToPath(new URL("./sdk-control-profiles.cue", import.meta.url)),
			"-",
			"-e",
			"values",
			"--out",
			"json",
		],
		stdin: "piped",
		stdout: "piped",
		stderr: "piped",
	}).spawn();
	const writer = child.stdin.getWriter();
	await writer.write(new TextEncoder().encode(source));
	await writer.close();
	const result = await child.output();
	if (!result.success) throw Error(new TextDecoder().decode(result.stderr));
	return JSON.parse(new TextDecoder().decode(result.stdout));
}

Deno.test("control registry generates the exact closed CUE catalog and read/write capabilities for all twenty families", async () => {
	const { controlProfiles } = await import(
		"../omnishell/components/ui-sdk/src/control-profiles.js"
	);
	const { controlProfilesCue } = await import("./sdk-control-profiles.ts");
	assert.equal(
		await Deno.readTextFile(
			new URL("./sdk-control-profiles.cue", import.meta.url),
		),
		controlProfilesCue(
			controlProfiles,
			JSON.parse(
				await Deno.readTextFile(
					new URL(
						"../omnishell/components/ui-sdk/asset-manifest.json",
						import.meta.url,
					),
				),
			),
			(await import("../omnishell/components/ui-sdk/src/native-controls.js")).localControls,
			(await import("../omnishell/components/ui-sdk/src/native-controls.js")).repeatedControls,
		),
	);
	const controls = await exportedControls();
	assert.equal(Object.keys(controls).length, 20);
	for (const component of Object.values(controls) as any[]) {
		assert.deepEqual(component.config, {});
		assert.equal(
			component.dom.profile,
			`ui-sdk/control-${component.control}-v1`,
		);
		assert.deepEqual(
			component.dom.effects.output,
			component.output
				? [{
					...component.output,
					bridge: `interaction-${component.name}-commit`,
				}]
				: [],
		);
		if (component.input) assert.equal(component.state, undefined);
	}
	for (
		const changes of [
			{ checkbox: { control: "unsupported" } },
			{
				checkbox: {
					input: { table: "draft", id: "checkbox", field: "content" },
				},
			},
			{
				progress: {
					output: { table: "draft", id: "progress", field: "content" },
				},
			},
			{ checkbox: { config: { unknown: true } } },
			{ checkbox: { config: { disabled: "yes" } } },
			{ checkbox: { dom: { opaque: [{ root: "other" }] } } },
			{ rating: { dom: { opaque: [{ many: true }] } } },
			{ checkbox: { dom: { effects: { presentation: [{ part: "*" }] } } } },
		]
	) await assert.rejects(() => exportedControls(changes));
});

Deno.test("twenty controls materialize from one registry preserving authored IVM rows and omitting readonly write bridges", async () => {
	const subject = await fixture();
	const { controlProfiles } = await import(
		"../omnishell/components/ui-sdk/src/control-profiles.js"
	);
	const controls = await exportedControls();
	const rows = {
		...entities,
		draft: {
			...entities.draft,
			seed: Object.entries(controlCases).map(([name, fixture]) => ({
				id: name.replaceAll("-", "_"),
				content: JSON.stringify(fixture.value),
			})),
		},
	};
	const markup = '<section class="screen" data-screen="compose">' +
		Object.entries(controlCases).map(([name, fixture]) => {
			const tag = controlProfiles[name as keyof typeof controlProfiles].tag;
			return `<${tag} id="control-${name}" aria-label="${name}">${fixture.body}</${tag}>`;
		}).join("") + "</section>";
	try {
		await Deno.writeTextFile(
			join(subject.app, "shell/screens/compose.html"),
			markup,
		);
		await Deno.writeTextFile(
			join(subject.app, "program.cue"),
			'package app\nimport "github.com/bonisoft3/pronto"\n',
		);
		await interactionSchema(subject.app, controls, rows);
		const schema = await Deno.readTextFile(
			join(subject.app, "program_interactions.cue"),
		);
		assert.doesNotMatch(schema, /interaction_(progress|meter)_state/);
		await materializeSDKComponents(subject.app, controls, rows);
		const generated = await Deno.readTextFile(
			join(subject.app, "shell/screens/compose.html"),
		);
		const document = parseHTML(generated).document;
		assert.equal(document.querySelectorAll("[data-machine]").length, 18);
		assert.equal(document.querySelectorAll('[data-live="draft"]').length, 20);
		assert.equal(document.querySelectorAll("[data-ui-sdk-style]").length, 20);
		assert.equal(document.querySelector("#interaction-progress-commit"), null);
		assert.equal(document.querySelector("#interaction-meter-commit"), null);
		assert.equal(
			document.querySelector("ui-select-list")!.getAttribute("data-live"),
			"people",
		);
		assert.match(
			document.querySelector("ui-listbox")!.innerHTML,
			/data-live="people"/,
		);
		assert.match(
			document.querySelector("ui-tabs-panel")!.innerHTML,
			/data-text="\{label\}"/,
		);
		assert.equal(
			document.querySelector("ui-tabs-tab button")!.id,
			"interaction-tabs-part-0-0-0",
		);
		assert.equal(
			document.querySelector("ui-tabs-tab button")!.getAttribute(
				"data-host-dom",
			),
			"interaction_tabs",
		);
		assert.equal(
			document.querySelector("#application-action")!.getAttribute(
				"data-host-dom",
			),
			null,
		);
		assert.equal(
			document.querySelector("#authored-input")!.getAttribute(
				"data-ui-sdk-part-generated",
			),
			null,
		);
		for (
			const selector of [
				"ui-input input",
				"textarea",
				"ui-radio",
				"ui-segmented-control-item",
			]
		) {
			assert.equal(
				document.querySelector(selector)!.getAttribute("data-host-dom"),
				null,
			);
		}
		const pageButton = document.querySelector("ui-pagination template")!
			.querySelector("button")!;
		assert.equal(
			pageButton.getAttribute("data-host-dom"),
			"interaction_pagination",
		);
		assert.equal(pageButton.id, "");
		assert.equal(
			document.querySelector("ui-select template")!.querySelector(
				"ui-select-item",
			)!.id,
			"",
		);
		for (const name of Object.keys(controls)) {
			const hatch = await Deno.readTextFile(
				join(subject.app, `shell/hatches/interaction_${name}.js`),
			);
			assert.match(hatch, /"kind":"sdk-control"/);
			assert.match(hatch, /callbacks=\{\}/);
		}
		await materializeSDKComponents(subject.app, controls, rows);
		assert.equal(
			await Deno.readTextFile(join(subject.app, "shell/screens/compose.html")),
			generated,
		);
		const changed = parseHTML(generated).document;
		changed.querySelector("ui-radio-group")!.insertAdjacentHTML(
			"afterbegin",
			'<ui-radio value="c">C</ui-radio>',
		);
		await Deno.writeTextFile(
			join(subject.app, "shell/screens/compose.html"),
			changed.toString(),
		);
		await materializeSDKComponents(subject.app, controls, rows);
		const revised = parseHTML(
			await Deno.readTextFile(
				join(subject.app, "shell/screens/compose.html"),
			),
		).document;
		assert.deepEqual(
			[...revised.querySelectorAll("ui-radio")].map((part) => part.id),
			[0, 1, 2].map((index) => `interaction-radio_group-part-${index}`),
		);
		assert.equal(revised.querySelector("ui-input input")!.id, "authored-input");
		await assert.rejects(
			() =>
				materializeSDKComponents(subject.app, {
					...controls,
					checkbox: { ...controls.checkbox, config: { unknown: true } },
				}, rows),
			/Unsupported control field/,
		);
		await assert.rejects(
			() =>
				materializeSDKComponents(subject.app, controls, {
					...rows,
					draft: {
						...rows.draft,
						seed: rows.draft.seed.map((row) =>
							row.id === "checkbox" ? { ...row, content: "42" } : row
						),
					},
				}),
			/does not match its codec/,
		);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("SDK controls reject undeclared behavior attributes on roots, popup parts, and generated templates", async () => {
	const subject = await fixture();
	const controls = await exportedControls();
	const row = { ...entities.draft, seed: [{ id: "select", content: "null" }] };
	const markup =
		'<section class="screen" data-screen="compose"><ui-select id="control-select"><ui-select-trigger><button><ui-select-value>Choose</ui-select-value></button></ui-select-trigger><ui-select-content><ui-select-list></ui-select-list></ui-select-content></ui-select></section>';
	try {
		for (
			const html of [
				markup.replace(
					'id="control-select"',
					'id="control-select" container="body"',
				),
				markup.replace(
					'id="control-select"',
					'id="control-select" anchor="outside"',
				),
				markup.replace(
					"<ui-select-content>",
					'<ui-select-content container="body">',
				),
				markup.replace(
					"<ui-select-content>",
					'<ui-select-content initial-focus="outside">',
				),
				markup.replace(
					"<ui-select-list>",
					'<ui-select-list><template><ui-select-item value="x" onclick="run()"></ui-select-item></template>',
				),
			]
		) {
			await Deno.writeTextFile(
				join(subject.app, "shell/screens/compose.html"),
				html,
			);
			await assert.rejects(
				() =>
					materializeSDKComponents(subject.app, { select: controls.select }, {
						draft: row,
					}),
				/does not support .* attribute/,
			);
		}
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("SDK compiler copies only a selected control asset closure and retires obsolete generated chunks", async () => {
	const subject = await fixture();
	const controls = await exportedControls();
	const assets = JSON.parse(
		await Deno.readTextFile(
			new URL(
				"../omnishell/components/ui-sdk/asset-manifest.json",
				import.meta.url,
			),
		),
	);
	try {
		await Deno.writeTextFile(
			join(subject.app, "shell/screens/compose.html"),
			'<section class="screen" data-screen="compose"><ui-checkbox id="control-checkbox"></ui-checkbox></section>',
		);
		await Deno.mkdir(join(subject.app, "shell/hatches/ui-sdk/chunks"), {
			recursive: true,
		});
		await Deno.writeTextFile(
			join(subject.app, "shell/hatches/ui-sdk/chunks/obsolete.js"),
			"obsolete",
		);
		await materializeSDKComponents(
			subject.app,
			{ checkbox: controls.checkbox },
			{
				draft: {
					...entities.draft,
					seed: [{ id: "checkbox", content: "false" }],
				},
			},
		);
		const files: string[] = [];
		async function visit(directory: string) {
			for await (const entry of Deno.readDir(directory)) {
				const path = join(directory, entry.name);
				if (entry.isDirectory) await visit(path);
				else files.push(path.slice(join(subject.app, "shell/hatches/").length));
			}
		}
		await visit(join(subject.app, "shell/hatches"));
		assert.deepEqual(
			files.sort(),
			[
				"interaction_checkbox.js",
				...assets.controls.checkbox.files.map((file: string) =>
					file === "control-runtime.js" ? "ui-sdk-control-runtime.js" : file
				),
			].sort(),
		);
		assert.match(
			await Deno.readTextFile(
				join(subject.app, "shell/hatches/interaction_checkbox.js"),
			),
			/import '.\/ui-sdk\/controls\/checkbox.js'/,
		);
		assert.doesNotMatch(
			files.join("\n"),
			/ui-sdk-runtime.js|select.js|obsolete/,
		);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("maintained SDK ownership targets cannot be widened by authored metadata", async () => {
	const { dom: _tokenDom, ...token } = declaration;
	const { dom: _calendarDom, ...dates } = calendar;
	const combo = {
		name: "reviewer",
		kind: "sdk-combobox",
		screen: "compose",
		element: "picker",
		output: declaration.output,
		dialog: { element: "dialog" },
		options: { table: "people", filter: { src: "shell/callbacks/people.js" } },
	};
	for (const spec of [token, dates, combo]) {
		await exportedSDKComponents({ [spec.name]: spec });
		for (
			const target of [{ many: true }, { templates: "static" }, { part: "*" }, {
				scope: "*",
			}]
		) {
			await assert.rejects(
				() =>
					exportedSDKComponents({
						[spec.name]: { ...spec, dom: { effects: { focus: [target] } } },
					}),
				/field not allowed|conflicting values/,
			);
			if (spec.kind !== "sdk-combobox") {
				await assert.rejects(() =>
					exportedSDKComponents({
						[spec.name]: { ...spec, dom: { opaque: [target] } },
					}), /field not allowed|conflicting values/);
			}
		}
	}
});

Deno.test("nonmodal control regeneration removes only that component's stale modal markers", async () => {
	const subject = await fixture();
	const { select } = await exportedControls();
	const declarations = { select };
	const rows = {
		...entities,
		draft: { ...entities.draft, seed: [{ id: "select", content: "null" }] },
	};
	const file = join(subject.app, "shell/screens/compose.html");
	try {
		await Deno.writeTextFile(
			file,
			`<section class="screen" data-screen="compose"><ui-select id="control-select">${controlCases.select.body}</ui-select></section>`,
		);
		await materializeSDKComponents(subject.app, declarations, rows);
		const document = parseHTML(await Deno.readTextFile(file)).document;
		for (const selector of ["ui-select", "ui-select-content"]) {
			document.querySelector(selector)!.setAttribute(
				"data-host-modal",
				"interaction_select",
			);
		}
		document.querySelector("ui-select-trigger")!.setAttribute(
			"data-host-modal",
			"authored-modal",
		);
		await Deno.writeTextFile(file, document.toString());
		await materializeSDKComponents(subject.app, declarations, rows);
		const regenerated = await Deno.readTextFile(file);
		const next = parseHTML(regenerated).document;
		for (const selector of ["ui-select", "ui-select-content"]) {
			assert.equal(
				next.querySelector(selector)!.hasAttribute("data-host-modal"),
				false,
			);
		}
		assert.equal(
			next.querySelector("ui-select-trigger")!.getAttribute("data-host-modal"),
			"authored-modal",
		);
		await materializeSDKComponents(subject.app, declarations, rows);
		assert.equal(await Deno.readTextFile(file), regenerated);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

const passiveCases = {
	button: '<button type="button" data-on-click="save">Save</button>',
	avatar:
		'<ui-avatar-image><img src="portrait.png" alt="Alex"></ui-avatar-image><ui-avatar-fallback delay="100">AL</ui-avatar-fallback>',
	separator: "",
	toolbar:
		'<ui-toolbar-button focusable-when-disabled="true"><button type="button" data-on-click="save">Save</button></ui-toolbar-button>',
	"scroll-area":
		'<ui-scroll-area-viewport><p>Content</p></ui-scroll-area-viewport><ui-scroll-area-scrollbar orientation="vertical"><ui-scroll-area-thumb></ui-scroll-area-thumb></ui-scroll-area-scrollbar>',
};

async function exportedPassiveControls(changes: Record<string, unknown> = {}) {
	return exportedSDKComponents(
		Object.fromEntries(
			Object.keys(passiveCases).map(
				(control) => [control.replaceAll("-", "_"), {
					kind: "sdk-control",
					control,
					screen: "compose",
					element: `control-${control}`,
					...(changes[control] as object ?? {}),
				}],
			),
		),
	);
}

Deno.test("passive controls have closed none binding mode with no invented data or write capability", async () => {
	const controls = await exportedPassiveControls();
	for (const control of Object.values(controls) as any[]) {
		assert.equal(control.bindingMode, "none");
		assert.equal(control.input, undefined);
		assert.equal(control.output, undefined);
		assert.equal(control.state, undefined);
		assert.deepEqual(control.dom.effects.output, []);
	}
	for (const field of ["input", "output", "state"]) {
		await assert.rejects(() =>
			exportedPassiveControls({
				button: { [field]: { table: "draft", id: "main", field: "content" } },
			})
		);
	}
	await assert.rejects(() =>
		exportedPassiveControls({ button: { bindingMode: "write" } })
	);
	await assert.rejects(() =>
		exportedPassiveControls({
			separator: { config: { orientation: "diagonal" } },
		})
	);
	await assert.rejects(() =>
		exportedPassiveControls({
			"scroll-area": { dom: { effects: { scroll: [{ part: "*" }] } } },
		})
	);
	assert.deepEqual(controls.scroll_area.dom.effects.scroll, [{
		root: "control-scroll-area",
		part: "ui-scroll-area-viewport",
	}]);
});

Deno.test("passive materialization emits only package mounts and preserves application button actions", async () => {
	const subject = await fixture();
	const controls = await exportedPassiveControls();
	const file = join(subject.app, "shell/screens/compose.html");
	const markup = '<section class="screen" data-screen="compose">' +
		Object.entries(passiveCases).map(([family, body]) =>
			`<ui-${family} id="control-${family}">${body}</ui-${family}>`
		).join("") + "</section>";
	try {
		await Deno.writeTextFile(file, markup);
		await interactionSchema(subject.app, controls, {});
		await assert.rejects(
			() => Deno.stat(join(subject.app, "program_interactions.cue")),
			Deno.errors.NotFound,
		);
		await materializeSDKComponents(subject.app, controls, {});
		const generated = await Deno.readTextFile(file);
		const document = parseHTML(generated).document;
		assert.equal(
			document.querySelectorAll(
				"[data-live],[data-machine],[data-token-editor-generated],[data-host-dom]",
			).length,
			0,
		);
		assert.equal(
			document.querySelectorAll('button[data-on-click="save"]').length,
			2,
		);
		assert.equal(
			document.querySelector("ui-scroll-area-viewport")!.id,
			"interaction-scroll_area-part-0",
		);
		for (const name of Object.keys(controls)) {
			const hatch = await Deno.readTextFile(
				join(subject.app, `shell/hatches/interaction_${name}.js`),
			);
			assert.doesNotMatch(hatch, /"binding":|"state":|"output":/);
			assert.match(hatch, /"kind":"sdk-control"/);
		}
		await materializeSDKComponents(subject.app, controls, {});
		assert.equal(await Deno.readTextFile(file), generated);
		await assert.rejects(
			() =>
				materializeSDKComponents(subject.app, {
					...controls,
					button: {
						...controls.button,
						output: { table: "draft", id: "main", field: "content" },
					},
				}, entities),
			/no binding/,
		);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("control part attributes use family selectors and validate their declared literal types", async () => {
	const subject = await fixture();
	const controls = await exportedPassiveControls();
	const file = join(subject.app, "shell/screens/compose.html");
	try {
		for (
			const [family, body] of [
				["avatar", '<ui-avatar-fallback delay="soon">AL</ui-avatar-fallback>'],
				[
					"avatar",
					'<ui-avatar-fallback orientation="vertical">AL</ui-avatar-fallback>',
				],
				[
					"toolbar",
					'<ui-toolbar-button focusable-when-disabled="sometimes"><button>Save</button></ui-toolbar-button>',
				],
				[
					"scroll-area",
					'<ui-scroll-area-viewport></ui-scroll-area-viewport><ui-scroll-area-scrollbar orientation="diagonal"></ui-scroll-area-scrollbar>',
				],
			]
		) {
			await Deno.writeTextFile(
				file,
				`<section class="screen" data-screen="compose"><ui-${family} id="control-${family}">${body}</ui-${family}></section>`,
			);
			const name = family.replaceAll("-", "_");
			await assert.rejects(
				() =>
					materializeSDKComponents(subject.app, { [name]: controls[name] }, {}),
				/does not support/,
			);
		}
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("nested controls keep their own part schema and generated identities", async () => {
	const subject = await fixture();
	const controls = await exportedSDKComponents({
		tools: {
			kind: "sdk-control",
			control: "toolbar",
			screen: "compose",
			element: "tools",
		},
		choice: {
			kind: "sdk-control",
			control: "radio-group",
			screen: "compose",
			element: "choice",
			output: { table: "draft", id: "main", field: "content" },
		},
	});
	try {
		const file = join(subject.app, "shell/screens/compose.html");
		await Deno.writeTextFile(
			file,
			'<section class="screen" data-screen="compose"><ui-toolbar id="tools"><ui-radio-group id="choice"><ui-radio value="a">A</ui-radio></ui-radio-group></ui-toolbar></section>',
		);
		await materializeSDKComponents(subject.app, controls, {
			draft: { ...entities.draft, seed: [{ id: "main", content: '"a"' }] },
		});
		const document = parseHTML(await Deno.readTextFile(file)).document;
		assert.equal(
			document.querySelector("ui-radio")!.id,
			"interaction-choice-part-0",
		);
		assert.equal(document.querySelectorAll("[data-machine]").length, 1);
		assert.equal(document.querySelector("#interaction-tools-commit"), null);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("scroll style ownership rejects competing inline properties while preserving authored dimensions", async () => {
	const subject = await fixture();
	const controls = await exportedPassiveControls();
	const control = controls.scroll_area;
	const targets = control.dom.effects.presentation;
	const viewportIndex = targets.findIndex((target: any) =>
		target.part === "ui-scroll-area-viewport"
	);
	assert.deepEqual(targets[viewportIndex].styles, [
		"overflow",
		"overflow-x",
		"overflow-y",
		"scrollbar-width",
	]);
	assert.ok(!targets[viewportIndex].attributes.includes("style"));
	const broadened = Array.from(
		{ length: viewportIndex + 1 },
		(_, index) => index === viewportIndex ? { styles: ["width"] } : {},
	);
	await assert.rejects(() =>
		exportedPassiveControls({
			"scroll-area": { dom: { effects: { presentation: broadened } } },
		})
	);
	const file = join(subject.app, "shell/screens/compose.html");
	const markup = (style: string) =>
		`<section class="screen" data-screen="compose"><ui-scroll-area id="control-scroll-area"><ui-scroll-area-viewport style="${style}"><p>Content</p></ui-scroll-area-viewport></ui-scroll-area></section>`;
	try {
		for (const property of ["overflow", "overflow-x", "overflow-y"]) {
			await Deno.writeTextFile(
				file,
				markup(`${property}: scroll; width: 240px; height: 160px`),
			);
			await assert.rejects(
				() =>
					materializeSDKComponents(subject.app, { scroll_area: control }, {}),
				new RegExp(`style ${property} conflicts with authored inline style`),
			);
		}
		await Deno.writeTextFile(file, markup("width: 240px; height: 160px"));
		await materializeSDKComponents(subject.app, { scroll_area: control }, {});
		const generated = await Deno.readTextFile(file);
		const viewport = parseHTML(generated).document.querySelector(
			"ui-scroll-area-viewport",
		)!;
		assert.equal(viewport.getAttribute("style"), "width: 240px; height: 160px");
		await materializeSDKComponents(subject.app, { scroll_area: control }, {});
		assert.equal(await Deno.readTextFile(file), generated);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

const overlayFamilies = [
	"dialog",
	"alert-dialog",
	"popover",
	"tooltip",
	"hover-card",
	"drawer",
] as const;
function overlayMarkup(family: string) {
	const hover = family === "tooltip" || family === "hover-card";
	const content = `<ui-${family}-content hidden${
		family === "popover" ? ' side="bottom" align="start" side-offset="4"' : ""
	}>${
		hover
			? ""
			: `<ui-${family}-title>Heading</ui-${family}-title><ui-${family}-description>Description</ui-${family}-description>`
	}<div data-live="people" data-filter="limit=40"><template data-item><p data-text="{label}"></p></template></div>${
		hover
			? ""
			: `<ui-${family}-close><button type="button">Close</button></ui-${family}-close>`
	}</ui-${family}-content>`;
	return `<ui-${family} id="overlay-${family}"><ui-${family}-trigger><button type="button">Open</button></ui-${family}-trigger>${
		["dialog", "alert-dialog", "drawer"].includes(family)
			? `<ui-${family}-backdrop hidden></ui-${family}-backdrop>`
			: ""
	}${
		family === "drawer"
			? `<ui-drawer-viewport hidden>${content}</ui-drawer-viewport>`
			: content
	}</ui-${family}>`;
}
async function exportedOverlayControls(changes: Record<string, unknown> = {}) {
	return exportedSDKComponents(
		Object.fromEntries(
			overlayFamilies.map(
				(control) => [`overlay_${control.replaceAll("-", "_")}`, {
					kind: "sdk-control",
					control,
					screen: "compose",
					element: `overlay-${control}`,
					output: { table: "draft", id: control, field: "content" },
					...(changes[control] as object ?? {}),
				}],
			),
		),
	);
}

Deno.test("six overlay declarations expose reviewed boolean bindings and refuse unsupported modes", async () => {
	const controls = await exportedOverlayControls();
	for (const control of Object.values(controls) as any[]) {
		assert.equal(control.bindingMode, "write");
		assert.equal(control.input, undefined);
		assert.deepEqual(
			control.dom.opaque,
			control.control === "dialog"
				? [{
					root: control.element,
					part: "ui-dialog-shortcut",
					scope: "ui-dialog",
					many: true,
					optional: true,
				}]
				: [],
		);
		for (const target of control.dom.effects.presentation) {
			assert.equal(
				target.scope,
				target.part ? `ui-${control.control}` : undefined,
			);
		}
		assert.equal(
			control.dom.effects.output[0].bridge,
			`interaction-${control.name}-commit`,
		);
	}
	await exportedOverlayControls({
		popover: { config: { modal: true } },
		drawer: { config: { side: "right", driver: "pointer" } },
	});
	for (
		const change of [
			{ dialog: { config: { presentation: "sheet" } } },
			{ popover: { config: { modal: "trap-focus" } } },
			{ drawer: { config: { driver: "scroll-snap" } } },
			{ dialog: { config: { container: "body" } } },
			{ dialog: { requiredParts: [] } },
		]
	) await assert.rejects(() => exportedOverlayControls(change));
	for (const scope of ["*", "ui-dialog, ui-popover", ""]) {
		const dom = structuredClone(controls.overlay_dialog.dom);
		dom.effects.presentation[1].scope = scope;
		await assert.rejects(
			() => exportedOverlayControls({ dialog: { dom } }),
			/conflicting values/,
		);
	}
});

Deno.test("nested same-family overlays compile separate row bindings and scoped modal parts", async () => {
	const subject = await fixture();
	const controls = await exportedSDKComponents(Object.fromEntries(
		["outer", "inner"].map((name) => [name, {
			kind: "sdk-control",
			control: "dialog",
			screen: "compose",
			element: name,
			output: { table: "draft", id: name, field: "content" },
		}]),
	));
	const file = join(subject.app, "shell/screens/compose.html");
	const rows = {
		...entities,
		draft: {
			...entities.draft,
			seed: ["outer", "inner"].map((id) => ({ id, content: "false" })),
		},
	};
	try {
		await Deno.writeTextFile(
			file,
			'<section class="screen" data-screen="compose"><ui-dialog id="outer"><ui-dialog-trigger shortcut="mod+k"><button>Open <ui-dialog-shortcut></ui-dialog-shortcut></button></ui-dialog-trigger><ui-dialog id="inner"><article><ui-dialog-content hidden><p>Inner</p><ui-dialog-close><button>Close inner</button></ui-dialog-close></ui-dialog-content></article></ui-dialog><ui-dialog-content hidden><p>Outer</p><ui-dialog-close><button>Close outer</button></ui-dialog-close></ui-dialog-content></ui-dialog></section>',
		);
		await materializeSDKComponents(subject.app, controls, rows);
		const generated = await Deno.readTextFile(file);
		const document = parseHTML(generated).document;
		assert.equal(document.querySelectorAll("[data-machine]").length, 2);
		const trigger = document.querySelector("ui-dialog-trigger")!;
		assert.equal(trigger.hasAttribute("shortcut"), false);
		assert.equal(trigger.getAttribute("data-sdk-shortcut"), "mod+k");
		assert.equal(trigger.querySelector("ui-dialog-shortcut")!.getAttribute("shortcut"), "mod+k");
		for (const name of ["outer", "inner"]) {
			const content = [...document.querySelectorAll("ui-dialog-content")].find((
				part,
			) => part.closest("ui-dialog")?.id === name)!;
			assert.equal(
				content.getAttribute("data-host-modal"),
				`interaction_${name}`,
			);
			assert.ok(content.id.startsWith(`interaction-${name}-part-`));
			assert.equal(
				content.querySelector("button")!.getAttribute("data-host-dom"),
				`interaction_${name}`,
			);
			assert.equal(controls[name].dom.effects.output[0].id, name);
			assert.equal(controls[name].state.table, `interaction_${name}_state`);
		}
		await materializeSDKComponents(subject.app, controls, rows);
		assert.equal(await Deno.readTextFile(file), generated);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("overlay materialization validates shared structure and preserves authored live content", async () => {
	const subject = await fixture();
	const controls = await exportedOverlayControls();
	const rows = {
		...entities,
		draft: {
			...entities.draft,
			seed: overlayFamilies.map((id) => ({ id, content: "false" })),
		},
	};
	const file = join(subject.app, "shell/screens/compose.html");
	try {
		await Deno.writeTextFile(
			join(subject.app, "program.cue"),
			'package app\nimport "github.com/bonisoft3/pronto"\n',
		);
		await Deno.writeTextFile(
			file,
			`<section class="screen" data-screen="compose">${
				overlayFamilies.map(overlayMarkup).join("")
			}</section>`,
		);
		await interactionSchema(subject.app, controls, rows);
		await materializeSDKComponents(subject.app, controls, rows);
		const generated = await Deno.readTextFile(file);
		const document = parseHTML(generated).document;
		assert.equal(document.querySelectorAll("[data-machine]").length, 6);
		const liveTemplates = document.querySelectorAll(
			'[data-live="people"] template[data-item]',
		);
		assert.equal(liveTemplates.length, 6);
		for (const template of liveTemplates) {
			assert.match(template.innerHTML, /data-text="\{label\}"/);
		}
		for (const family of overlayFamilies) {
			const content = document.querySelector(`ui-${family}-content`)!;
			assert.equal(content.hasAttribute("hidden"), true);
			assert.ok(
				content.id.startsWith(
					`interaction-overlay_${family.replaceAll("-", "_")}-part-`,
				),
			);
			if (!["tooltip", "hover-card"].includes(family)) {
				assert.equal(
					content.getAttribute("data-host-modal"),
					`interaction_overlay_${family.replaceAll("-", "_")}`,
				);
				assert.ok(
					document.querySelector(`ui-${family}-trigger button`)!.hasAttribute(
						"data-host-dom",
					),
				);
			}
		}
		await materializeSDKComponents(subject.app, controls, rows);
		assert.equal(await Deno.readTextFile(file), generated);
		for (const family of overlayFamilies) {
			for (
				const broken of [
					"content",
					"duplicate-content",
					"template-content",
					"dynamic-content",
					...(family === "drawer" ? ["viewport", "drawer-nesting"] : []),
				]
			) {
				const document = parseHTML(
					`<section class="screen" data-screen="compose">${
						overlayMarkup(family)
					}</section>`,
				).document;
				const content = document.querySelector(`ui-${family}-content`)!;
				if (broken === "duplicate-content") {
					content.parentNode!.appendChild(content.cloneNode(true));
				} else if (broken === "content") content.remove();
				else if (broken === "viewport") {
					const viewport = document.querySelector("ui-drawer-viewport")!;
					viewport.replaceWith(...viewport.childNodes);
				} else {
					const wrapper = document.createElement(
						broken === "template-content" ? "template" : "div",
					);
					if (broken === "dynamic-content") {
						wrapper.setAttribute("data-live", "people");
					}
					content.replaceWith(wrapper);
					wrapper.append(content);
				}
				await Deno.writeTextFile(file, document.toString());
				const name = `overlay_${family.replaceAll("-", "_")}`;
				await assert.rejects(() =>
					materializeSDKComponents(
						subject.app,
						{ [name]: controls[name] },
						rows,
					), /needs|requires|structure|exactly/);
			}
		}
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

const temporalConfig = {
	date: {
		locale: "en-US",
		"hour-cycle": 24,
		granularity: "day",
		"reference-date": "2024-02-29",
	},
	time: { locale: "en-US", "hour-cycle": 24, granularity: "minute" },
};
function temporalDeclaration(
	name: "date" | "time",
	config: Record<string, unknown> = temporalConfig[name],
) {
	return {
		kind: "sdk-control",
		control: `${name}-input`,
		screen: "compose",
		element: name,
		config,
		output: { table: "draft", id: name, field: "content" },
	};
}
const temporalMarkup =
	'<section class="screen" data-screen="compose"><ui-date-input id="date"></ui-date-input><ui-time-input id="time"></ui-time-input></section>';
const temporalOnly = (name: string) =>
	`<section class="screen" data-screen="compose"><ui-${name}-input id="${name}"></ui-${name}-input></section>`;

Deno.test("temporal CUE requires explicit environment and refuses authored codec or callback authority", async () => {
	for (const name of ["date", "time"] as const) {
		await exportedSDKComponents({ [name]: temporalDeclaration(name) });
		for (const field of Object.keys(temporalConfig[name])) {
			const config = { ...temporalConfig[name] };
			Reflect.deleteProperty(config, field);
			await assert.rejects(() =>
				exportedSDKComponents({ [name]: temporalDeclaration(name, config) })
			);
		}
		for (
			const extra of [
				{ unavailable: "callback.js" },
				{ onValueChange: "callback.js" },
				{ granularity: "millisecond" },
				{ "hour-cycle": 13 },
			]
		) {
			await assert.rejects(() =>
				exportedSDKComponents({
					[name]: temporalDeclaration(name, {
						...temporalConfig[name],
						...extra,
					}),
				})
			);
		}
		await assert.rejects(
			() =>
				exportedSDKComponents({
					[name]: { ...temporalDeclaration(name), codecEntry: "./callback.js" },
				}),
			/field not allowed/,
		);
	}
});

Deno.test("temporal materialization loads selected codecs, preserves opaque segment roots, and rejects normalization", async () => {
	const subject = await fixture();
	const file = join(subject.app, "shell/screens/compose.html");
	const controls = await exportedSDKComponents({
		date: temporalDeclaration("date"),
		time: temporalDeclaration("time"),
	});
	const rows = {
		draft: {
			...entities.draft,
			seed: [{ id: "date", content: '"2000-02-29"' }, {
				id: "time",
				content: '"23:59"',
			}],
		},
	};
	try {
		await Deno.writeTextFile(file, temporalMarkup);
		await materializeSDKComponents(subject.app, controls, rows);
		const generated = await Deno.readTextFile(file);
		const document = parseHTML(generated).document;
		assert.equal(document.querySelectorAll("[data-machine]").length, 2);
		for (const name of ["date", "time"]) {
			assert.deepEqual(controls[name].dom.opaque, [{
				root: name,
				templates: "static",
			}]);
			assert.equal(document.getElementById(name)!.children.length, 0);
			const module = await Deno.readTextFile(
				join(subject.app, `shell/hatches/interaction_${name}.js`),
			);
			assert.match(
				module,
				new RegExp(`import './ui-sdk/controls/${name}-input.js'`),
			);
		}
		await materializeSDKComponents(subject.app, controls, rows);
		assert.equal(await Deno.readTextFile(file), generated);
		for (
			const [name, value, config] of [
				["date", "2024-02-29", {}],
				["date", null, {}],
				["date", "2024-02-29T23:59", {
					granularity: "minute",
					max: "2024-02-29",
				}],
				["date", "2024-02-29T23:59:59", { granularity: "second" }],
				["time", "00:00", {}],
				["time", null, {}],
				["time", "12:00", { granularity: "hour" }],
				["time", "23:59:59", { granularity: "second" }],
			] as const
		) {
			await Deno.writeTextFile(file, temporalOnly(name));
			await materializeSDKComponents(subject.app, {
				[name]: {
					...controls[name],
					config: { ...temporalConfig[name], ...config },
				},
			}, {
				draft: {
					...entities.draft,
					seed: [{ id: name, content: JSON.stringify(value) }],
				},
			});
		}
		for (
			const [name, value, config] of [
				["date", "1900-02-29", {}],
				["date", "2024-04-31", {}],
				["date", "2024-2-29", {}],
				["date", "2024-02-29T00:00", {}],
				["date", "2024-02-29", { "reference-date": "2023-02-29" }],
				["date", "2024-02-29", { min: "2024-03-01" }],
				["date", null, { min: "2024-03-01", max: "2024-02-29" }],
				["date", null, { min: "2023-02-29" }],
				["date", null, { locale: "xx-XX" }],
				["time", "24:00", {}],
				["time", "12:60", {}],
				["time", "12:30:00", {}],
				["time", "12:01", { granularity: "hour" }],
				["time", "12:30", { max: "12:29" }],
				["time", null, { max: "24:00" }],
				["time", null, { min: "23:59", max: "00:00" }],
			] as const
		) {
			await Deno.writeTextFile(file, temporalOnly(name));
			await assert.rejects(
				() =>
					materializeSDKComponents(subject.app, {
						[name]: {
							...controls[name],
							config: { ...temporalConfig[name], ...config },
						},
					}, {
						draft: {
							...entities.draft,
							seed: [{ id: name, content: JSON.stringify(value) }],
						},
					}),
				/temporal|Temporal|codec|structure|reference-date/,
			);
		}
		for (const name of ["date", "time"]) {
			await Deno.writeTextFile(
				file,
				temporalMarkup.replace(
					`<ui-${name}-input id="${name}">`,
					`<ui-${name}-input id="${name}"><p data-text="{label}">Bound</p>`,
				),
			);
			await assert.rejects(
				() => materializeSDKComponents(subject.app, controls, rows),
				/opaque content conflicts with binding/,
			);
		}
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("compiler codec mappings require packaged validators and refuse path escapes", async () => {
	const root = await Deno.makeTempDir();
	const codec = "./temporal-codecs.js";
	const entry = "ui-sdk/validators/temporal-codecs.js";
	try {
		await Deno.mkdir(join(root, "ui-sdk/validators"), { recursive: true });
		await Deno.writeTextFile(join(root, entry), "export {};\n");
		assert.equal(
			fileURLToPath(await controlCodecURL(root, codec, { [codec]: entry })),
			join(await Deno.realPath(root), entry),
		);
		for (
			const entries of [
				undefined,
				null,
				[],
				{},
				"invalid",
				{ [codec]: 1 },
				{ [codec]: "../outside.js" },
				{ [codec]: "/tmp/outside.js" },
				{ [codec]: "https://example.com/validator.js" },
				{ [codec]: "ui-sdk/validators/../../outside.js" },
			]
		) {
			await assert.rejects(
				() => controlCodecURL(root, codec, entries),
				/codec mapping/,
			);
		}
		await Deno.remove(join(root, entry));
		await assert.rejects(
			() => controlCodecURL(root, codec, { [codec]: entry }),
			Deno.errors.NotFound,
		);
		await Deno.writeTextFile(join(root, "outside.js"), "export {};\n");
		await Deno.symlink(join(root, "outside.js"), join(root, entry));
		await assert.rejects(
			() => controlCodecURL(root, codec, { [codec]: entry }),
			/must stay inside packaged validators/,
		);
	} finally {
		await Deno.remove(root, { recursive: true });
	}
});

Deno.test("calendar unavailable callbacks are explicit closed zero-capture declarations", async () => {
	const unavailable = { src: "shell/callbacks/booked.js", inputs: [] };
	const components = await exportedSDKComponents({
		travel: { ...calendar, calendar: { ...calendar.calendar, unavailable } },
	});
	assert.deepEqual(components.travel.calendar.unavailable, unavailable);
	for (
		const invalid of [
			{ src: unavailable.src },
			{ src: unavailable.src, inputs: [{ table: "people" }] },
			{ callback: "booked", inputs: [] },
			{ src: "../booked.js", inputs: [] },
			{ ...unavailable, endowments: ["document"] },
			{ ...unavailable, method: "setUnavailable" },
		]
	) {
		await assert.rejects(() =>
			exportedSDKComponents({
				travel: {
					...calendar,
					calendar: { ...calendar.calendar, unavailable: invalid },
				},
			})
		);
	}
});

Deno.test("calendar materialization confines its declared predicate and emits only the fixed callback slot", async () => {
	const subject = await fixture();
	const unavailable = { src: "shell/callbacks/booked.js", inputs: [] };
	const components = await exportedSDKComponents({
		travel: { ...calendar, calendar: { ...calendar.calendar, unavailable } },
	});
	const rows = {
		draft: {
			...entities.draft,
			seed: [{ id: "main", content: '["2026-10-18","2026-10-20"]' }],
		},
	};
	const file = join(subject.app, "shell/screens/compose.html");
	const sourceFile = join(subject.app, unavailable.src);
	const moduleFile = join(subject.app, "shell/hatches/interaction_travel.js");
	const source = "date => date === '2026-10-19' || date.endsWith('-01')";
	try {
		await Deno.writeTextFile(file, calendarScreen);
		await assert.rejects(
			() => materializeSDKComponents(subject.app, components, rows),
			Deno.errors.NotFound,
		);
		await Deno.writeTextFile(sourceFile, source);
		await materializeSDKComponents(subject.app, components, rows);
		const generated = await Deno.readTextFile(moduleFile);
		const callbacks = JSON.parse(
			/export const callbacks=(.*);\n/.exec(generated)![1],
		);
		assert.deepEqual(callbacks, { unavailable: source });
		assert.match(
			generated,
			/"unavailable":\{"callback":"unavailable","inputs":\[\]\}/,
		);
		assert.doesNotMatch(generated, /"src":|\.setUnavailable|\.api\[/);
		await materializeSDKComponents(subject.app, components, rows);
		assert.equal(await Deno.readTextFile(moduleFile), generated);
		for (
			const invalid of [
				"date => document.querySelector(date) !== null",
				"date => fetch(date)",
				"date => Date.now() > 0",
				"date => globalThis.booked.includes(date)",
				"42",
			]
		) {
			await Deno.writeTextFile(sourceFile, invalid);
			await assert.rejects(
				() => materializeSDKComponents(subject.app, components, rows),
				/must be a confined callback/,
			);
		}
		await Deno.writeTextFile(sourceFile, source);
		const captures = structuredClone(components);
		captures.travel.calendar.unavailable.inputs = [{
			table: "people",
			field: "date",
		}];
		await assert.rejects(
			() => materializeSDKComponents(subject.app, captures, rows),
			/explicit zero captures/,
		);
		await Deno.remove(sourceFile);
		const outside = join(subject.root, "outside.js");
		await Deno.writeTextFile(outside, source);
		await Deno.symlink(outside, sourceFile);
		await assert.rejects(
			() => materializeSDKComponents(subject.app, components, rows),
			/callback must stay inside the app/,
		);
		await Deno.remove(sourceFile);
		await Deno.writeTextFile(sourceFile, source);
		await materializeSDKComponents(subject.app, { travel: calendar }, rows);
		assert.match(
			await Deno.readTextFile(moduleFile),
			/export const callbacks=\{\};/,
		);
		assert.doesNotMatch(await Deno.readTextFile(moduleFile), /"unavailable"/);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

const fieldInputDeclaration = {
	kind: "sdk-control",
	control: "field-input",
	screen: "compose",
	element: "contact",
	config: { name: "contact", invalid: false },
	output: { table: "draft", id: "main", field: "content" },
};
const fieldInputMarkup =
	'<section class="screen" data-screen="compose"><ui-field id="contact"><ui-field-label for="contact-value">Contact</ui-field-label><ui-field-description>Where to reach you</ui-field-description><ui-input><input id="contact-value" type="email" placeholder="name@example.com"></ui-input><ui-field-error match="typeMismatch">Enter an email address</ui-field-error></ui-field></section>';

Deno.test("combined field input keeps its state target and entry closure under one fixed owner", async () => {
	const controls = await exportedSDKComponents({
		contact: fieldInputDeclaration,
	});
	assert.equal(controls.contact.bindingMode, "write");
	for (
		const override of [{ state: { part: "*" } }, {
			additionalEntries: ["@ui-sdk/web/dialog"],
		}, { config: { value: "escape" } }]
	) {
		await assert.rejects(() =>
			exportedSDKComponents({
				contact: { ...fieldInputDeclaration, ...override },
			})
		);
	}
	const subject = await fixture();
	const file = join(subject.app, "shell/screens/compose.html");
	const rows = {
		draft: {
			...entities.draft,
			seed: [{ id: "main", content: '"person@example.com"' }],
		},
	};
	try {
		await Deno.writeTextFile(file, fieldInputMarkup);
		await materializeSDKComponents(subject.app, controls, rows);
		const generated = await Deno.readTextFile(file);
		const document = parseHTML(generated).document;
		assert.equal(
			document.querySelector("ui-input")!.id,
			"interaction-contact-part-2",
		);
		assert.equal(document.querySelector("input")!.id, "contact-value");
		assert.equal(
			document.querySelector("ui-field-label")!.getAttribute("for"),
			"contact-value",
		);
		assert.equal(document.querySelectorAll("[data-machine]").length, 1);
		const module = await Deno.readTextFile(
			join(subject.app, "shell/hatches/interaction_contact.js"),
		);
		assert.match(module, /import '.\/ui-sdk\/controls\/field-input.js'/);
		assert.match(module, /"control":"field-input"/);
		const manifest = JSON.parse(
			await Deno.readTextFile(
				join(runtime, "components/ui-sdk/asset-manifest.json"),
			),
		);
		for (const asset of manifest.controls["field-input"].files) {
			await Deno.stat(
				join(
					subject.app,
					"shell/hatches",
					asset === "control-runtime.js" ? "ui-sdk-control-runtime.js" : asset,
				),
			);
		}
		await materializeSDKComponents(subject.app, controls, rows);
		assert.equal(await Deno.readTextFile(file), generated);
		for (
			const markup of [
				fieldInputMarkup.replace("<ui-input>", '<ui-input value="unbound">'),
				fieldInputMarkup.replace(
					"<ui-input>",
					'<ui-input default-value="unbound">',
				),
				fieldInputMarkup.replace('for="contact-value"', 'for="outside"'),
				fieldInputMarkup.replace("<ui-input>", "<ui-input disabled>"),
				fieldInputMarkup.replace("<ui-input>", "<ui-input as-child>"),
				fieldInputMarkup.replace(
					"</ui-field>",
					"<ui-input><input></ui-input></ui-field>",
				),
			]
		) {
			await Deno.writeTextFile(file, markup);
			await assert.rejects(
				() => materializeSDKComponents(subject.app, controls, rows),
				/row binding|declared control|does not support|exactly one|requires one static state part/,
			);
		}
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("timeline preserves static part identities without a binding and rejects owner redirection", async () => {
	const declaration = {
		kind: "sdk-control",
		control: "timeline",
		screen: "compose",
		element: "history",
		config: { orientation: "vertical", feed: true },
	};
	const controls = await exportedSDKComponents({ history: declaration });
	assert.equal(controls.history.bindingMode, "none");
	await assert.rejects(() =>
		exportedSDKComponents({
			history: { ...declaration, output: fieldInputDeclaration.output },
		})
	);
	const markup =
		'<section class="screen" data-screen="compose"><ui-timeline id="history"><ui-timeline-item value="first" status="complete"><ui-timeline-marker></ui-timeline-marker><ui-timeline-connector></ui-timeline-connector><ui-timeline-title id="first-title">Sent</ui-timeline-title><ui-timeline-description>Request received</ui-timeline-description><ui-timeline-time><time datetime="2026-10-17">October 17</time></ui-timeline-time></ui-timeline-item><ui-timeline-item value="second" status="current"><ui-timeline-title>Review</ui-timeline-title><ui-timeline-time>Today</ui-timeline-time></ui-timeline-item></ui-timeline></section>';
	const subject = await fixture();
	const file = join(subject.app, "shell/screens/compose.html");
	try {
		await Deno.writeTextFile(file, markup);
		await materializeSDKComponents(subject.app, controls, {});
		const generated = await Deno.readTextFile(file);
		const document = parseHTML(generated).document;
		for (
			const part of document.querySelectorAll(
				"ui-timeline-item, ui-timeline-marker, ui-timeline-connector, ui-timeline-title, ui-timeline-description, ui-timeline-time:not(:has(> time)), ui-timeline-time > time",
			)
		) assert.ok(part.id);
		assert.equal(document.getElementById("first-title")!.textContent, "Sent");
		assert.equal(
			document.querySelectorAll("[data-machine],[data-live]").length,
			0,
		);
		await materializeSDKComponents(subject.app, controls, {});
		assert.equal(await Deno.readTextFile(file), generated);
		for (
			const attribute of [
				'as-child="true"',
				'for="another-timeline"',
				'status="invented"',
			]
		) {
			await Deno.writeTextFile(
				file,
				markup.replace('value="first"', `value="first" ${attribute}`),
			);
			await assert.rejects(
				() => materializeSDKComponents(subject.app, controls, {}),
				/does not support/,
			);
		}
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

const labelDeclaration = {
	kind: "sdk-control",
	control: "label",
	screen: "compose",
	element: "contact-label",
	targets: { control: "contact-input" },
};
const labelMarkup =
	'<section class="screen" data-screen="compose"><ui-label id="contact-label">Contact</ui-label><input id="contact-input" type="email"></section>';

Deno.test("label targets are required closed IDs with fixed naming and focus authority", async () => {
	const controls = await exportedSDKComponents({
		contact_label: labelDeclaration,
	});
	assert.equal(controls.contact_label.bindingMode, "none");
	assert.ok(
		controls.contact_label.dom.effects.presentation.some((target: any) =>
			target.root === "contact-input" &&
			JSON.stringify(target.attributes) === '["aria-labelledby"]'
		),
	);
	assert.ok(
		controls.contact_label.dom.effects.focus.some((target: any) =>
			target.root === "contact-input" && target.part === undefined
		),
	);
	for (
		const changes of [
			{ targets: undefined },
			{ targets: {} },
			{ targets: { control: "#contact-input" } },
			{ targets: { control: "contact-input", outside: "another" } },
			{ config: { for: "contact-input" } },
			{ config: { target: "contact-input" } },
			{ output: fieldInputDeclaration.output },
			{ dom: { effects: { focus: [{ root: "outside" }] } } },
		]
	) {
		await assert.rejects(() =>
			exportedSDKComponents({
				contact_label: { ...labelDeclaration, ...changes },
			})
		);
	}
	await assert.rejects(() =>
		exportedSDKComponents({
			passive: {
				kind: "sdk-control",
				control: "separator",
				screen: "compose",
				element: "divider",
				targets: { control: "contact-input" },
			},
		})
	);
});

Deno.test("label target materialization is static, confined and idempotent without a state bridge", async () => {
	const subject = await fixture();
	const file = join(subject.app, "shell/screens/compose.html");
	const controls = await exportedSDKComponents({
		contact_label: labelDeclaration,
	});
	try {
		await Deno.writeTextFile(file, labelMarkup);
		await materializeSDKComponents(subject.app, controls, {});
		const generated = await Deno.readTextFile(file);
		const document = parseHTML(generated).document;
		assert.equal(
			document.querySelectorAll("[data-machine],[data-live]").length,
			0,
		);
		assert.equal(
			document.querySelector("ui-label")!.hasAttribute("for"),
			false,
		);
		assert.equal(document.getElementById("contact-input")!.localName, "input");
		const module = await Deno.readTextFile(
			join(subject.app, "shell/hatches/interaction_contact_label.js"),
		);
		assert.match(module, /"targets":\{"control":"contact-input"\}/);
		assert.doesNotMatch(module, /"binding":|"state":|"output":/);
		await materializeSDKComponents(subject.app, controls, {});
		assert.equal(await Deno.readTextFile(file), generated);
		// Child ownership leaves the native root's naming and focus independent.
		controls.contact_label.dom.opaque = [{ root: "contact-input" }];
		await materializeSDKComponents(subject.app, controls, {});
		controls.contact_label.dom.opaque = [];
		for (
			const markup of [
				labelMarkup.replace('<input id="contact-input" type="email">', ""),
				labelMarkup.replace(
					"</section>",
					'<input id="contact-input"></section>',
				),
				labelMarkup.replace(
					'<input id="contact-input" type="email">',
					'<template><input id="contact-input"></template>',
				),
				labelMarkup.replace(
					'<input id="contact-input" type="email">',
					'<div data-live="draft"><input id="contact-input"></div>',
				),
				labelMarkup.replace(
					'<input id="contact-input" type="email">',
					'<button id="contact-input">Wrong kind</button>',
				),
				labelMarkup.replace('type="email"', 'type="hidden"'),
				labelMarkup.replace('type="email"', 'type="checkbox"'),
				labelMarkup.replace(
					'<ui-label id="contact-label">',
					'<ui-label id="contact-label" for="contact-input">',
				),
				labelMarkup.replace("</ui-label>", "<input></ui-label>"),
				labelMarkup.replace(
					'<input id="contact-input" type="email"></section>',
					'</section><input id="contact-input">',
				),
			]
		) {
			await Deno.writeTextFile(file, markup);
			await assert.rejects(
				() => materializeSDKComponents(subject.app, controls, {}),
				/target|static|support|attribute|control|label/i,
			);
		}
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("label target cannot cross opaque ownership or compete with another naming writer", async () => {
	const subject = await fixture();
	const file = join(subject.app, "shell/screens/compose.html");
	try {
		const cases: {
			declarations: Record<string, unknown>;
			markup: string;
			rows: Record<string, typeof entities.draft>;
		}[] = [
			{
				declarations: {
					contact_label: labelDeclaration,
					second: { ...labelDeclaration, element: "other-label" },
				},
				markup: labelMarkup.replace(
					"</section>",
					'<ui-label id="other-label">Other</ui-label></section>',
				),
				rows: {},
			},
			{
				declarations: {
					contact_label: {
						...labelDeclaration,
						targets: { control: "contact-value" },
					},
					contact: fieldInputDeclaration,
				},
				markup: fieldInputMarkup.replace(
					"</section>",
					'<ui-label id="contact-label">Other</ui-label></section>',
				),
				rows: {
					draft: {
						...entities.draft,
						seed: [{ id: "main", content: '"text"' }],
					},
				},
			},
			{
				declarations: {
					contact_label: labelDeclaration,
					slider: {
						kind: "sdk-control",
						control: "slider",
						screen: "compose",
						element: "range",
						output: fieldInputDeclaration.output,
					},
				},
				markup: labelMarkup.replace(
					'<input id="contact-input" type="email">',
					'<ui-slider id="range"><ui-slider-control><ui-slider-thumb><input id="contact-input"></ui-slider-thumb></ui-slider-control><ui-slider-value></ui-slider-value></ui-slider>',
				),
				rows: {
					draft: { ...entities.draft, seed: [{ id: "main", content: "4" }] },
				},
			},
		];
		for (const item of cases) {
			const controls = await exportedSDKComponents(item.declarations);
			await Deno.writeTextFile(file, item.markup);
			await assert.rejects(
				() => materializeSDKComponents(subject.app, controls, item.rows),
				/conflict|competing writer|opaque|another component root/,
			);
		}
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("carousel compilation keeps fixed manual modes and static identities while deferring measured bounds", async () => {
	const declaration = {
		kind: "sdk-control",
		control: "carousel",
		screen: "compose",
		element: "slides",
		output: fieldInputDeclaration.output,
	};
	const controls = await exportedSDKComponents({ slides: declaration });
	for (const key of ["playing", "loop", "drag", "drag-free", "skip-snaps"]) {
		await exportedSDKComponents({
			slides: { ...declaration, config: { [key]: false } },
		});
		await assert.rejects(() =>
			exportedSDKComponents({
				slides: { ...declaration, config: { [key]: true } },
			})
		);
	}
	await assert.rejects(() =>
		exportedSDKComponents({
			slides: { ...declaration, readiness: { kind: "bypass" } },
		})
	);
	const markup =
		'<section class="screen" data-screen="compose"><ui-carousel id="slides"><ui-carousel-viewport><ui-carousel-content><ui-carousel-item><p>First</p></ui-carousel-item><ui-carousel-item><p>Second</p></ui-carousel-item><ui-carousel-item><p>Third</p></ui-carousel-item></ui-carousel-content></ui-carousel-viewport><ui-carousel-previous><button type="button">Previous</button></ui-carousel-previous><ui-carousel-next><button type="button">Next</button></ui-carousel-next></ui-carousel></section>';
	const subject = await fixture();
	const file = join(subject.app, "shell/screens/compose.html");
	const rows = (content: string) => ({
		draft: { ...entities.draft, seed: [{ id: "main", content }] },
	});
	try {
		await Deno.writeTextFile(file, markup);
		await materializeSDKComponents(subject.app, controls, rows("2"));
		const generated = await Deno.readTextFile(file);
		const document = parseHTML(generated).document;
		for (
			const selector of [
				"ui-carousel-viewport",
				"ui-carousel-content",
				"ui-carousel-item",
				"ui-carousel-previous button",
				"ui-carousel-next button",
			]
		) {
			for (const part of document.querySelectorAll(selector)) {
				assert.ok(part.id.startsWith("interaction-slides-part-"));
			}
		}
		assert.equal(
			document.querySelectorAll('[data-host-dom="interaction_slides"]').length,
			2,
		);
		assert.equal(document.querySelectorAll("[data-machine]").length, 1);
		await materializeSDKComponents(subject.app, controls, rows("2"));
		assert.equal(await Deno.readTextFile(file), generated);
		for (const seed of ["0", "-1", "1.5", "null", '"2"']) {
			await Deno.writeTextFile(file, markup);
			await assert.rejects(
				() => materializeSDKComponents(subject.app, controls, rows(seed)),
				/value|page|positive|integer|codec/i,
			);
		}
		for (
			const bad of [
				markup.replace(/<ui-carousel-item>.*?<\/ui-carousel-item>/g, ""),
				markup.replace(
					"<ui-carousel-content>",
					'<ui-carousel-content data-live="draft">',
				),
				markup.replace("<ui-carousel-item>", "<ui-carousel-item as-child>"),
				markup.replace(
					"<ui-carousel-next>",
					'<ui-carousel-next for="outside">',
				),
			]
		) {
			await Deno.writeTextFile(file, bad);
			await assert.rejects(
				() => materializeSDKComponents(subject.app, controls, rows("1")),
				/static|item|support/i,
			);
		}
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

const autocompleteDeclaration = {
	kind: "sdk-control",
	control: "autocomplete",
	screen: "compose",
	element: "destination",
	output: fieldInputDeclaration.output,
};
const autocompleteMarkup =
	'<section class="screen" data-screen="compose"><ui-autocomplete id="destination"><ui-autocomplete-label for="destination-input"><span data-text="label"></span></ui-autocomplete-label><ui-autocomplete-input><input id="destination-input" placeholder="Where next?"></ui-autocomplete-input><ui-autocomplete-trigger><button type="button">Suggestions</button></ui-autocomplete-trigger><ui-autocomplete-content hidden><ui-autocomplete-list data-live="people"><template data-item><ui-autocomplete-item value="{id}" label="{label}"><span data-text="label"></span></ui-autocomplete-item></template></ui-autocomplete-list></ui-autocomplete-content></ui-autocomplete></section>';

Deno.test("autocomplete exposes text state and closed nonmodal configuration including locked admission", async () => {
	const controls = await exportedSDKComponents({
		destination: {
			...autocompleteDeclaration,
			config: {
				disabled: true,
				"read-only": true,
				filter: false,
				"inline-complete": true,
				"auto-highlight": false,
				"open-on-focus": true,
			},
		},
	});
	assert.equal(controls.destination.bindingMode, "write");
	assert.deepEqual(controls.destination.dom.effects.output, [{
		...fieldInputDeclaration.output,
		bridge: "interaction-destination-commit",
	}]);
	assert.deepEqual(controls.destination.dom.opaque, [
		{ root: "destination", part: "ui-autocomplete-empty", optional: true },
		{ root: "destination", part: "ui-autocomplete-item-text", optional: true, many: true },
	]);
	for (
		const config of [
			{ presentation: "sheet" },
			{ modal: true },
			{ "submit-on-select": true },
			{ items: [] },
			{ filter: "customCallback" },
			{ value: "unbound" },
			{ selectedKey: "oslo" },
			{ container: "outside" },
			{ onValueChange: "handler" },
		]
	) {
		await assert.rejects(() =>
			exportedSDKComponents({
				destination: { ...autocompleteDeclaration, config },
			})
		);
	}
});

Deno.test("autocomplete confines static input and label references while preserving IVM suggestions and selected assets", async () => {
	const controls = await exportedSDKComponents({
		destination: autocompleteDeclaration,
	});
	const subject = await fixture();
	const file = join(subject.app, "shell/screens/compose.html");
	const rows = (content: string) => ({
		draft: { ...entities.draft, seed: [{ id: "main", content }] },
	});
	try {
		await Deno.writeTextFile(file, autocompleteMarkup);
		await materializeSDKComponents(
			subject.app,
			controls,
			rows('"Outside suggestions"'),
		);
		const generated = await Deno.readTextFile(file);
		const document = parseHTML(generated).document;
		assert.equal(
			document.querySelector("ui-autocomplete-input input")!.id,
			"destination-input",
		);
		assert.equal(
			document.querySelector("ui-autocomplete-label")!.getAttribute("for"),
			"destination-input",
		);
		assert.equal(
			document.querySelector("ui-autocomplete-list")!.getAttribute("data-live"),
			"people",
		);
		assert.equal(
			document.querySelector("template[data-item]")!.innerHTML,
			'<ui-autocomplete-item value="{id}" label="{label}"><span data-text="label"></span></ui-autocomplete-item>',
		);
		assert.equal(document.querySelectorAll("[data-machine]").length, 1);
		for (
			const part of document.querySelectorAll(
				"ui-autocomplete-label,ui-autocomplete-trigger button,ui-autocomplete-content",
			)
		) assert.ok(part.id.startsWith("interaction-destination-part-"));
		const hatch = await Deno.readTextFile(
			join(subject.app, "shell/hatches/interaction_destination.js"),
		);
		assert.match(hatch, /import '.\/ui-sdk\/controls\/autocomplete.js'/);
		assert.match(
			hatch,
			/"binding":\{"table":"draft","key":"main","field":"content"\}/,
		);
		assert.doesNotMatch(hatch, /selectedKey|"options"/);
		const assets = JSON.parse(
			await Deno.readTextFile(
				join(runtime, "components/ui-sdk/asset-manifest.json"),
			),
		);
		for (const asset of assets.controls.autocomplete.files) {
			await Deno.stat(
				join(
					subject.app,
					"shell/hatches",
					asset === "control-runtime.js" ? "ui-sdk-control-runtime.js" : asset,
				),
			);
		}
		await assert.rejects(
			() =>
				Deno.stat(join(subject.app, "shell/hatches/ui-sdk/controls/select.js")),
			Deno.errors.NotFound,
		);
		await materializeSDKComponents(
			subject.app,
			controls,
			rows('"Outside suggestions"'),
		);
		assert.equal(await Deno.readTextFile(file), generated);
		for (const seed of ["null", "42", "[]", '{"key":"oslo"}']) {
			await Deno.writeTextFile(file, autocompleteMarkup);
			await assert.rejects(
				() => materializeSDKComponents(subject.app, controls, rows(seed)),
				/codec/,
			);
		}
		for (
			const bad of [
				autocompleteMarkup.replace('for="destination-input"', 'for="outside"'),
				autocompleteMarkup.replace(
					"<ui-autocomplete-label ",
					'<ui-autocomplete-label data-live="people" ',
				),
				autocompleteMarkup.replace(
					'<ui-autocomplete-label for="destination-input"><span data-text="label"></span></ui-autocomplete-label>',
					'<template><ui-autocomplete-label for="outside">Other</ui-autocomplete-label></template>',
				),
				autocompleteMarkup.replace(
					"<ui-autocomplete-input>",
					'<ui-autocomplete-input data-live="people">',
				),
				autocompleteMarkup.replace(
					'<input id="destination-input" placeholder="Where next?">',
					"",
				),
				autocompleteMarkup.replace(
					"</ui-autocomplete-input>",
					'<input id="duplicate"></ui-autocomplete-input>',
				),
				autocompleteMarkup.replace(
					"<ui-autocomplete-content hidden>",
					'<ui-autocomplete-content data-live="people" hidden>',
				),
				autocompleteMarkup.replace(
					"</ui-autocomplete>",
					"<ui-autocomplete-content></ui-autocomplete-content></ui-autocomplete>",
				),
				autocompleteMarkup.replace(
					"<ui-autocomplete-item value=",
					'<ui-autocomplete-item for="outside" value=',
				),
				autocompleteMarkup.replace(
					"<ui-autocomplete-content hidden>",
					"<ui-autocomplete-content as-child hidden>",
				),
				autocompleteMarkup.replace(
					"<ui-autocomplete-content hidden>",
					'<ui-autocomplete-content container="body" hidden>',
				),
				autocompleteMarkup.replace(
					"<ui-autocomplete id=",
					'<ui-autocomplete value="unbound" id=',
				),
				autocompleteMarkup.replace(
					"<ui-autocomplete id=",
					"<ui-autocomplete disabled id=",
				),
			]
		) {
			await Deno.writeTextFile(file, bad);
			await assert.rejects(
				() => materializeSDKComponents(subject.app, controls, rows('""')),
				/static|declared control|support|attribute|exactly one|row binding|belongs in config/i,
			);
		}
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

const resizableDeclaration = {
	kind: "sdk-control",
	control: "resizable",
	screen: "compose",
	element: "workspace",
	output: fieldInputDeclaration.output,
};
const resizableMarkup =
	'<section class="screen" data-screen="compose"><ui-resizable id="workspace" style="width:100%;height:200px"><ui-resizable-panel default-size="40" min-size="20" max-size="80"><div data-live="people"><template data-item><p data-text="label"></p></template></div></ui-resizable-panel><ui-resizable-handle aria-label="Resize workspace"></ui-resizable-handle><ui-resizable-panel default-size="60"><p>Editor</p></ui-resizable-panel></ui-resizable></section>';

Deno.test("resizable declares only numeric layout configuration and its maintained cursor effect", async () => {
	const controls = await exportedSDKComponents({
		workspace: {
			...resizableDeclaration,
			config: {
				orientation: "vertical",
				disabled: false,
				step: 2,
				"large-step": 10,
			},
		},
	});
	const spec = controls.workspace as any;
	assert.equal(spec.bindingMode, "write");
	assert.deepEqual(spec.dom.effects.document, [
		"ui-sdk-shared-styles",
		"ui-sdk-resizable-cursor",
	]);
	for (
		const config of [
			{ "auto-save-id": "local" },
			{ "default-layout": [40, 60] },
			{ debug: true },
			{ orientation: "diagonal" },
			{ step: "10px" },
			{ onLayoutChange: "handler" },
		]
	) {
		await assert.rejects(() =>
			exportedSDKComponents({ workspace: { ...resizableDeclaration, config } })
		);
	}
	await assert.rejects(() =>
		exportedSDKComponents({
			workspace: {
				...resizableDeclaration,
				dom: { effects: { document: ["storage"] } },
			},
		})
	);
});

Deno.test("resizable shares static structure and finite layout cardinality validation while preserving panel data", async () => {
	const subject = await fixture();
	const file = join(subject.app, "shell/screens/compose.html");
	const controls = await exportedSDKComponents({
		workspace: resizableDeclaration,
	});
	const rows = (content: string) => ({
		draft: { ...entities.draft, seed: [{ id: "main", content }] },
	});
	try {
		await Deno.writeTextFile(file, resizableMarkup);
		await materializeSDKComponents(subject.app, controls, rows("[40,60]"));
		const generated = await Deno.readTextFile(file);
		const document = parseHTML(generated).document;
		for (
			const part of document.querySelectorAll(
				"ui-resizable-panel,ui-resizable-handle",
			)
		) {
			assert.ok(part.id.startsWith("interaction-workspace-part-"));
		}
		assert.equal(
			document.querySelector('[data-live="people"]')!.querySelector("template")!
				.innerHTML,
			'<p data-text="label"></p>',
		);
		assert.equal(document.querySelectorAll("[data-machine]").length, 1);
		assert.equal(
			document.querySelector("ui-resizable")!.getAttribute("style"),
			"width:100%;height:200px",
		);
		await materializeSDKComponents(subject.app, controls, rows("[40,60]"));
		assert.equal(await Deno.readTextFile(file), generated);
		await Deno.writeTextFile(
			file,
			resizableMarkup.replace('default-size="40"', 'default-size="20"').replace(
				'default-size="60"',
				'default-size="30"',
			).replace(
				"</ui-resizable>",
				'<ui-resizable-handle aria-label="Resize preview"></ui-resizable-handle><ui-resizable-panel default-size="50"><p>Preview</p></ui-resizable-panel></ui-resizable>',
			),
		);
		await materializeSDKComponents(subject.app, controls, rows("[20,30,50]"));
		for (
			const seed of [
				"[]",
				"[100]",
				"[20,30,50]",
				"[1e309,50]",
				"[null,50]",
				'["40",60]',
				"null",
				"40",
				"[NaN,50]",
			]
		) {
			await Deno.writeTextFile(file, resizableMarkup);
			await assert.rejects(
				() => materializeSDKComponents(subject.app, controls, rows(seed)),
				/codec|layout|cardinality|structure|panel|JSON|Unexpected/i,
			);
		}
		for (
			const bad of [
				resizableMarkup.replace(
					/<ui-resizable-handle[^>]*><\/ui-resizable-handle>/,
					"",
				),
				resizableMarkup.replace(
					"</ui-resizable>",
					"<ui-resizable-handle></ui-resizable-handle></ui-resizable>",
				),
				resizableMarkup.replace(
					'<ui-resizable-panel default-size="40"',
					'<ui-resizable-handle></ui-resizable-handle><ui-resizable-panel default-size="40"',
				).replace(
					'<ui-resizable-handle aria-label="Resize workspace"></ui-resizable-handle>',
					"",
				),
				resizableMarkup.replace(
					'<ui-resizable-panel default-size="40"',
					'<ui-resizable-panel data-live="people" default-size="40"',
				),
				resizableMarkup.replace(
					"<ui-resizable-handle ",
					'<ui-resizable-handle data-live="people" ',
				),
				resizableMarkup.replace(
					'<ui-resizable-panel default-size="60"><p>Editor</p></ui-resizable-panel>',
					'<template><ui-resizable-panel default-size="60"><p>Editor</p></ui-resizable-panel></template>',
				),
				resizableMarkup.replace(
					"<ui-resizable-handle ",
					'<ui-resizable-handle for="outside" ',
				),
				resizableMarkup.replace(
					'<ui-resizable-panel default-size="40"',
					'<ui-resizable-panel as-child default-size="40"',
				),
				resizableMarkup.replace(
					"<ui-resizable id=",
					'<ui-resizable auto-save-id="local" id=',
				),
				resizableMarkup.replace(
					"<ui-resizable id=",
					'<ui-resizable default-layout="[40,60]" id=',
				),
				resizableMarkup.replace('default-size="40"', 'default-size="40px"'),
				resizableMarkup.replace(
					'default-size="40"',
					'default-size="40" style="flex-basis:40%"',
				),
			]
		) {
			await Deno.writeTextFile(file, bad);
			await assert.rejects(
				() => materializeSDKComponents(subject.app, controls, rows("[40,60]")),
				/static|panel|handle|support|attribute|conflict|owned/i,
			);
		}
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("SDK coverage preflight rejects orphan markup across screens before writing generated output", async () => {
	const subject = await fixture();
	const file = join(subject.app, "shell/screens/compose.html");
	const controls = await exportedSDKComponents({
		contact_label: labelDeclaration,
		tools: {
			kind: "sdk-control",
			control: "toolbar",
			screen: "compose",
			element: "tools",
		},
	});
	const markup = labelMarkup.replace(
		"</section>",
		'<ui-toolbar id="tools"><ui-toolbar-link><a>Notes</a></ui-toolbar-link></ui-toolbar></section>',
	);
	try {
		await assert.rejects(
			() => materializeSDKComponents(subject.app, {}, {}),
			/no declared interaction owner/,
		);
		for (
			const html of [
				markup.replace(
					"</section>",
					'<ui-label for="outside">Orphan</ui-label></section>',
				),
				markup.replace(
					"</ui-toolbar>",
					"<ui-label><input></ui-label></ui-toolbar>",
				),
				markup.replace("</ui-toolbar>", "<ui-toolbar></ui-toolbar>"),
				markup.replace(
					"</ui-toolbar>",
					'<template><ui-label for="outside">Orphan</ui-label></template></ui-toolbar>',
				),
			]
		) {
			await Deno.writeTextFile(file, html);
			await assert.rejects(
				() => materializeSDKComponents(subject.app, controls, {}),
				/no declared interaction owner|does not allow authored/,
			);
			assert.equal(await Deno.readTextFile(file), html);
		}
		await Deno.writeTextFile(file, markup);
		const archive = join(subject.app, "shell/screens/archive.html");
		await Deno.writeTextFile(
			archive,
			'<section class="screen" data-screen="archive"><template><ui-label for="outside">Orphan</ui-label></template></section>',
		);
		await assert.rejects(
			() => materializeSDKComponents(subject.app, controls, {}),
			/no declared interaction owner/,
		);
		assert.equal(await Deno.readTextFile(file), markup);
		await Deno.remove(archive);
		await materializeSDKComponents(subject.app, controls, {});
		await Deno.writeTextFile(
			file,
			markup.replace(
				'<ui-label id="contact-label">Contact</ui-label>',
				'<template><ui-label id="contact-label">Contact</ui-label></template>',
			),
		);
		await assert.rejects(
			() => materializeSDKComponents(subject.app, controls, {}),
			/needs one ui-label/,
		);
		await Deno.writeTextFile(
			file,
			'<section class="screen" data-screen="compose"><ui-local-widget>Independent custom element</ui-local-widget></section>',
		);
		await materializeSDKComponents(subject.app, {}, {});
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("Vercel styling on a live form ships the pinned CSS without a controller", async () => {
	const subject = await fixture();
	try {
		const file = join(subject.app, "shell/screens/compose.html");
		const markup = '<section class="screen" data-screen="compose"><form data-ui-sdk-style data-live="draft"><button type="submit" data-slot="button">Save</button></form></section>';
		await Deno.writeTextFile(file, markup);
		await materializeSDKComponents(subject.app, {}, {}, ["compose"]);
		assert.equal(await Deno.readTextFile(file), markup);
		assert.deepEqual(await Deno.readFile(join(subject.app, "shell/shared/ui-sdk.css")), await Deno.readFile(join(runtime, "components/ui-sdk/runtime.css")));
		await assert.rejects(() => Deno.stat(join(subject.app, "shell/hatches")), Deno.errors.NotFound);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("Vercel native markup carries reviewed static attributes through generation", async () => {
	const subject = await fixture();
	try {
		const file = join(subject.app, "shell/screens/compose.html");
		const markup =
			'<section class="screen" data-screen="compose"><ui-separator id="line" orientation="vertical"></ui-separator></section>';
		await Deno.writeTextFile(file, markup);
		const controls = await exportedSDKComponents({
			line: {
				kind: "sdk-control",
				control: "separator",
				screen: "compose",
				element: "line",
			},
		});
		await materializeSDKComponents(subject.app, controls, {}, ["compose"]);
		assert.match(
			await Deno.readTextFile(
				join(subject.app, "shell/hatches/interaction_line.js"),
			),
			/"orientation":"vertical"/,
		);
		await materializeSDKComponents(subject.app, controls, {}, ["compose"]);
		for (
			const [attribute, error] of [[
				'orientation="diagonal"',
				/Invalid static orientation/,
			], ['orientation="{row}"', /requires a literal/]] as const
		) {
			await Deno.writeTextFile(
				file,
				markup.replace('orientation="vertical"', attribute),
			);
			await assert.rejects(
				() => materializeSDKComponents(subject.app, controls, {}, ["compose"]),
				error,
			);
		}
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("row form buttons compile to slots without silently losing controller options", async () => {
	const { projectRowControls } = await import("./native-component-catalogs.ts");
	const section = (button: string) => parseHTML(
		'<section><template data-item><form data-action="create">' + button + '</form></template></section>',
	).document.querySelector("section")!;
	const row = section('<ui-button><button type="submit" name="choice" value="{id}">Approve</button></ui-button>');
	assert.equal(projectRowControls(row), true);
	assert.equal(projectRowControls(row), false);
	assert.match(row.outerHTML, /data-slot="button"/);
	assert.match(row.outerHTML, /value="\{id\}"/);
	assert.doesNotMatch(row.outerHTML, /ui-button/);
	for (const markup of [
		'<ui-button disabled><button type="submit">Approve</button></ui-button>',
		'<ui-button><button type="button">Open</button></ui-button>',
		'<ui-button><button type="submit">Approve</button><button>Cancel</button></ui-button>',
	]) assert.throws(() => projectRowControls(section(markup)), /Repeated ui-button/);
});

Deno.test("removing the last row-bound control preserves its minted table and retires its state", async () => {
	const { root, app } = await fixture();
	try {
		const path = join(app, "program_interactions.cue");
		await Deno.writeTextFile(join(app, "program.cue"), 'package test\nimport "github.com/bonisoft3/pronto"\n');
		await Deno.writeTextFile(path, 'package test\ncode: state: entities: Draft: {table: "interaction_draft_state"}\n');
		const entities = {
			Draft: {
				id: "0x0123456789abcdef", table: "interaction_draft_state",
				fields: [{ ordinal: 1, name: "id", type: "string", pk: true }, { ordinal: 2, name: "phase", type: "string" }],
			},
		};
		await interactionSchema(app, {}, entities);
		const output = await Deno.readTextFile(path);
		assert.match(output, /id: "0x0123456789abcdef"/);
		assert.match(output, /ordinal: 2, name: "phase", type: "string", retired: true/);
		assert.match(output, /seed: \[\]/);
		await interactionSchema(app, {}, entities);
		assert.equal(await Deno.readTextFile(path), output);
	} finally {
		await Deno.remove(root, { recursive: true });
	}
});

Deno.test("repeated disclosures keep local state and preserve row bindings", async () => {
	const { projectRowControls } = await import("./native-component-catalogs.ts");
	const section = (attrs: string) => parseHTML(
		`<section><template data-item><ui-collapsible ${attrs}><ui-collapsible-trigger><button data-text="{title}"></button></ui-collapsible-trigger><ui-collapsible-panel><p data-text="{body}"></p></ui-collapsible-panel></ui-collapsible></template></section>`,
	).document.querySelector("section")!;
	const row = section('class="prior"');
	assert.equal(projectRowControls(row), true);
	assert.match(row.outerHTML, /<details[^>]*class="prior"/);
	assert.match(row.outerHTML, /<summary[^>]*data-text="\{title\}"/);
	assert.match(row.outerHTML, /<p data-text="\{body\}"/);
	assert.equal(projectRowControls(row), false);
	for (const attr of ['id="shared"', 'open', 'disabled']) assert.throws(() => projectRowControls(section(attr)), /Repeated ui-collapsible/);
});

Deno.test("standalone page assets select pinned modules without a screen controller or state bridge", async () => {
	const subject = await fixture();
	try {
		const folder = join(subject.app, "shell/hatches/ui-sdk/controls");
		await Deno.writeTextFile(join(subject.app, "shell/screens/compose.html"), '<section class="screen" data-screen="compose"></section>');
		await materializeSDKComponents(subject.app, {}, {}, [], ["collapsible"]);
		const file = join(folder, "collapsible.js");
		const before = await Deno.stat(file);
		assert(before.isFile);
		await materializeSDKComponents(subject.app, {}, {}, [], ["collapsible"]);
		assert.deepEqual((await Deno.stat(file)).mtime, before.mtime);
		assert((await Deno.stat(join(subject.app, "shell/shared/ui-sdk.css"))).isFile);
		await assert.rejects(Deno.stat(join(folder, "select.js")), Deno.errors.NotFound);
		await materializeSDKComponents(subject.app, {}, {}, [], ["button"]);
		await assert.rejects(Deno.stat(file), Deno.errors.NotFound);
		await assert.rejects(materializeSDKComponents(subject.app, {}, {}, [], ["../custom"]), /Unknown Vercel page control/);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("compiled screens remove only generated SDK styles when switching to headless", async () => {
	const subject = await fixture();
	try {
		const css = join(subject.app, "shell/screens/compose.css");
		const shared = join(subject.app, "shell/shared/ui-sdk.css");
		const original = await Deno.readTextFile(css);
		const sync = (headless: string[], preserve = false) =>
			syncSDKStyles(join(runtime, "components/ui-sdk"), subject.app, ["compose"], new Set(headless), false, preserve);
		await sync([]);
		await sync([]);
		assert.equal((await Deno.readTextFile(css)).match(/pronto:ui-sdk-style/g)?.length, 1);
		await syncSDKStyles(join(runtime, "components/ui-sdk"), subject.app, [], new Set(), false, true);
		assert.equal(await Deno.readTextFile(css), original);
		await sync([]);
		await sync(["compose"], true);
		assert.equal(await Deno.readTextFile(css), original);
		await Deno.stat(shared);
		await sync(["compose"]);
		await assert.rejects(Deno.stat(shared), Deno.errors.NotFound);
		await Deno.writeTextFile(shared, ".local {}");
		await sync(["compose"]);
		assert.equal(await Deno.readTextFile(shared), ".local {}");
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("headless Vercel screens ship JS hatches and data-slot projection without SDK CSS or style attributes", async () => {
	const subject = await fixture();
	try {
		const file = join(subject.app, "shell/screens/compose.html");
		const cssFile = join(subject.app, "shell/screens/compose.css");
		const originalCss = await Deno.readTextFile(cssFile);
		const markup =
			'<section class="screen" data-screen="compose"><ui-separator id="line" orientation="vertical"></ui-separator></section>';
		await Deno.writeTextFile(file, markup);
		const controls = await exportedSDKComponents({
			line: {
				kind: "sdk-control",
				control: "separator",
				screen: "compose",
				element: "line",
			},
		});
		await materializeSDKComponents(subject.app, controls, {}, ["compose"], [], ["compose"]);
		assert.match(
			await Deno.readTextFile(join(subject.app, "shell/hatches/interaction_line.js")),
			/"orientation":"vertical"/,
		);
		await assert.rejects(() => Deno.stat(join(subject.app, "shell/shared/ui-sdk.css")), Deno.errors.NotFound);
		assert.equal(await Deno.readTextFile(cssFile), originalCss);
		const document = parseHTML(await Deno.readTextFile(file)).document;
		assert.equal(document.querySelector("[data-ui-sdk-style]"), null);
		assert.equal(document.querySelector("[data-ui-sdk-style-generated]"), null);

		const { projectRowControls } = await import("./native-component-catalogs.ts");
		const row = parseHTML(
			'<section><template data-item><form data-action="create"><ui-button><button type="submit">Approve</button></ui-button><ui-collapsible><ui-collapsible-trigger><button data-text="{title}"></button></ui-collapsible-trigger><ui-collapsible-panel><p data-text="{body}"></p></ui-collapsible-panel></ui-collapsible></form></template></section>',
		).document.querySelector("section")!;
		assert.equal(projectRowControls(row, false), true);
		assert.match(row.outerHTML, /data-slot="button"/);
		assert.match(row.outerHTML, /data-slot="collapsible-trigger"/);
		assert.doesNotMatch(row.outerHTML, /data-ui-sdk-style/);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("switching a Vercel screen to headless cleans generated CSS while preserving authored attributes and CSS", async () => {
	const subject = await fixture();
	try {
		const file = join(subject.app, "shell/screens/compose.html");
		const cssFile = join(subject.app, "shell/screens/compose.css");
		const sharedCss = join(subject.app, "shell/shared/ui-sdk.css");
		const originalCss = await Deno.readTextFile(cssFile);
		const markup =
			'<section class="screen" data-screen="compose"><div id="authored" data-ui-sdk-style></div><ui-separator id="line" orientation="vertical"></ui-separator></section>';
		await Deno.writeTextFile(file, markup);
		const controls = await exportedSDKComponents({
			line: {
				kind: "sdk-control",
				control: "separator",
				screen: "compose",
				element: "line",
			},
		});
		await materializeSDKComponents(subject.app, controls, {}, ["compose"]);
		assert((await Deno.stat(sharedCss)).isFile);
		assert.match(await Deno.readTextFile(cssFile), /pronto:ui-sdk-style/);
		assert.match(await Deno.readTextFile(file), /data-ui-sdk-style-generated/);

		// Preserves shared ui-sdk.css when another screen still references it via files.shared.
		await materializeSDKComponents(subject.app, controls, {}, ["compose"], [], ["compose"], true);
		assert((await Deno.stat(sharedCss)).isFile);
		assert.equal(await Deno.readTextFile(cssFile), originalCss);

		await materializeSDKComponents(subject.app, controls, {}, ["compose"], [], ["compose"]);
		await assert.rejects(() => Deno.stat(sharedCss), Deno.errors.NotFound);
		assert.equal(await Deno.readTextFile(cssFile), originalCss);
		const document = parseHTML(await Deno.readTextFile(file)).document;
		assert.equal(document.querySelector("[data-ui-sdk-style-generated]"), null);
		assert.deepEqual(
			[...document.querySelectorAll("[data-ui-sdk-style]")].map((element) => element.id),
			["authored"],
		);

		await Deno.mkdir(join(subject.app, "shell/shared"), { recursive: true });
		await Deno.writeTextFile(sharedCss, "/* hand-authored */\n");
		await materializeSDKComponents(subject.app, controls, {}, ["compose"], [], ["compose"]);
		assert.equal(await Deno.readTextFile(sharedCss), "/* hand-authored */\n");
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("mixed styled and headless Vercel screens share ui-sdk.css only with styled screens", async () => {
	const subject = await fixture();
	try {
		const styledHtml = join(subject.app, "shell/screens/compose.html");
		const styledCss = join(subject.app, "shell/screens/compose.css");
		const plainHtml = join(subject.app, "shell/screens/plain.html");
		const plainCss = join(subject.app, "shell/screens/plain.css");
		const originalCss = await Deno.readTextFile(styledCss);
		await Deno.writeTextFile(
			styledHtml,
			'<section class="screen" data-screen="compose"><ui-separator id="styled-line"></ui-separator></section>',
		);
		await Deno.writeTextFile(
			plainHtml,
			'<section class="screen" data-screen="plain"><ui-separator id="plain-line"></ui-separator></section>',
		);
		await Deno.writeTextFile(plainCss, originalCss);
		const controls = await exportedSDKComponents({
			styled_line: { kind: "sdk-control", control: "separator", screen: "compose", element: "styled-line" },
			plain_line: { kind: "sdk-control", control: "separator", screen: "plain", element: "plain-line" },
		});
		await materializeSDKComponents(subject.app, controls, {}, ["compose", "plain"], [], ["plain"]);
		assert((await Deno.stat(join(subject.app, "shell/shared/ui-sdk.css"))).isFile);
		assert.match(await Deno.readTextFile(styledCss), /pronto:ui-sdk-style/);
		assert.equal(await Deno.readTextFile(plainCss), originalCss);
		assert.deepEqual(
			[...parseHTML(await Deno.readTextFile(styledHtml)).document.querySelectorAll("[data-ui-sdk-style]")].map((e) => e.id),
			["styled-line"],
		);
		assert.equal(parseHTML(await Deno.readTextFile(plainHtml)).document.querySelector("[data-ui-sdk-style]"), null);

		const runCue = async (source: string) => {
			const child = new Deno.Command("cue", {
				args: ["export", "-", "-e", "out", "--out", "json"],
				cwd: fileURLToPath(new URL("../..", import.meta.url)),
				stdin: "piped",
				stdout: "piped",
				stderr: "piped",
			}).spawn();
			const writer = child.stdin.getWriter();
			await writer.write(new TextEncoder().encode(source));
			await writer.close();
			const result = await child.output();
			return {
				success: result.success,
				stdout: new TextDecoder().decode(result.stdout),
				stderr: new TextDecoder().decode(result.stderr),
			};
		};

		const exportProgram = async (
			styledScreenStyle: boolean,
			includeInteraction = true,
			extra: { plainShared?: string[]; plainStyle?: boolean } = {},
		) => {
			const styleBlock = styledScreenStyle ? "" : ", options: vercel: style: false";
			const plainStyleOption = extra.plainStyle === undefined
				? "options: vercel: style: false, "
				: `options: vercel: style: ${extra.plainStyle}, `;
			const plainShared = JSON.stringify(extra.plainShared ?? ["shell/shared/theme.css"]);
			const plainInteractions = includeInteraction
				? 'plain_line: {kind: "sdk-control", control: "separator", screen: "plain", element: "plain-line", dom: {profile: "ui-sdk/control-separator-v1", opaque: [], effects: {document: ["ui-sdk-shared-styles"], output: []}}}'
				: "";
			const source = `package test
import "github.com/bonisoft3/pronto"
app: pronto.#App & {
 meta: {name: "sdk-headless", description: "Headless SDK delivery", ir: sha256: "", targets: [], clocks: [], decisions: {}, tests: {}}
 state: {entities: {}, pipelines: {}}
 capabilities: {hatches: {}, vendored: {}}
 surface: {
  screens: {
   styled: {vercel: true${styleBlock}, title: "Styled", route: "/", ssr: "spa", markup: "<main></main>", reads: [], forms: [], states: [], files: shared: ["shell/shared/theme.css"]}
   plain: {${plainStyleOption}title: "Plain", route: "/plain", ssr: "spa", markup: "<main></main>", reads: [], forms: [], states: [], files: shared: ${plainShared}}
  }
  interactions: {${plainInteractions}}
  handlers: {}, flows: {}
 }
}
terminal: (pronto.#DefaultTerminal & {code: app}).out
out: {screens: terminal.surface.screens, statics: [for s in terminal.surface.statics if s.file == "shell/shared/ui-sdk.css" {s}]}
`;
			const result = await runCue(source);
			return result;
		};

		const mixedResult = await exportProgram(true);
		assert.equal(mixedResult.success, true, mixedResult.stderr);
		const mixed = JSON.parse(mixedResult.stdout);
		assert.deepEqual(mixed.screens.find((s: { name: string }) => s.name === "styled").shared, ["shell/shared/theme.css", "shell/shared/ui-sdk.css"]);
		assert.deepEqual(mixed.screens.find((s: { name: string }) => s.name === "plain").shared, ["shell/shared/theme.css"]);
		assert.deepEqual(mixed.statics, [{ file: "shell/shared/ui-sdk.css", target: "/srv/shell/shared/ui-sdk.css", watch: true }]);

		const allHeadlessResult = await exportProgram(false);
		assert.equal(allHeadlessResult.success, true, allHeadlessResult.stderr);
		const allHeadless = JSON.parse(allHeadlessResult.stdout);
		assert.deepEqual(allHeadless.screens.find((s: { name: string }) => s.name === "styled").shared, ["shell/shared/theme.css"]);
		assert.deepEqual(allHeadless.screens.find((s: { name: string }) => s.name === "plain").shared, ["shell/shared/theme.css"]);
		assert.deepEqual(allHeadless.statics, []);

		const unusedOption = await exportProgram(false, false);
		assert.equal(unusedOption.success, false);
		assert.match(unusedOption.stderr, /options\.vercel\.style requires/);

		const unusedTrueOption = await exportProgram(false, false, { plainStyle: true });
		assert.equal(unusedTrueOption.success, false);
		assert.match(unusedTrueOption.stderr, /options\.vercel\.style requires/);

		const conflictingShared = await exportProgram(true, true, { plainShared: ["shell/shared/ui-sdk.css"] });
		assert.equal(conflictingShared.success, false);
		assert.match(conflictingShared.stderr, /conflicts with explicit shell\/shared\/ui-sdk\.css/);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("interaction hatches join the hatches a screen declares", async () => {
	const source = `package test
import "github.com/bonisoft3/pronto"
#Case: {
	declared: [...string]
	app: pronto.#App & {
		meta: {name: "screen-hatches", description: "Screen hatches", ir: sha256: "", targets: [], clocks: [], decisions: {}, tests: {}}
		state: {entities: {}, pipelines: {}}
		capabilities: {hatches: dealer: {kind: "host-dom", note: "Third-party widget", src: "shell/hatches/dealer.js", files: ["shell/hatches/dealer.js"]}, vendored: {}}
		surface: {
			screens: {
				compose: {title: "Compose", route: "/", ssr: "ssr", markup: "<main></main>", reads: [], forms: [], states: [], hatches: declared}
				plain: {title: "Plain", route: "/plain", markup: "<main></main>", reads: [], forms: [], states: [], hatches: ["dealer"]}
			}
			interactions: message: {kind: "sdk-combobox", screen: "compose", element: "picker", options: table: "people", output: {table: "draft", id: "main", field: "content"}}
			handlers: {}, flows: {}
		}
	}
	routes: {for r in (pronto.#shellConfig & {code: app}).out.routes {(r.screen): r.hatches}}
}
out: {
	none: (#Case & {declared: []}).routes
	own: (#Case & {declared: ["dealer"]}).routes
	explicit: (#Case & {declared: ["interaction_message", "dealer"]}).routes
}
`;
	const child = new Deno.Command("cue", {
		args: ["export", "-", "-e", "out", "--out", "json"],
		cwd: fileURLToPath(new URL("../..", import.meta.url)),
		stdin: "piped",
		stdout: "piped",
		stderr: "piped",
	}).spawn();
	const writer = child.stdin.getWriter();
	await writer.write(new TextEncoder().encode(source));
	await writer.close();
	const result = await child.output();
	assert.equal(result.success, true, new TextDecoder().decode(result.stderr));
	assert.deepEqual(JSON.parse(new TextDecoder().decode(result.stdout)), {
		none: { compose: ["interaction_message"], plain: ["dealer"] },
		own: { compose: ["dealer", "interaction_message"], plain: ["dealer"] },
		explicit: { compose: ["interaction_message", "dealer"], plain: ["dealer"] },
	});
});

Deno.test("SDK combobox and token-editor forward where filters and preserve scroll-observation attributes", async () => {
	const subject = await fixture();
	const rows = {
		...entities,
		draft: { ...entities.draft, seed: [{ id: "main", content: "" }] },
	};
	try {
		const comboHtml =
			'<section class="screen" data-screen="compose"><ui-dialog id="chooser"><ui-dialog-trigger><button>Choose</button></ui-dialog-trigger><ui-dialog-backdrop hidden></ui-dialog-backdrop><ui-dialog-content><ui-dialog-title>Choose</ui-dialog-title><ui-combobox id="picker"><ui-combobox-label>Reviewer</ui-combobox-label><ui-combobox-input><input></ui-combobox-input><ui-combobox-content><ui-combobox-empty>No match</ui-combobox-empty><ui-combobox-list id="picker-list" data-live="people" data-reads="people" data-on-scrollend="more"><template data-item><ui-combobox-item value="{id}" label="{label}"></ui-combobox-item></template></ui-combobox-list></ui-combobox-content></ui-combobox><ui-dialog-close><button>Done</button></ui-dialog-close></ui-dialog-content></ui-dialog></section>';
		const combo = {
			...declaration,
			kind: "sdk-combobox",
			dom: { profile: "ui-sdk/combobox-dialog-v1", opaque: [] },
			element: "picker",
			dialog: { element: "chooser" },
			options: {
				table: "people",
				filter: { src: "shell/callbacks/people.js" },
				where: "shown=eq.yes",
				limit: 10,
			},
		};
		await Deno.writeTextFile(join(subject.app, "shell/screens/compose.html"), comboHtml);
		await materializeSDKComponents(subject.app, { message: combo }, rows);
		const comboGenerated = await Deno.readTextFile(join(subject.app, "shell/hatches/interaction_message.js"));
		assert.match(comboGenerated, /"filter":"shown=eq\.yes"/);
		const comboEmitted = await Deno.readTextFile(join(subject.app, "shell/screens/compose.html"));
		assert.match(comboEmitted, /id="picker-list"/);
		assert.match(comboEmitted, /data-reads="people"/);
		assert.match(comboEmitted, /data-on-scrollend="more"/);
		assert.match(comboEmitted, /data-filter="shown=eq\.yes&limit=10"/);

		await assert.rejects(
			() => materializeSDKComponents(subject.app, { message: { ...combo, options: { ...combo.options, where: "limit=5" } } }, rows),
			/where clause cannot specify limit, offset, or order/,
		);
		await assert.rejects(
			() => materializeSDKComponents(subject.app, { message: { ...combo, options: { ...combo.options, where: "offset=10" } } }, rows),
			/where clause cannot specify limit, offset, or order/,
		);
		await assert.rejects(
			() => materializeSDKComponents(subject.app, { message: { ...combo, options: { ...combo.options, where: "shown=eq.yes&order=id.desc" } } }, rows),
			/where clause cannot specify limit, offset, or order/,
		);
		await assert.rejects(
			() => materializeSDKComponents(subject.app, { message: { ...combo, options: { ...combo.options, where: "owner=eq.{params.owner}" } } }, rows),
			/where clause cannot contain placeholders/,
		);
		await assert.rejects(
			() => materializeSDKComponents(subject.app, { message: { ...combo, options: { ...combo.options, where: "not-a-filter" } } }, rows),
			/where clause is invalid/,
		);

		const tokenHtml =
			'<section class="screen" data-screen="compose"><ui-token-input id="composer"><ui-token-input-editor aria-label="Message"></ui-token-input-editor><template><ui-token-input-token data-kind="{kind}"><strong data-text="{label}"></strong><small data-text="{badge}"></small><ui-token-input-token-remove aria-label="Remove {label}"></ui-token-input-token-remove></ui-token-input-token></template><ui-trigger-menu id="mentions"><ui-trigger-menu-content><ui-trigger-menu-list><div id="mentions-list" data-live="people" data-reads="people" data-on-scrollend="more"><template data-item><ui-trigger-menu-item></ui-trigger-menu-item></template></div></ui-trigger-menu-list></ui-trigger-menu-content></ui-trigger-menu></ui-token-input></section>';
		const tokenRows = {
			...entities,
			draft: { ...entities.draft, seed: [{ id: "main", content: "[]" }] },
		};
		const tokenDecl = {
			...declaration,
			mentions: { ...declaration.mentions, where: "shown=eq.yes" },
		};
		await Deno.writeTextFile(join(subject.app, "shell/screens/compose.html"), tokenHtml);
		await materializeSDKComponents(subject.app, { message: tokenDecl }, tokenRows);
		const tokenGenerated = await Deno.readTextFile(join(subject.app, "shell/hatches/interaction_message.js"));
		assert.match(tokenGenerated, /"filter":"shown=eq\.yes"/);
		const tokenEmitted = await Deno.readTextFile(join(subject.app, "shell/screens/compose.html"));
		assert.match(tokenEmitted, /id="mentions-list"/);
		assert.match(tokenEmitted, /data-reads="people"/);
		assert.match(tokenEmitted, /data-on-scrollend="more"/);
		assert.match(tokenEmitted, /data-filter="shown=eq\.yes&limit=7"/);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("SDK combobox supports standalone multiple chips, query row, remote durability, custom order, limit > 100, and {query} server filters", async () => {
	const subject = await fixture();
	try {
		const remoteEntities = {
			tags: {
				table: "tags",
				durability: "server",
				fields: [
					{ name: "id", type: "uuid" },
					{ name: "name", type: "string" },
				],
			},
			search: {
				table: "search",
				durability: "tab",
				fields: [
					{ name: "id", type: "string" },
					{ name: "q", type: "string" },
				],
				seed: [{ id: "main", q: "" }],
			},
			expense_draft: {
				table: "expense_draft",
				durability: "live",
				fields: [
					{ name: "id", type: "string" },
					{ name: "tag_ids", type: "string" },
				],
			},
		};
		const multiHtml =
			'<section class="screen" data-screen="compose"><ui-combobox id="tags" multiple><ui-combobox-label>Tags</ui-combobox-label><ui-combobox-chips><ui-combobox-input><input></ui-combobox-input><ui-combobox-chips-overflow></ui-combobox-chips-overflow></ui-combobox-chips><ui-combobox-trigger><button type="button">Open</button></ui-combobox-trigger><ui-combobox-clear><button type="button">Clear</button></ui-combobox-clear><ui-combobox-content><ui-combobox-empty>None</ui-combobox-empty><ui-combobox-list data-live="tags"><template data-item><ui-combobox-item value="{id}" label="{name}"></ui-combobox-item></template></ui-combobox-list></ui-combobox-content></ui-combobox></section>';
		const multiSpec = {
			name: "tags",
			kind: "sdk-combobox",
			screen: "compose",
			element: "tags",
			state: { table: "interaction_tags_state", id: "main" },
			multiple: true,
			maxSelected: 5,
			query: { table: "search", id: "main", field: "q" },
			output: { table: "expense_draft", id: "main", field: "tag_ids" },
			options: {
				table: "tags",
				labelField: "name",
				order: "name.asc",
				limit: 250,
				overflow: "truncate",
			},
			dom: {
				profile: "ui-sdk/combobox-v1",
				opaque: [{ root: "tags", part: "ui-combobox-chips", optional: true }],
				effects: {
					presentation: [{ root: "tags" }],
					focus: [{ root: "tags" }],
					selection: [{ root: "tags", part: "ui-combobox-input input" }],
				},
			},
		};
		await Deno.writeTextFile(join(subject.app, "shell/screens/compose.html"), multiHtml);
		await materializeSDKComponents(subject.app, { tags: multiSpec }, remoteEntities);
		const multiGenerated = await Deno.readTextFile(join(subject.app, "shell/hatches/interaction_tags.js"));
		assert.match(multiGenerated, /"multiple":true/);
		assert.match(multiGenerated, /"maxSelected":5/);
		assert.match(multiGenerated, /"labelField":"name"/);
		assert.match(multiGenerated, /"order":"name\.asc"/);
		assert.match(multiGenerated, /"limit":250/);
		assert.match(multiGenerated, /"overflow":"truncate"/);
		assert.match(multiGenerated, /"durability":"live"/);
		assert.match(multiGenerated, /"state":\{"table":"interaction_tags_state","key":"main"\}/);
		assert.match(multiGenerated, /"query":\{"table":"search","key":"main","field":"q","durability":"tab"\}/);
		const multiEmitted = await Deno.readTextFile(join(subject.app, "shell/screens/compose.html"));
		assert.match(multiEmitted, /id="interaction-tags-query"/);
		assert.match(multiEmitted, /change@interaction-tags-query/);
		const machineAttr = parseHTML(multiEmitted).document.querySelector("[data-machine]")!.getAttribute("data-machine")!;
		const machine = JSON.parse(machineAttr);
		assert.equal(machine.states.ready.on.refused, "refused");
		assert.equal(machine.states.refused.on["change@interaction-tags-commit"].target, "ready");
		assert.equal(machine.states.refused.on["change@interaction-tags-query"].target, "ready");
		assert.equal(machine.states.refused.on.refused, "refused");
		assert.match(multiEmitted, /data-order="name\.asc"/);
		assert.match(multiEmitted, /data-filter="limit=250"/);
		assert.equal((multiEmitted.match(/data-host-dom="interaction_tags"/g) ?? []).length, 2);
		assert.deepEqual(
			[...parseHTML(multiEmitted).document.querySelectorAll("[data-ui-sdk-style]")].map((el) => el.id),
			["tags"],
		);

		// Direct {query} parameterized server filter mode.
		const queryHtml =
			'<section class="screen" data-screen="compose"><ui-combobox id="tags" multiple><ui-combobox-label>Tags</ui-combobox-label><ui-combobox-input><input></ui-combobox-input><ui-combobox-content><ui-combobox-empty>None</ui-combobox-empty><ui-combobox-list></ui-combobox-list></ui-combobox-content></ui-combobox></section>';
		const querySpec = {
			...multiSpec,
			options: { ...multiSpec.options, where: "name=ilike.*{query}*", emptyWhere: "active=is.true" },
			dom: {
				...multiSpec.dom,
				opaque: [
					{ root: "tags", part: "ui-combobox-chips", optional: true },
					{ root: "tags", part: "ui-combobox-list" },
				],
			},
		};
		await Deno.writeTextFile(join(subject.app, "shell/screens/compose.html"), queryHtml);
		await materializeSDKComponents(subject.app, { tags: querySpec }, remoteEntities);
		const queryGenerated = await Deno.readTextFile(join(subject.app, "shell/hatches/interaction_tags.js"));
		assert.match(queryGenerated, /"queryFilter":true/);
		assert.match(queryGenerated, /"filter":"name=ilike\.\*\{query\}\*"/);
		assert.match(queryGenerated, /"emptyFilter":"active=is\.true"/);

		// Standalone combobox without query/filter/order/limit defaults to contains, id.asc, and limit 40.
		const defaultComboHtml =
			'<section class="screen" data-screen="compose"><ui-combobox id="tags"><ui-combobox-label>Tags</ui-combobox-label><ui-combobox-input><input></ui-combobox-input><ui-combobox-content><ui-combobox-empty>None</ui-combobox-empty><ui-combobox-list data-live="tags"><template data-item><ui-combobox-item value="{id}" label="{name}"></ui-combobox-item></template></ui-combobox-list></ui-combobox-content></ui-combobox></section>';
		await Deno.writeTextFile(join(subject.app, "shell/screens/compose.html"), defaultComboHtml);
		await materializeSDKComponents(subject.app, {
			tags: {
				...multiSpec,
				multiple: false,
				maxSelected: undefined,
				query: undefined,
				options: { table: "tags", labelField: "name" },
				dom: {
					profile: "ui-sdk/combobox-v1",
					opaque: [],
					effects: multiSpec.dom.effects,
				},
			},
		}, remoteEntities);
		const defaultGenerated = await Deno.readTextFile(join(subject.app, "shell/hatches/interaction_tags.js"));
		assert.match(defaultGenerated, /"filterMode":"contains"/);
		assert.match(defaultGenerated, /"order":"id\.asc"/);
		assert.match(defaultGenerated, /"limit":40/);

		// Rejection cases.
		await Deno.writeTextFile(join(subject.app, "shell/screens/compose.html"), multiHtml);
		await assert.rejects(
			() => materializeSDKComponents(subject.app, { tags: { ...querySpec, query: undefined } }, remoteEntities),
			/requires a query row binding/,
		);
		await assert.rejects(
			() =>
				materializeSDKComponents(
					subject.app,
					{ tags: { ...multiSpec, options: { ...multiSpec.options, where: "active=is.true", emptyWhere: "shown=eq.yes" } } },
					remoteEntities,
				),
			/emptyWhere requires \{query\} in where/,
		);
		await assert.rejects(
			() =>
				materializeSDKComponents(
					subject.app,
					{ tags: { ...multiSpec, query: { table: "expense_draft", id: "main", field: "tag_ids" } } },
					remoteEntities,
				),
			/cannot alias output field/,
		);
		const unseededSharedEntities = {
			...remoteEntities,
			expense_draft: {
				table: "expense_draft",
				durability: "live",
				fields: [
					{ name: "id", type: "string" },
					{ name: "tag_ids", type: "string" },
					{ name: "q", type: "string" },
				],
			},
		};
		await assert.rejects(
			() =>
				materializeSDKComponents(
					subject.app,
					{ tags: { ...multiSpec, query: { table: "expense_draft", id: "main", field: "q" } } },
					unseededSharedEntities,
				),
			/cannot share an unseeded non-tab row/,
		);
		const seededSharedEntities = {
			...unseededSharedEntities,
			expense_draft: {
				...unseededSharedEntities.expense_draft,
				seed: [{ id: "main", tag_ids: "[]", q: "" }],
			},
		};
		await materializeSDKComponents(
			subject.app,
			{ tags: { ...multiSpec, query: { table: "expense_draft", id: "main", field: "q" } } },
			seededSharedEntities,
		);
		await Deno.writeTextFile(
			join(subject.app, "shell/screens/compose.html"),
			multiHtml.replace("<ui-combobox id=\"tags\" multiple>", "<ui-combobox id=\"tags\">"),
		);
		await assert.rejects(
			() => materializeSDKComponents(subject.app, { tags: multiSpec }, remoteEntities),
			/requires the multiple attribute/,
		);
		const badSeedEntities = {
			...remoteEntities,
			expense_draft: {
				...remoteEntities.expense_draft,
				durability: "tab",
				seed: [{ id: "main", tag_ids: '["dup","dup"]' }],
			},
		};
		await Deno.writeTextFile(join(subject.app, "shell/screens/compose.html"), multiHtml);
		await assert.rejects(
			() => materializeSDKComponents(subject.app, { tags: multiSpec }, badSeedEntities),
			/distinct string array output seed/,
		);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("a repeated combobox is a field of each row form that shares its fragment", async () => {
	const subject = await fixture();
	const path = join(subject.app, "shell/screens/compose.html");
	const field =
		'<ui-combobox data-sdk-repeated="category" name="category_id" data-value="{category_id}" data-on-valuechange="pick-category"><ui-combobox-label>Category</ui-combobox-label><ui-combobox-input><input></ui-combobox-input><ui-combobox-trigger><button type="button">Open</button></ui-combobox-trigger><ui-combobox-content hidden><ui-combobox-empty>No match</ui-combobox-empty><ui-combobox-list data-live="people"><template data-item><ui-combobox-item value="{id}" label="{label}"></ui-combobox-item></template></ui-combobox-list></ui-combobox-content></ui-combobox>';
	const row = (action: string, body: string) =>
		`<div data-live="draft"><template data-item data-when="mode=eq.${action}"><form data-action="${action}" data-entity="expense">${body}</form></template></div>`;
	const page = (body: string) => `<section class="screen" data-screen="compose">${body}</section>`;
	const component = { kind: "sdk-combobox", screen: "compose", repeated: "category", options: { table: "people" } };
	try {
		const declarations = await exportedSDKComponents({ category: component });
		const contract = declarations.category as any;
		assert.equal(contract.state, undefined);
		assert.deepEqual(contract.dom.effects.output, []);
		assert(!JSON.stringify(contract.dom).includes('"root"'));

		await Deno.writeTextFile(path, page(row("create", field) + row("update", field)));
		await materializeSDKComponents(subject.app, declarations, entities, [], [], ["compose"]);
		const compiled = await Deno.readTextFile(path);
		assert.equal(compiled.match(/<ui-combobox [^>]*filter="contains"/g)?.length, 2);
		assert.equal(compiled.match(/<button[^>]*data-host-dom="interaction_category"/g)?.length, 2);
		assert.equal(compiled.match(/data-order="id\.asc"/g)?.length, 2);
		// A silent cap would make later options unreachable: nothing reports overflow in a row.
		assert.doesNotMatch(compiled, /limit=/);
		assert.doesNotMatch(compiled, /\bid="|data-token-editor-generated/);
		assert.match(
			await Deno.readTextFile(join(subject.app, "shell/hatches/interaction_category.js")),
			/\{"version":1,"kind":"sdk-combobox","name":"category","repeated":"category"\}/,
		);
		await materializeSDKComponents(subject.app, declarations, entities, [], [], ["compose"]);
		assert.equal(await Deno.readTextFile(path), compiled);

		for (
			const [body, pattern] of [
				[row("create", "") + field, /inside a template or dynamic region/],
				[row("create", field) + field, /inside a template or dynamic region/],
				[`<div data-live="draft"><template data-item>${field}</template></div>`, /enclosing form\[data-action\]/],
				[row("create", field.replace("<input>", '<input id="dup">')), /static id/],
				[row("create", field.replace(' name="category_id"', "")), /needs name and data-value/],
				...["", "category_id", "id-{category_id}", "{category-id}", "{ category_id }"].map((value) => [row("create", field.replace('data-value="{category_id}"', `data-value="${value}"`)), /data-value must be one row placeholder/] as const),
				[row("create", field.replace(" data-value=", ' data-value-label="{category-name}" data-value=')), /data-value-label must be one row placeholder/],
				[row("create", field.replace(" data-value=", ' value="x" data-value=')), /value belongs to its row binding/],
				[row("create", field.replace(" name=", ' form="other" name=')), /form attribute/],
			] as const
		) {
			await Deno.writeTextFile(path, page(body));
			await assert.rejects(() => materializeSDKComponents(subject.app, declarations, entities, [], [], ["compose"]), pattern);
		}
		const search = await exportedSDKComponents({
			category: { ...component, options: { table: "people", filter: false, where: "label=ilike.*{q}*", order: "label.asc", limit: "{page}" } },
		});
		await Deno.writeTextFile(path, page(row("update", field.replace(" name=", ' data-value-label="{category_name}" data-on-querychange="search" name='))));
		await materializeSDKComponents(subject.app, search, entities, [], [], ["compose"]);
		const searching = await Deno.readTextFile(path);
		assert.match(searching, /data-filter="label=ilike\.\*\{q\}\*&(?:amp;)?limit=\{page\}"/);
		assert.match(searching, /<ui-combobox [^>]*filter="false"/);
		assert.match(searching, /data-value-label="\{category_name\}"/);
		await assert.rejects(() => exportedSDKComponents({ category: { ...component, options: { table: "people", limit: "{page}0" } } }));

		await assert.rejects(
			() => materializeSDKComponents(subject.app, declarations, { draft: entities.draft }, [], [], ["compose"]),
			/requires a declared option table/,
		);
		await assert.rejects(() => exportedSDKComponents({ category: { ...component, output: { table: "draft", id: "main", field: "content" } } }));
		await assert.rejects(() => exportedSDKComponents({ category: { ...component, element: "picker" } }));
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("repeated Vercel row controls compile with data-sdk-repeated, no static IDs, and support headless mode", async () => {
	const { discoverNativeComponents } = await import("./native-component-catalogs.ts");
	const subject = await fixture();
	try {
		await Deno.writeTextFile(
			join(subject.app, "program.cue"),
			'package test\nimport "github.com/bonisoft3/pronto"\n',
		);
		const htmlPath = join(subject.app, "shell/screens/compose.html");
		const cssPath = join(subject.app, "shell/screens/compose.css");
		const markup =
			'<section class="screen" data-screen="compose"><div data-live="items"><template data-item><form data-action="update" data-entity="item">' +
			'<ui-date-picker name="expense_date" locale="pt-BR" data-value="{expense_date}" required>' +
			'<ui-date-picker-input><input type="text"></ui-date-picker-input>' +
			'<ui-date-picker-trigger><button type="button">Pick</button></ui-date-picker-trigger>' +
			'<ui-date-picker-content hidden></ui-date-picker-content>' +
			'</ui-date-picker>' +
			'<ui-select name="kind" data-value="{kind}">' +
			'<ui-select-trigger><button type="button"><ui-select-value></ui-select-value></button></ui-select-trigger>' +
			'<ui-select-content hidden><ui-select-list><ui-select-item value="a"><ui-select-item-text>A</ui-select-item-text></ui-select-item></ui-select-list></ui-select-content>' +
			'</ui-select>' +
			'<ui-input><input type="text" name="note" data-value="{note}"></ui-input>' +
			'<ui-textarea><textarea name="details" data-value="{details}"></textarea></ui-textarea>' +
			'<ui-password-input name="secret" data-value="{secret}"><input type="password"></ui-password-input>' +
			'<ui-otp-input name="code" max-length="4" data-value="{code}"><ui-otp-input-group><ui-otp-input-slot index="0"></ui-otp-input-slot><ui-otp-input-slot index="1"></ui-otp-input-slot><ui-otp-input-slot index="2"></ui-otp-input-slot><ui-otp-input-slot index="3"></ui-otp-input-slot></ui-otp-input-group></ui-otp-input>' +
			'<ui-slider name="range" min="0" max="100" data-value="{range}"><ui-slider-control><ui-slider-track><ui-slider-indicator></ui-slider-indicator></ui-slider-track><ui-slider-thumb index="0"></ui-slider-thumb></ui-slider-control><ui-slider-value></ui-slider-value></ui-slider>' +
			'<ui-tooltip><ui-tooltip-trigger><button type="button">Info</button></ui-tooltip-trigger><ui-tooltip-content hidden>Note</ui-tooltip-content></ui-tooltip>' +
			'<ui-button><button type="submit">Save</button></ui-button>' +
			'</form></template></div></section>';
		await Deno.writeTextFile(htmlPath, markup);
		assert.equal(await discoverNativeComponents(subject.app, [], ["compose"], {}, false, ["compose"]), true);
		const generatedCue = await Deno.readTextFile(join(subject.app, "program_native_components.cue"));
		assert.match(generatedCue, /"repeated": "pronto-date-picker-row-1"/);
		assert.match(generatedCue, /"repeated": "pronto-select-row-1"/);
		assert.match(generatedCue, /"repeated": "pronto-input-row-1"/);
		assert.match(generatedCue, /"repeated": "pronto-textarea-row-1"/);
		assert.match(generatedCue, /"repeated": "pronto-password-input-row-1"/);
		assert.match(generatedCue, /"repeated": "pronto-otp-input-row-1"/);
		assert.match(generatedCue, /"repeated": "pronto-slider-row-1"/);
		assert.match(generatedCue, /"repeated": "pronto-tooltip-row-1"/);
		assert.doesNotMatch(generatedCue, /"element":/);

		const interactions = JSON.parse(
			new TextDecoder().decode(
				(await new Deno.Command("cue", {
					args: ["export", "program_native_components.cue", "-e", "code.surface.interactions", "--out", "json"],
					cwd: subject.app,
					stdout: "piped",
					stderr: "inherit",
				})).outputSync().stdout,
			),
		);
		const declarations = await exportedSDKComponents(interactions);
		await materializeSDKComponents(subject.app, declarations, {}, ["compose"], [], ["compose"]);
		const compiled = await Deno.readTextFile(htmlPath);
		assert.match(compiled, /data-sdk-repeated="pronto-date-picker-row-1"/);
		assert.match(compiled, /<ui-select[^>]*presentation="popover"/);
		assert.match(compiled, /<ui-select[^>]*modal="false"/);
		assert.match(compiled, /data-host-dom="interaction_native_/);
		assert.doesNotMatch(compiled, /\bid="/);
		assert.doesNotMatch(compiled, /data-ui-sdk-style/);
		assert.doesNotMatch(compiled, /ui-button/);
		await assert.rejects(() => Deno.stat(join(subject.app, "shell/shared/ui-sdk.css")), Deno.errors.NotFound);

		const dpEntry = Object.entries(declarations).find(([, spec]: any) => spec.control === "date-picker")!;
		const hatch = await Deno.readTextFile(join(subject.app, `shell/hatches/interaction_${dpEntry[0]}.js`));
		assert.match(hatch, /ui-sdk\/controls\/date-picker\.js/);
		assert.match(hatch, /"repeated":"pronto-date-picker-row-1"/);
		assert.match(hatch, /"local":true/);

		// Styled pass adds data-ui-sdk-style and stylesheet; switching back to headless strips them.
		await materializeSDKComponents(subject.app, declarations, {}, ["compose"], [], []);
		assert.match(await Deno.readTextFile(htmlPath), /data-ui-sdk-style-generated/);
		assert((await Deno.stat(join(subject.app, "shell/shared/ui-sdk.css"))).isFile);
		await materializeSDKComponents(subject.app, declarations, {}, ["compose"], [], ["compose"]);
		assert.doesNotMatch(await Deno.readTextFile(htmlPath), /data-ui-sdk-style/);
		await assert.rejects(() => Deno.stat(join(subject.app, "shell/shared/ui-sdk.css")), Deno.errors.NotFound);
		assert.doesNotMatch(await Deno.readTextFile(cssPath), /ui-sdk\.css/);

		// Second discovery pass is idempotent.
		assert.equal(await discoverNativeComponents(subject.app, [], ["compose"], {}, true, ["compose"]), true);
		assert.equal(await Deno.readTextFile(join(subject.app, "program_native_components.cue")), generatedCue);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("a choice in a row is a named form field, or a value its handler writes", async () => {
	const { discoverNativeComponents } = await import("./native-component-catalogs.ts");
	const subject = await fixture();
	const path = join(subject.app, "shell/screens/compose.html");
	const row = (body: string) => `<section class="screen" data-screen="compose"><div data-live="items"><template data-item><article>${body}</article></template></div></section>`;
	const form = (body: string) => `<form data-action="update" data-entity="items">${body}</form>`;
	const radio = (attributes: string) => `<ui-radio-group ${attributes}><ui-radio class="card" value="true"><strong data-text="{title}"></strong> <small>Paid back</small></ui-radio><ui-radio value="false">Company</ui-radio></ui-radio-group>`;
	const tabs = (attributes: string) => `<ui-tabs ${attributes}><ui-tabs-list><ui-tabs-tab value="a"><button type="button">A</button></ui-tabs-tab></ui-tabs-list><ui-tabs-panel value="a"><ul data-live="shares"><template data-item><li data-text="{label}"></li></template></ul></ui-tabs-panel></ui-tabs>`;
	const handled = (event: string) => `data-value="{own}" data-on-${event}="pay"`;
	try {
		await Deno.writeTextFile(join(subject.app, "program.cue"), 'package test\nimport "github.com/bonisoft3/pronto"\n');
		let generated = false;
		const compile = async (body: string) => {
			await Deno.writeTextFile(path, row(body));
			generated = await discoverNativeComponents(subject.app, [], ["compose"], {}, generated, ["compose"]);
			const { stdout } = await new Deno.Command("cue", {
				args: ["export", "program_native_components.cue", "-e", "code.surface.interactions", "--out", "json"],
				cwd: subject.app, stderr: "inherit",
			}).output();
			const declarations = await exportedSDKComponents(JSON.parse(new TextDecoder().decode(stdout)));
			await materializeSDKComponents(subject.app, declarations, {}, ["compose"], [], ["compose"]);
			const hatches = await Promise.all(Object.keys(declarations).map((name) => Deno.readTextFile(join(subject.app, `shell/hatches/interaction_${name}.js`))));
			return { html: await Deno.readTextFile(path), hatches: hatches.join("\n") };
		};
		const { html } = await compile(
			radio(handled("valuechange")) + tabs(handled("valuechange")) +
				`<ui-checkbox ${handled("checkedchange")}></ui-checkbox><ui-switch ${handled("checkedchange")}><ui-switch-thumb></ui-switch-thumb></ui-switch>`,
		);
		for (const name of ["radio-group", "tabs", "checkbox", "switch"]) {
			assert.match(html, new RegExp(`<ui-${name} [^>]*data-sdk-repeated="pronto-${name}-row-1"`));
		}
		// The mount keeps only the attributes its config states, so the field's name must be one.
		const { hatches } = await compile(form(radio('name="own" data-value="{own}"') + '<ui-checkbox name="on"></ui-checkbox>'));
		assert.match(hatches, /"control":"radio-group"[^\n]*"name":"own"/);
		assert.match(hatches, /"control":"checkbox"[^\n]*"name":"on"/);
		// A declared control may take its name from its config instead of its markup.
		await Deno.writeTextFile(path, row(form(radio('data-sdk-repeated="paid" data-value="{own}"'))));
		const paid = { paid: { kind: "sdk-control", control: "radio-group", screen: "compose", repeated: "paid", local: true, config: { name: "own" } } };
		generated = await discoverNativeComponents(subject.app, [], ["compose"], paid, generated, ["compose"]);
		await materializeSDKComponents(subject.app, await exportedSDKComponents(paid), {}, ["compose"], [], ["compose"]);
		assert.match(await Deno.readTextFile(path), /<ui-radio-group [^>]*name="own"/);
		generated = false;

		for (const [body, pattern] of [
			[radio('data-value="{own}"'), /ui-radio-group needs a name in the row's form\[data-action\], or data-value="\{field\}" with a data-on-valuechange handler/],
			[radio('data-on-valuechange="pay"'), /ui-radio-group needs/],
			[radio('data-value="own" data-on-valuechange="pay"'), /data-value="own" must be one row field/],
			[form(radio('name="own" data-value="is {own}"')), /must be one row field/],
			[form('<ui-checkbox data-value="{own}"></ui-checkbox>'), /data-on-checkedchange handler/],
			[form(tabs('data-value="{own}"')), /ui-tabs needs data-value/],
		] as const) await assert.rejects(() => compile(body), pattern);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("repeated Vercel row controls reject missing forms, static IDs, and forbidden attributes", async () => {
	const { discoverNativeComponents } = await import("./native-component-catalogs.ts");
	const subject = await fixture();
	try {
		await Deno.writeTextFile(
			join(subject.app, "program.cue"),
			'package test\nimport "github.com/bonisoft3/pronto"\n',
		);
		const dp = '<ui-date-picker name="d"><ui-date-picker-input><input type="text"></ui-date-picker-input><ui-date-picker-trigger><button type="button">Pick</button></ui-date-picker-trigger><ui-date-picker-content hidden></ui-date-picker-content></ui-date-picker>';
		for (const [markup, pattern] of [
			[`<section class="screen" data-screen="compose"><div data-live="items"><template data-item>${dp}</template></div></section>`, /enclosing form\[data-action\]/],
			[`<section class="screen" data-screen="compose"><form data-action="update"><div data-live="items"><template data-item>${dp}</template></div></form></section>`, /enclosing form\[data-action\]/],
			[`<section class="screen" data-screen="compose"><div data-live="items"><template data-item><form data-action="update">${dp.replace("<ui-date-picker ", '<ui-date-picker form="external" ')}</form></template></div></section>`, /form attribute/],
			[`<section class="screen" data-screen="compose"><div data-live="items"><template data-item><form data-action="update">${dp.replace("<ui-date-picker ", '<ui-date-picker id="dup" ')}</form></template></div></section>`, /static id/],
			[`<section class="screen" data-screen="compose"><div data-live="items"><template data-item><form data-action="update">${dp.replace('<input type="text">', '<input id="dup" type="text">')}</form></template></div></section>`, /static id/],
		] as const) {
			await Deno.writeTextFile(join(subject.app, "shell/screens/compose.html"), markup);
			await assert.rejects(() => discoverNativeComponents(subject.app, [], ["compose"], {}, false, ["compose"]), pattern);
		}
		// Explicit repeated owners are honored without duplicate discovery, and materialize effective config.
		const explicitHtml = `<section class="screen" data-screen="compose"><div data-live="items"><template data-item><form data-action="update">${dp.replace("<ui-date-picker name=\"d\"", '<ui-date-picker data-sdk-repeated="dates"')}</form></template></div></section>`;
		await Deno.writeTextFile(join(subject.app, "shell/screens/compose.html"), explicitHtml);
		const explicitOwner = { dates: { kind: "sdk-control", control: "date-picker", screen: "compose", repeated: "dates", local: true, config: { name: "due", locale: "pt-BR", required: true } } };
		assert.equal(await discoverNativeComponents(subject.app, [], ["compose"], explicitOwner, false, ["compose"]), false);
		await materializeSDKComponents(subject.app, await exportedSDKComponents(explicitOwner), {}, ["compose"], [], ["compose"]);
		const materializedExplicit = await Deno.readTextFile(join(subject.app, "shell/screens/compose.html"));
		assert.match(materializedExplicit, /name="due"/);
		assert.match(materializedExplicit, /locale="pt-BR"/);
		assert.match(materializedExplicit, /\brequired(?:="")?(?=[\s>])/);
		// Second pass with generated config attributes already on the template is idempotent.
		await materializeSDKComponents(subject.app, await exportedSDKComponents(explicitOwner), {}, ["compose"], [], ["compose"]);
		assert.equal(await Deno.readTextFile(join(subject.app, "shell/screens/compose.html")), materializedExplicit);
		// Explicit repeated control outside form[data-action] and external form attribute fail in materialization.
		await Deno.writeTextFile(
			join(subject.app, "shell/screens/compose.html"),
			`<section class="screen" data-screen="compose"><div data-live="items"><template data-item>${dp.replace('<ui-date-picker name="d"', '<ui-date-picker data-sdk-repeated="dates"')}</template></div></section>`,
		);
		await assert.rejects(
			async () => materializeSDKComponents(subject.app, await exportedSDKComponents(explicitOwner), {}, ["compose"], [], ["compose"]),
			/enclosing form\[data-action\]/,
		);
		await Deno.writeTextFile(
			join(subject.app, "shell/screens/compose.html"),
			`<section class="screen" data-screen="compose"><div data-live="items"><template data-item><form data-action="update">${dp.replace('<ui-date-picker name="d"', '<ui-date-picker data-sdk-repeated="dates" form="other"')}</form></template></div></section>`,
		);
		await assert.rejects(
			async () => materializeSDKComponents(subject.app, await exportedSDKComponents(explicitOwner), {}, ["compose"], [], ["compose"]),
			/form attribute|attribute form/,
		);
		await Deno.writeTextFile(
			join(subject.app, "shell/screens/compose.html"),
			'<section class="screen" data-screen="compose"><div data-live="items"><template data-item><form data-action="update"><ui-select data-sdk-repeated="dates"><ui-select-trigger><button type="button"><ui-select-value></ui-select-value></button></ui-select-trigger><ui-select-content hidden><ui-select-list><ui-select-item value="a"><ui-select-item-text>A</ui-select-item-text></ui-select-item></ui-select-list></ui-select-content></ui-select></form></template></div></section>',
		);
		await assert.rejects(
			async () => materializeSDKComponents(
				subject.app,
				await exportedSDKComponents({
					dates: {
						...explicitOwner.dates,
						control: "select",
						config: { name: "kind", form: "other" },
					},
				}),
				{},
				["compose"],
				[],
				["compose"],
			),
			/form attribute/,
		);
		// Forbidden attribute & missing required part fail in materialization.
		for (const bad of [
			dp.replace("<ui-date-picker ", '<ui-date-picker default-open '),
			dp.replace("<ui-date-picker-content hidden></ui-date-picker-content>", ""),
		]) {
			await Deno.writeTextFile(
				join(subject.app, "shell/screens/compose.html"),
				`<section class="screen" data-screen="compose"><div data-live="items"><template data-item><form data-action="update">${bad}</form></template></div></section>`,
			);
			await discoverNativeComponents(subject.app, [], ["compose"], {}, false, ["compose"]);
			const interactions = JSON.parse(
				new TextDecoder().decode(
					(await new Deno.Command("cue", {
						args: ["export", "program_native_components.cue", "-e", "code.surface.interactions", "--out", "json"],
						cwd: subject.app,
						stdout: "piped",
						stderr: "inherit",
					})).outputSync().stdout,
				),
			);
			await assert.rejects(
				async () => materializeSDKComponents(subject.app, await exportedSDKComponents(interactions), {}, ["compose"], [], ["compose"]),
				/does not support|requires exactly one static/,
			);
		}
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("overlays in a row compile from plain Vercel markup plus the field that holds their open state", async () => {
	const { discoverNativeComponents } = await import("./native-component-catalogs.ts");
	const subject = await fixture();
	const path = join(subject.app, "shell/screens/compose.html");
	const drafts = (durability: string) => ({
		draft: { ...entities.draft, table: "draft", durability, fields: [{ name: "id", type: "string" }, { name: "editing", type: "bool" }, { name: "title", type: "string" }] },
		shared: { ...entities.draft, table: "shared", durability: "live", fields: [{ name: "id", type: "string" }, { name: "editing", type: "bool" }, { name: "title", type: "string" }] },
	}) as any;
	const select =
		'<form data-action="update" data-entity="draft"><ui-select name="title" data-value="{title}"><ui-select-trigger><button type="button"><ui-select-value></ui-select-value></button></ui-select-trigger><ui-select-content hidden><ui-select-list><ui-select-item value="a"><ui-select-item-text>A</ui-select-item-text></ui-select-item></ui-select-list></ui-select-content></ui-select></form>';
	const overlay = (name: string, attributes = ' data-bind-open="{editing}"') => {
		const content = `<ui-${name}-content hidden><ui-${name}-title>Edit</ui-${name}-title>${select}<ui-${name}-close><button type="button">Close</button></ui-${name}-close></ui-${name}-content>`;
		return `<ui-${name}${attributes}><ui-${name}-trigger><button type="button">Edit</button></ui-${name}-trigger>${name === "drawer" ? `<ui-drawer-viewport hidden>${content}</ui-drawer-viewport>` : content}</ui-${name}>`;
	};
	const page = (body: string) => `<section class="screen" data-screen="compose"><div data-live="draft"><template data-item><article>${body}</article></template></div></section>`;
	const compile = async (body: string, durability = "tab") => {
		await Deno.writeTextFile(path, body);
		await discoverNativeComponents(subject.app, [], ["compose"], {}, false, ["compose"]);
		const exported = new Deno.Command("cue", {
			args: ["export", "program_native_components.cue", "-e", "code.surface.interactions", "--out", "json"],
			cwd: subject.app,
			stdout: "piped",
			stderr: "inherit",
		}).outputSync();
		const declarations = await exportedSDKComponents(JSON.parse(new TextDecoder().decode(exported.stdout)));
		await materializeSDKComponents(subject.app, declarations, drafts(durability), ["compose"], [], ["compose"]);
		return Deno.readTextFile(path);
	};
	try {
		await Deno.writeTextFile(join(subject.app, "program.cue"), 'package test\nimport "github.com/bonisoft3/pronto"\n');
		for (const name of ["dialog", "alert-dialog", "popover", "drawer"]) {
			const compiled = await compile(page(overlay(name)));
			assert.match(compiled, new RegExp(`<ui-${name} [^>]*data-sdk-repeated="pronto-${name}-row-1"[^>]* data-bind-open="\\{editing\\}"`));
			assert.match(compiled, new RegExp(`<ui-${name}-content[^>]*data-host-modal="interaction_native_`));
			assert.match(compiled, /data-sdk-repeated="pronto-select-row-1"/);
			assert.doesNotMatch(compiled, /\bid="/);
			assert.equal(await compile(compiled, "device"), compiled);
		}
		for (
			const [attributes, durability, pattern] of [
				["", "tab", /ui-dialog in a row needs data-bind-open/],
				[' data-bind-open="{title}"', "tab", /must name a bool field of draft/],
				[' data-bind-open="{missing}"', "tab", /must name a bool field of draft/],
				[' data-bind-open="open {editing}"', "tab", /must name a bool field of draft/],
				[' data-bind-open="{editing}" default-open', "tab", /default-open belongs to its row binding/],
				// A replicated column would open the panel on every reader's screen.
				[' data-bind-open="{editing}"', "live", /needs a tab or device table; draft is live/],
			] as const
		) await assert.rejects(() => compile(page(overlay("dialog", attributes)), durability), pattern);
		const closing = (body: string) => body.replace("<form ", '<form method="dialog" ');
		assert.match(await compile(page(closing(overlay("dialog")))), /<form [^>]*method="dialog"/);
		// Nothing closes when such a form saves, so the author hears of it here.
		for (
			const body of [
				page(closing(select)),
				page('<form method="dialog" data-entity="draft" data-action="update"><button>Save</button></form>'),
				page(closing(overlay("dialog")).replace(' data-entity="draft"', "").replace('data-action="update"', 'data-action="navigate" data-route="compose"')),
				page(`<ui-toast-region data-bind-open="{editing}"><ui-toast hidden>${closing(select)}</ui-toast></ui-toast-region>`),
			]
		) await assert.rejects(() => compile(body), /form method="dialog" closes the overlay around it/);
		const toast = (attributes = ' data-bind-open="{editing}"', content = '<ui-toast duration="8000" hidden><ui-toast-title data-text="{title}"></ui-toast-title><ui-toast-close><button type="button">Close</button></ui-toast-close></ui-toast>') =>
			`<ui-toast-region align="center"${attributes}>${content}</ui-toast-region>`;
		const toasted = await compile(page(toast()));
		assert.match(toasted, /<ui-toast-region [^>]*data-sdk-repeated="pronto-row-toast-row-1"/);
		assert.equal(await compile(toasted, "device"), toasted);
		assert.match(await compile(page(toast().replace("<ui-toast ", '<ui-toast type="{title}" '))), /<ui-toast [^>]*type="\{title\}"/);
		await assert.rejects(() => compile(page(toast().replace("<ui-toast ", '<ui-toast type="loud" '))), /does not support ui-toast attribute type/);
		await assert.rejects(() => compile(page(toast(""))), /ui-toast-region in a row needs data-bind-open/);
		await assert.rejects(() => compile(page(toast()), "live"), /needs a tab or device table; draft is live/);
		for (const content of ["", "<ui-toast>Shown before its row says so</ui-toast>", "<ui-toast hidden></ui-toast><ui-toast hidden></ui-toast>"]) {
			await assert.rejects(() => compile(page(toast(undefined, content))), /holds one ui-toast, authored hidden/);
		}
		// Outside a row the same tag is the queue that --notify buttons fill.
		assert.match(await compile('<section class="screen" data-screen="compose"><ui-toast-region></ui-toast-region></section>'), /<ui-toast-region [^>]*id="/);
		await assert.rejects(
			() => compile(page(select.replace("<ui-select ", '<ui-select data-bind-open="{editing}" '))),
			/ui-select does not support data-bind-open/,
		);
		await assert.rejects(
			() => compile(`<section class="screen" data-screen="compose">${overlay("dialog")}</section>`),
			/a static ui-dialog declares an output/,
		);
		await assert.rejects(
			() => compile(page("").replace("<template", overlay("dialog") + "<template")),
			/ui-dialog must be inside an item of draft/,
		);
		const slot = `<section class="screen" data-screen="compose"><div data-live="draft">${overlay("dialog")}</div></section>`;
		assert.match(await compile(slot), /data-sdk-repeated="pronto-dialog-row-1"/);
		const fallback = (row: string) => slot.replace('data-live="draft"', `data-live="draft" data-empty-row='${row}'`);
		assert.match(await compile(fallback('{"id":"the","editing":false}')), /data-sdk-repeated="pronto-dialog-row-1"/);
		// The first open creates the fallback row, which needs its key.
		for (const row of ['{"editing":false}', '{"id":"","editing":false}']) {
			await assert.rejects(() => compile(fallback(row)), /data-empty-row needs an id/);
		}
		// The empty slot draws the fallback row, where "false" is a true string.
		for (const row of ['{"id":"the"}', '{"id":"the","editing":"false"}', '{"id":"the","editing":"{title}"}']) {
			await assert.rejects(() => compile(fallback(row)), /data-empty-row must state editing as a boolean/);
		}
		// A template makes the slot a list, which would show nothing until a row exists.
		await assert.rejects(
			() => compile(page(overlay("dialog")).replace('data-live="draft"', `data-live="draft" data-empty-row='{"id":"the","editing":false}'`)),
			/draft is a list, which never shows its data-empty-row/,
		);
		// A named template's rows are those of every list that renders it.
		const named = (body: string, lists: string) => `<section class="screen" data-screen="compose"><template data-item data-name="card"><article>${body}</article></template>${lists}</section>`;
		const list = (table: string) => `<div data-live="${table}" data-template="card"></div>`;
		assert.match(await compile(named(overlay("dialog"), list("draft"))), /data-sdk-repeated="pronto-dialog-row-1"/);
		await assert.rejects(() => compile(named(overlay("dialog", ""), list("draft"))), /ui-dialog in a row needs data-bind-open/);
		// The list that draws a named template can be inside the overlay its form closes.
		assert.match(await compile(named(closing(select), list("draft"))), /<form method="dialog"/);
		await assert.rejects(() => compile(named(overlay("dialog"), list("draft") + list("shared"))), /needs a tab or device table; shared is live/);
		await assert.rejects(
			() => compile(page(overlay("dialog")).replace("<template data-item", '<template data-item data-name="card"').replace("</section>", `${list("shared")}</section>`)),
			/needs a tab or device table; shared is live/,
		);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});

Deno.test("stepper, checkbox-group, toggle-group, and companion parts materialize without duplicate child ownership and reject unsafe replay markup", async () => {
	const { discoverNativeComponents } = await import("./native-component-catalogs.ts");
	const subject = await fixture();
	try {
		await Deno.writeTextFile(
			join(subject.app, "program.cue"),
			'package test\nimport "github.com/bonisoft3/pronto"\n',
		);
		const htmlPath = join(subject.app, "shell/screens/compose.html");
		const markup =
			'<section class="screen" data-screen="compose">' +
			'<ui-stepper id="wizard"><ui-stepper-list><ui-stepper-item value="one"><ui-stepper-trigger><button type="button"><ui-stepper-indicator>1</ui-stepper-indicator><ui-stepper-title>One</ui-stepper-title></button></ui-stepper-trigger></ui-stepper-item></ui-stepper-list><ui-stepper-panel value="one">Body</ui-stepper-panel></ui-stepper>' +
			'<ui-checkbox-group id="picks"><ui-checkbox value="a"><ui-checkbox-indicator>✓</ui-checkbox-indicator></ui-checkbox><ui-checkbox value="b"><ui-checkbox-indicator>✓</ui-checkbox-indicator></ui-checkbox></ui-checkbox-group>' +
			'<ui-toggle-group id="fmt"><ui-toggle value="bold"><button type="button"><ui-toggle-icon aria-hidden="true">B</ui-toggle-icon>Bold</button></ui-toggle></ui-toggle-group>' +
			'<ui-date-picker id="due"><ui-date-picker-input><input aria-label="Due"></ui-date-picker-input><ui-date-picker-hint></ui-date-picker-hint><ui-date-picker-trigger><button type="button">Open</button></ui-date-picker-trigger><ui-date-picker-clear><button type="button">Clear</button></ui-date-picker-clear><ui-date-picker-content hidden><ui-date-picker-preset value="2026-12-25"><button type="button">Dec 25</button></ui-date-picker-preset></ui-date-picker-content></ui-date-picker>' +
			'<ui-menu id="ctx"><ui-menu-context-trigger><div>Zone</div></ui-menu-context-trigger><ui-menu-content hidden><ui-menu-arrow></ui-menu-arrow><ui-menu-item value="open">Open<ui-menu-shortcut>O</ui-menu-shortcut></ui-menu-item></ui-menu-content></ui-menu>' +
			'<ui-select id="fruit" multiple><ui-select-trigger><button type="button"><ui-select-value>Pick</ui-select-value></button></ui-select-trigger><ui-select-clear><button type="button">Clear</button></ui-select-clear><ui-select-content hidden><ui-select-input><input></ui-select-input><ui-select-empty>None</ui-select-empty><ui-select-list><ui-select-select-all>All</ui-select-select-all><ui-select-item value="a" label="Apple">Apple</ui-select-item></ui-select-list></ui-select-content></ui-select>' +
			'<ui-tabs id="views"><ui-tabs-list><ui-tabs-indicator></ui-tabs-indicator><ui-tabs-tab value="a"><button type="button"><ui-tabs-tab-icon aria-hidden="true">*</ui-tabs-tab-icon>A</button></ui-tabs-tab></ui-tabs-list><ui-tabs-panel value="a">Body</ui-tabs-panel></ui-tabs>' +
			'<ui-listbox id="items"><ui-listbox-group><ui-listbox-group-label>Group</ui-listbox-group-label><ui-listbox-item value="a" label="Alpha"><ui-listbox-item-icon aria-hidden="true">*</ui-listbox-item-icon>Alpha</ui-listbox-item></ui-listbox-group></ui-listbox>' +
			'<ui-autocomplete id="search"><ui-autocomplete-input><input aria-label="Search"></ui-autocomplete-input><ui-autocomplete-clear><button type="button">Clear</button></ui-autocomplete-clear><ui-autocomplete-content hidden><ui-autocomplete-empty>None</ui-autocomplete-empty><ui-autocomplete-list><ui-autocomplete-item value="a" label="Alpha">Alpha</ui-autocomplete-item></ui-autocomplete-list></ui-autocomplete-content></ui-autocomplete>' +
			'<ui-field-set id="details"><fieldset><ui-field-legend>Details</ui-field-legend></fieldset></ui-field-set>' +
			'<ui-color-picker id="tint"><ui-color-picker-area><ui-color-picker-area-canvas></ui-color-picker-area-canvas><ui-color-picker-area-thumb></ui-color-picker-area-thumb></ui-color-picker-area><ui-color-picker-input><input aria-label="Color"></ui-color-picker-input><ui-color-picker-swatches><ui-color-picker-swatch-item value="#ff00aa"></ui-color-picker-swatch-item></ui-color-picker-swatches></ui-color-picker>' +
			`<div id="target" data-live="items" data-machine='{"on":{"command-open":{}}}'></div>` +
			"</section>";
		await Deno.writeTextFile(htmlPath, markup);
		await discoverNativeComponents(subject.app, [], ["compose"], {}, false, ["compose"]);
		const cue = await Deno.readTextFile(join(subject.app, "program_native_components.cue"));
		assert.match(cue, /"control": "stepper"/);
		assert.match(cue, /"control": "checkbox-group"/);
		assert.match(cue, /"control": "toggle-group"/);
		assert.doesNotMatch(cue, /"control": "checkbox"/);
		assert.doesNotMatch(cue, /"control": "toggle"/);

		const interactions = JSON.parse(
			new TextDecoder().decode(
				(await new Deno.Command("cue", {
					args: ["export", "program_native_components.cue", "-e", "code.surface.interactions", "--out", "json"],
					cwd: subject.app,
					stdout: "piped",
					stderr: "inherit",
				})).outputSync().stdout,
			),
		);
		// Wire the menu command before materialization.
		const ctxKey = Object.keys(interactions).find((k) => interactions[k].control === "menu")!;
		interactions[ctxKey].commands = { open: { value: "open", target: "target" } };
		await materializeSDKComponents(subject.app, await exportedSDKComponents(interactions), {}, ["compose"], [], ["compose"]);

		// Non-ISO relative date-picker preset fails loudly to preserve deterministic replay.
		const badPreset = markup.replace('value="2026-12-25"', 'value="today"');
		await Deno.writeTextFile(htmlPath, badPreset);
		await assert.rejects(
			async () => materializeSDKComponents(subject.app, await exportedSDKComponents(interactions), {}, ["compose"], [], ["compose"]),
			/does not support ui-date-picker-preset attribute value/,
		);

		// Uncontrolled menu checkbox item remains excluded.
		const badMenu = markup.replace('<ui-menu-item value="open">Open<ui-menu-shortcut>O</ui-menu-shortcut></ui-menu-item>', '<ui-menu-checkbox-item value="flag">Flag</ui-menu-checkbox-item>');
		await Deno.writeTextFile(htmlPath, badMenu);
		await assert.rejects(
			async () => materializeSDKComponents(subject.app, await exportedSDKComponents(interactions), {}, ["compose"], [], ["compose"]),
			/does not allow authored ui-menu-checkbox-item/,
		);

		// Non-hex color swatch and non-replayable eye-dropper remain rejected.
		const badSwatch = markup.replace('value="#ff00aa"', 'value="rebeccapurple"');
		await Deno.writeTextFile(htmlPath, badSwatch);
		await assert.rejects(
			async () => materializeSDKComponents(subject.app, await exportedSDKComponents(interactions), {}, ["compose"], [], ["compose"]),
			/does not support ui-color-picker-swatch-item attribute value/,
		);
		const badEyeDropper = markup.replace("</ui-color-picker>", "<ui-color-picker-eye-dropper></ui-color-picker-eye-dropper></ui-color-picker>");
		await Deno.writeTextFile(htmlPath, badEyeDropper);
		await assert.rejects(
			async () => materializeSDKComponents(subject.app, await exportedSDKComponents(interactions), {}, ["compose"], [], ["compose"]),
			/does not allow authored ui-color-picker-eye-dropper/,
		);

		// Optional select search input may be omitted cleanly under the optional selection target.
		const noSearchSelect = markup.replace("<ui-select-input><input></ui-select-input>", "");
		await Deno.writeTextFile(htmlPath, noSearchSelect);
		await materializeSDKComponents(subject.app, await exportedSDKComponents(interactions), {}, ["compose"], [], ["compose"]);
	} finally {
		await Deno.remove(subject.root, { recursive: true });
	}
});
