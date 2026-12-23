/// <reference lib="dom" />
import assert from "node:assert/strict";
import { parseHTML } from "npm:linkedom@0.18.4";
import {
	type SDKMarkupOwner,
	sdkMarkupTags,
	validateSDKMarkupCoverage,
} from "./sdk-markup-coverage.ts";

const tags = new Set([
	"ui-toolbar",
	"ui-toolbar-link",
	"ui-toggle",
	"ui-toggle-icon",
	"ui-toggle-group",
	"ui-label",
	"ui-input",
	"ui-input-clear",
	"ui-input-group",
	"ui-field",
	"ui-field-label",
	"ui-field-description",
	"ui-field-error",
	"ui-field-set",
	"ui-field-group",
	"ui-dialog",
	"ui-dialog-content",
	"ui-dialog-title",
	"ui-combobox",
	"ui-combobox-input",
	"ui-token-input",
	"ui-token-input-token",
	"ui-trigger-menu",
	"ui-trigger-menu-item",
	"ui-rating",
	"ui-rating-item",
	"ui-rating-radio",
	"ui-pagination",
	"ui-pagination-link",
]);
function fixture(markup: string) {
	const { document } = parseHTML(`<section id="screen">${markup}</section>`);
	const screen = document.getElementById("screen")! as unknown as Element;
	const root = (id: string) => screen.querySelector(`#${id}`)!;
	const owner = (
		id: string,
		parts: string[],
		embedded: string[] = [],
	): SDKMarkupOwner => ({
		name: id,
		element: root(id),
		parts,
		embedded: embedded.map(root),
	});
	return { screen, root, owner };
}

Deno.test("SDK coverage rejects orphan elements without rejecting unrelated custom tags", () => {
	const plain = fixture(
		"<ui-local-widget><div>App content</div></ui-local-widget>",
	);
	assert.doesNotThrow(() => validateSDKMarkupCoverage(plain.screen, [], tags));
	for (
		const markup of [
			'<ui-label for="outside">Name</ui-label>',
			"<ui-input></ui-input>",
			"<template><ui-label>Name</ui-label></template>",
		]
	) {
		const subject = fixture(markup);
		assert.throws(
			() => validateSDKMarkupCoverage(subject.screen, [], tags),
			/no declared interaction owner/,
		);
	}
});

Deno.test("preference markup reports the missing store binding", () => {
	const subject = fixture('<ui-preferences id="view"></ui-preferences>');
	assert.throws(
		() => validateSDKMarkupCoverage(subject.screen, [], new Set(["ui-preferences"])),
		/ui-preferences#view requires a preference store/,
	);
});

Deno.test("declared nested SDK roots override their parent owner", () => {
	const subject = fixture(
		'<ui-toolbar id="tools"><ui-toolbar-link><a>Notes</a></ui-toolbar-link><div><ui-toggle id="pin"><ui-toggle-icon></ui-toggle-icon></ui-toggle></div></ui-toolbar>',
	);
	assert.doesNotThrow(() =>
		validateSDKMarkupCoverage(subject.screen, [
			subject.owner("tools", ["ui-toolbar-link"]),
			subject.owner("pin", ["ui-toggle-icon"]),
		], tags)
	);
	assert.throws(
		() =>
			validateSDKMarkupCoverage(subject.screen, [
				subject.owner("tools", ["ui-toolbar-link"]),
			], tags),
		/does not allow authored ui-toggle/,
	);
});

Deno.test("anonymous same-family and unreviewed same-entry roots or parts stay unowned", () => {
	for (
		const markup of [
			"<ui-toolbar></ui-toolbar>",
			"<ui-label><input></ui-label>",
			"<ui-input-group></ui-input-group>",
			"<ui-field-set></ui-field-set>",
			"<ui-field-group></ui-field-group>",
			"<ui-toggle-group></ui-toggle-group>",
		]
	) {
		const subject = fixture(`<ui-toolbar id="tools">${markup}</ui-toolbar>`);
		assert.throws(
			() =>
				validateSDKMarkupCoverage(subject.screen, [
					subject.owner("tools", ["ui-toolbar-link"]),
				], tags),
			/does not allow authored/,
		);
	}
	const subject = fixture(
		'<ui-input id="editor"><input><ui-input-clear></ui-input-clear></ui-input>',
	);
	assert.throws(
		() =>
			validateSDKMarkupCoverage(
				subject.screen,
				[subject.owner("editor", [])],
				tags,
			),
		/does not allow authored ui-input-clear/,
	);
});

Deno.test("same-family roots require separate exact declarations", () => {
	const subject = fixture(
		'<ui-dialog id="outer"><ui-dialog-content><ui-dialog id="inner"><ui-dialog-content><ui-dialog-title>Inner</ui-dialog-title></ui-dialog-content></ui-dialog></ui-dialog-content></ui-dialog>',
	);
	const parts = ["ui-dialog-content", "ui-dialog-title"];
	assert.doesNotThrow(() =>
		validateSDKMarkupCoverage(subject.screen, [
			subject.owner("outer", parts),
			subject.owner("inner", parts),
		], tags)
	);
	assert.throws(
		() =>
			validateSDKMarkupCoverage(
				subject.screen,
				[subject.owner("outer", parts)],
				tags,
			),
		/does not allow authored ui-dialog#inner/,
	);
});

Deno.test("fixed embedded state roots authorize only the resolved node", () => {
	const subject = fixture(
		'<ui-field id="field"><ui-field-label>Name</ui-field-label><ui-input id="editor"><input></ui-input><ui-field-error>Error</ui-field-error></ui-field>',
	);
	const parts = ["ui-field-label", "ui-field-error"];
	assert.doesNotThrow(() =>
		validateSDKMarkupCoverage(subject.screen, [
			subject.owner("field", parts, ["editor"]),
		], tags)
	);
	assert.throws(
		() =>
			validateSDKMarkupCoverage(
				subject.screen,
				[subject.owner("field", parts)],
				tags,
			),
		/does not allow authored ui-input/,
	);
	subject.root("field").appendChild(subject.root("editor").cloneNode(true));
	assert.throws(
		() =>
			validateSDKMarkupCoverage(subject.screen, [
				subject.owner("field", parts, ["editor"]),
			], tags),
		/does not allow authored ui-input/,
	);
});

Deno.test("specialized composite roots keep their own reviewed part vocabularies", () => {
	const subject = fixture(
		'<ui-dialog id="dialog"><ui-dialog-content><ui-combobox id="combo"><ui-combobox-input><input></ui-combobox-input></ui-combobox></ui-dialog-content></ui-dialog><ui-token-input id="editor"><template><ui-token-input-token></ui-token-input-token></template><ui-trigger-menu id="menu"><div data-live="people"><template><ui-trigger-menu-item></ui-trigger-menu-item></template></div></ui-trigger-menu></ui-token-input>',
	);
	const owners = [
		subject.owner("dialog", ["ui-dialog-content"]),
		subject.owner("combo", ["ui-combobox-input"]),
		subject.owner("editor", ["ui-token-input-token"]),
		subject.owner("menu", ["ui-trigger-menu-item"]),
	];
	assert.doesNotThrow(() =>
		validateSDKMarkupCoverage(subject.screen, owners, tags)
	);
	subject.root("dialog").appendChild(
		subject.root("combo").querySelector("ui-combobox-input")!.cloneNode(true),
	);
	assert.throws(
		() => validateSDKMarkupCoverage(subject.screen, owners, tags),
		/SDK interaction dialog does not allow authored ui-combobox-input/,
	);
});

Deno.test("template contents retain lexical ownership through nested fragments", () => {
	const subject = fixture(
		'<ui-rating id="rating"><template><ui-rating-item><template><ui-rating-radio></ui-rating-radio></template></ui-rating-item></template></ui-rating><ui-pagination id="pages"><template><ui-pagination-link></ui-pagination-link></template></ui-pagination>',
	);
	assert.doesNotThrow(() =>
		validateSDKMarkupCoverage(subject.screen, [
			subject.owner("rating", ["ui-rating-item", "ui-rating-radio"]),
			subject.owner("pages", ["ui-pagination-link"]),
		], tags)
	);
	const bad = fixture(
		'<ui-toolbar id="tools"><template><div><template><ui-label for="outside">Bad</ui-label></template></div></template></ui-toolbar>',
	);
	assert.throws(
		() =>
			validateSDKMarkupCoverage(bad.screen, [
				bad.owner("tools", ["ui-toolbar-link"]),
			], tags),
		/does not allow authored ui-label/,
	);
});

Deno.test("redirection restrictions follow the declared owner through template fragments", () => {
	for (const attribute of ["for", "as-child"]) {
		const subject = fixture(
			`<ui-dialog id="dialog"><template><div><template><ui-dialog-title ${attribute}="outside">Title</ui-dialog-title></template></div></template></ui-dialog>`,
		);
		assert.throws(
			() =>
				validateSDKMarkupCoverage(subject.screen, [{
					...subject.owner("dialog", ["ui-dialog-title"]),
					forbiddenAttributes: ["for", "as-child"],
				}], tags),
			new RegExp(`attribute ${attribute}`),
		);
	}
	const subject = fixture(
		'<ui-dialog id="dialog"><label for="native">Native</label><input id="native"><ui-field id="field"><ui-field-label for="contact">Contact</ui-field-label><input id="contact"></ui-field></ui-dialog>',
	);
	assert.doesNotThrow(() =>
		validateSDKMarkupCoverage(subject.screen, [
			{
				...subject.owner("dialog", []),
				forbiddenAttributes: ["for", "as-child"],
			},
			subject.owner("field", ["ui-field-label"]),
		], tags)
	);
});

Deno.test("declared roots cannot hide in templates, live regions, or another screen", () => {
	for (
		const markup of [
			'<template><ui-label id="label">Name</ui-label></template>',
			'<div data-live="rows"><ui-label id="label">Name</ui-label></div>',
		]
	) {
		const subject = fixture(markup);
		const element = subject.root("label") ??
			(subject.screen.querySelector("template") as HTMLTemplateElement).content
				.querySelector("#label")!;
		assert.throws(
			() =>
				validateSDKMarkupCoverage(subject.screen, [{
					name: "label",
					element,
					parts: [],
				}], tags),
			/static roots/,
		);
	}
	const subject = fixture('<ui-label id="label">Name</ui-label>');
	const other = fixture('<ui-label id="other">Other</ui-label>');
	assert.throws(
		() =>
			validateSDKMarkupCoverage(
				subject.screen,
				[other.owner("other", [])],
				tags,
			),
		/static roots/,
	);
	assert.throws(
		() =>
			validateSDKMarkupCoverage(subject.screen, [
				subject.owner("label", []),
				subject.owner("label", []),
			], tags),
		/more than one interaction/,
	);
	assert.throws(
		() =>
			validateSDKMarkupCoverage(subject.screen, [
				subject.owner("label", ["ui-label"]),
			], tags),
		/root tag as a part/,
	);
	assert.throws(
		() =>
			validateSDKMarkupCoverage(subject.screen, [
				subject.owner("label", ["ui-unknown"]),
			], tags),
		/unknown authored part/,
	);
	assert.throws(
		() =>
			validateSDKMarkupCoverage(subject.screen, [{
				...subject.owner("label", []),
				parts: undefined as unknown as string[],
			}], tags),
		/reviewed authored parts/,
	);
});

Deno.test("whole-file coverage rejects SDK siblings outside the authored screen section", () => {
	const { document } = parseHTML(
		'<section id="screen"><ui-label id="label">Name</ui-label></section><ui-label id="outside" for="foreign">Orphan</ui-label>',
	);
	const owner = {
		name: "label",
		element: document.getElementById("label")! as unknown as Element,
		parts: [],
	};
	assert.throws(
		() =>
			validateSDKMarkupCoverage(document as unknown as Document, [owner], tags),
		/ui-label#outside has no declared interaction owner/,
	);
});

Deno.test("SDK tag recognition requires a current, complete metadata snapshot", () => {
	const expected = {
		sdkVersion: "pinned",
		authoredParts: { controls: { label: [] }, packages: {} },
	};
	const catalog = {
		version: 1,
		...expected,
		tags: ["ui-label"],
		entries: { "@ui-sdk/web/label": ["ui-label"] },
	};
	assert.deepEqual([...sdkMarkupTags(catalog, expected)], ["ui-label"]);
	for (
		const invalid of [
			null,
			{ ...catalog, version: 2 },
			{ ...catalog, sdkVersion: "other" },
			{ ...catalog, authoredParts: {} },
			{ ...catalog, tags: [] },
			{ ...catalog, tags: ["ui-label", "ui-label"] },
			{ ...catalog, tags: ["local-widget"] },
			{ ...catalog, entries: {} },
			{ ...catalog, entries: { "@ui-sdk/web/label": ["ui-outside"] } },
			{
				...catalog,
				entries: {
					"@ui-sdk/web/label": ["ui-label"],
					"@ui-sdk/web/other": ["ui-label"],
				},
			},
		]
	) {
		assert.throws(() => sdkMarkupTags(invalid, expected), /SDK/);
	}
});

Deno.test("repeated owners authorize dynamic template subtrees while static owners still reject them", () => {
	const { document } = parseHTML(
		'<section><template data-item><form data-action="update"><ui-label>Date</ui-label></form></template></section>',
	);
	const screen = document.firstElementChild! as unknown as Element;
	const label = document.querySelector("template")!.firstElementChild!.querySelector("ui-label")! as unknown as Element;
	assert.throws(
		() => validateSDKMarkupCoverage(screen, [], tags),
		/ui-label has no declared interaction owner/,
	);
	assert.throws(
		() => validateSDKMarkupCoverage(screen, [{ name: "l", element: label, parts: [] }], tags),
		/requires static roots/,
	);
	validateSDKMarkupCoverage(screen, [{ name: "l", element: label, parts: [], repeated: true }], tags);
	assert.throws(
		() => validateSDKMarkupCoverage(
			parseHTML('<section><ui-label>Static</ui-label></section>').document.firstElementChild! as unknown as Element,
			[{
				name: "l",
				element: parseHTML('<section><ui-label>Static</ui-label></section>').document.querySelector("ui-label")! as unknown as Element,
				parts: [],
				repeated: true,
			}],
			tags,
		),
		/requires repeated roots inside a template or dynamic region/,
	);
});
