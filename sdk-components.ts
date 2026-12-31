/// <reference lib="dom" />

import {
	appendAdmission,
	appendCommitBridge,
	clearCommandOwners,
	markCommandOwner,
} from "./interaction-bridge.ts";
import { dirname, isAbsolute, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { parseHTML } from "npm:linkedom@0.18.4";
import { terminalPath } from "./derive.ts";
import { entries, ifMissing } from "./missing.ts";
import { controlProfilesCue } from "./sdk-control-profiles.ts";
import { compileCalendarUnavailable } from "./sdk-capabilities.ts";
import {
	requireRowChoice,
	requireRowForm,
	type SDKMarkupOwner,
	sdkMarkupTags,
	validateSDKMarkupCoverage,
} from "./sdk-markup-coverage.ts";
import { DENIED, jessieFacts } from "./jessie.ts";

type Entity = {
	table: string;
	durability: string;
	fields: { name: string; type: string }[];
	seed?: Record<string, unknown>[];
};
type Component = {
	name: string;
	state?: { table: string; id: string };
	screen: string;
	element?: string;
	repeated?: string;
	dom: Record<string, unknown>;
	output?: { table: string; id: string; field: string };
};
type Query = { filter: { src: string }; limit: number; where?: string };
type ComboboxOptions = {
	table: string;
	filter?: { src: string } | "contains" | "startsWith" | false;
	where?: string;
	emptyWhere?: string;
	order?: string;
	labelField?: string;
	limit?: number | string;
	overflow?: "error" | "truncate";
};
type SDKComponent =
	& Component
	& (
		| {
			kind: "token-editor";
			element: string;
			options: { table: string };
			mentions: Query & { element: string; char: string; type: string };
		}
		| {
			kind: "sdk-calendar";
			element: string;
			calendar: Record<string, unknown> & {
				unavailable?: { src: string; inputs: [] };
			};
		}
		| {
			kind: "sdk-control";
			control: string;
			local?: boolean;
			config: Record<string, unknown>;
			targets?: Record<string, string>;
			commands?: Record<
				string,
				({ source: string } | { value: string }) & {
					target: string;
					completion?: { success: string; failure: string };
				}
			>;
			input?: Component["output"];
		}
		| {
			kind: "sdk-combobox";
			element?: string;
			repeated?: string;
			options: ComboboxOptions;
			multiple?: boolean;
			maxSelected?: number;
			query?: { table: string; id: string; field: string };
			dialog?: { element: string };
		}
	);

const styleImport =
	'/* pronto:ui-sdk-style */\n@import url("shared/ui-sdk.css");\n';

const templateChildren = (node: Element) =>
	node.children.length > 0 ? node.children : (node as HTMLTemplateElement).content?.children ?? [];

function allScreenElements(container: Element | Document) {
	const result: Element[] = [];
	const seen = new Set<Element>();
	const walk = (node: Element) => {
		if (seen.has(node)) return;
		seen.add(node);
		result.push(node);
		const children = node.localName === "template" ? templateChildren(node) : node.children;
		for (const child of children) walk(child);
	};
	if (container.nodeType === 1) walk(container as Element);
	else for (const child of container.children) walk(child);
	return result;
}

function findRepeatedRoots(section: Element, name: string, marker: string, tag: string) {
	const matches: { element: Element; dynamic: boolean }[] = [];
	const seen = new Set<Element>();
	const walk = (node: Element, dynamic: boolean) => {
		if (seen.has(node)) return;
		seen.add(node);
		const currentDynamic = dynamic || node.localName === "template" || node.hasAttribute("data-live");
		if (node.getAttribute("data-sdk-repeated") === marker) {
			matches.push({ element: node, dynamic: currentDynamic });
		}
		const children = node.localName === "template" ? templateChildren(node) : node.children;
		for (const child of children) walk(child, currentDynamic);
	};
	walk(section, false);
	if (!matches.length || matches.some(({ element }) => element.localName !== tag)) {
		throw Error(`SDK component ${name} needs a repeated ${tag}[data-sdk-repeated="${marker}"]`);
	}
	if (matches.some(({ dynamic }) => !dynamic)) {
		throw Error(`SDK component ${name} repeated root ${marker} must be inside a template or dynamic region`);
	}
	return matches.map(({ element }) => element);
}

function findRepeatedRoot(section: Element, name: string, marker: string, tag: string) {
	const roots = findRepeatedRoots(section, name, marker, tag);
	if (roots.length !== 1) {
		throw Error(`SDK component ${name} needs one repeated ${tag}[data-sdk-repeated="${marker}"]`);
	}
	return roots[0];
}

/** A row states whether its overlay is open, so rebuilding the rows rebuilds
 * the screen. The state is one reader's, never a replicated column. */
function validateOpenBinding(
	element: Element,
	elements: readonly Element[],
	overlays: readonly string[],
	entitiesByTable: Map<string, Entity>,
) {
	const tag = element.localName;
	const overlay = overlays.includes(tag);
	const binding = element.getAttribute("data-bind-open");
	const holder = element.closest("template[data-item], [data-live]");
	if (binding === null) {
		if (overlay && holder) {
			throw Error(`${tag} in a row needs data-bind-open="{field}" naming the row's boolean open state`);
		}
		return;
	}
	if (!overlay && tag !== "ui-combobox") throw Error(`${tag} does not support data-bind-open`);
	if (!holder) throw Error(`${tag} data-bind-open belongs in a row; a static ${tag} declares an output`);
	const field = /^\{([a-z_][a-z0-9_]*)\}$/.exec(binding)?.[1];
	const ownerOf = (item: Element) => item.parentElement?.closest("[data-live]");
	const regions: Element[] = [];
	if (holder.localName === "template") {
		const owner = ownerOf(holder);
		if (owner && !owner.hasAttribute("data-template")) regions.push(owner);
		const name = holder.getAttribute("data-name");
		if (name !== null) regions.push(...elements.filter((region) => region.hasAttribute("data-live") && region.getAttribute("data-template") === name));
		const list = regions.find((region) => region.hasAttribute("data-empty-row"));
		if (list) {
			throw Error(`${tag} data-bind-open="${binding}": ${list.getAttribute("data-live")} is a list, which never shows its data-empty-row; a slot holds its markup without a template`);
		}
	} else {
		// A list renders its items alone and sweeps the markup beside them.
		if (holder.hasAttribute("data-template") || elements.some((item) => item.matches("template[data-item]") && ownerOf(item) === holder)) {
			throw Error(`${tag} must be inside an item of ${holder.getAttribute("data-live")}`);
		}
		const fallback = holder.getAttribute("data-empty-row");
		if (fallback !== null) {
			const row = JSON.parse(fallback);
			if (!row.id) throw Error(`${tag} data-bind-open="${binding}": data-empty-row needs an id, which its first open creates the row under`);
			if (field && typeof row[field] !== "boolean") {
				throw Error(`${tag} data-bind-open="${binding}": data-empty-row must state ${field} as a boolean`);
			}
		}
		regions.push(holder);
	}
	for (const region of regions) {
		const table = region.getAttribute("data-live")!;
		const entity = entitiesByTable.get(table);
		if (!field || !entity?.fields.some((candidate) => candidate.name === field && candidate.type === "bool")) {
			throw Error(`${tag} data-bind-open="${binding}" must name a bool field of ${table}`);
		}
		if (entity.durability !== "tab" && entity.durability !== "device") {
			throw Error(`${tag} data-bind-open="${binding}" needs a tab or device table; ${table} is ${entity.durability}`);
		}
	}
}

/** A save closes the overlay a row holds open. A named template is drawn
 * wherever a list names it, so the overlay around it is not known here. */
function validateDialogForm(element: Element) {
	if (!element.matches("form[data-action]") || element.getAttribute("method")?.toLowerCase() !== "dialog") return;
	const overlay = element.closest("ui-dialog, ui-alert-dialog, ui-popover, ui-drawer");
	if (!element.hasAttribute("data-entity") || !(overlay ? overlay.hasAttribute("data-bind-open") : element.closest("template[data-name]"))) {
		throw Error('form method="dialog" closes the overlay around it once saved: it needs data-entity, inside an overlay with data-bind-open');
	}
}

async function clearGeneratedStyles(
	appDir: string,
	declarations: Record<string, unknown>,
	headless: ReadonlySet<string> = new Set(),
) {
	const roots = new Map<string, Set<string>>();
	for (const value of Object.values(declarations)) {
		const spec = value as SDKComponent;
		if (headless.has(spec.screen)) continue;
		const elements = roots.get(spec.screen) ?? new Set<string>();
		const key = spec.kind === "sdk-combobox"
			? spec.repeated ?? spec.dialog?.element ?? spec.element
			: spec.repeated ?? spec.element;
		if (key) elements.add(key);
		roots.set(spec.screen, elements);
	}
	const directory = join(appDir, "shell/screens");
	let files: Deno.DirEntry[];
	try {
		files = await Array.fromAsync(Deno.readDir(directory));
	} catch (error) {
		if (!(error instanceof Deno.errors.NotFound)) throw error;
		return;
	}
	for (const entry of files) {
		if (!entry.isFile || !/\.(html|css)$/.test(entry.name)) continue;
		const file = join(directory, entry.name);
		const source = await Deno.readTextFile(file);
		if (entry.name.endsWith(".css")) {
			const next = roots.has(entry.name.slice(0, -4))
				? source
				: source.replaceAll(styleImport, "");
			if (next !== source) await Deno.writeTextFile(file, next);
		} else if (
			source.includes("data-ui-sdk-style-generated") ||
			source.includes("data-sdk-command-generated") || source.includes("data-sdk-shortcut")
		) {
			const document = parseHTML(source).document;
			clearCommandOwners(document, "data-sdk-command-generated");
			for (const part of document.querySelectorAll("ui-dialog-trigger[data-sdk-shortcut],ui-command-item[data-sdk-shortcut]")) {
				if (!part.hasAttribute("shortcut")) part.setAttribute("shortcut", part.getAttribute("data-sdk-shortcut")!);
				part.removeAttribute("data-sdk-shortcut");
				for (const hint of part.querySelectorAll(":scope > button > ui-dialog-shortcut, :scope > ui-command-shortcut")) hint.removeAttribute("shortcut");
			}
			const keep = roots.get(entry.name.slice(0, -5));
			for (const root of allScreenElements(document)) {
				if (!root.hasAttribute("data-ui-sdk-style-generated")) continue;
				const key = root.id || root.getAttribute("data-sdk-repeated") || "";
				if (keep?.has(key)) continue;
				root.removeAttribute("data-ui-sdk-style");
				root.removeAttribute("data-ui-sdk-style-generated");
			}
			await Deno.writeTextFile(file, document.toString());
		}
	}
}

function markStyleRoot(root: Element) {
	if (!root.hasAttribute("data-ui-sdk-style")) {
		root.setAttribute("data-ui-sdk-style", "");
		root.setAttribute("data-ui-sdk-style-generated", "");
	}
}

function partAttributeAccepts(rule: any, value: string, isCalendarDate: (v: string) => boolean) {
	if (/\{[^{}]+\}/.test(value)) return true;
	if (rule.type === "string") return true;
	if (rule.type === "calendar-date") return isCalendarDate(value);
	if (rule.type === "color-hex") return /^#[a-f0-9]{6}([a-f0-9]{2})?$/i.test(value);
	if (rule.type === "boolean") return ["", "true", "false"].includes(value);
	if (rule.type === "number") {
		return value.trim() !== "" && Number.isFinite(Number(value));
	}
	if (rule.type === "enum") {
		return rule.values.some((allowed: unknown) => String(allowed) === value);
	}
	throw Error(`Unknown SDK part attribute type: ${rule.type}`);
}

export async function controlCodecURL(
	runtime: string,
	codec: string,
	entries: unknown,
) {
	if (
		!entries || typeof entries !== "object" || Array.isArray(entries) ||
		!Object.hasOwn(entries, codec)
	) {
		throw Error(`SDK compiler codec mapping missing: ${codec}`);
	}
	const entry = (entries as Record<string, unknown>)[codec];
	if (
		typeof entry !== "string" ||
		!/^ui-sdk\/validators\/[a-z][a-z0-9-]*\.js$/.test(entry)
	) {
		throw Error(`Invalid SDK compiler codec mapping: ${codec}`);
	}
	const base = await Deno.realPath(runtime);
	const path = await Deno.realPath(join(base, entry));
	const inside = relative(join(base, "ui-sdk/validators"), path);
	if (inside.startsWith("..") || isAbsolute(inside)) {
		throw Error(
			`SDK compiler codec must stay inside packaged validators: ${codec}`,
		);
	}
	return pathToFileURL(path).href;
}

function authoredControlConfig(
	root: Element,
	rules: Record<string, { type: string; values?: unknown[] }>,
	declared: Record<string, unknown>,
) {
	const config = { ...declared };
	const generated = new Set(
		(root.getAttribute("data-ui-sdk-config-generated") ?? "")
			.split(/\s+/)
			.filter(Boolean),
	);
	for (const [key, rule] of Object.entries(rules)) {
		if (generated.has(key)) continue;
		const raw = root.getAttribute(key);
		if (raw === null) continue;
		if (Object.hasOwn(config, key)) {
			throw Error("SDK static option declared twice: " + key);
		}
		if (/\{[^{}]+\}/.test(raw)) {
			throw Error("SDK static attribute requires a literal: " + key);
		}
		if (rule.type === "number" && raw.trim() === "") {
			throw Error("Invalid numeric attribute: " + key);
		}
		const value = rule.type === "boolean"
			? key === "disabled" || key === "required" || raw !== "false"
			: rule.type === "number"
			? Number(raw)
			: rule.type === "enum"
			? rule.values?.find((candidate) => String(candidate) === raw)
			: raw;
		config[key] = value;
	}
	return config;
}

async function copySDKFile(source: string, destination: string) {
	const content = await Deno.readFile(source);
	const current = await ifMissing(Deno.readFile(destination), null);
	if (current?.length === content.length && current.every((byte, i) => byte === content[i])) return;
	const temporary = destination + "." + crypto.randomUUID();
	await Deno.writeFile(temporary, content, { createNew: true });
	try {
		await Deno.rename(temporary, destination);
	} finally {
		await ifMissing(Deno.remove(temporary), undefined);
	}
}

function pageFiles(assets: {controls: Record<string, {files: string[]}>}, pageControls: readonly string[]) {
	const selectedAssets = new Set<string>();
	for (const control of pageControls) {
		if (!Object.hasOwn(assets.controls, control)) throw Error("Unknown Vercel page control: " + control);
		for (const file of assets.controls[control].files) {
			if (file.startsWith("ui-sdk/")) selectedAssets.add(file);
		}
	}
	return selectedAssets;
}

export async function copyPageControls(runtime: string, appDir: string, controls: readonly string[]) {
	const assets = JSON.parse(await Deno.readTextFile(join(runtime, "asset-manifest.json")));
	for (const file of pageFiles(assets, controls)) {
		const target = join(appDir, "shell/hatches", file);
		await Deno.mkdir(dirname(target), {recursive: true});
		await copySDKFile(join(runtime, file), target);
	}
}

async function copySDKStyles(runtime: string, appDir: string) {
	await Deno.mkdir(join(appDir, "shell/shared"), { recursive: true });
	await copySDKFile(
		join(runtime, "runtime.css"),
		join(appDir, "shell/shared/ui-sdk.css"),
	);
}

async function removeGeneratedSDKStyles(runtime: string, appDir: string) {
	const destination = join(appDir, "shell/shared/ui-sdk.css");
	const current = await ifMissing(Deno.readFile(destination), null);
	if (!current) return;
	const expected = await Deno.readFile(join(runtime, "runtime.css"));
	if (current.length === expected.length && current.every((byte, i) => byte === expected[i])) {
		await Deno.remove(destination);
	}
}

export async function syncSDKStyles(
	runtime: string, appDir: string, screens: string[], headless: ReadonlySet<string>,
	pageStyles: boolean, preserveShared: boolean,
) {
	const styled = new Set(screens.filter(screen => !headless.has(screen)));
	if (pageStyles || styled.size) await copySDKStyles(runtime, appDir);
	else if (!preserveShared) await removeGeneratedSDKStyles(runtime, appDir);
	const dir = join(appDir, "shell/screens");
	for (const entry of await entries(dir)) {
		if (!entry.isFile || !entry.name.endsWith(".css")) continue;
		const screen = entry.name.slice(0, -4);
		const file = join(dir, entry.name);
		const source = await Deno.readTextFile(file);
		const css = source.replaceAll(styleImport, "");
		const charset = /^(?:\uFEFF)?@charset\s+"[^"]*";\s*/i.exec(css)?.[0] ?? "";
		const next = styled.has(screen) ? charset + styleImport + css.slice(charset.length) : css;
		if (source !== next) await Deno.writeTextFile(file, next);
	}
}

export async function materializeSDKComponents(
	appDir: string,
	declarations: Record<string, unknown>,
	entities: Record<string, Entity>,
	nativeScreens: readonly string[] = [],
	pageControls: readonly string[] = [],
	headlessScreens: readonly string[] = [],
	preserveSharedStyles = false,
	sourceApp = appDir,
) {
	const headless = new Set(headlessScreens);
	const owners = new Map<string, string>();
	for (const [name, value] of Object.entries(declarations)) {
		const spec = value as SDKComponent;
		const elements = spec.kind === "token-editor"
			? [spec.element, spec.mentions.element]
			: spec.kind === "sdk-combobox"
			? spec.repeated ? [`repeated:${spec.repeated}`] : [spec.element!, ...(spec.dialog ? [spec.dialog.element] : [])]
			: [spec.repeated ? `repeated:${spec.repeated}` : spec.element!];
		for (const element of elements) {
			const key = `${spec.screen}:${element}`;
			if (owners.has(key)) {
				throw Error(
					`SDK element ${key} is already owned by ${
						owners.get(key)
					}; cannot also bind ${name}`,
				);
			}
			owners.set(key, name);
		}
	}
	const directory = join(appDir, "shell/screens");
	let entries: Deno.DirEntry[];
	try {
		entries = await Array.fromAsync(Deno.readDir(directory));
	} catch (error) {
		if (!(error instanceof Deno.errors.NotFound)) throw error;
		entries = [];
	}
	const authoredScreens = await Promise.all(
		entries.filter((entry) => entry.isFile && entry.name.endsWith(".html")).map(
			async (entry) => ({
				name: entry.name.slice(0, -5),
				document: parseHTML(
					await Deno.readTextFile(join(directory, entry.name)),
				).document as unknown as Document,
			}),
		),
	);
	for (const { document } of authoredScreens) allScreenElements(document).forEach(validateDialogForm);
	if (!Object.keys(declarations).length && !pageControls.length && !nativeScreens.length &&
		!authoredScreens.some(({ document }) => /<ui-/i.test(document.toString()))) {
		await clearGeneratedStyles(appDir, declarations, headless);
		return;
	}
	const runtime = await terminalPath("components/ui-sdk", appDir);
	const { notificationSources } = await import(pathToFileURL(join(runtime, "../interaction-adapter.js")).href);
	const { insideHostDom, prepareHostDomOwnership } = await import(pathToFileURL(join(runtime, "../../interpreter/dom-ownership.js")).href);
	const { parseFilterSpec, PLACEHOLDER } = await import(pathToFileURL(join(runtime, "../../interpreter/fragment.js")).href);
	const WHOLE_PLACEHOLDER = new RegExp(`^${PLACEHOLDER.source}$`);
	const { controlAuthoredParts, packageAuthoredParts } = await import(
		pathToFileURL(join(runtime, "src/authored-parts.js")).href
	);
	const { pinnedWebVersion } = await import(
		pathToFileURL(join(runtime, "src/parity-catalog.js")).href
	);
	const knownTags = sdkMarkupTags(
		JSON.parse(await Deno.readTextFile(join(runtime, "sdk-tags.json"))),
		{
			sdkVersion: pinnedWebVersion,
			authoredParts: {
				controls: controlAuthoredParts,
				packages: packageAuthoredParts,
			},
		},
	);
	if (!Object.keys(declarations).length && !pageControls.length) {
		for (const { document } of authoredScreens) {
			validateSDKMarkupCoverage(document, [], knownTags);
		}
		if (appDir === sourceApp) await syncSDKStyles(runtime, appDir, [], headless,
			nativeScreens.some(screen => !headless.has(screen)), preserveSharedStyles);
		await clearGeneratedStyles(appDir, declarations, headless);
		return;
	}
	const { validateSlot } = await import(
		pathToFileURL(join(runtime, "src/slot.js")).href
	);
	const { calendarCodec, isCalendarDate } = await import(
		pathToFileURL(join(runtime, "src/calendar.js")).href
	);
	const {
		controlProfile,
		controlStateElement,
		parseControlValue,
		validateControlConfig,
		validateControlStructure,
		validateControlAdmission,
	} = await import(pathToFileURL(join(runtime, "src/controls.js")).href);
	const { resolveControlTargets } = await import(
		pathToFileURL(join(runtime, "src/control-targets.js")).href
	);
	const assets = JSON.parse(
		await Deno.readTextFile(join(runtime, "asset-manifest.json")),
	);
	const { controlProfiles } = await import(
		pathToFileURL(join(runtime, "src/control-profiles.js")).href
	);
	const catalog = await Deno.readTextFile(
		new URL("./sdk-control-profiles.cue", import.meta.url),
	);
	const { localControls, repeatedChoices, repeatedControls, repeatedFormControls, rowOpened } = await import(
		pathToFileURL(join(runtime, "src/native-controls.js")).href
	);
	if (catalog !== controlProfilesCue(controlProfiles, assets, localControls, repeatedControls)) {
		throw Error(
			"SDK control profiles or assets changed; run deno run -A plugins/pronto/maintenance/refresh-sdk-control-profiles.ts",
		);
	}
	for (const { name: screenName, document } of authoredScreens) {
		const roots: SDKMarkupOwner[] = [];
		for (const [name, value] of Object.entries(declarations)) {
			const spec = value as SDKComponent;
			if (spec.screen !== screenName) continue;
			const section = document.querySelector(
				`section.screen[data-screen="${spec.screen}"]`,
			);
			if (!section) {
				throw Error(`SDK component ${name} needs its authored screen section`);
			}
			const root = (id: string, tag: string) => {
				const matches = [...section.querySelectorAll("[id]")].filter(
					(element) => element.id === id,
				);
				if (matches.length !== 1 || matches[0].localName !== tag) {
					throw Error(`SDK component ${name} needs one ${tag}#${id}`);
				}
				return matches[0];
			};
			if (spec.kind === "sdk-control") {
				const profile = controlProfile(spec.control);
				const repeated = spec.repeated !== undefined;
				const element = repeated
					? findRepeatedRoot(section, name, spec.repeated!, profile.tag)
					: root(spec.element!, profile.tag);
				roots.push({
					name,
					element,
					parts: controlAuthoredParts[spec.control],
					repeated,
					embedded: [
						...(profile.state?.part
							? [controlStateElement(element, profile, { repeated })]
							: []),
						...(profile.embeddedPart
							? [...element.querySelectorAll(profile.embeddedPart)].filter(
								(node) => node.closest(profile.tag) === element,
							)
							: []),
					],
				});
			} else if (spec.kind === "sdk-calendar") {
				roots.push({
					name,
					element: root(spec.element, "ui-calendar"),
					parts: packageAuthoredParts.calendar,
					forbiddenAttributes: ["for", "as-child"],
				});
			} else if (spec.kind === "token-editor") {
				roots.push({
					name,
					element: root(spec.element, "ui-token-input"),
					parts: packageAuthoredParts["token-input"],
					forbiddenAttributes: ["for", "as-child"],
				}, {
					name,
					element: root(spec.mentions.element, "ui-trigger-menu"),
					parts: packageAuthoredParts["trigger-menu"],
					forbiddenAttributes: ["for", "as-child"],
				});
			} else if (spec.kind === "sdk-combobox") {
				const elements = spec.repeated !== undefined
					? findRepeatedRoots(section, name, spec.repeated, "ui-combobox")
					: [root(spec.element!, "ui-combobox")];
				for (const element of elements) {
					roots.push({
						name,
						element,
						parts: packageAuthoredParts.combobox,
						repeated: spec.repeated !== undefined,
						forbiddenAttributes: ["for", "as-child"],
					});
				}
				if (spec.dialog) {
					roots.push({
						name,
						element: root(spec.dialog.element, "ui-dialog"),
						parts: packageAuthoredParts.dialog,
						forbiddenAttributes: ["for", "as-child"],
					});
				}
			}
		}
		validateSDKMarkupCoverage(document, roots, knownTags);
	}
	await clearGeneratedStyles(appDir, declarations, headless);
	const base = await Deno.realPath(sourceApp);
	const entitiesByTable = new Map(
		Object.values(entities).map((entity) => [entity.table, entity]),
	);
	const openedTags = rowOpened.map((name: string) => controlProfiles[name].tag);
	for (const { document } of authoredScreens) {
		const elements = allScreenElements(document);
		for (const element of elements) validateOpenBinding(element, elements, openedTags, entitiesByTable);
	}
	await Deno.mkdir(join(appDir, "shell/hatches"), { recursive: true });
	const selectedAssets = pageFiles(assets, pageControls);
	for (const declaration of Object.values(declarations)) {
		const spec = declaration as SDKComponent;
		if (spec.kind === "sdk-control") {
			const profile = controlProfile(spec.control);
			if (profile.codecEntry) {
				await import(
					await controlCodecURL(
						runtime,
						profile.codecEntry,
						assets.codecEntries,
					)
				);
			}
			for (const file of assets.controls[spec.control].files) {
				selectedAssets.add(file);
			}
		} else for (const file of assets.runtime) selectedAssets.add(file);
	}
	// Keep the current graph available to open pages while generating.
	async function prune(folder: string) {
		const path = join(appDir, "shell/hatches", folder);
		if ((await Deno.lstat(path)).isSymlink) throw Error("SDK output directory must not be a symlink");
		for await (const entry of Deno.readDir(path)) {
			const file = folder + "/" + entry.name;
			if (entry.isDirectory) await prune(file);
			else if (entry.isSymlink || !selectedAssets.has(file)) await Deno.remove(join(path, entry.name));
		}
	}
	await Deno.mkdir(join(appDir, "shell/hatches/ui-sdk"), { recursive: true });
	await prune("ui-sdk");
	for (const file of selectedAssets) {
		const destination = join(
			appDir,
			"shell/hatches",
			file === "runtime.js"
				? "ui-sdk-runtime.js"
				: file === "control-runtime.js"
				? "ui-sdk-control-runtime.js"
				: file,
		);
		await Deno.mkdir(dirname(destination), { recursive: true });
		await copySDKFile(join(runtime, file), destination);
	}
	if (appDir === sourceApp) {
		const screens = Object.values(declarations).map(value => (value as SDKComponent).screen);
		await syncSDKStyles(runtime, appDir, screens, headless, pageControls.length > 0 ||
			nativeScreens.some(screen => !headless.has(screen)), preserveSharedStyles);
	}
	for (const [name, declaration] of Object.entries(declarations)) {
		const authored = declaration as SDKComponent;
		const profile = authored.kind === "sdk-control"
			? controlProfile(authored.control)
			: undefined;
		const local = authored.kind === "sdk-control" && authored.local === true;
		const repeatedCombobox = authored.kind === "sdk-combobox" && authored.repeated !== undefined;
		const stateless = profile?.state === null || local || repeatedCombobox;
		const readOnly = profile?.state?.readOnly === true;
		if (
			authored.kind === "sdk-control" &&
			(stateless
				? authored.input || authored.output || authored.state
				: readOnly
				? !authored.input || authored.output
				: authored.input || !authored.output)
		) {
			throw Error(
				`SDK component ${name} requires only its declared ${
					stateless ? "no" : readOnly ? "input" : "output"
				} binding`,
			);
		}
		const spec = authored.kind === "sdk-control" && readOnly
			? { ...authored, output: authored.input! }
			: { ...authored };
		const control = spec.kind === "sdk-control";
		const native = nativeScreens.includes(spec.screen);
		if (control && native) {
			const screen = authoredScreens.find((screen) =>
				screen.name === spec.screen
			);
			const section = screen?.document.querySelector(
				`section.screen[data-screen="${spec.screen}"]`,
			);
			const root = spec.repeated !== undefined
				? section
					? findRepeatedRoot(section, name, spec.repeated, profile.tag)
					: undefined
				: screen?.document.getElementById(spec.element!);
			if (!root || root.localName !== profile.tag) {
				throw Error("Missing SDK control: " + (spec.repeated ?? spec.element));
			}
			// Later validation and runtime mounting must see the same effective configuration.
			spec.config = authoredControlConfig(root, profile.static, spec.config);
		}

		const token = spec.kind === "token-editor";
		const calendar = spec.kind === "sdk-calendar";
		const combobox = spec.kind === "sdk-combobox";
		const query = token
			? spec.mentions
			: combobox
			? spec.options
			: undefined;
		const filterCallback = token
			? spec.mentions.filter
			: combobox && spec.options.filter && typeof spec.options.filter === "object"
			? spec.options.filter
			: undefined;
		const input = !calendar && !control
				? entitiesByTable.get(spec.options.table)
				: undefined,
			output = spec.output
				? entitiesByTable.get(spec.output!.table)
				: undefined,
			queryEntity = combobox && spec.query
				? entitiesByTable.get(spec.query.table)
				: undefined;
		const writableDurabilities = new Set(["tab", "device", "live", "offline"]);
		const validateSelectionSeed = (raw: unknown, multiple?: boolean, maxSelected?: number) => {
			if (typeof raw !== "string") {
				throw Error(`SDK component ${name} needs a string output value`);
			}
			if (multiple) {
				let parsed: unknown;
				try {
					parsed = JSON.parse(raw);
				} catch {
					throw Error(`SDK component ${name} needs a JSON string array output seed`);
				}
				if (
					!Array.isArray(parsed) ||
					parsed.some((item) => typeof item !== "string") ||
					new Set(parsed).size !== parsed.length ||
					(maxSelected !== undefined && parsed.length > maxSelected)
				) {
					throw Error(`SDK component ${name} needs distinct string array output seed within maxSelected`);
				}
			}
		};
		if (repeatedCombobox && !input) {
			throw Error(`SDK component ${name} requires a declared option table`);
		}
		let controlValue: unknown;
		if (!stateless) {
			if (combobox) {
				if (!input || !output || !writableDurabilities.has(output.durability)) {
					throw Error(
						`SDK component ${name} requires declared option table and writable output table`,
					);
				}
				const labelField = spec.options.labelField ?? "label";
				if (!input.fields.some((f) => f.name === "id" && (f.type === "string" || f.type === "uuid"))) {
					throw Error(`SDK component ${name} input requires string or uuid id`);
				}
				if (!input.fields.some((f) => f.name === labelField && f.type === "string")) {
					throw Error(`SDK component ${name} input requires string ${labelField}`);
				}
				if (
					spec.output!.field === "id" ||
					!output.fields.some((f) => f.name === spec.output!.field && f.type === "string")
				) {
					throw Error(`SDK component ${name} output must name a non-key string field`);
				}
				const row = output.seed?.find((candidate) => candidate.id === spec.output!.id);
				if (output.durability === "tab") {
					if (!row) {
						throw Error(`SDK component ${name} needs a seeded string output row`);
					}
					validateSelectionSeed(row[spec.output!.field], spec.multiple, spec.maxSelected);
				} else if (row && Object.hasOwn(row, spec.output!.field)) {
					validateSelectionSeed(row[spec.output!.field], spec.multiple, spec.maxSelected);
				}
				if (spec.query) {
					if (!queryEntity || !writableDurabilities.has(queryEntity.durability)) {
						throw Error(`SDK component ${name} requires a declared writable query table`);
					}
					if (
						spec.query.field === "id" ||
						!queryEntity.fields.some((f) => f.name === spec.query!.field && f.type === "string")
					) {
						throw Error(`SDK component ${name} query must name a non-key string field`);
					}
					if (
						spec.query.table === spec.output!.table &&
						spec.query.id === spec.output!.id &&
						spec.query.field === spec.output!.field
					) {
						throw Error(`SDK component ${name} query field cannot alias output field`);
					}
					if (
						spec.query.table === spec.output!.table &&
						spec.query.id === spec.output!.id &&
						output.durability !== "tab"
					) {
						const sharedSeed = output.seed?.find((candidate) => candidate.id === spec.output!.id);
						if (
							!sharedSeed ||
							typeof sharedSeed[spec.output!.field] !== "string" ||
							typeof sharedSeed[spec.query.field] !== "string"
						) {
							throw Error(`SDK component ${name} query and output cannot share an unseeded non-tab row; use separate tables/rows or seed both fields`);
						}
					}
					const queryRow = queryEntity.seed?.find((candidate) => candidate.id === spec.query!.id);
					if (queryEntity.durability === "tab") {
						if (!queryRow || typeof queryRow[spec.query.field] !== "string") {
							throw Error(`SDK component ${name} needs a seeded string query row`);
						}
					} else if (queryRow && Object.hasOwn(queryRow, spec.query.field) && typeof queryRow[spec.query.field] !== "string") {
						throw Error(`SDK component ${name} query seed must be a string`);
					}
				}
			} else {
				if (
					!output ||
					(!calendar && !control && (!input || input.durability !== "tab")) ||
					output.durability !== "tab"
				) {
					throw Error(
						`SDK component ${name} requires declared tab input and output tables`,
					);
				}
				if (input) {
					for (const field of ["id", "label", "badge"]) {
						if (
							!input.fields.some((f) => f.name === field && f.type === "string")
						) {
							throw Error(`SDK component ${name} input requires string ${field}`);
						}
					}
				}
				if (
					spec.output!.field === "id" ||
					!output.fields.some((f) =>
						f.name === spec.output!.field && f.type === "string"
					)
				) {
					throw Error(
						`SDK component ${name} output must name a non-key string field`,
					);
				}
				const row = output.seed?.find((row) => row.id === spec.output!.id);
				if (
					!row || typeof row[spec.output!.field] !== "string" ||
					(token && !Array.isArray(JSON.parse(row[spec.output!.field] as string)))
				) {
					throw Error(
						`SDK component ${name} needs a seeded string output row (a JSON token array for token editors)`,
					);
				}
				if (calendar) calendarCodec(spec.calendar).parse(row[spec.output!.field]);
				if (control) {
					controlValue = parseControlValue(
						spec.control,
						row[spec.output!.field],
						spec.config,
					);
				}
			}
		}
		if (control) validateControlConfig(spec.control, spec.config);
		const callbacks: Record<string, string> = {};
		const readCallback = async (src: string) => {
			const callbackPath = await Deno.realPath(join(base, src));
			const inside = relative(base, callbackPath);
			if (inside.startsWith("..") || isAbsolute(inside)) {
				throw Error(`SDK component ${name} callback must stay inside the app`);
			}
			return Deno.readTextFile(callbackPath);
		};
		if (filterCallback) {
			const source = await readCallback(filterCallback.src);
			const facts = jessieFacts(source, "callback");
			const denied = new Set(
				DENIED.filter((rule) => rule.exceptRole !== "callback").map((rule) =>
					rule.name
				),
			);
			if (
				!["arrow", "name"].includes(facts.completion) ||
				facts.references.some((reference) => denied.has(reference))
			) {
				throw Error(
					`SDK component ${name} filter must be a confined function; received ${facts.completion}, references ${
						facts.references.join(", ")
					}`,
				);
			}
			callbacks.filter = source;
		}
		if (calendar && spec.calendar.unavailable !== undefined) {
			const declaration = spec.calendar.unavailable;
			const source = await readCallback(declaration.src);
			compileCalendarUnavailable(declaration, { [declaration.src]: source });
			callbacks.unavailable = source;
		}
		const file = join(appDir, "shell/screens", `${spec.screen}.html`);
		const document = (parseHTML(await Deno.readTextFile(file)) as unknown as {
			document: Document;
		}).document;
		const section = document.querySelector(
			`section.screen[data-screen="${spec.screen}"]`,
		);
		if (!section) {
			throw Error(`SDK component ${name} needs its authored screen section`);
		}
		if (!spec.dom) {
			throw Error(`SDK component ${name} needs its generated DOM profile`);
		}
		const one = (id: string, tag: string) => {
			const elements = [...document.querySelectorAll("[id]")].filter(
				(element) => element.id === id,
			);
			if (elements.length !== 1 || elements[0].localName !== tag) {
				throw Error(`SDK component ${name} needs one ${tag}#${id}`);
			}
			return elements[0];
		};
		let lists: (Element | null)[] = [];
		if (control) {
			const repeated = spec.repeated !== undefined;
			const root = repeated
				? findRepeatedRoot(section, name, spec.repeated!, profile.tag)
				: one(spec.element!, profile.tag);
			validateControlStructure(root, profile, { authored: true, repeated });
			if (profile.notifications) {
				for (const button of notificationSources(section,root)) markCommandOwner(button,name,"data-sdk-command-generated");
			}
			const itemControl = spec.control === "menu" || spec.control === "command";
			const ownPart = (part: Element) => {
				for (
					let node: Element | null = part;
					node && node !== root;
					node = node.parentElement
				) {
					const marker = node.getAttribute("data-sdk-repeated");
					const owner = node.id
						? owners.get(`${spec.screen}:${node.id}`)
						: marker
						? owners.get(`${spec.screen}:repeated:${marker}`)
						: undefined;
					if (owner && owner !== name) return false;
				}
				return true;
			};
			const parts = [root, ...root.querySelectorAll("*")].filter(ownPart);
			const actionParts = parts.filter((part) =>
				part.hasAttribute("action") &&
				Object.hasOwn(profile.partAttributes?.[part.localName] ?? {}, "action")
			);
			if (spec.commands !== undefined || itemControl || actionParts.length) {
				const { resolveCommands } = await import(
					pathToFileURL(join(runtime, "../action-binding.js")).href
				);
				const { commandProfiles } = await import(
					pathToFileURL(join(runtime, "src/command-profiles.js")).href
				);
				const resolved = resolveCommands(
					section,
					root,
					spec.commands ?? {},
					commandProfiles[spec.control],
				);
				const wired = new Set(
					resolved.map(({ source }: { source: Element }) => source),
				);
				for (const part of actionParts) {
					if (!wired.has(part)) {
						const value = part.getAttribute("value");
						const selector = value
							? `value: ${JSON.stringify(value)}`
							: `source: ${JSON.stringify(part.id || "<close-part-id>")}`;
						throw Error(
							`Unwired ${part.localName}[action] in ${spec.screen}#${root.id}. Declare commands: {<name>: {${selector}, target: "<machine-id>"}}.`,
						);
					}
				}
				if (itemControl) {
					for (
						const item of root.querySelectorAll("ui-" + spec.control + "-item")
					) {
						if (
							spec.control === "command" && item.hasAttribute("shortcut") &&
							(item.hasAttribute("hidden") ||
								item.closest("ui-command-group[hidden]"))
						) {
							throw Error(
								"Shortcut items and their groups must leave hidden state to palette filtering",
							);
						}
						if (
							wired.has(item) ||
							item.matches('[disabled]:not([disabled="false"])')
						) continue;
						if (
							spec.control === "menu" &&
							item.matches('[close-on-select="true"],[close-on-select=""]')
						) continue;
						const value = item.getAttribute("value");
						throw Error(
							`Unwired ${item.localName} value=${
								JSON.stringify(value)
							} in ${spec.screen}#${root.id}. Declare an sdk-control interaction for this element with commands: {<name>: {value: ${
								JSON.stringify(value)
							}, target: "<machine-id>"}}`,
						);
					}
				}
				for (const { source } of resolved) {
					const button = source.matches("button")
						? source
						: source.querySelector(":scope > button");
					if (button) {
						markCommandOwner(
							button,
							name,
							"data-sdk-command-generated",
						);
					}
				}
			}
			if (!stateless) validateControlAdmission(root, profile, controlValue);
			if (!repeated) resolveControlTargets(section, root, profile, spec.targets);
			const stateElement = controlStateElement(root, profile, { repeated });
			const property = profile.state?.property.replace(
				/[A-Z]/g,
				(letter: string) => `-${letter.toLowerCase()}`,
			);
			const resetsOnMount = profile.lifecycle?.some((op: { property?: string }) => op.property === profile.state?.property);
			const localAttribute = resetsOnMount ? undefined : readOnly ? property : `default-${property}`;
			if (local && localAttribute && stateElement.hasAttribute(localAttribute)) {
				const literal = stateElement.getAttribute(localAttribute)!;
				if (/[{}]/.test(literal)) throw Error("Local SDK state needs a literal " + localAttribute);
				if (readOnly) parseControlValue(spec.control, literal, spec.config);
			}
			for (
				const attribute of property ? [property, `default-${property}`] : []
			) {
				if (
					stateElement.hasAttribute(attribute) &&
					!(local && attribute === localAttribute)
				) {
					throw Error(
						`SDK component ${name} ${attribute} belongs to its row binding`,
					);
				}
			}
			for (const attribute of Object.keys(profile.static)) {
				if (!native && root.hasAttribute(attribute)) {
					throw Error(`SDK component ${name} ${attribute} belongs in config`);
				}
			}
			const standard = new Set([
				"id",
				"class",
				"style",
				"title",
				"lang",
				"dir",
				"hidden",
				"role",
				"tabindex",
			]);
			for (const element of parts) {
				if (element.localName === "template") {
					parts.push(
						...[...element.querySelectorAll("*")].filter(ownPart),
					);
				}
				if (!element.localName.startsWith("ui-")) continue;
				for (const attribute of element.attributes) {
					if (
						standard.has(attribute.name) ||
						(local && element === stateElement &&
							attribute.name === localAttribute) ||
						(native && root === element &&
							Object.hasOwn(profile.static, attribute.name)) ||
						/^(aria|data)-/.test(attribute.name)
					) continue;
					const rules = Object.entries(profile.partAttributes ?? {}).flatMap((
						[selector, attributes],
					) =>
						element !== root && element.matches(selector) &&
							Object.hasOwn(attributes as object, attribute.name)
							? [(attributes as Record<string, unknown>)[attribute.name]]
							: []
					);
					if (
						rules.length &&
						rules.every((rule) => partAttributeAccepts(rule, attribute.value, isCalendarDate))
					) continue;
					throw Error(
						`SDK component ${name} does not support ${element.localName} attribute ${attribute.name}`,
					);
				}
			}
			for (const part of parts) {
				if (!part.matches("ui-dialog-trigger[shortcut],ui-command-item[shortcut]")) continue;
				const chord = part.getAttribute("shortcut")!;
				part.setAttribute("data-sdk-shortcut", chord);
				part.removeAttribute("shortcut");
				for (const hint of part.querySelectorAll(":scope > button > ui-dialog-shortcut, :scope > ui-command-shortcut")) hint.setAttribute("shortcut", chord);
			}
			for (const selector of profile.forbiddenParts ?? []) {
				if (parts.some((part) => part !== root && part.matches(selector))) {
					throw Error(`SDK component ${name} does not support ${selector}`);
				}
			}
			if (!Array.isArray(profile.interactiveParts)) {
				throw Error(
					`SDK control ${spec.control} needs reviewed interactive part selectors`,
				);
			}
			const owner = `interaction_${name}`;
			for (const part of parts) {
				if (part.getAttribute("data-host-modal") === owner) {
					part.removeAttribute("data-host-modal");
				}
				const generated = part.getAttribute("data-ui-sdk-part-generated");
				if (!generated) continue;
				if (part.id === generated) part.removeAttribute("id");
				part.removeAttribute("data-ui-sdk-part-generated");
			}
			const declaredParts = [
				...(profile.state?.part ? [profile.state.part] : []),
				...profile.interactiveParts,
				...["opaque", "presentation", "focus", "selection", "scroll"].flatMap((
					key,
				) =>
					profile.dom[key].flatMap((target: { part?: string }) =>
						target.part ? [target.part] : []
					)
				),
			];
			for (const part of parts) {
				if (
					profile.interactiveParts.some((selector: string) =>
						part.matches(selector)
					)
				) {
					if (
						part.matches(
							'button, input[type="button"], input[type="submit"], input[type="reset"], input[type="image"]',
						)
					) part.setAttribute("data-host-dom", owner);
					else if (part.getAttribute("data-host-dom") === owner) {
						part.removeAttribute("data-host-dom");
					}
				}
				if (
					repeated || part === root || part.id || part.closest("template,[data-live]") ||
					!declaredParts.some((selector) => part.matches(selector))
				) continue;
				const path: number[] = [];
				for (let node = part; node !== root; node = node.parentElement!) {
					path.unshift([...node.parentElement!.children].indexOf(node));
				}
				const id = `interaction-${name}-part-${path.join("-")}`;
				if (document.getElementById(id)) {
					throw Error(
						`SDK component ${name} generated part ID collides: ${id}`,
					);
				}
				part.id = id;
				part.setAttribute("data-ui-sdk-part-generated", id);
			}
			if (profile.modalPart) {
				const content = [...root.querySelectorAll(profile.modalPart)].find(
					ownPart,
				);
				if (!content) {
					throw Error(`SDK component ${name} needs ${profile.modalPart}`);
				}
				content.setAttribute("data-host-modal", `interaction_${name}`);
			}
			if (repeated) {
				if (root.hasAttribute("form") || spec.config.form !== undefined) {
					throw Error(
						`Repeated ${profile.tag} cannot redirect form ownership via the form attribute`,
					);
				}
				if (repeatedFormControls.includes(spec.control)) requireRowForm(root);
				if (repeatedChoices.includes(spec.control)) {
					requireRowChoice(root, profile.state.event, spec.config.name as string | undefined);
				}
				const previousGenerated = (root.getAttribute("data-ui-sdk-config-generated") ?? "")
					.split(/\s+/)
					.filter(Boolean);
				const previousSet = new Set(previousGenerated);
				const effective = { ...(profile.defaults ?? {}), ...(spec.config ?? {}) };
				for (const key of previousGenerated) {
					if (!Object.hasOwn(effective, key)) root.removeAttribute(key);
				}
				const generatedKeys: string[] = [];
				for (const [key, value] of Object.entries(effective)) {
					if (root.hasAttribute(key) && !previousSet.has(key)) continue;
					generatedKeys.push(key);
					if (profile.static[key]?.type === "boolean") {
						if (value) {
							if (root.getAttribute(key) !== "") root.setAttribute(key, "");
						} else if (key === "disabled" || key === "required") {
							root.removeAttribute(key);
						} else if (root.getAttribute(key) !== "false") {
							root.setAttribute(key, "false");
						}
					} else if (root.getAttribute(key) !== String(value)) {
						root.setAttribute(key, String(value));
					}
				}
				const marker = generatedKeys.sort().join(" ");
				if (marker) {
					if (root.getAttribute("data-ui-sdk-config-generated") !== marker) {
						root.setAttribute("data-ui-sdk-config-generated", marker);
					}
				} else {
					root.removeAttribute("data-ui-sdk-config-generated");
				}
			}
			if (!headless.has(spec.screen)) markStyleRoot(root);
		} else if (calendar) {
			const root = one(spec.element, "ui-calendar");
			if (
				root.childNodes.length && root.textContent?.trim() ||
				root.children.length
			) throw Error(`SDK component ${name} needs an empty calendar root`);
			const allowed = new Set([
				"id",
				"class",
				"aria-label",
				"aria-labelledby",
				"aria-describedby",
				"data-ui-sdk-style",
				"data-ui-sdk-style-generated",
			]);
			for (const attribute of root.attributes) {
				if (!allowed.has(attribute.name)) {
					throw Error(
						`SDK component ${name} calendar configuration belongs in its declaration: ${attribute.name}`,
					);
				}
			}
			if (!headless.has(spec.screen)) markStyleRoot(root);
		} else if (token) {
			const editor = one(spec.element, "ui-token-input");
			if (!headless.has(spec.screen)) markStyleRoot(editor);
			const menu = one(spec.mentions.element, "ui-trigger-menu");
			if (!editor.querySelector("ui-token-input-editor")) {
				throw Error(`SDK component ${name} needs ui-token-input-editor`);
			}
			if (!editor.contains(menu)) {
				throw Error(`SDK component ${name} must own its mention menu`);
			}
			const template = editor.querySelector(":scope > template");
			if (!template) {
				throw Error(`SDK component ${name} needs a token template`);
			}
			validateSlot(template);
			lists = [menu.querySelector(
				"ui-trigger-menu-content ui-trigger-menu-list [data-live]",
			)];
		} else for (
			const combo of repeatedCombobox
				? findRepeatedRoots(section, name, spec.repeated!, "ui-combobox")
				: [one(spec.element!, "ui-combobox")]
		) {
			if (repeatedCombobox) {
				if (allScreenElements(combo).some((part) => part.hasAttribute("id"))) {
					throw Error("Repeated ui-combobox cannot declare static id attributes");
				}
				if (combo.hasAttribute("form")) {
					throw Error("Repeated ui-combobox cannot redirect form ownership via the form attribute");
				}
				if (!combo.getAttribute("name") || !combo.hasAttribute("data-value")) {
					throw Error(`SDK component ${name} needs name and data-value on its repeated ui-combobox`);
				}
				// The terminal leaves a value it cannot bind unset, and an untouched submit would store that.
				if (!WHOLE_PLACEHOLDER.test(combo.getAttribute("data-value")!)) {
					throw Error(`SDK component ${name} data-value must be one row placeholder`);
				}
				const labels = combo.getAttribute("data-value-label");
				if (labels !== null && !WHOLE_PLACEHOLDER.test(labels)) {
					throw Error(`SDK component ${name} data-value-label must be one row placeholder`);
				}
				for (const attribute of ["value", "default-value"]) {
					if (combo.hasAttribute(attribute)) throw Error(`SDK component ${name} ${attribute} belongs to its row binding`);
				}
				requireRowForm(combo);
				combo.setAttribute("filter", String(spec.options.filter));
			}
			if (spec.dialog) {
				const dialog = one(spec.dialog.element, "ui-dialog");
				if (!headless.has(spec.screen)) markStyleRoot(dialog);
				if (
					!dialog.contains(combo) ||
					!dialog.querySelector("ui-dialog-content")?.contains(combo)
				) {
					throw Error(
						`SDK component ${name} must be inside its declared dialog content`,
					);
				}
				dialog.querySelector("ui-dialog-content")!.setAttribute(
					"data-host-modal",
					`interaction_${name}`,
				);
				for (
					const selector of [
						"ui-dialog-trigger button",
						"ui-dialog-backdrop",
						"ui-dialog-title",
						"ui-dialog-close button",
					]
				) {
					if (!dialog.querySelector(selector)) {
						throw Error(`SDK component ${name} needs ${selector}`);
					}
				}
				for (
					const button of dialog.querySelectorAll(
						"ui-dialog-trigger button, ui-dialog-close button",
					)
				) {
					button.setAttribute("data-host-dom", `interaction_${name}`);
				}
			} else if (!headless.has(spec.screen)) {
				markStyleRoot(combo);
			}
			for (
				const selector of [
					"ui-combobox-label",
					"ui-combobox-input input",
					"ui-combobox-content",
					"ui-combobox-empty",
				]
			) {
				if (!combo.querySelector(selector)) {
					throw Error(`SDK component ${name} needs ${selector}`);
				}
			}
			for (
				const button of combo.querySelectorAll(
					"ui-combobox-trigger button, ui-combobox-clear button, ui-combobox-chip-remove button",
				)
			) {
				button.setAttribute("data-host-dom", `interaction_${name}`);
			}
			const hasMultiple = combo.hasAttribute("multiple") && combo.getAttribute("multiple") !== "false";
			if (!spec.multiple && hasMultiple) {
				throw Error(`SDK component ${name} requires single selection`);
			}
			if (spec.multiple && !hasMultiple) {
				throw Error(`SDK component ${name} requires the multiple attribute on ui-combobox`);
			}
			const queryFilter = Boolean(combobox && !repeatedCombobox && spec.options.where && /\{query\}/.test(spec.options.where));
			lists.push(queryFilter
				? combo.querySelector("ui-combobox-content ui-combobox-list")
				: combo.querySelector("ui-combobox-content ui-combobox-list[data-live]"));
		}

		const popupOverrides = [
			"container",
			"presentation",
			"inline",
			"modal",
			"persistent-elements",
			"initial-focus",
			"final-focus",
		];
		for (
			const part of section.querySelectorAll(
				"ui-dialog, ui-dialog-content, ui-combobox-content, ui-trigger-menu-content",
			)
		) {
			// A repeated control's attributes are its own profile's, defaults written here included.
			if (part.hasAttribute("data-sdk-repeated")) continue;
			for (const attribute of popupOverrides) {
				if (part.hasAttribute(attribute)) {
					throw Error(
						`SDK component ${name} does not support popup override ${attribute}`,
					);
				}
			}
		}

		const hasQueryPlaceholder = Boolean(combobox && !repeatedCombobox && spec.options.where && /\{query\}/.test(spec.options.where));
		const effectiveFilter = combobox
			? (spec.options.filter !== undefined ? spec.options.filter : (spec.query ? false : "contains"))
			: undefined;
		const clientFiltered = combobox && !spec.query && effectiveFilter !== false;
		const comboboxLimit = combobox ? (spec.options.limit ?? (repeatedCombobox ? undefined : 40)) : undefined;
		const comboboxOverflow = combobox
			? (spec.options.overflow ?? (clientFiltered ? "error" : "truncate"))
			: "error";
		const comboboxOrder = combobox ? (spec.options.order ?? "id.asc") : "id.asc";
		const comboboxLabelField = combobox ? (spec.options.labelField ?? "label") : "label";

		if (!calendar && !control) for (const list of lists) {
			const isLocalOptions = input!.durability === "tab" || input!.durability === "device";
			const validateWhere = (clause: string, allowQuery: boolean) => {
				if (/(?:^|&)(?:limit|offset|order)=/.test(clause)) {
					throw Error(`SDK component ${name} where clause cannot specify limit, offset, or order`);
				}
				const sample = repeatedCombobox
					? clause.replaceAll(/\{[a-z_][a-z0-9_]*\}/g, "1")
					: allowQuery ? clause.replaceAll("{query}", "sample") : clause;
				if (PLACEHOLDER.test(sample)) {
					throw Error(`SDK component ${name} where clause cannot contain placeholders: ${clause}`);
				}
				if (isLocalOptions) {
					if (parseFilterSpec(sample) === null) {
						throw Error(`SDK component ${name} where clause is invalid: ${clause}`);
					}
				} else {
					const parts = sample.split("&");
					if (
						!parts.length ||
						parts.some((part) => !/^[a-z_][a-z0-9_.]*=(?:not\.)?[a-z]+(?:\([^)]*\))?\./i.test(part))
					) {
						throw Error(`SDK component ${name} where clause is invalid: ${clause}`);
					}
				}
			};
			if (hasQueryPlaceholder && !(spec.kind === "sdk-combobox" && spec.query)) {
				throw Error(`SDK component ${name} where clause with {query} requires a query row binding`);
			}
			if (query?.where) {
				validateWhere(query.where, spec.kind === "sdk-combobox" && Boolean(spec.query));
			}
			if (spec.kind === "sdk-combobox" && spec.options.emptyWhere) {
				if (!hasQueryPlaceholder) {
					throw Error(`SDK component ${name} emptyWhere requires {query} in where`);
				}
				validateWhere(spec.options.emptyWhere, false);
			}
			if (hasQueryPlaceholder) {
				if (!list || list.hasAttribute("data-live")) {
					throw Error(`SDK component ${name} query-filtered list cannot carry data-live`);
				}
				if (list.children.length > 0 || list.textContent?.trim()) {
					throw Error(`SDK component ${name} query-filtered list must be empty`);
				}
			} else {
				if (!list || list.getAttribute("data-live") !== input!.table) {
					throw Error(
						`SDK component ${name} needs an IVM list of ${input!.table}`,
					);
				}
				const limit = combobox ? comboboxLimit : query!.limit;
				const filterParts = [
					...(query?.where ? [query.where] : []),
					...(limit !== undefined ? [`limit=${limit}`] : []),
				];
				const filter = filterParts.join("&");
				const previousFilter = list.getAttribute("data-token-editor-filter");
				if (filter) {
					if (
						list.hasAttribute("data-filter") &&
						list.getAttribute("data-filter") !== filter &&
						list.getAttribute("data-filter") !== previousFilter
					) {
						throw Error(
							`SDK component ${name} list must match the declared limit and id.asc order`,
						);
					}
					list.setAttribute("data-filter", filter);
					list.setAttribute("data-token-editor-filter", filter);
				} else if (previousFilter !== null) {
					if (list.getAttribute("data-filter") === previousFilter) {
						list.removeAttribute("data-filter");
					}
					list.removeAttribute("data-token-editor-filter");
				} else if (list.hasAttribute("data-filter")) {
					throw Error(
						`SDK component ${name} list must match the declared filter and limit`,
					);
				}
				const effectiveOrder = combobox ? comboboxOrder : "id.asc";
				const previousOrder = list.getAttribute("data-token-editor-order");
				if (effectiveOrder) {
					if (
						list.hasAttribute("data-order") &&
						list.getAttribute("data-order") !== effectiveOrder &&
						list.getAttribute("data-order") !== previousOrder
					) {
						throw Error(
							`SDK component ${name} list must match the declared ${effectiveOrder} order`,
						);
					}
					list.setAttribute("data-order", effectiveOrder);
					list.setAttribute("data-token-editor-order", effectiveOrder);
				} else if (previousOrder !== null) {
					if (list.getAttribute("data-order") === previousOrder) {
						list.removeAttribute("data-order");
					}
					list.removeAttribute("data-token-editor-order");
				} else if (list.hasAttribute("data-order")) {
					throw Error(
						`SDK component ${name} list has an undeclared data-order`,
					);
				}
			}
		}
		const bridgeId = `interaction-${name}-commit`,
			queryBridgeId = `interaction-${name}-query`,
			errorId = `interaction-${name}-error`;
		for (
			const owned of section.querySelectorAll(
				`[data-token-editor-generated="${name}"]`,
			)
		) owned.remove();
		if (
			document.getElementById(bridgeId) ||
			(combobox && spec.query && document.getElementById(queryBridgeId)) ||
			document.getElementById(errorId)
		) {
			throw Error(
				`SDK component ${name} generated IDs collide with authored markup`,
			);
		}
		const compensable = combobox && !repeatedCombobox && (
			["live", "offline"].includes(output!.durability) ||
			Boolean(queryEntity && ["live", "offline"].includes(queryEntity.durability))
		);
		if (!readOnly && !stateless) {
			appendCommitBridge(
				section,
				name,
				spec.state!,
				spec.output!,
				"data-token-editor-generated",
				combobox ? { query: spec.query, compensable } : {},
			);
		}
		if (!stateless) {
			if (readOnly) appendAdmission(section, name, spec.output!, "data-token-editor-generated");
			const error = document.createElement("p");
			error.id = errorId;
			error.setAttribute("data-token-editor-generated", name);
			error.setAttribute("role", "alert");
			error.hidden = true;
			section.append(error);
		}
		prepareHostDomOwnership(section, { [name]: spec });

		await Deno.writeTextFile(file, document.toString());
		const binding = stateless ? undefined : {
			table: output!.table,
			key: spec.output!.id,
			field: spec.output!.field,
			...(combobox && output!.durability !== "tab" ? { durability: output!.durability } : {}),
		};
		const contract = control
			? {
				version: 1,
				kind: spec.kind,
				name,
				...(spec.repeated !== undefined
					? { repeated: spec.repeated }
					: { element: spec.element, binding, targets: spec.targets, commands: spec.commands }),
				control: spec.control,
				...(local ? { local: true } : {}),
				config: spec.config,
			}
			: repeatedCombobox
			? { version: 1, kind: spec.kind, name, repeated: spec.repeated }
			: calendar
			? {
				version: 1,
				kind: spec.kind,
				name,
				element: spec.element,
				binding,
				calendar: {
					...spec.calendar,
					...(spec.calendar.unavailable === undefined ? {} : {
						unavailable: { callback: "unavailable", inputs: [] },
					}),
				},
			}
			: token
			? {
				version: 1,
				kind: spec.kind,
				name,
				editor: { element: spec.element, binding },
				mentions: {
					element: spec.mentions.element,
					char: spec.mentions.char,
					type: spec.mentions.type,
					limit: spec.mentions.limit,
					...(spec.mentions.where ? { filter: spec.mentions.where } : {}),
					table: input!.table,
				},
			}
			: {
				version: 1,
				kind: spec.kind,
				name,
				element: spec.element,
				binding,
				...(compensable ? { state: { table: spec.state!.table, key: spec.state!.id } } : {}),
				...(spec.multiple ? { multiple: true } : {}),
				...(spec.maxSelected !== undefined ? { maxSelected: spec.maxSelected } : {}),
				...(spec.query ? {
					query: {
						table: spec.query.table,
						key: spec.query.id,
						field: spec.query.field,
						durability: queryEntity!.durability,
					},
				} : {}),
				options: {
					table: input!.table,
					durability: input!.durability,
					...(comboboxLabelField !== "label" ? { labelField: comboboxLabelField } : {}),
					...(comboboxLimit !== undefined ? { limit: comboboxLimit } : {}),
					...(comboboxOrder ? { order: comboboxOrder } : {}),
					...(query!.where ? { filter: query!.where } : {}),
					...(spec.options.emptyWhere ? { emptyFilter: spec.options.emptyWhere } : {}),
					...(hasQueryPlaceholder ? { queryFilter: true } : {}),
					...(comboboxOverflow !== "error" ? { overflow: comboboxOverflow } : {}),
					...(typeof effectiveFilter === "string" ? { filterMode: effectiveFilter } : {}),
				},
				...(spec.dialog ? { dialog: spec.dialog } : {}),
			};

		const factory = profile?.controllerFactory;
		const entryExport = factory || (profile?.notifications ? "mountNotifications" : "");

		await Deno.writeTextFile(
			join(appDir, `shell/hatches/interaction_${name}.js`),
			`// generated by pronto — do not edit\n${
				control ? `import ${entryExport ? `{${entryExport}} from ` : ""}'./${assets.controls[spec.control].entry}';\n` : ""
			}import {mountPackage} from './${
				control ? "ui-sdk-control-runtime.js" : "ui-sdk-runtime.js"
			}';\nexport const callbacks=${
				JSON.stringify(callbacks)
			};\nexport default (screen,environment)=>mountPackage(screen,${factory ? `{...environment,${factory}}` : "environment"},${
				JSON.stringify(contract)
			}${profile?.notifications ? ",mountNotifications" : ""});\n`,
		);
		if (sourceApp !== appDir) continue;
		const irPath = join(appDir, "ir.html"),
			ir = await Deno.readTextFile(irPath),
			hatch = `interaction_${name}`;
		if (!ir.includes(`id="${hatch}"`)) {
			if (!ir.includes("</body>")) {
				throw Error("SDK component generation needs the normal ir.html body");
			}
			await Deno.writeTextFile(
				irPath,
				ir.replace(
					"</body>",
					`<section id="${hatch}" data-kind="hatch"><h2>Packaged SDK interaction</h2><p>Trusted SDK browser interaction with declared row bindings and DOM ownership. Generation owns this adapter.</p></section></body>`,
				),
			);
		}
	}
	for (
		const screen of new Set(
			Object.values(declarations).map((value) =>
				(value as SDKComponent).screen
			),
		)
	) {
		const document = parseHTML(
			await Deno.readTextFile(
				join(appDir, "shell/screens", `${screen}.html`),
			),
		).document;
		const section = document.querySelector(
			`section.screen[data-screen="${screen}"]`,
		);
		prepareHostDomOwnership(
			section,
			Object.fromEntries(
				Object.entries(declarations).filter(([, value]) =>
					(value as SDKComponent).screen === screen
				),
			),
		);
		for (const value of Object.values(declarations)) {
			const spec = value as SDKComponent;
			if (spec.screen !== screen || spec.kind !== "sdk-control" || spec.repeated !== undefined) continue;
			const root = section!.querySelector(`[id="${spec.element}"]`)!;
			const targets = resolveControlTargets(
				section,
				root,
				controlProfile(spec.control),
				spec.targets,
			);
			for (const target of Object.values(targets)) {
				if (insideHostDom(target)) {
					throw Error(
						`SDK component ${spec.name} target is inside opaque ownership`,
					);
				}
			}
		}
	}
}
