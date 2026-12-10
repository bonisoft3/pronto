import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { compileAuthorization, opaCommand } from "../rego.ts";

export async function compileDrive(directory: string) {
	await compileAuthorization(directory, { rebuildBuiltin: true });
	const { success, stdout, stderr } = await opaCommand(directory, [
		"eval",
		"--fail",
		"--format=raw",
		"--data",
		"authorization/drive.rego",
		"data.pronto.drive.role_order",
	]).output();
	if (!success) throw new Error(new TextDecoder().decode(stderr));
	const order: unknown = JSON.parse(new TextDecoder().decode(stdout));
	if (
		!Array.isArray(order) ||
		order.length !== 3 ||
		!["owner", "reader", "writer"].every((role) => order.includes(role))
	) {
		throw new Error(
			"Drive role order must contain owner, writer and reader once each",
		);
	}
	await Deno.writeTextFile(
		join(directory, "roles.json"),
		JSON.stringify(order) + "\n",
	);
}

if (import.meta.main) {
	await compileDrive(fileURLToPath(new URL(".", import.meta.url)));
}
