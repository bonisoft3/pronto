/// <reference lib="dom" />

export type InteractionOutput = { table: string; id: string; field: string };

export type CommitBridgeOptions = {
	query?: InteractionOutput;
	compensable?: boolean;
};

export function appendCommitBridge(
	section: Element,
	name: string,
	state: { table: string; id: string },
	output: InteractionOutput,
	marker: string,
	options: CommitBridgeOptions = {},
) {
	const doc = section.ownerDocument;
	const id = "interaction-" + name + "-commit";
	const queryId = "interaction-" + name + "-query";
	if (doc.getElementById(id)) {
		throw Error("Generated commit bridge collides with #" + id);
	}
	if (options.query && doc.getElementById(queryId)) {
		throw Error("Generated query bridge collides with #" + queryId);
	}
	const on: Record<string, unknown> = {
		["change@" + id]: {
			effect: {
				op: "upsert",
				entity: output.table,
				values: {
					id: output.id,
					[output.field]: { type: "event", params: { field: "value" } },
				},
			},
		},
	};
	if (options.query) {
		on["change@" + queryId] = {
			effect: {
				op: "upsert",
				entity: options.query.table,
				values: {
					id: options.query.id,
					[options.query.field]: { type: "event", params: { field: "value" } },
				},
			},
		};
	}
	const states: Record<string, { on: Record<string, unknown> }> = {
		ready: { on },
	};
	if (options.compensable) {
		const retryOn: Record<string, unknown> = {
			["change@" + id]: {
				target: "ready",
				effect: (on["change@" + id] as { effect: unknown }).effect,
			},
		};
		if (options.query) {
			retryOn["change@" + queryId] = {
				target: "ready",
				effect: (on["change@" + queryId] as { effect: unknown }).effect,
			};
		}
		on.refused = "refused";
		retryOn.refused = "refused";
		states.refused = { on: retryOn };
	}
	const bridge = doc.createElement("div");
	bridge.setAttribute(marker, name);
	bridge.setAttribute("data-live", state.table);
	bridge.setAttribute("data-filter", "id=eq." + encodeURIComponent(state.id));
	bridge.setAttribute(
		"data-machine",
		JSON.stringify({
			field: "phase",
			initial: "ready",
			states,
		}),
	);
	const input = doc.createElement("input");
	input.hidden = true;
	input.id = id;
	bridge.append(input);
	if (options.query) {
		const queryInput = doc.createElement("input");
		queryInput.hidden = true;
		queryInput.id = queryId;
		bridge.append(queryInput);
	}
	section.append(bridge);
	appendAdmission(section, name, output, marker);
	if (options.query) appendAdmission(section, name, options.query, marker);
}

export function appendAdmission(section: Element, name: string, binding: InteractionOutput, marker: string) {
	const admission = section.ownerDocument.createElement("div");
	admission.hidden = true;
	admission.setAttribute(marker, name);
	admission.setAttribute("data-live", binding.table);
	admission.setAttribute("data-filter", "id=eq." + encodeURIComponent(binding.id) + "&limit=1");
	section.append(admission);
}

export function clearCommandOwners(
	document: Pick<Document, "querySelectorAll">,
	marker: string,
) {
	for (const button of document.querySelectorAll("[" + marker + "]")) {
		if (button.getAttribute("data-host-dom") === button.getAttribute(marker)) {
			button.removeAttribute("data-host-dom");
		}
		button.removeAttribute(marker);
	}
}

export function markCommandOwner(
	button: Element,
	name: string,
	marker: string,
) {
	const owner = "interaction_" + name;
	const existing = button.getAttribute("data-host-dom");
	if (existing === owner) return;
	if (existing !== null) {
		throw Error("Command button already has a DOM owner: " + existing);
	}
	button.setAttribute(marker, owner);
	button.setAttribute("data-host-dom", owner);
}
