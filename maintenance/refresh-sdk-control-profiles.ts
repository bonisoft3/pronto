import { localControls, repeatedControls } from "../../omnishell/components/ui-sdk/src/native-controls.js";
import { fileURLToPath } from "node:url";

import { controlProfilesCue } from "../sdk-control-profiles.ts";

if (import.meta.main) {
	const { controlProfiles } = await import(
		"../../omnishell/components/ui-sdk/src/control-profiles.js"
	);
	const path = fileURLToPath(
		new URL("../sdk-control-profiles.cue", import.meta.url),
	);
	const assets = JSON.parse(
		await Deno.readTextFile(
			new URL(
				"../../omnishell/components/ui-sdk/asset-manifest.json",
				import.meta.url,
			),
		),
	);
	const expected = controlProfilesCue(controlProfiles, assets, localControls, repeatedControls);
	if (Deno.args.includes("--check")) {
		if (await Deno.readTextFile(path) !== expected) {
			throw Error(
				"SDK control profiles changed; run deno run -A plugins/pronto/maintenance/refresh-sdk-control-profiles.ts",
			);
		}
	} else await Deno.writeTextFile(path, expected);
}
