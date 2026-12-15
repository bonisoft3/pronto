import assert from "node:assert/strict";
import { parseExpressionAt } from "npm:acorn@8.19.0";
import { chromium } from "npm:@playwright/test@1.61.1";
import basecoat from "npm:basecoat-css@1.4.5/package.json" with {
	type: "json",
};
import flatpickr from "npm:flatpickr@4.6.13/package.json" with { type: "json" };
import { selectors } from "../omnishell/components/basecoat/catalog.js";
import { DENIED, jessieFacts } from "./jessie.ts";
import { probes } from "./testdata/native-catalog/verbatim-cases.ts";

import { lifecycles } from "./testdata/native-catalog/verbatim-lifecycle.ts";

Deno.test("every pinned Basecoat controller has a maintained native profile", () => {
	const controllers = Object.entries(basecoat.exports)
		.filter(([key, file]) =>
			file.startsWith("./dist/js/") && !key.endsWith(".min") &&
			key !== "./all" && key !== "./basecoat"
		)
		.map(([key]) => key.slice(2));
	assert.deepEqual(
		controllers.sort(),
		Object.keys(selectors).sort(),
	);
});

function upstreamFunction(source: string, marker: string) {
	const pos = source.indexOf(marker);
	assert.ok(
		pos >= 0 && pos === source.lastIndexOf(marker),
		"expected one source marker",
	);
	const start = marker.startsWith("function ") ? pos : pos + marker.length;
	const expression = parseExpressionAt(source, start, {
		ecmaVersion: "latest",
	});
	let node = expression.type === "SequenceExpression"
		? expression.expressions[0]
		: expression;
	while (node.type === "CallExpression" && node.start === start) {
		if (node.callee.type === "Super") throw Error("unexpected super call");
		node = node.callee;
	}
	assert.ok(
		["FunctionExpression", "ArrowFunctionExpression"].includes(node.type),
	);
	return source.slice(node.start, node.end);
}

Deno.test("adopted Basecoat interaction functions against native Chromium", async (t) => {
	assert.equal(basecoat.version, "1.4.5");
	assert.equal(flatpickr.version, "4.6.13");
	assert.deepEqual(
		probes.map((p) => p.control).sort(),
		Object.keys(selectors).filter((c) => c !== "menubar").sort(),
	);
	const browser = await chromium.launch();
	try {
		const cage = await browser.newPage();
		const csp = (await Deno.readTextFile(
			new URL("../omnishell/content-security-policy.txt", import.meta.url),
		)).trim();
		const scripts = new Map<string, string>([[
			"/probe.js",
			`
      import {evaluateRole} from "./jessie.js";
      window.violations = [];
      document.addEventListener("securitypolicyviolation", e => window.violations.push(e.violatedDirective));
      window.project = async source => (await evaluateRole(source,"callback"))();
    `,
		]]);
		for (
			const file of [
				"jessie.js",
				"statechart.js",
				"vendor/xstate.js",
				"vendor/ses.umd.min.js",
			]
		) {
			scripts.set(
				"/" + file,
				await Deno.readTextFile(
					new URL("../omnishell/interpreter/" + file, import.meta.url),
				),
			);
		}
		await cage.route("http://localhost/**", (route) => {
			const path = new URL(route.request().url()).pathname;
			if (path === "/") {
				return route.fulfill({
					contentType: "text/html",
					headers: { "Content-Security-Policy": csp },
					body: '<script type="module" src="/probe.js"></script>',
				});
			}
			const body = scripts.get(path);
			return body === undefined
				? route.abort()
				: route.fulfill({ contentType: "application/javascript", body });
		});
		await cage.goto("http://localhost/");
		for (const probe of probes) {
			await t.step(probe.control, async () => {
				const source = await Deno.readTextFile(
					new URL(
						import.meta.resolve("npm:basecoat-css@1.4.5/" + probe.control),
					),
				);
				assert.ok(
					jessieFacts(source, "callback").references.includes("window"),
					"stock registration requires the browser registry",
				);
				const handler = upstreamFunction(source, probe.marker);
				const interaction = `() => {
        const event = (key,target) => { const e = {key,target,defaultPrevented:false,preventDefault:()=>e.defaultPrevented=true,stopPropagation(){}}; return e; };
        ${probe.setup}
        const handler = (${handler});
        ${probe.run}
      }`;
				const denied = DENIED.filter((rule) => rule.exceptRole !== "callback")
					.map((rule) => rule.name);
				const lifecycle = lifecycles[probe.control as keyof typeof lifecycles];
				const comparisons = [{
					policy: interaction,
					specimen: probe,
					denied: probe.denied,
				}];
				if (probe.control === "drawer") {
					comparisons.push({
						policy: interaction,
						specimen: {
							...probe,
							html: probe.html.replace('class="drawer"', 'class="sheet"'),
						},
						denied: probe.denied,
					});
				}
				if (lifecycle) {
					const bindings = lifecycle.helpers.map((marker) => {
						const name = marker.split(" ")[1];
						return "const " + name + " = (" + upstreamFunction(source, marker) +
							");";
					}).join("\n");
					comparisons.push({
						policy: `() => {
            ${lifecycle.setup}
            ${bindings}
            const init = (${upstreamFunction(source, lifecycle.init)});
            ${lifecycle.run}
          }`,
						specimen: { ...probe, ...lifecycle },
						denied: undefined,
					});
				}
				for (const { policy, specimen, denied: limitation } of comparisons) {
					const facts = jessieFacts(policy, "callback");
					assert.equal(facts.completion, "arrow");
					const blocked = facts.references.filter(
						(ref) => denied.includes(ref),
					);
					assert.deepEqual(blocked, limitation ? [limitation] : []);
					const projected = await cage.evaluate(
						(source) =>
							(window as unknown as {
								project: (source: string) => Promise<unknown>;
							}).project(source),
						policy,
					);
					assert.deepEqual(projected, specimen.expect);
					const page = await browser.newPage();
					try {
						const errors: string[] = [];
						page.on("pageerror", (error) => errors.push(error.message));
						await page.setContent(specimen.html);
						if (probe.control === "chart") {
							await page.addScriptTag({path:new URL("../omnishell/components/basecoat/node_modules/chart.js/dist/chart.umd.js",import.meta.url).pathname});
						}
						if (probe.control === "date-picker") {
							await page.addScriptTag({
								content: await Deno.readTextFile(
									new URL(import.meta.resolve("npm:flatpickr@4.6.13")),
								),
							});
						}
						await page.addScriptTag({
							content: `window.basecoat = { register(name, selector, init) {
          if(name!==${JSON.stringify(probe.control === "toast" ? "toaster" : probe.control)}) return;
          if(typeof selector==="object") ({selector,init}=selector);
          const root=document.querySelector(selector);
          if(!root) throw Error("fixture does not match upstream selector");
          init(root);
        }};\n` + source,
						});
						await page.addScriptTag({
							content: `window.result = (async () => {
          const q = selector=>document.querySelector(selector);
          const key = (target,key)=>target.dispatchEvent(new KeyboardEvent("keydown",{key,bubbles:true,cancelable:true}));
          ${specimen.browser}
        })();`,
						});
						assert.deepEqual(await page.evaluate("window.result"), projected);
						assert.deepEqual(errors, []);
					} finally {
						await page.close();
					}
				}
			});
		}
		assert.deepEqual(await cage.evaluate("window.violations"), []);
	} finally {
		await browser.close();
	}
});
