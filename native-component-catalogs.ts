import { join } from "node:path";
import { createHash } from "node:crypto";
import { parseHTML } from "npm:linkedom@0.18.4";
import { terminalPath } from "./derive.ts";
import { pathToFileURL } from "node:url";
import { requireRowChoice, requireRowForm } from "./sdk-markup-coverage.ts";

const file = "program_native_components.cue";
const header = "// Generated from library-native screen markup by Pronto.\n";
const discoveryTag = "pronto_catalog_discovery";
const catalogHeader = header + "@if(!" + discoveryTag + ")\n";
type Owner = {
	screen: string;
	element?: string;
	repeated?: string;
	control?: string;
	targets?: Record<string, string>;
	commands?: Record<string, { source?: string; target: string }>;
	dialog?: {element: string};
	mentions?: {element: string};
	triggers?: string[];
};
type Profile = {
	tag: string;
	entry: string;
	state: { event: string; part?: string } | null;
	embeddedPart?: string;
	rowOnly?: boolean;
	targets?: Record<string, unknown>;
};

export function bareSDKImports(source: string) {
	const entries: string[] = [];
	const statement =
		/\s*import\s*(['"])(@ui-sdk\/web\/[a-z-]+)\1[ \t]*(?:;|\r?\n|$)/y;
	let end = 0;
	const trimmed = source.trim();
	while (end < trimmed.length) {
		const match = statement.exec(trimmed);
		if (!match) return [];
		entries.push(match[2]);
		end = statement.lastIndex;
	}
	return entries;
}

export async function authoredCueFiles(app: string) {
	const files: string[] = [];
	let generated = false;
	for await (const entry of Deno.readDir(app)) {
		if (entry.name === file) generated = true;
		else if (
			entry.isFile && /^[^._].*\.cue$/.test(entry.name) &&
			!entry.name.endsWith("_test.cue")
		) files.push(entry.name);
	}
	if (!generated) return { files: ["."], generated };
	const source = await Deno.readTextFile(join(app, file));
	if (!source.startsWith(header)) {
		throw Error(file + " is authored by the app");
	}
	// A catalog from an older release has no exclusion tag until the next write.
	if (!source.startsWith(catalogHeader)) return { files: files.sort(), generated };
	return { files: ["."], generated, tag: discoveryTag };
}

// Each stamped row needs a distinct disclosure. Native details keeps its
// transient open state local, without giving a template a shared machine ID.
function projectDisclosure(root: Element, styled = true) {
	const [trigger, panel] = root.children;
	const button = trigger?.firstElementChild;
	const plain = (node: Element, allowed: string[]) => [...node.attributes].every(a => allowed.includes(a.name));
	const parts = (node: Element, count: number) => node.children.length === count &&
		[...node.childNodes].every(n => n.nodeType === 1 || (n.nodeType === 3 && !n.textContent?.trim()));
	if (!parts(root, 2) || !plain(root, ["class"]) || trigger.localName !== "ui-collapsible-trigger" ||
		!parts(trigger, 1) || !plain(trigger, []) || !button?.matches('button[type="button"],button:not([type])') ||
		!plain(button, ["class", "type", "data-text", "aria-label"]) ||
		panel.localName !== "ui-collapsible-panel" || !plain(panel, [])) {
		throw Error("Repeated ui-collapsible needs a plain trigger button and panel without shared state");
	}
	const details = root.ownerDocument.createElement("details");
	const summary = root.ownerDocument.createElement("summary");
	if (root.hasAttribute("class")) details.className = root.className;
	if (styled && !root.closest("[data-ui-sdk-style]")) details.setAttribute("data-ui-sdk-style", "");
	for (const attr of button.attributes) if (attr.name !== "type") summary.setAttribute(attr.name, attr.value);
	summary.setAttribute("data-slot", "collapsible-trigger");
	summary.append(...button.childNodes);
	details.append(summary, ...panel.childNodes);
	root.replaceWith(details);
}

// A repeated form owns submission without a screen-wide button controller.
export function projectRowControls(section: Element, styled = true) {
	let changed = false;
	for (const template of section.querySelectorAll("template[data-item]")) {
		for (const root of template.querySelectorAll("ui-collapsible")) {
			projectDisclosure(root, styled);
			changed = true;
		}
		for (const root of template.querySelectorAll("ui-button")) {
			const button = root.firstElementChild;
			if (root.attributes.length || !button?.matches('button[type="submit"], button[type="reset"]') ||
				!root.closest("form[data-action]") || button.hasAttribute("action") ||
				[...root.childNodes].some(node => node !== button && (node.nodeType !== 3 || node.textContent?.trim())) ||
				(button.hasAttribute("data-slot") && button.getAttribute("data-slot") !== "button")) {
				throw Error("Repeated ui-button needs a plain submit or reset button in a data-action form");
			}
			button.setAttribute("data-slot", "button");
			if (styled && !button.closest("[data-ui-sdk-style]")) button.setAttribute("data-ui-sdk-style", "");
			root.replaceWith(button);
			changed = true;
		}
	}
	return changed;
}

const templateChildren = (node: Element) =>
	node.children.length > 0 ? node.children : (node as HTMLTemplateElement).content?.children ?? [];

function walkSection(root: Element) {
	const entries: {
		element: Element;
		itemTemplate: Element | null;
		anyTemplate: Element | null;
		liveRegion: Element | null;
	}[] = [];
	const seen = new Set<Element>();
	const visit = (
		node: Element,
		itemTemplate: Element | null,
		anyTemplate: Element | null,
		liveRegion: Element | null,
	) => {
		if (seen.has(node)) return;
		seen.add(node);
		entries.push({ element: node, itemTemplate, anyTemplate, liveRegion });
		const nextItem = node.matches("template[data-item]") ? node : itemTemplate;
		const nextAny = node.localName === "template" ? node : anyTemplate;
		const nextLive = node.hasAttribute("data-live") ? node : liveRegion;
		const children = node.localName === "template" ? templateChildren(node) : node.children;
		for (const child of children) {
			visit(child, nextItem, nextAny, nextLive);
		}
	};
	visit(root, null, null, null);
	return entries;
}

// An anonymous control must never satisfy a reference just because it happens
// to receive the next ordinal on this build.
function privateNameCheck(section: Element, name: string, explicit: Record<string, Owner>) {
	const refs = new Set<string>();
	const repeated = new Set<string>();
	for (const { element } of walkSection(section)) {
		for (const attr of ["aria-controls", "aria-labelledby", "aria-describedby", "aria-owns", "aria-activedescendant", "commandfor", "popovertarget", "for", "form", "list"]) {
			for (const id of element.getAttribute(attr)?.split(/\s+/) ?? []) refs.add(id);
		}
		const href = element.getAttribute("href");
		if (href?.startsWith("#")) refs.add(href.slice(1));
	}
	for (const spec of Object.values(explicit)) {
		if (spec.screen !== name) continue;
		if (spec.repeated) repeated.add(spec.repeated);
		for (const id of [spec.element, spec.dialog?.element, spec.mentions?.element, ...spec.triggers ?? [], ...Object.values(spec.targets ?? {})]) {
			if (id) refs.add(id);
		}
		for (const { source, target } of Object.values(spec.commands ?? {})) {
			if (source) refs.add(source);
			refs.add(target);
		}
	}
	return (id: string, row = false) => {
		if ((row ? repeated : refs).has(id)) {
			throw Error(name + ": expected one authored element with " + (row ? "data-sdk-repeated=" : "id=") + id);
		}
		return id;
	};
}

export async function linkNativeComponents(
	app: string,
	basecoat: string[],
	vercel: string[],
	explicit: Record<string, Owner>,
	vercelHeadless: readonly string[] = [],
) {
	const screens = new Set([...basecoat, ...vercel]);
	const generated: Record<string, object> = {};
	const profiles: Record<string, Profile> = vercel.length
		? (await import(
			pathToFileURL(
				await terminalPath("components/ui-sdk/src/control-profiles.js", app),
			).href
		)).controlProfiles
		: {};
	const { localControls, repeatedChoices, repeatedControls, repeatedFormControls } = vercel.length
		? await import(
			pathToFileURL(
				await terminalPath("components/ui-sdk/src/native-controls.js", app),
			).href
		)
		: { localControls: [], repeatedChoices: [], repeatedControls: [], repeatedFormControls: [] };
	const basecoatCatalog = basecoat.length
		? (await import(
			pathToFileURL(await terminalPath("components/basecoat/catalog.js", app))
				.href
		))
		: undefined;
	for (const name of [...screens].sort()) {
		const path = join(app, "shell/screens", name + ".html");
		const original = await Deno.readTextFile(path);
		const document = parseHTML(original).document;
		const section = document.querySelector(
			'section.screen[data-screen="' + name + '"]',
		);
		if (!section) {
			throw Error("Native component catalog needs its screen section: " + name);
		}
		const privateName = privateNameCheck(section, name, explicit);
		for (const invoker of section.querySelectorAll('[command="--notify"]')) {
			const target = document.getElementById(invoker.getAttribute("commandfor") ?? "");
			const recognized = target && (
				(basecoat.includes(name) && target.matches(basecoatCatalog.selectors.toast)) ||
				(vercel.includes(name) && target.matches("ui-toast-region,ui-overlay-host"))
			);
			if (!invoker.matches("button") || !recognized || target.closest("section.screen") !== section) {
				throw Error("A --notify button needs commandfor naming a notification region on its catalog screen");
			}
		}
		const controls: { selector: string; control: string; kind: string }[] = [];
		if (basecoat.includes(name)) {
			if (section.querySelector(".toast")) throw Error("Basecoat toast content is created by its notification queue");
			if (section.querySelectorAll(".sidebar").length > 1) throw Error("Basecoat sidebar requires one mobile focus owner per screen");
			for (const canvas of section.querySelectorAll("canvas[data-chart-data],canvas[data-chart-series]")) {
				if (!canvas.parentElement?.classList.contains("chart") || !canvas.hasAttribute("data-chart-data")) {
					throw Error("Basecoat chart renderer needs a .chart container around its canvas and data-chart-data");
				}
			}
			for (
				const [control, selector] of Object.entries(
					basecoatCatalog.selectors as Record<string, string>,
				)
			) {
				controls.push({ control, selector, kind: "basecoat-control" });
			}
		}
		if (vercel.includes(name)) {
			for (const [control, profile] of Object.entries(profiles)) {
				if (
					!profile.rowOnly &&
					(profile.state === null || localControls.includes(control)) &&
					!Object.keys(profile.targets ?? {}).length
				) {
					controls.push({
						selector: profile.tag,
						control,
						kind: "sdk-control",
					});
				}
			}
		}
		const embedded = new Set();
		for (const owner of Object.values(explicit)) {
			if (owner.screen !== name || !owner.element || !owner.control) continue;
			const profile = profiles[owner.control];
			const root = document.getElementById(owner.element);
			if (!root) continue;
			if (profile?.state?.part) {
				for (const child of root.querySelectorAll(profile.state.part)) embedded.add(child);
			}
			if (profile?.embeddedPart) {
				for (const child of root.querySelectorAll(profile.embeddedPart)) {
					if (child.closest(profile.tag) === root) embedded.add(child);
				}
			}
		}
		let changed = vercel.includes(name) && projectRowControls(section, !vercelHeadless.includes(name));
		for (const { kind, control, selector } of controls) {
			if (kind !== "sdk-control") continue;
			const part = profiles[control]?.state?.part;
			const embeddedPart = profiles[control]?.embeddedPart;
			if (!part && !embeddedPart) continue;
			for (const root of section.querySelectorAll(selector)) {
				if (part) {
					for (const child of root.querySelectorAll(part)) {
						if (child.closest(selector) === root) embedded.add(child);
					}
				}
				if (embeddedPart) {
					for (const child of root.querySelectorAll(embeddedPart)) {
						if (child.closest(selector) === root) embedded.add(child);
					}
				}
			}
		}
		if (vercel.includes(name)) {
			const entries = walkSection(section);
			// Pin the vendor-created wrapper before ownership and focus targets are resolved.
			for (const { element: root, itemTemplate, liveRegion } of entries) {
				if (root.localName !== "ui-drawer" && root.localName !== "ui-otp-input") continue;
				const dynamic = Boolean(itemTemplate || liveRegion);
				if (
					!dynamic &&
					root.localName === "ui-drawer" &&
					!root.querySelector("ui-drawer-viewport")
				) {
					const content = root.querySelectorAll(":scope > ui-drawer-content");
					if (content.length !== 1) continue;
					const viewport = document.createElement("ui-drawer-viewport");
					content[0].before(viewport);
					viewport.append(content[0]);
					changed = true;
				}
				if (
					root.localName === "ui-otp-input" &&
					!root.querySelector("ui-otp-input-control,input") &&
					root.querySelector("ui-otp-input-slot") &&
					(!dynamic || root.closest("form[data-action]"))
				) {
					const wrapper = document.createElement("ui-otp-input-control");
					wrapper.append(document.createElement("input"));
					root.append(wrapper);
					changed = true;
				}
			}

			for (const script of section.querySelectorAll("script[type=module]")) {
				const source = script.textContent ?? "";
				if (!source.includes("@ui-sdk/web/")) continue;
				const entries = bareSDKImports(source);
				if (
					script.attributes.length !== 1 || !entries.length ||
					entries.some((entry) =>
						!(["calendar", "combobox", "trigger-menu", "token-input"].some(
							(family) =>
								entry === "@ui-sdk/web/" + family &&
								section.querySelector("ui-" + family),
						)) &&
						!Object.values(profiles).some((profile) =>
							profile.entry === entry && section.querySelector(profile.tag)
						)
					)
				) {
					throw Error(
						"SDK screen imports must be a standalone import of a packaged control present on the screen",
					);
				}
				script.remove();
				changed = true;
			}
		}
		for (const { selector, control, kind } of controls) {
			let ordinal = 0;
			const embeddedPart = kind === "sdk-control"
				? profiles[control].state?.part
				: undefined;
			for (const element of section.querySelectorAll(selector)) {
				if (
					embedded.has(element) || element.closest("template,[data-live]") ||
					(embeddedPart && !element.querySelector(embeddedPart))
				) {
					continue;
				}
				if (
					kind === "basecoat-control" &&
					!basecoatCatalog.needsController(control, element)
				) continue;
				if (!element.id) {
					let id: string;
					do {
						id = "pronto-" + control + "-" + ++ordinal;
					} while (document.getElementById(id));
					element.id = privateName(id);
					changed = true;
				}
				if (
					Object.values(explicit).some((owner) =>
						owner.screen === name && owner.element === element.id
					)
				) continue;
				const key = "native_" +
					createHash("sha256").update(JSON.stringify([name, element.id, kind]))
						.digest("hex").slice(0, 24);
				if (Object.hasOwn(explicit, key) || Object.hasOwn(generated, key)) {
					throw Error(
						"Ambiguous native component on " + name + ": " + element.id,
					);
				}
				const triggers = [];
				if (kind === "basecoat-control" && control === "sidebar") {
					for (const button of section.querySelectorAll("button[aria-controls]")) {
						if (button.getAttribute("aria-controls") !== element.id) continue;
						if (!button.id) {
							let n = triggers.length + 1;
							while (document.getElementById(element.id + "-trigger-" + n)) n++;
							button.id = privateName(element.id + "-trigger-" + n);
							changed = true;
						}
						triggers.push(button.id);
					}
					if (!triggers.length) throw Error("Basecoat sidebar requires a local button with aria-controls naming the sidebar");
				}
				generated[key] = {
					...(triggers.length ? {triggers} : {}),
					kind,
					control,
					screen: name,
					element: element.id,
					...(kind === "sdk-control" && localControls.includes(control)
						? { local: true }
						: {}),
				};
			}
		}
		if (vercel.includes(name)) {
			const entries = walkSection(section);
			const usedMarkers = new Set(
				entries
					.map(({ element }) => element.getAttribute("data-sdk-repeated"))
					.filter((marker): marker is string => Boolean(marker)),
			);
			for (const control of repeatedControls) {
				const profile = profiles[control];
				if (!profile) continue;
				let ordinal = 0;
				const requiresForm = repeatedFormControls.includes(control);
				for (const { element, itemTemplate, anyTemplate, liveRegion } of entries) {
					if (element.localName !== profile.tag || embedded.has(element)) continue;
					if (!itemTemplate && !liveRegion) continue;
					if (anyTemplate && anyTemplate !== itemTemplate) continue;
					if (element.hasAttribute("id") || element.querySelector("[id]")) {
						throw Error(
							`Repeated ${profile.tag} cannot declare static id attributes`,
						);
					}
					if (requiresForm) {
						if (element.hasAttribute("form")) {
							throw Error(
								`Repeated ${profile.tag} cannot redirect form ownership via the form attribute`,
							);
						}
						requireRowForm(element);
					}
					let marker = element.getAttribute("data-sdk-repeated");
					if (!marker) {
						do {
							marker = `pronto-${control}-row-${++ordinal}`;
						} while (usedMarkers.has(marker));
						usedMarkers.add(marker);
						element.setAttribute("data-sdk-repeated", privateName(marker, true));
						changed = true;
					}
					if (
						Object.values(explicit).some((owner) =>
							owner.screen === name && owner.repeated === marker
						)
					) continue;
					if (repeatedChoices.includes(control)) requireRowChoice(element, profile.state!.event);
					const key = "native_" +
						createHash("sha256")
							.update(JSON.stringify([name, marker, "sdk-control", "repeated"]))
							.digest("hex").slice(0, 24);
					if (Object.hasOwn(explicit, key) || Object.hasOwn(generated, key)) {
						throw Error(
							"Ambiguous repeated native component on " + name + ": " + marker,
						);
					}
					generated[key] = {
						kind: "sdk-control",
						control,
						screen: name,
						repeated: marker,
						...(localControls.includes(control) ? { local: true } : {}),
					};
				}
			}
		}
		if (changed) await Deno.writeTextFile(path, document.toString());
	}
	return generated;
}

// The standalone markup audits exercise CUE packages without a Sayt build.
export async function discoverNativeComponents(
	app: string, basecoat: string[], vercel: string[], explicit: Record<string, Owner>,
	hadGenerated: boolean, vercelHeadless: readonly string[] = [],
) {
	const generated = await linkNativeComponents(app, basecoat, vercel, explicit, vercelHeadless);
	if (!Object.keys(generated).length) {
		if (hadGenerated) await Deno.remove(join(app, file));
		return hadGenerated;
	}
	const source = await Deno.readTextFile(join(app, "program.cue"));
	const pkg = /^package\s+(\w+)/m.exec(source)?.[1];
	if (!pkg) throw Error("Expected CUE package in program.cue");
	const text = catalogHeader + "package " + pkg + "\ncode: surface: interactions: " +
		JSON.stringify(generated, null, 2) + "\n";
	if (!hadGenerated || text !== await Deno.readTextFile(join(app, file))) {
		await Deno.writeTextFile(join(app, file), text);
	}
	return true;
}
