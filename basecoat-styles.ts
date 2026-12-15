/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { scopeBasecoatNames } from "./basecoat-style-scope.ts";
import { join } from "node:path";
import { parseHTML } from "npm:linkedom@0.18.4";
import { __unstable__loadDesignSystem, compile } from "npm:tailwindcss@4.3.5";
import theme from "npm:tailwindcss@4.3.5/theme.css" with { type: "text" };
import preflight from "npm:tailwindcss@4.3.5/preflight.css" with {
	type: "text",
};

function classes(html: string): Set<string> {
	const result = new Set<string>();
	const visit = (parent: ParentNode) => {
		for (const el of parent.children) {
			for (const token of el.classList) result.add(token);
			visit(
				el.localName === "template" ? (el as HTMLTemplateElement).content : el,
			);
		}
	};
	visit(parseHTML(html).document);
	return result;
}

export async function compileBasecoatScreens(
	app: string,
	screens: string[],
	source: string,
) {
	// Preserve the scoped reset shipped in Basecoat's CDN stylesheet.
	const input = "@layer theme, base, components, utilities;\n@layer theme {\n" +
		theme +
		"\n}\n@layer base {\n" + preflight + "\n}\n" + source +
		"\n@layer utilities { @tailwind utilities; }";
	const candidates = new Set<string>();
	let design:
		| Awaited<ReturnType<typeof __unstable__loadDesignSystem>>
		| undefined;
	let knownClasses: string[] | undefined;
	for (const screen of screens) {
		const file = join(app, "shell/screens", screen + ".html");
		for (const token of classes(await Deno.readTextFile(file))) {
			const binding = /\$?\{[\w.]+\}/g;
			if (!binding.test(token)) {
				candidates.add(token);
				continue;
			}
			// Whole class bindings may receive existing custom CSS classes from rows.
			if (token.replace(binding, "") === "") continue;
			design ??= await __unstable__loadDesignSystem(input);
			knownClasses ??= design.getClassList().map(([name]) => name);
			const utility = token.slice(token.lastIndexOf(":") + 1);
			const pattern = new RegExp(
				"^" + utility.split(binding).map((part) =>
					RegExp.escape(part)
				).join(".+") + "$",
			);
			if (
				knownClasses.some((name) => pattern.test(name)) ||
				design.candidatesToCss([
					token.replace(binding, "1"),
					token.replace(binding, "[1px]"),
				]).some(Boolean)
			) {
				throw Error(
					file + ': Tailwind cannot compile the partial class "' + token +
						'". Use complete literal classes, e.g. gap-2 and gap-6 on conditional templates.',
				);
			}
		}
	}
	const compiler = await compile(input);
	return scopeBasecoatNames(compiler.build([...candidates].sort()));
}
