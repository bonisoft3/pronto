import { pathToFileURL } from "node:url";
import { terminalPath } from "./derive.ts";
import { join } from "node:path";
import { linkNativeComponents } from "./native-component-catalogs.ts";
import { materializeBasecoatControls } from "./basecoat-components.ts";
import { materializeSDKComponents } from "./sdk-components.ts";
import { type InteractionInput, readAuthoredInteractions, sdkControls } from "./interaction-components.ts";
import { exists, ifMissing } from "./missing.ts";

type Component = InteractionInput["interactions"][string] & { dom: unknown };

// Apply the library's ownership contracts without loading the consumer's deployment.
async function contracts(app: string, controls: Record<string, object>): Promise<Record<string, Component>> {
	if (!Object.keys(controls).length) return {};
	const proc = new Deno.Command("cue", {
		args: ["export", "cue:", "-", "-e", "controls"],
		cwd: app,
		stdin: "piped",
		stdout: "piped",
		stderr: "inherit",
	}).spawn();
	const input = proc.stdin.getWriter();
	await input.write(
		new TextEncoder().encode(
			'package linker\nimport "github.com/bonisoft3/pronto"\ncontrols: [string]~(Name,_): pronto.#InteractionComponent & {name: Name}\ncontrols: ' +
				JSON.stringify(controls),
		),
	);
	await input.close();
	const result = await proc.output();
	if (!result.success) throw Error("Invalid native component contract");
	return JSON.parse(new TextDecoder().decode(result.stdout));
}

export async function buildNative(app: string, input: InteractionInput) {
	const packaged = Object.entries(input.interactions).filter(([, spec]) =>
		!["combobox", "multiselect"].includes(spec.kind)
	);
	const screens = [...new Set([...input.vercel, ...input.basecoat, ...packaged.map(([, spec]) => spec.screen)])].sort();
	const scratch = await Deno.makeTempDir({ dir: app, prefix: ".native-" });
	try {
		const dir = join(scratch, "shell/screens");
		const out = join(scratch, "output");
		await Deno.mkdir(dir, { recursive: true });
		await Deno.mkdir(out);
		for (const name of screens) {
			if (!/^[a-z][a-z0-9_-]*$/.test(name)) throw Error("Invalid screen: " + name);
			const file = name + ".html";
			await Deno.copyFile(join(app, "shell/screens", file), join(dir, file));
		}
		const discovered = await linkNativeComponents(
			scratch,
			input.basecoat,
			input.vercel,
			input.interactions,
			input.vercelHeadless,
		);
		const native = await contracts(app, discovered);
		const declared = { ...input.interactions, ...native };
		await materializeBasecoatControls(scratch, declared, input.entities, app);
		await materializeSDKComponents(
			scratch, sdkControls(declared), input.entities, input.vercel, [], input.vercelHeadless, false, app,
		);
		const controls = { ...Object.fromEntries(packaged), ...native } as Record<string, Component>;
		const { bundleNativeControls } = await import(
			pathToFileURL(await terminalPath("components/native-build.ts", app)).href
		);
		await bundleNativeControls(scratch, screens, controls);
		for (const name of screens) await Deno.rename(join(dir, name + ".html"), join(out, name + ".html"));
		const dest = join(app, "shell/hatches/native");
		await Deno.mkdir(join(app, "shell/hatches"), { recursive: true });
		const marker = "# Compiled by Omnishell\n*\n";
		await Deno.writeTextFile(join(out, ".gitignore"), marker);
		const previous = join(scratch, "previous");
		if (await exists(dest)) {
			if (
				(await Deno.lstat(dest)).isSymlink ||
				await ifMissing(Deno.readTextFile(join(dest, ".gitignore")), "") !== marker
			) {
				throw Error("Refusing to replace unowned directory " + dest);
			}
			await Deno.rename(dest, previous);
		}
		try {
			await Deno.rename(out, dest);
		} catch (error) {
			if (await exists(previous)) await Deno.rename(previous, dest);
			throw error;
		}
		console.log("Compiled " + Object.keys(controls).length + " native controls on " + screens.length + " screens");
	} finally {
		await Deno.remove(scratch, { recursive: true });
	}
}

if (import.meta.main) {
	const app = Deno.args[0];
	const pkg = /^package\s+(\w+)/m.exec(await Deno.readTextFile(join(app, "program.cue")))?.[1];
	if (!pkg) throw Error("No CUE package in program.cue");
	await buildNative(app, await readAuthoredInteractions(app, pkg));
}
