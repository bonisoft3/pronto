/// <reference lib="dom" />

export type SDKMarkupOwner = {
	name: string;
	element: Element;
	parts: readonly string[];
	embedded?: readonly Element[];
	forbiddenAttributes?: readonly string[];
	repeated?: boolean;
};

const templateChildren = (node: Element) =>
	node.children.length > 0 ? node.children : (node as HTMLTemplateElement).content?.children ?? [];

function findRootContext(container: Element | Document, target: Element) {
	const seen = new Set<Element>();
	const walk = (node: Element, dynamic: boolean): { found: boolean; dynamic: boolean } => {
		if (seen.has(node)) return { found: false, dynamic: false };
		seen.add(node);
		const currentDynamic = dynamic || node.localName === "template" || node.hasAttribute("data-live");
		if (node === target) return { found: true, dynamic: currentDynamic };
		const children = node.localName === "template" ? templateChildren(node) : node.children;
		for (const child of children) {
			const hit = walk(child, currentDynamic);
			if (hit.found) return hit;
		}
		return { found: false, dynamic: false };
	};
	if (container.nodeType === 1) return walk(container as Element, false);
	for (const child of container.children) {
		const hit = walk(child, false);
		if (hit.found) return hit;
	}
	return { found: false, dynamic: false };
}

export function sdkMarkupTags(
	value: unknown,
	expected: { sdkVersion: string; authoredParts: unknown },
) {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw Error("SDK tag catalog must be an object");
	}
	const catalog = value as Record<string, unknown>;
	if (catalog.version !== 1 || catalog.sdkVersion !== expected.sdkVersion) {
		throw Error("SDK tag catalog has an unsupported version");
	}
	if (
		JSON.stringify(catalog.authoredParts) !==
			JSON.stringify(expected.authoredParts)
	) {
		throw Error("SDK authored parts changed; rebuild the SDK tag catalog");
	}
	if (
		!Array.isArray(catalog.tags) || !catalog.tags.length ||
		catalog.tags.some((tag) =>
			typeof tag !== "string" || !/^ui-[a-z0-9-]+$/.test(tag)
		) ||
		new Set(catalog.tags).size !== catalog.tags.length
	) throw Error("SDK tag catalog has invalid tags");
	const tags = new Set<string>(catalog.tags);
	if (
		!catalog.entries || typeof catalog.entries !== "object" ||
		Array.isArray(catalog.entries)
	) {
		throw Error("SDK tag catalog has invalid entries");
	}
	const indexed = new Set<string>();
	for (const [entry, members] of Object.entries(catalog.entries)) {
		if (
			!/^@ui-sdk\/web\/[a-z][a-z-]*$/.test(entry) || !Array.isArray(members)
		) {
			throw Error("SDK tag catalog has invalid entries");
		}
		for (const tag of members) {
			if (!tags.has(tag) || indexed.has(tag)) {
				throw Error("SDK tag catalog has inconsistent entries");
			}
			indexed.add(tag);
		}
	}
	if (indexed.size !== tags.size) {
		throw Error("SDK tag catalog has unindexed tags");
	}
	return tags;
}

export function validateSDKMarkupCoverage(
	screen: Element | Document,
	owners: readonly SDKMarkupOwner[],
	knownTags: ReadonlySet<string>,
) {
	type Owner = {
		name: string;
		parts: Set<string>;
		forbiddenAttributes: readonly string[];
	};
	const roots = new Map<Element, Owner>();
	for (const owner of owners) {
		if (!Array.isArray(owner.parts)) {
			throw Error(
				`SDK interaction ${owner.name} needs reviewed authored parts`,
			);
		}
		const parts = new Set(owner.parts);
		for (const part of parts) {
			if (!knownTags.has(part)) {
				throw Error(
					`SDK interaction ${owner.name} has an unknown authored part ${part}`,
				);
			}
		}
		for (const root of [owner.element, ...owner.embedded ?? []]) {
			if (!knownTags.has(root.localName)) {
				throw Error(
					`SDK interaction ${owner.name} has an unknown root ${root.localName}`,
				);
			}
			const context = findRootContext(screen, root);
			if (owner.repeated) {
				if (
					!context.found ||
					!context.dynamic ||
					(root !== owner.element && !owner.element.contains(root))
				) {
					throw Error(
						`SDK interaction ${owner.name} requires repeated roots inside a template or dynamic region`,
					);
				}
			} else if (
				!context.found || context.dynamic ||
				(root !== owner.element && !owner.element.contains(root))
			) {
				throw Error(
					`SDK interaction ${owner.name} requires static roots in its screen`,
				);
			}
			if (parts.has(root.localName)) {
				throw Error(
					`SDK interaction ${owner.name} cannot authorize its root tag as a part`,
				);
			}
			if (roots.has(root)) {
				throw Error(
					`SDK root ${root.localName} belongs to more than one interaction`,
				);
			}
			roots.set(root, {
				name: owner.name,
				parts,
				forbiddenAttributes: owner.forbiddenAttributes ?? [],
			});
		}
	}
	const visit = (
		element: Element,
		inherited?: Owner,
	) => {
		const declared = roots.get(element);
		const owner = declared ?? inherited;
		if (knownTags.has(element.localName) && !declared) {
			const label = `${element.localName}${element.id ? `#${element.id}` : ""}`;
			if (element.localName === "ui-waterfall" && !owner) {
				throw Error(`SDK element ${label} needs a waterfall sdk-control with an input row containing the JSON trace items.`);
			}
			if (element.localName === "ui-overlay-host") {
				throw Error(`SDK element ${label} needs a Vercel-enabled screen for its notification queue. For confirmation, use a row-bound ui-alert-dialog and a machine command.`);
			}
			if (element.localName === "ui-preferences") {
				throw Error(
					`SDK element ${label} requires a preference store. Enable the Vercel catalog on this screen and declare the attribute under surface.preferences.`,
				);
			}
			if (!owner) {
				throw Error(`SDK element ${label} has no declared interaction owner`);
			}
			if (!owner.parts.has(element.localName)) {
				throw Error(
					`SDK interaction ${owner.name} does not allow authored ${label}`,
				);
			}
		}
		if (knownTags.has(element.localName) && owner) {
			for (const attribute of owner.forbiddenAttributes) {
				if (element.hasAttribute(attribute)) {
					throw Error(
						`SDK interaction ${owner.name} does not support ${element.localName} attribute ${attribute}`,
					);
				}
			}
		}
		// Template children have a fragment parent; their owner is lexical markup context.
		const children = element.localName === "template"
			? templateChildren(element)
			: element.children;
		for (const child of children) visit(child, owner);
	};
	if (screen.nodeType === 1) visit(screen as Element);
	else for (const child of screen.children) visit(child);
}

export function requireRowForm(root: Element) {
	const form = root.closest("form[data-action]");
	if (
		!form ||
		form.closest("template[data-item]") !== root.closest("template[data-item]") ||
		form.closest("[data-live]") !== root.closest("[data-live]")
	) {
		throw Error(
			`Repeated ${root.localName} requires an enclosing form[data-action] in the same row`,
		);
	}
}

/** A choice in a row is a named field of the row's form, or shows a field its
 * change handler writes: a pick the row never holds cannot be replayed. */
export function requireRowChoice(root: Element, event: string, name = root.getAttribute("name")) {
	const value = root.getAttribute("data-value");
	if (value !== null && !/^\{[a-z_][a-z0-9_]*\}$/.test(value)) {
		throw Error(`Repeated ${root.localName} data-value="${value}" must be one row field, as in data-value="{field}"`);
	}
	if (name && root.closest("form")) return requireRowForm(root);
	if (value !== null && root.hasAttribute(`data-on-${event}`)) return;
	const field = root.localName === "ui-tabs" ? "" : "a name in the row's form[data-action], or ";
	throw Error(
		`Repeated ${root.localName} needs ${field}data-value="{field}" with a data-on-${event} handler that writes the field`,
	);
}
