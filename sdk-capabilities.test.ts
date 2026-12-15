import assert from "node:assert/strict";
import { compileCalendarUnavailable } from "./sdk-capabilities.ts";

const declaration = { src: "shell/callbacks/booked.js", inputs: [] };
const sources = {
	"shell/callbacks/booked.js":
		"date => date === '2026-12-25' || date.endsWith('-01')",
};

Deno.test("calendar predicate compiles only its adopted serializable callback contract", () => {
	assert.deepEqual(compileCalendarUnavailable(declaration, sources), {
		src: declaration.src,
		role: "callback",
		inputs: [],
		vendorInput: "iso-date",
		output: "boolean",
	});
});

Deno.test("calendar predicate rejects ambient authority, captures and undeclared members", () => {
	for (
		const source of [
			"date => fetch(date)",
			"date => document.querySelector(date)",
			"date => globalThis[date]",
		]
	) {
		assert.throws(
			() =>
				compileCalendarUnavailable(declaration, { [declaration.src]: source }),
			/confined callback/,
		);
	}
	for (
		const inputs of [undefined, null, [{
			table: "booking",
			id: "main",
			field: "status",
		}]]
	) {
		assert.throws(
			() => compileCalendarUnavailable({ ...declaration, inputs }, sources),
			/explicit zero captures/,
		);
	}
	for (const field of ["focus", "method", "target", "endowments"]) {
		assert.throws(
			() =>
				compileCalendarUnavailable(
					{ ...declaration, [field]: "escape" },
					sources,
				),
			/unsupported field/,
		);
	}
});

Deno.test("calendar predicate requires an available callback source under its declared directory", () => {
	for (
		const src of [
			undefined,
			"shell/callbacks/../escape.js",
			"https://example.test/callback.js",
			"shell/handlers/command.js",
		]
	) {
		assert.throws(
			() => compileCalendarUnavailable({ ...declaration, src }, sources),
			/app callback source/,
		);
	}
	assert.throws(
		() => compileCalendarUnavailable(declaration, {}),
		/Missing callback source/,
	);
});
