import { bareSDKImports } from "../native-component-catalogs.ts";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { materializeInteractions } from "../interaction-components.ts";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const guideDir = join(
	repo,
	"plugins/omnishell/components/ui-sdk/node_modules/@ui-sdk/web/docs/components",
);

type Sample = { family: string; heading: string; line: number; html: string };
type Result = Omit<Sample, "html"> & { outcome: string; diagnostic?: string };

async function samples() {
	const result: Sample[] = [];
	for await (const file of Deno.readDir(guideDir)) {
		if (!file.name.endsWith(".md")) continue;
		const text = await Deno.readTextFile(join(guideDir, file.name));
		for (const match of text.matchAll(/^`{3}html[^\n]*\n([\s\S]*?)^`{3}/gm)) {
			const before = text.slice(0, match.index);
			result.push({
				family: file.name.slice(0, -3),
				heading: [...before.matchAll(/^#{2,3} (.+)$/gm)].at(-1)?.[1] ??
					"Introduction",
				line: before.split("\n").length,
				html: match[1],
			});
		}
	}
	return result.sort((a, b) =>
		a.family.localeCompare(b.family) || a.line - b.line
	);
}

async function check(app: string, { html }: Sample) {
	if (!/<ui-[a-z]/.test(html)) return { outcome: "custom parts or fragment" };
	const scripts = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)];
	if (
		scripts.some(([, attrs, body]) =>
			!/type="module"/.test(attrs) || !bareSDKImports(body).length
		)
	) {
		return { outcome: "imperative script" };
	}
	await Deno.writeTextFile(
		join(app, "shell/screens/discover.html"),
		'<section class="screen" data-screen="discover">' + html + "</section>",
	);
	try {
		await materializeInteractions(app);
		return { outcome: "compiled" };
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		return {
			outcome: "diagnostic",
			diagnostic: error.message.replaceAll(
				/native_[0-9a-f]{24}/g,
				"(component)",
			),
		};
	}
}

async function audit() {
	const cases = await samples();
	const results: Result[] = [];
	const app = await Deno.makeTempDir({
		dir: repo,
		prefix: "native-guide-audit-",
	});
	try {
		await Deno.mkdir(join(app, "shell/screens"), { recursive: true });
		await Deno.writeTextFile(join(app, "shell/screens/discover.css"), "");
		await Deno.writeTextFile(
			join(app, "ir.html"),
			"<html><body><main></main></body></html>",
		);
		await Deno.copyFile(
			new URL("../testdata/native-catalog/program.cue", import.meta.url),
			join(app, "program.cue"),
		);
		await Deno.writeTextFile(
			join(app, "mise.local.toml"),
			'[tools]\n"github:bonisoft3/omnishell" = "path:' +
				join(repo, "plugins/omnishell") + '"\n',
		);
		const trust = await new Deno.Command("mise", {
			args: ["trust", "-q", app],
			cwd: app,
		}).output();
		if (!trust.success) throw Error(new TextDecoder().decode(trust.stderr));
		const smoke = await check(app, {
			html: "<ui-separator></ui-separator>",
			family: "separator",
			heading: "",
			line: 0,
		});
		if (smoke.outcome !== "compiled") {
			throw Error("Guide audit setup failed: " + smoke.diagnostic);
		}
		for (const sample of cases) {
			const { family, heading, line } = sample;
			results.push({ family, heading, line, ...await check(app, sample) });
		}
	} finally {
		await Deno.remove(app, { recursive: true });
	}
	return results;
}

if (import.meta.main) {
	const report = JSON.stringify(await audit(), null, 2) + "\n";
	if (Deno.args.includes("--check")) {
		const pinned = new URL(
			"../testdata/native-catalog/guide-coverage.json",
			import.meta.url,
		);
		if (report !== await Deno.readTextFile(pinned)) {
			throw Error("Pinned guide coverage changed");
		}
	} else await Deno.stdout.write(new TextEncoder().encode(report));
}
