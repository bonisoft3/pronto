import { assert, assertEquals } from "jsr:@std/assert@1";
import {
	bindGroupTables,
	bindMachineLeaves,
	namespaceLeaves,
	namespaceMachine,
	namespaceMarkup,
} from "./interaction-namespace.ts";
Deno.test("two component instances have disjoint controls, options and ARIA targets", () => {
	const input =
		'<label for="picker-input">Name</label><input id="picker-input" aria-controls="picker-list"><div id="picker-list"><button id="option-a"></button></div>';
	const first = namespaceMarkup(input, "first"),
		second = namespaceMarkup(input, "second");
	const ids = (html: string) =>
		[...html.matchAll(/ id="([^"]+)"/g)].map((match) => match[1]);
	assert(ids(first).every((id) => !ids(second).includes(id)));
	assert(first.includes('for="first-picker-input"'));
	assert(second.includes('aria-controls="second-picker-list"'));
	assert(first.includes('data-component-role="input"'));
	assertEquals(
		namespaceMachine(
			{ on: { "keydown@picker-input": { target: "open" } } },
			"second",
		),
		{ on: { "keydown@second-picker-input": { target: "open" } } },
	);
	assertEquals(
		namespaceLeaves(
			"`option-${id}`; from.slice('option-'.length); `remove-${id}`; from.startsWith('remove-')",
			"first",
		),
		"`first-option-${id}`; from.slice('first-option-'.length); `first-remove-${id}`; from.startsWith('first-remove-')",
	);
});

Deno.test("group views follow group values even when declaration keys are reversed", () => {
	assertEquals(
		bindGroupTables(
			'<div data-live="group0"></div><div data-live="group1"></div>',
			["Comfort", "Outdoors"],
			{ outside: "Outdoors", inside: "Comfort" },
		),
		'<div data-live="inside"></div><div data-live="outside"></div>',
	);
});
Deno.test("machine leaf bindings never rewrite output tables, field names or row IDs", () => {
	const chart = {
		states: {
			choice: {
				on: {
					click: {
						guard: "choice",
						assign: { choice: "choice" },
						effect: {
							op: "upsert",
							entity: "choice",
							values: { id: "choice", choice: "choice" },
						},
					},
				},
			},
		},
	};
	assertEquals(bindMachineLeaves(chart, ["choice"], "widget_"), {
		states: {
			choice: {
				on: {
					click: {
						guard: "widget_choice",
						assign: { choice: "widget_choice" },
						effect: {
							op: "upsert",
							entity: "choice",
							values: { id: "choice", choice: "widget_choice" },
						},
					},
				},
			},
		},
	});
});
Deno.test("component counters are optional and bind the declared output field", async () => {
	const { bindOutputCounters } = await import("./interaction-namespace.ts");
	const machine = {
		effect: {
			op: "upsert",
			entity: "selection",
			values: { id: "the", selected: "toggle", writes: "nextWrite" },
		},
	};
	assertEquals(bindOutputCounters(machine, undefined), {
		effect: {
			op: "upsert",
			entity: "selection",
			values: { id: "the", selected: "toggle" },
		},
	});
	assertEquals(bindOutputCounters(machine, "changes"), {
		effect: {
			op: "upsert",
			entity: "selection",
			values: { id: "the", selected: "toggle", changes: "nextWrite" },
		},
	});
});
