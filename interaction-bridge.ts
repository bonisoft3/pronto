/// <reference lib="dom" />

export type InteractionOutput = { table: string; id: string; field: string };

export function appendCommitBridge(
	section: Element,
	name: string,
	state: { table: string; id: string },
	output: InteractionOutput,
	marker: string,
) {
	const doc = section.ownerDocument;
	const id = "interaction-" + name + "-commit";
	if (doc.getElementById(id)) {
		throw Error("Generated commit bridge collides with #" + id);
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
			states: {
				ready: {
					on: {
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
					},
				},
			},
		}),
	);
	const input = doc.createElement("input");
	input.hidden = true;
	input.id = id;
	bridge.append(input);
	section.append(bridge);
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
