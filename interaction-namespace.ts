export function namespaceMachine(value: unknown, name: string): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => namespaceMachine(item, name));
	}
	if (value && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value).map((
				[key, item],
			) => [
				key.replace(/@(picker-input|picker-trigger|list)$/, `@${name}-$1`),
				namespaceMachine(item, name),
			]),
		);
	}
	return value;
}
export function namespaceLeaves(source: string, name: string): string {
	return source.replace(
		/(['"])option-\1/g,
		(_whole, quote) => `${quote}${name}-option-${quote}`,
	).replaceAll("`option-", `\`${name}-option-`).replace(
		/(['"])remove-\1/g,
		(_whole, quote) => `${quote}${name}-remove-${quote}`,
	).replaceAll("`remove-", `\`${name}-remove-`);
}
export function namespaceMarkup(html: string, name: string): string {
	return html.replace(
		'id="picker-trigger"',
		'data-component-role="trigger" id="picker-trigger"',
	).replace(
		'id="picker-input"',
		'data-component-role="input" id="picker-input"',
	).replace('id="list"', 'data-component-role="list" id="list"').replace(
		/ (id|for|aria-controls|aria-labelledby|data-name)="([^"]+)"/g,
		(_whole, attr, id) => ` ${attr}="${name}-${id}"`,
	);
}
export function bindMachineLeaves(
	value: any,
	names: string[],
	prefix: string,
): any {
	const reference = (value: any): any =>
		typeof value === "string" && names.includes(value)
			? prefix + value
			: value && typeof value === "object" && !Array.isArray(value) &&
					typeof value.type === "string"
			? {
				...value,
				type: names.includes(value.type) ? prefix + value.type : value.type,
			}
			: value;
	const effect = (value: any): any =>
		Array.isArray(value) ? value.map(effect) : {
			...value,
			...(value.values
				? {
					values: Object.fromEntries(
						Object.entries(value.values).map((
							[key, item],
						) => [key, key === "id" ? item : reference(item)]),
					),
				}
				: {}),
		};
	if (Array.isArray(value)) {
		return value.map((item) => bindMachineLeaves(item, names, prefix));
	}
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value).map((
			[key, item]: [string, any],
		) => [
			key,
			key === "guard" ? reference(item) : key === "assign"
				? Object.fromEntries(
					Object.entries(item).map(([field, ref]) => [field, reference(ref)]),
				)
				: key === "effect"
				? effect(item)
				: bindMachineLeaves(item, names, prefix),
		]),
	);
}
export function bindGroupTables(
	html: string,
	groupOrder: string[],
	tables: Record<string, string>,
): string {
	return html.replace(/data-live="group(\d+)"/g, (_whole, index) => {
		const group = groupOrder[Number(index)],
			table = Object.keys(tables).find((table) => tables[table] === group);
		if (!table) {
			throw new Error(`component group ${group} has no declared view`);
		}
		return `data-live="${table}"`;
	});
}
export function bindOutputCounters(
	value: any,
	counter: string | undefined,
): any {
	if (Array.isArray(value)) {
		return value.map((item) => bindOutputCounters(item, counter));
	}
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, item]: [string, any]) => {
			if (key !== "effect") return [key, bindOutputCounters(item, counter)];
			const effect = (effect: any) => {
				if (!effect.values || !Object.hasOwn(effect.values, "writes")) {
					return effect;
				}
				const { writes, ...values } = effect.values;
				return {
					...effect,
					values: { ...values, ...(counter ? { [counter]: writes } : {}) },
				};
			};
			return [key, Array.isArray(item) ? item.map(effect) : effect(item)];
		}),
	);
}
