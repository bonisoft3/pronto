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

Deno.test("SDK combobox declarations support standalone, dialog, multiple, query rows, and unbounded options", async () => {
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
		const legacyBase =
			'package pronto\nvalue: #InteractionComponent & {name:"reviewer",kind:"sdk-combobox",screen:"compose",element:"picker",output:{table:"draft",id:"main",field:"reviewer"},options:{table:"people",filter:{src:"shell/callbacks/people.js"}},';
		for (
			const [declaration, valid, expectedLimit] of [
				['dialog:element:"chooser"}', true, 40],
				['dialog:element:"chooser", options:where:"shown=eq.yes"}', true, 40],
				['dialog:element:"chooser", options:where:""}', false, undefined],
				['}', true, 40],
				['dialog:element:"chooser", options:limit:101}', true, 101],
				['dialog:element:"chooser", options:limit:0}', false, undefined],
				['dialog:element:"chooser", options:filter:src:"../people.js"}', false, undefined],
				['multiple:true, maxSelected:5}', true, 40],
				['maxSelected:5}', false, undefined],
				['options:order:"rank.desc,name.asc", options:overflow:"truncate"}', true, 40],
				['options:order:"bad order"}', false, undefined],
				['options:emptyWhere:"active=is.true"}', false, undefined],
				['options:where:"active=is.true", options:emptyWhere:"shown=eq.yes"}', false, undefined],
			] as const
		) {
			await Deno.writeTextFile(`${directory}/fixture.cue`, legacyBase + declaration);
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
				`${declaration}: ${new TextDecoder().decode(result.stderr)}`,
			);
			if (valid) {
				assert.equal(
					JSON.parse(new TextDecoder().decode(result.stdout)).options.limit,
					expectedLimit,
				);
			}
		}
		const serverBase =
			'package pronto\nvalue: #InteractionComponent & {name:"tags",kind:"sdk-combobox",screen:"compose",element:"tags",multiple:true,output:{table:"draft",id:"main",field:"tags"},query:{table:"search",id:"main",field:"q"},options:{table:"tags",labelField:"name",where:"name=ilike.*{query}*",emptyWhere:"active=is.true",order:"name.asc"}}';
		await Deno.writeTextFile(`${directory}/fixture.cue`, serverBase);
		const serverResult = await new Deno.Command("mise", {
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
		assert.equal(serverResult.success, true, new TextDecoder().decode(serverResult.stderr));
		const parsed = JSON.parse(new TextDecoder().decode(serverResult.stdout));
		assert.equal(parsed.dom.profile, "ui-sdk/combobox-v1");
		assert.equal(parsed.options.overflow, "truncate");
		assert.equal(parsed.options.limit, 40);
		assert.equal(parsed.options.filter, false);
		assert.equal(parsed.options.order, "name.asc");
		assert.deepEqual(parsed.dom.opaque, [
			{ root: "tags", part: "ui-combobox-chips", optional: true },
			{ root: "tags", part: "ui-combobox-list" },
		]);
		const defaultBase =
			'package pronto\nvalue: #InteractionComponent & {name:"cat",kind:"sdk-combobox",screen:"compose",element:"cat",output:{table:"draft",id:"main",field:"cat"},options:{table:"cats"}}';
		await Deno.writeTextFile(`${directory}/fixture.cue`, defaultBase);
		const defaultResult = await new Deno.Command("mise", {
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
		assert.equal(defaultResult.success, true, new TextDecoder().decode(defaultResult.stderr));
		const defaultParsed = JSON.parse(new TextDecoder().decode(defaultResult.stdout));
		assert.equal(defaultParsed.options.filter, "contains");
		assert.equal(defaultParsed.options.order, "id.asc");
		assert.equal(defaultParsed.options.limit, 40);
		assert.equal(defaultParsed.options.overflow, "error");
	} finally {
		await Deno.remove(directory, { recursive: true });
	}
});
