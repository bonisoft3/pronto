import { parseHTML } from "npm:linkedom@0.18.4";
import { appendCommitBridge } from "./interaction-bridge.ts";
import { authoredCueFiles, discoverNativeComponents } from "./native-component-catalogs.ts";
import { materializeCatalogStyles } from "./catalog-styles.ts";
import { materializeBasecoat, materializeBasecoatControls } from "./basecoat-components.ts";
import { copyPageControls, syncSDKStyles, materializeSDKComponents } from "./sdk-components.ts";
import {
	bindGroupTables,
	bindMachineLeaves,
	bindOutputCounters,
	namespaceLeaves,
	namespaceMachine,
	namespaceMarkup,
} from "./interaction-namespace.ts";
import { interactionSchema } from "./interaction-schema.ts";
import { isAbsolute, join, relative } from "node:path";
import { GENERATED_HTML_HEADER, readAppProjection, terminalPath } from "./derive.ts";
import { pathToFileURL } from "node:url";
const escape = (s: string) =>
	s.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
export type InteractionInput = {
	markup: Record<string, { html: string; path: string }>;
	daisyui: string[];
	basecoat: string[];
	vercel: string[];
	vercelAssets?: string[];
	vercelHeadless: string[];
	explicitSdkStyle: string[];
	interactions: Parameters<typeof materializeBasecoatControls>[1];
	entities: Parameters<typeof materializeSDKComponents>[2];
};

export async function readInteractions(appDir: string, files: string[], pkg?: string, tag?: string): Promise<InteractionInput> {
	const expression = "{if code.surface.vercelAssets != _|_ {vercelAssets: code.surface.vercelAssets}, markup: {for name, screen in code.surface.screens if screen.markup != _|_ {(name): {html: screen.markup, path: screen.files.html}}}, daisyui: [for name, screen in code.surface.screens if screen.daisyui != _|_ if screen.daisyui {name}], basecoat: [for name, screen in code.surface.screens if screen.basecoat != _|_ if screen.basecoat {name}], vercel: [for name, screen in code.surface.screens if screen.vercel != _|_ if screen.vercel {name}], vercelHeadless: [for name, screen in code.surface.screens if screen.options != _|_ if screen.options.vercel != _|_ if screen.options.vercel.style != _|_ if !screen.options.vercel.style {name}], explicitSdkStyle: [for _, screen in code.surface.screens if screen.files != _|_ if screen.files.shared != _|_ for f in screen.files.shared if f == \"shell/shared/ui-sdk.css\" {f}], interactions: code.surface.interactions, entities: {for name, e in code.state.entities {(name): {if e.id != _|_ {id: e.id}, table: e.table, durability: e.durability, fields: e.fields, seed: e.seed}}}}";
	// Importing the package avoids evaluating deployment roots during discovery.
	if (pkg && files[0] === ".") {
		return await readAppProjection(appDir, pkg, `let code = app.code\nreading: ${expression}`, tag) as InteractionInput;
	}
	const output = await new Deno.Command("cue", {
		args: [
			"export",
			...files,
			...(tag ? ["-t", tag] : []),
			"-e",
			expression,
			"--out",
			"json",
		],
		cwd: appDir,
		stdout: "piped",
		stderr: "inherit",
	}).output();
	if (!output.success) {
		throw new Error("component declarations failed to export");
	}
	return JSON.parse(new TextDecoder().decode(output.stdout));
}

export async function readAuthoredInteractions(appDir: string, pkg?: string) {
	const { files, tag } = await authoredCueFiles(appDir);
	return await readInteractions(appDir, files, pkg, tag);
}

export function sdkControls(declared: InteractionInput["interactions"]) {
	return Object.fromEntries(Object.entries(declared).filter(([, spec]) =>
		["token-editor", "sdk-combobox", "sdk-calendar", "sdk-control"].includes(spec.kind)
	));
}

export async function materializeInteractions(appDir: string, compiled?: Set<string>, pkg?: string) {
	const { files, generated: hadCatalog, tag } = await authoredCueFiles(appDir);
	if (compiled && hadCatalog) {
		await Deno.remove(join(appDir, "program_native_components.cue"));
	}
	const authored = await readInteractions(appDir, compiled ? ["."] : files, pkg, compiled ? undefined : tag);
	// Standalone markup audits supply assembled files. The writer owns CUE screen emissions.
	if (compiled) for (const name of new Set<string>([...authored.vercel, ...authored.basecoat])) {
		if (!Object.hasOwn(authored.markup, name)) continue;
		if (!/^[a-z][a-z0-9_-]*$/.test(name)) throw Error("Invalid native screen name: " + name);
		const { path, html } = authored.markup[name];
		if (path !== "shell/screens/" + name + ".html") throw Error("Native markup needs shell/screens/" + name + ".html");
		await Deno.mkdir(join(appDir, "shell/screens"), { recursive: true });
		// The markup reader must see the writes of declared machines before identity assignment.
		const bindings = Object.entries(authored.interactions).filter(([, spec]) =>
			spec.screen === name && spec.state && spec.output && !["combobox", "multiselect"].includes(spec.kind)
		);
		let source = html;
		if (bindings.length) {
			const { document } = parseHTML(html);
			const section = document.querySelector("section.screen");
			if (!section) throw Error("Missing screen section in " + path);
			for (const [key, spec] of bindings) {
				const marker = spec.kind === "basecoat-control" ? "data-basecoat-generated" : "data-token-editor-generated";
				appendCommitBridge(section as unknown as Element, key, spec.state!, spec.output!, marker, { query: spec.query });
			}
			source = document.toString();
		}
		await Deno.writeTextFile(join(appDir, path), GENERATED_HTML_HEADER + source);
		compiled.add(path);
	}
	const generated = !compiled && await discoverNativeComponents(appDir, authored.basecoat, authored.vercel, authored.interactions, hadCatalog, authored.vercelHeadless);
	const { basecoat, daisyui, vercel, vercelHeadless, explicitSdkStyle, interactions: declared, entities, vercelAssets } = generated ? await readInteractions(appDir, ["."], pkg) : authored;
	await materializeBasecoat(appDir, basecoat);
	await materializeCatalogStyles(appDir, daisyui, "daisyui");
	await interactionSchema(appDir, declared, entities);
	const sdk = sdkControls(declared);
	if (compiled && (vercel.length || basecoat.length)) {
		const runtime = await terminalPath("components/ui-sdk", appDir);
		if (vercelAssets?.length) await copyPageControls(runtime, appDir, vercelAssets);
		await syncSDKStyles(runtime, appDir, [...vercel, ...Object.values(sdk).map(spec => spec.screen)],
			new Set(vercelHeadless), !!vercelAssets?.length, explicitSdkStyle.length > 0);
	} else {
		await materializeBasecoatControls(appDir, declared, entities);
		await materializeSDKComponents(appDir, sdk, entities, vercel, vercelAssets, vercelHeadless, explicitSdkStyle.length > 0);
	}
	return materializeWidgets(appDir, declared, entities);
}

async function materializeWidgets(appDir: string, declared: InteractionInput["interactions"], entities: InteractionInput["entities"]) {
	const interactions = Object.fromEntries(
		Object.entries(declared).filter(([, spec]: any) =>
			!["basecoat-control", "token-editor", "sdk-combobox", "sdk-calendar", "sdk-control"].includes(spec.kind)
		),
	);
	if (!Object.keys(interactions).length) return;
	const runtime = await terminalPath(".", appDir);
	const component = (file: string) => import(pathToFileURL(join(runtime, "components", file)).href);
	const { applyOptionTemplate, compileOptionTemplate } = await component("option-template.ts");
	const { createMarkup } = await component("combobox/screen.js");
	const { markup } = await component("multiselect/screen.js");
	for (const [name, spec] of Object.entries(interactions) as [string, any][]) {
		const options = Object.values(entities).find((entity: any) =>
			entity.table === spec.options.table
		) as any;
		const bound = Object.values(entities).find((entity: any) =>
			entity.table === spec.output.table
		) as any;
		const value = bound.seed.find((row: any) =>
			row.id === spec.output.id
		)[spec.output.field];
		const program: any = {
			label: spec.label,
			options: options.seed.filter((row: any) =>
				row.owner === spec.state.id
			),
			output: {
				entity: spec.output.table,
				id: spec.output.id,
				field: spec.output.field,
			},
		};
		if (spec.kind === "combobox") {
			program.value = value;
		} else {Object.assign(program, {
				selected: value,
				selectionMode: "multiple",
				selectionBehavior: "toggle",
			});}
		const temp = await Deno.makeTempDir({
			dir: join(appDir, ".pronto"),
			prefix: "components-",
		});
		let built: any;
		try {
			await Deno.copyFile(
				join(runtime, "machine.cue"),
				join(temp, "machine.cue"),
			);
			await Deno.copyFile(
				join(runtime, "components", spec.kind, "widget.cue"),
				join(temp, "widget.cue"),
			);
			await Deno.writeTextFile(
				join(temp, "component.cue"),
				`package terminal\nprogram: #${
					spec.kind === "combobox" ? "Combobox" : "MultiSelect"
				} & ${JSON.stringify(program)}`,
			);
			const compiled = await new Deno.Command("cue", {
				args: [
					"export",
					"machine.cue",
					"widget.cue",
					"component.cue",
					"-e",
					"program",
				],
				cwd: temp,
				stdout: "piped",
				stderr: "inherit",
			}).output();
			if (!compiled.success) {
				throw new Error(`interaction ${name} failed its component contract`);
			}
			built = JSON.parse(new TextDecoder().decode(compiled.stdout));
		} finally {
			await Deno.remove(temp, { recursive: true });
		}
		const leaves = namespaceLeaves(
			await Deno.readTextFile(
				join(runtime, "components", spec.kind, "leaves.js"),
			),
			name,
		);
		const names = [...leaves.matchAll(/export const (\w+)\s*=/g)].map((match) =>
			match[1]
		);
		const prefix = `interaction_${name}_`;
		for (const leaf of names) {
			await Deno.writeTextFile(
				join(appDir, "shell/handlers", `${prefix}${leaf}.js`),
				`({context,event},params)=>{\n${
					leaves.replaceAll("export const ", "const ")
				}\nreturn ${leaf}({context,event},params);\n}\n`,
			);
		}
		built.machine = namespaceMachine(
			bindOutputCounters(
				bindMachineLeaves(built.machine, names, prefix),
				spec.output.writes,
			),
			name,
		);
		let html = spec.kind === "combobox" ? createMarkup(built) : markup(built);
		html = html.replaceAll(
			'data-live="ui"',
			`data-live="${escape(spec.state.table)}"`,
		).replaceAll("id=eq.the", `id=eq.${escape(spec.state.id)}`);
		if (spec.kind === "combobox") {
			html = html.replace(
				'data-live="candidates"',
				`data-live="${escape(spec.views.options)}"`,
			).replace('class="screen"', 'class="interaction-combobox"').replace(
				'data-screen="published"',
				`data-widget="${escape(name)}" data-component-kind="combobox"`,
			);
		} else {
			html = html.replace(
				"<template data-item><div id=",
				'<template data-item><div class="multiselect-body"><div id=',
			);
			html = html.replace(
				'data-screen="multi"',
				`data-widget="${escape(name)}" data-component-kind="multiselect"`,
			);
			const groupOrder = [
				...new Set(
					[...built.options].sort((a: any, b: any) =>
						a.groupOrder - b.groupOrder || a.order - b.order ||
						a.id.localeCompare(b.id)
					).map((option: any) => option.group),
				),
			] as string[];
			html = bindGroupTables(html, groupOrder, spec.views.groups);
			html = html.replace(
				"</div></template></div></section>",
				`</div><div class="selected-chips" data-live="${
					escape(spec.views.chips)
				}"><template data-item><button type="button" id="remove-{id}" aria-label="Remove {label}" data-text="{label}"></button></template></div></div></template></div></section>`,
			);
		}
		if (spec.kind === "combobox") {
			html = html.replace(
				"<label for=",
				`<label data-text="{msg.${spec.messages.label}}" for=`,
			).replace(
				'aria-label="Open destinations"',
				`aria-label="{msg.${spec.messages.open}}"`,
			).replace(
				'<p class="empty"',
				`<p class="empty" data-text="{msg.${spec.messages.empty}}"`,
			);
		} else {
			html = html.replace(
				`aria-label="${escape(spec.label)}"`,
				`aria-label="{msg.${spec.messages.label}}"`,
			);
			for (const [group, key] of Object.entries(spec.messages.groups)) {
				html = html.replace(
					`>${escape(group)}</h3>`,
					` data-text="{msg.${key}}">${escape(group)}</h3>`,
				);
			}
		}
		if (spec.templates?.option) {
			const base = await Deno.realPath(appDir);
			const path = await Deno.realPath(join(base, spec.templates.option.src));
			const inside = relative(base, path);
			if (inside.startsWith("..") || isAbsolute(inside)) {
				throw new Error(
					`interaction ${name} template must stay inside the app`,
				);
			}
			html = applyOptionTemplate(
				html,
				compileOptionTemplate(await Deno.readTextFile(path)),
			);
		}
		html = namespaceMarkup(html, name);
		const file = join(appDir, "shell/screens", `${spec.screen}.html`);
		const before = await Deno.readTextFile(file),
			start = `<!-- interaction:${name}:start -->`,
			end = `<!-- interaction:${name}:end -->`;
		if (!before.includes(start) || !before.includes(end)) {
			throw new Error(`${file} needs ${start} and ${end}`);
		}
		await Deno.writeTextFile(
			file,
			before.slice(0, before.indexOf(start) + start.length) + html +
				before.slice(before.indexOf(end)),
		);
	}
	{
		const irFile = join(appDir, "ir.html");
		const ir = await Deno.readTextFile(irFile);
		if (!/id=["']interactions["']/.test(ir)) {
			if (!ir.includes("</body>")) {
				throw new Error("component generation needs the normal ir.html body");
			}
			await Deno.writeTextFile(
				irFile,
				ir.replace(
					"</body>",
					'<section id="interactions" data-kind="hatch"><h2>Packaged interaction host adapter</h2><p>Focus, pointer ownership, outside events and input-property synchronization. Normal store admission and restricted machines own selection. Screen disposal aborts listeners and subscriptions.</p></section></body>',
				),
			);
		}
		await Deno.mkdir(join(appDir, "shell/hatches"), { recursive: true });
		await Deno.copyFile(
			join(runtime, "components/host-dom.js"),
			join(appDir, "shell/hatches/interactions.js"),
		);
	}
}
