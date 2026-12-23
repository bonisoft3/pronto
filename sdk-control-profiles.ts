export function controlProfilesCue(
	profiles: Record<string, any>,
	assets: {
		runtime: string[];
		controls: Record<string, { entry: string; files: string[] }>;
	},
	localControls: readonly string[],
	repeatedControls: readonly string[],
) {
	const target = (file: string) =>
		`shell/hatches/${
			file === "runtime.js"
				? "ui-sdk-runtime.js"
				: file === "control-runtime.js"
				? "ui-sdk-control-runtime.js"
				: file
		}`;
	const rules = (profile: any) =>
		Object.entries(profile.static).map(([name, value]: [string, any]) => {
			const type = value.type === "enum"
				? value.values.map((v: unknown) => JSON.stringify(v)).join(" | ")
				: ({ boolean: "bool", string: "string", number: "number" } as Record<
					string,
					string
				>)[value.type];
			if (!type) throw Error(`Unknown control config type: ${value.type}`);
			return `${JSON.stringify(name)}${
				profile.requiredConfig?.includes(name) ? "" : "?"
			}: ${type}`;
		});
	return `// Generated from the pinned UI SDK control registry.\npackage pronto\n\n#SDKRuntimeFiles: ${
		JSON.stringify(assets.runtime.map(target))
	}\n\n#SDKLocalControl: ${localControls.map(name => JSON.stringify(name)).join(" | ")}\n\n#SDKRepeatedControl: ${repeatedControls.map(name => JSON.stringify(name)).join(" | ")}\n\n#SDKControlName: ${
		Object.keys(profiles).map((name) => JSON.stringify(name)).join(" | ")
	}\n\n#SDKControlProfiles: {\n${
		Object.entries(profiles).map(([name, profile]) => {
			if (!profile.dom) {
				throw Error(`Control ${name} needs a declared DOM profile`);
			}
			return `\t${JSON.stringify(name)}: {tag: ${
				JSON.stringify(profile.tag)
			}, bindingMode: ${
				JSON.stringify(
					profile.state === null
						? "none"
						: profile.state.readOnly
						? "read"
						: "write",
				)
			}, dom: ${JSON.stringify(profile.dom)}, partAttributes: ${
				JSON.stringify(profile.partAttributes ?? {})
			}, targets: ${JSON.stringify(profile.targets ?? {})}, forbiddenParts: ${
				JSON.stringify(profile.forbiddenParts ?? [])
			}, requiredParts: ${
				JSON.stringify(profile.requiredParts ?? [])
			}, interactiveParts: ${
				JSON.stringify(profile.interactiveParts)
			}, modalPart: ${JSON.stringify(profile.modalPart ?? null)}, files: ${
				JSON.stringify(assets.controls[name].files.map(target))
			}, config: close({${rules(profile).join(", ")}})}`;
		}).join("\n")
	}\n}\n`;
}
