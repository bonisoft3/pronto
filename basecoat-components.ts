import { materializeCatalogStyles } from "./catalog-styles.ts";
import { parseHTML } from "npm:linkedom@0.18.4";
import {
	appendCommitBridge,
	clearCommandOwners,
	type InteractionOutput,
	markCommandOwner,
} from "./interaction-bridge.ts";
import { pathToFileURL } from "node:url";
import { DENIED, jessieFacts } from "./jessie.ts";
import { isAbsolute, join, relative } from "node:path";
import { terminalPath } from "./derive.ts";

export function materializeBasecoat(app: string, screens: string[], readSource?: () => Promise<string>) {
	return materializeCatalogStyles(app, screens, "basecoat", async () => {
		const { compileBasecoatScreens } = await import("./basecoat-styles.ts");
		const source = readSource ? await readSource() :
			await Deno.readTextFile(await terminalPath("components/basecoat/tailwind.css", app));
		return compileBasecoatScreens(app, screens, source);
	});
}

type Declaration = {
	commands?: Record<
		string,
		{
			source: string;
			target: string;
			completion?: { success: string; failure: string };
		}
	>;
	triggers?: string[];
	arrows?: { src: string };
	output?: InteractionOutput;
	state?: { table: string; id: string };
	kind: string;
	screen: string;
	element: string;
	control: string;
};
export async function materializeBasecoatControls(
	app: string,
	declarations: Record<string, Declaration>,
	entities: Record<string, { table: string; seed?: Record<string, unknown>[] }>,
) {
	const entries = Object.entries(declarations).filter(([, spec]) =>
		spec.kind === "basecoat-control"
	);
	const directory = join(app, "shell/screens");
	let files;
	try {
		files = await Array.fromAsync(Deno.readDir(directory));
	} catch (error) {
		if (error instanceof Deno.errors.NotFound && !entries.length) return;
		throw error;
	}
	const documents = new Map<string, ReturnType<typeof parseHTML>["document"]>();
	const dirty = new Set<string>();
	for (const file of files) {
		if (!file.isFile || !file.name.endsWith(".html")) continue;
		const screen = file.name.slice(0, -5);
		const html = await Deno.readTextFile(join(directory, file.name));
		if (
			!html.includes("data-basecoat-generated") &&
			!html.includes("data-basecoat-command-generated") &&
			!entries.some(([, spec]) => spec.screen === screen)
		) continue;
		const document = parseHTML(html).document;
		documents.set(screen, document);
		if (html.includes("data-basecoat-command-generated")) {
			clearCommandOwners(document, "data-basecoat-command-generated");
			dirty.add(screen);
		}
		for (const node of document.querySelectorAll("[data-basecoat-generated]")) {
			node.remove();
			dirty.add(screen);
		}
	}
	if (!entries.length) {
		for (const screen of dirty) {
			await Deno.writeTextFile(
				join(directory, screen + ".html"),
				documents.get(screen)!.toString(),
			);
		}
		return;
	}

	const runtime = await terminalPath("components/basecoat", app);
	const { notificationSources } = await import(pathToFileURL(join(runtime, "../interaction-adapter.js")).href);
	const { prepareHostDomOwnership } = await import(pathToFileURL(join(runtime, "../../interpreter/dom-ownership.js")).href);
	const { selectors, nativeCommandSelectors, validateParts, popupTrigger, bindingWriter } =
		await import(
			pathToFileURL(join(runtime, "catalog.js")).href
		);
	const out = join(app, "shell/hatches");
	const modules = new Set<string>();
	const compiled = new Map<string, string>();
	for (const [name, spec] of entries) {
		const native = Object.hasOwn(nativeCommandSelectors, spec.control);
		if (!native && !Object.hasOwn(selectors, spec.control)) {
			throw Error("Unknown Basecoat control: " + spec.control);
		}
		const document = documents.get(spec.screen);
		if (!document) throw Error("Missing Basecoat screen: " + spec.screen);
		const roots = [...document.querySelectorAll("[id]")].filter((el) =>
			el.id === spec.element
		);
		const root = roots[0];
		const selector =
			(native ? nativeCommandSelectors : selectors)[spec.control];
		if (
			roots.length !== 1 || !root.matches(selector) ||
			root.closest("[data-live], template") ||
			root.closest("section.screen")?.getAttribute("data-screen") !==
				spec.screen
		) {
			throw Error(
				"Basecoat control needs one static " + selector + "#" + spec.element +
					" on " + spec.screen,
			);
		}
		if (
			Object.values(declarations).filter((d) =>
				d.screen === spec.screen && d.element === spec.element
			).length !== 1
		) {
			throw Error("Basecoat control root has multiple owners: " + spec.element);
		}
		validateParts(spec.control, root);
		const trigger = popupTrigger(spec.control, root);
		if (trigger) {
			markCommandOwner(trigger, name, "data-basecoat-command-generated");
			dirty.add(spec.screen);
		}
		if (spec.control === "toast") {
			for (const button of notificationSources(root.closest("section.screen"),root)) {
				markCommandOwner(button,name,"data-basecoat-command-generated");
				dirty.add(spec.screen);
			}
		}
		if (spec.control === "sidebar") {
			const ids = spec.triggers!;
			if (new Set(ids).size !== ids.length) throw Error("Sidebar trigger IDs must be unique");
			for (const id of ids) {
				const matches = [...document.querySelectorAll("[id]")].filter(node => node.id === id);
				const button = matches[0];
				if (matches.length !== 1 || !button.matches('button:not([command],[commandfor],[popovertarget],[form])') ||
					button.closest('form,template,[data-live],.sidebar') || button.closest('section.screen') !== root.closest('section.screen') ||
					button.getAttribute('aria-controls') !== root.id) throw Error("Sidebar trigger must be a static local button controlling " + root.id);
				markCommandOwner(button, name, "data-basecoat-command-generated");
			}
			dirty.add(spec.screen);
		}
		if (spec.control === "code-block" && !root.querySelector(":scope > output")) {
			const status = document.createElement("output");
			status.setAttribute("data-basecoat-generated", name);
			root.append(status);
			dirty.add(spec.screen);
		}
		if (spec.control === "combobox") {
			const label = root.querySelector(':scope > button[aria-haspopup=listbox] > span[data-value=""]');
			if (label) {
				label.removeAttribute("data-value");
				label.setAttribute("data-basecoat-value-label", "");
				dirty.add(spec.screen);
			}
		}
		prepareHostDomOwnership(root.closest("section.screen"), { [name]: spec });
		let source: string;
		let commandImports = "";
		let bind = "";
		if (spec.commands !== undefined) {
			const { resolveCommands } = await import(
				pathToFileURL(join(runtime, "../action-binding.js")).href
			);
			const { commandProfiles } = await import(
				pathToFileURL(join(runtime, "command-profile.js")).href
			);
			for (
				const { source } of resolveCommands(
					root.closest("section.screen"),
					root,
					spec.commands,
					commandProfiles[spec.control],
				)
			) {
				if (source.matches("button")) {
					markCommandOwner(source, name, "data-basecoat-command-generated");
					dirty.add(spec.screen);
				}
			}
			modules.add("command-profile");
			modules.add("selectors");

			commandImports =
				"import {commandBinding} from './basecoat/command-profile.js';\n";
			bind = "commandBinding(screen, " + JSON.stringify(spec.control) + ", " +
				JSON.stringify(spec.commands) + ")";
		}
		if (native) {
			if (!bind) throw Error("Native Basecoat command control needs commands");
			commandImports =
				"import {mountNativeCommand} from './basecoat/command-profile.js';\n";
			const args = [spec.element, spec.control, spec.commands].map((value) =>
				JSON.stringify(value)
			).join(", ");
			source =
				"export default (screen, env) => mountNativeCommand(screen, env, " +
				args + ");\n";
		} else if (spec.output) {
			if (!spec.state) throw Error("Bound Basecoat control needs a state row");
			const { table, id, field } = spec.output;
			const entity = Object.values(entities).find(entity => entity.table === table);
			const initial = entity?.seed?.find(row => row.id === id)?.[field];
			const writer = bindingWriter(spec.control, root, initial);
			const section = root.closest("section.screen")!;
			appendCommitBridge(
				section as unknown as Element,
				name,
				spec.state,
				spec.output,
				"data-basecoat-generated",
			);
			const admission = document.createElement("div");
			admission.hidden = true;
			admission.setAttribute("data-basecoat-generated", name);
			admission.setAttribute("data-live", spec.output.table);
			admission.setAttribute(
				"data-filter",
				"id=eq." + encodeURIComponent(spec.output.id) + "&limit=1",
			);
			section.append(admission);
			dirty.add(spec.screen);
			const args = [name, spec.element, spec.output].map((value) =>
				JSON.stringify(value)
			).join(", ");
			if (writer === "date") {
				modules.add("date-binding");
				source = "import {mountDate} from './basecoat/date-binding.js';\n" +
					"export default (screen, env) => mountDate(screen, env, " + args +
					");\n";
			} else {
				modules.add("value-binding");
				const imports = writer === "vendor"
					? "initialize, restoreValue"
					: "initialize";
				source = "import {mountValue} from './basecoat/value-binding.js';\n" +
					"import {" + imports + "} from './basecoat/" + spec.control +
					".js';\n" +
					"export default (screen, env) => mountValue(screen, env, " + args +
					", " + JSON.stringify(spec.control) + ", " + imports +
					(bind ? (writer === "vendor" ? ", " : ", undefined, ") + bind : "") +
					");\n";
			}
		} else if (spec.control === "menubar") {
			let policy = await Deno.readTextFile(join(runtime, "menubar-arrows.js"));
			if (spec.arrows) {
				const path = await Deno.realPath(join(app, spec.arrows.src));
				const inside = relative(await Deno.realPath(app), path);
				if (
					!/^shell\/callbacks\/[a-z][a-z0-9_-]*\.js$/.test(spec.arrows.src) ||
					inside.startsWith("..") || isAbsolute(inside)
				) throw Error("Menubar callback must stay inside the app");
				policy = await Deno.readTextFile(path);
				const facts = jessieFacts(policy, "callback");
				const denied = DENIED.filter((rule) => rule.exceptRole !== "callback");
				if (
					!["arrow", "name"].includes(facts.completion) ||
					denied.some((rule) => facts.references.includes(rule.name))
				) throw Error("Menubar arrows callback must be a confined function");
			}
			modules.add("menubar-focus");
			source = "import {initialize} from './basecoat/menubar.js';\n" +
				"import {mount} from './basecoat/mount.js';\n" +
				"export const callbacks = {arrows: " + JSON.stringify(policy) + "};\n" +
				"export default (screen, env) => mount(screen, env, " +
				JSON.stringify(spec.element) +
				", 'menubar', root => initialize(root, env.callbacks.arrows)" +
				(bind ? ", " + bind : "") + ");\n";
		} else {
			let initializer = "initialize";
			if (spec.control === "sidebar") {
				commandImports += "import {elementById} from './interaction-adapter.js';\n";
				initializer = "root => initialize(root, " + JSON.stringify(spec.triggers) +
					".map(id => elementById(screen, id)))";
			}
			if (spec.control === "toast") {
				commandImports += "import {bindNotifications} from './interaction-adapter.js';\n";
				bind = "({root, signal}) => bindNotifications(screen, root, signal, root.toast)";
			}
			source = "import {initialize} from './basecoat/" + spec.control + ".js';\n" +
				"import {mount} from './basecoat/mount.js';\n" +
				"export default (screen, env) => mount(screen, env, " +
				[JSON.stringify(spec.element), JSON.stringify(spec.control), initializer, bind].filter(Boolean).join(", ") +
				");\n";
		}
		compiled.set(name, commandImports + source);
		if (!native) {
			modules.add("mount");
			modules.add(spec.control);
		}
		if (spec.control === "date-picker") modules.add("flatpickr");
	}
	for (const screen of dirty) {
		await Deno.writeTextFile(
			join(directory, screen + ".html"),
			documents.get(screen)!.toString(),
		);
	}
	await Deno.mkdir(join(out, "basecoat"), { recursive: true });
	await Deno.copyFile(
		join(runtime, "../interaction-adapter.js"),
		join(out, "interaction-adapter.js"),
	);
	if (modules.has("command-profile")) {
		await Deno.copyFile(
			join(runtime, "../../interpreter/action-binding.js"),
			join(out, "action-binding.js"),
		);
	}
	for (const module of modules) {
		await Deno.copyFile(
			join(runtime, module + ".js"),
			join(out, "basecoat", module + ".js"),
		);
	}
	if (modules.has("date-binding")) {
		const shared = await terminalPath("components/ui-sdk/src", app);
		await Deno.copyFile(
			join(shared, "calendar.js"),
			join(out, "basecoat/calendar-codec.js"),
		);
	}
	for (const [name, source] of compiled) {
		await Deno.writeTextFile(join(out, "interaction_" + name + ".js"), source);
	}
}
