import { DENIED, jessieFacts } from "./jessie.ts";

type Sources = Record<string, string>;

const callbackPath = /^shell\/callbacks\/[a-z][a-z0-9_-]*\.js$/;

function record(value: unknown, label: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw TypeError(`${label} must be an object`);
	}
	return value as Record<string, unknown>;
}

function exact(value: unknown, label: string, keys: string[]) {
	const found = record(value, label);
	for (const key of Object.keys(found)) {
		if (!keys.includes(key)) {
			throw Error(`${label} has unsupported field ${key}`);
		}
	}
	return found;
}

export function compileCalendarUnavailable(value: unknown, sources: Sources) {
	const found = exact(value, "calendar unavailable predicate", [
		"src",
		"inputs",
	]);
	if (typeof found.src !== "string" || !callbackPath.test(found.src)) {
		throw TypeError(
			"calendar unavailable predicate needs an app callback source",
		);
	}
	if (!Array.isArray(found.inputs) || found.inputs.length !== 0) {
		throw TypeError(
			"calendar unavailable predicate currently requires explicit zero captures",
		);
	}
	const source = sources[found.src];
	if (typeof source !== "string") {
		throw Error(`Missing callback source ${found.src}`);
	}
	const facts = jessieFacts(source, "callback");
	const denied = new Set(
		DENIED.filter((rule) => rule.exceptRole !== "callback").map((rule) =>
			rule.name
		),
	);
	if (
		!["arrow", "name"].includes(facts.completion) ||
		facts.references.some((reference) => denied.has(reference))
	) {
		throw Error(
			`calendar unavailable predicate must be a confined callback; received ${facts.completion}, references ${
				facts.references.join(", ")
			}`,
		);
	}
	return {
		src: found.src,
		role: "callback" as const,
		inputs: [] as [],
		vendorInput: "iso-date" as const,
		output: "boolean" as const,
	};
}
