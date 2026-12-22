import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const pronto = fileURLToPath(new URL(".", import.meta.url));
Deno.test("component template declarations allow only the option HTML file inside shell/templates", async () => {
	const directory = await Deno.makeTempDir();
	try {
		await Deno.copyFile(
			new URL("./interaction-components.cue", import.meta.url),
			`${directory}/component.cue`,
		);
		await Deno.copyFile(
			new URL("./sdk-control-profiles.cue", import.meta.url),
			`${directory}/sdk-control-profiles.cue`,
		);
		const base =
			'package pronto\nvalue: #InteractionComponent & {name:"destination",kind:"combobox",label:"Destination",screen:"discover",messages:{label:"label",open:"open",empty:"empty"},options:table:"places",output:{table:"search",id:"filters",field:"destination"},';
		for (
			const [declaration, valid] of [
				['templates:option:src:"shell/templates/option.html"', true],
				['templates:option:src:"../option.html"', false],
				['templates:option:src:"/tmp/option.html"', false],
				['templates:option:src:"shell/templates/option.js"', false],
				['templates:trigger:src:"shell/templates/option.html"', false],
			] as const
		) {
			await Deno.writeTextFile(
				`${directory}/fixture.cue`,
				base + declaration + "}\n",
			);
			const result = await new Deno.Command("mise", {
				args: [
					"exec",
					"--",
					"cue",
					"export",
					`${directory}/component.cue`,
					`${directory}/sdk-control-profiles.cue`,
					`${directory}/fixture.cue`,
					"-e",
					"value",
				],
				cwd: pronto,
				stdout: "piped",
				stderr: "piped",
			}).output();
			assert.equal(
				result.success,
				valid,
				new TextDecoder().decode(result.stderr),
			);
		}
	} finally {
		await Deno.remove(directory, { recursive: true });
	}
});

Deno.test("token editor declarations default bounded mentions and refuse invalid public fields", async () => {
	const directory = await Deno.makeTempDir();
	try {
		await Deno.copyFile(
			new URL("./interaction-components.cue", import.meta.url),
			`${directory}/component.cue`,
		);
		await Deno.copyFile(
			new URL("./sdk-control-profiles.cue", import.meta.url),
			`${directory}/sdk-control-profiles.cue`,
		);
		const base =
			'package pronto\nvalue: #InteractionComponent & {name:"message",kind:"token-editor",screen:"compose",element:"composer",options:{table:"people"},output:{table:"draft",id:"main",field:"content"},mentions:{element:"mentions",filter:{src:"shell/callbacks/people.js"}';
		for (
			const [declaration, valid] of [
				["}}", true],
				[',where:"shown=eq.yes"}}', true],
				[',where:""}}', false],
				[',char:"@@"}}', false],
				[',type:"not valid"}}', false],
				[",limit:0}}", false],
				[",limit:101}}", false],
				[',filter:{src:"../people.js"}}}', false],
				[',filter:{src:"shell/callbacks/people.ts"}}}', false],
			] as const
		) {
			await Deno.writeTextFile(
				`${directory}/fixture.cue`,
				base + declaration + "\n",
			);
			const result = await new Deno.Command("mise", {
				args: [
					"exec",
					"--",
					"cue",
					"export",
					`${directory}/component.cue`,
					`${directory}/sdk-control-profiles.cue`,
					`${directory}/fixture.cue`,
					"-e",
					"value",
					"--out",
					"json",
				],
				cwd: pronto,
				stdout: "piped",
				stderr: "piped",
			}).output();
			assert.equal(
				result.success,
				valid,
				new TextDecoder().decode(result.stderr),
			);
			if (valid) {
				const component = JSON.parse(new TextDecoder().decode(result.stdout));
				assert.deepEqual(component.state, {
					table: "interaction_message_state",
					id: "main",
				});
				assert.deepEqual(component.mentions, {
					element: "mentions",
					filter: { src: "shell/callbacks/people.js" },
					...(declaration.includes("where:") ? { where: "shown=eq.yes" } : {}),
					char: "@",
					type: "mention",
					limit: 40,
				});
			}
		}
	} finally {
		await Deno.remove(directory, { recursive: true });
	}
});

Deno.test("SDK combobox declarations require a dialog and bound their option query", async () => {
	const directory = await Deno.makeTempDir();
	try {
		await Deno.copyFile(
			new URL("./interaction-components.cue", import.meta.url),
			`${directory}/component.cue`,
		);
		await Deno.copyFile(
			new URL("./sdk-control-profiles.cue", import.meta.url),
			`${directory}/sdk-control-profiles.cue`,
		);
		const base =
			'package pronto\nvalue: #InteractionComponent & {name:"reviewer",kind:"sdk-combobox",screen:"compose",element:"picker",output:{table:"draft",id:"main",field:"reviewer"},options:{table:"people",filter:{src:"shell/callbacks/people.js"}},';
		for (
			const [declaration, valid] of [
				['dialog:element:"chooser"}', true],
				['dialog:element:"chooser", options:where:"shown=eq.yes"}', true],
				['dialog:element:"chooser", options:where:""}', false],
				["}", false],
				['dialog:element:"chooser", options:limit:101}', false],
				['dialog:element:"chooser", options:limit:0}', false],
				['dialog:element:"chooser", options:filter:src:"../people.js"}', false],
			] as const
		) {
			await Deno.writeTextFile(`${directory}/fixture.cue`, base + declaration);
			const result = await new Deno.Command("mise", {
				args: [
					"exec",
					"--",
					"cue",
					"export",
					`${directory}/component.cue`,
					`${directory}/sdk-control-profiles.cue`,
					`${directory}/fixture.cue`,
					"-e",
					"value",
				],
				cwd: pronto,
				stdout: "piped",
				stderr: "piped",
			}).output();
			assert.equal(
				result.success,
				valid,
				new TextDecoder().decode(result.stderr),
			);
			if (valid) {
				assert.equal(
					JSON.parse(new TextDecoder().decode(result.stdout)).options.limit,
					40,
				);
			}
		}
	} finally {
		await Deno.remove(directory, { recursive: true });
	}
});
