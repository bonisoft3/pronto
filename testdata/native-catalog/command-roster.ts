import { expect, type Page } from "npm:@playwright/test@1.61.1";

const dialogs = ["dialog", "alert-dialog"];
const menu = (id: string) =>
	`<ui-menu id="${id}"><ui-menu-trigger><button>Open ${id}</button></ui-menu-trigger><ui-menu-content hidden><ui-menu-item id="${id}-pin" value="pin" ${
		id === "view-tools" ? 'close-on-select="true"' : ""
	}>Pin</ui-menu-item></ui-menu-content></ui-menu>`;

const basecoatFixtures = await Promise.all(
	["popover", "sheet", "command-search", "checkable-menu"].map((name) =>
		Deno.readTextFile(new URL("basecoat-" + name + ".html", import.meta.url))
	),
);

export const commandRosterMarkup = `
${basecoatFixtures.join("")}
<button type="button" commandfor="bc-sheet" command="show-modal">Open actions sheet</button>
<ui-drawer id="sdk-drawer"><ui-drawer-trigger><button>Open sdk-drawer</button></ui-drawer-trigger><ui-drawer-viewport><ui-drawer-content hidden><ui-drawer-title>Edit profile</ui-drawer-title><ui-drawer-close action id="sdk-drawer-pin"><button>Save Changes</button></ui-drawer-close></ui-drawer-content></ui-drawer-viewport></ui-drawer>
<button class="btn" type="button" shortcut="alt+p" id="bc-button">Pin</button>
<div class="button-group" id="bc-group"><button class="btn" type="button" id="bc-group-pin">Pin</button></div>
<ui-field-group id="sdk-group"><button type="button" id="group-pin">Pin group</button></ui-field-group>
<ui-field-set id="sdk-set"><fieldset><legend>Fields</legend><button type="button" id="set-pin">Pin set</button></fieldset></ui-field-set>
<ui-toolbar id="sdk-bar"><ui-toolbar-button><button id="toolbar-pin" type="button">Pin</button></ui-toolbar-button></ui-toolbar>
<div class="menubar" role="menubar" id="bc-bar"><div><button role="menuitem" aria-controls="bc-bar-menu">Roster file</button><div role="menu" data-popover id="bc-bar-menu"><button role="menuitem" id="bc-bar-pin">Pin</button></div></div></div>
<ui-menubar id="sdk-menubar">${menu("edit-tools")}${
	menu("view-tools")
}</ui-menubar>
<ui-command id="sdk-palette"><ui-command-input><input aria-label="SDK palette"></ui-command-input><ui-command-list><ui-command-item id="sdk-run" value="pin" keywords="bookmark,save"><ui-command-item-icon><svg aria-hidden="true" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/></svg></ui-command-item-icon><ui-command-item-text>Profile</ui-command-item-text></ui-command-item></ui-command-list></ui-command>
${
	dialogs.map((family) =>
		`<button type="button" commandfor="bc-${family}" command="show-modal">Open bc-${family}</button>
<dialog class="${family}" id="bc-${family}"><div><footer><button type="button" id="bc-${family}-pin">Pin</button><button type="button" commandfor="bc-${family}" command="close">Close</button></footer></div></dialog>
<ui-${family} id="sdk-${family}"><ui-${family}-trigger${
			family === "dialog" ? ' shortcut="mod+k"' : ""
		}><button>Open sdk-${family}${
			family === "dialog" ? "<ui-dialog-shortcut></ui-dialog-shortcut>" : ""
		}</button></ui-${family}-trigger><ui-${family}-content hidden><ui-${family}-title>Confirm</ui-${family}-title>${family === "alert-dialog" ? '<ui-alert-dialog-close><button>Cancel pin</button></ui-alert-dialog-close><ui-alert-dialog-close action value="deploy"><button>Confirm deployment</button></ui-alert-dialog-close>' : ""}<ui-${family}-close action ${family === "alert-dialog" ? 'value="confirm"' : `id="sdk-${family}-pin"`}><button>Pin and close</button></ui-${family}-close></ui-${family}-content></ui-${family}>`
	).join("")
}`;

const controls = [
	["basecoat", "popover", "bc-popover", "bc-popover-pin"],
	["basecoat", "drawer", "bc-sheet", "bc-sheet-pin"],
	["sdk", "drawer", "sdk-drawer", "sdk-drawer-pin"],
	["basecoat", "button", "bc-button", "bc-button"],
	["basecoat", "button-group", "bc-group", "bc-group-pin"],
	["sdk", "field-set", "sdk-set", "set-pin"],
	["sdk", "field-group", "sdk-group", "group-pin"],
	["sdk", "toolbar", "sdk-bar", "toolbar-pin"],
	["basecoat", "menubar", "bc-bar", "bc-bar-pin"],
	["sdk", "menu", "edit-tools", "edit-tools-pin"],
	["basecoat", "command", "bc-palette", "bc-palette-items-1-1"],
	["sdk", "command", "sdk-palette", "sdk-run"],
	...dialogs.flatMap((family) =>
		["basecoat", "sdk"].map((lib) => {
			const id = (lib === "sdk" ? "sdk-" : "bc-") + family;
			return [lib, family, id, id + "-pin"];
		})
	),
];

export const commandRosterCue = controls.map(([lib, control, id, source]) => {
	const output = lib === "sdk" && [...dialogs, "drawer"].includes(control)
		? `,output:{table:"booking",id:"main",field:"${
			control === "drawer"
				? "drawer_opened"
				: control === "dialog"
				? "opened"
				: "alert_opened"
		}"}`
		: "";
	const commands = id === "sdk-alert-dialog"
		? `pin:{value:"confirm",target:"pin-machine"},deploy:{value:"deploy",target:"deploy-machine",completion:{success:"done",failure:"error"}}`
		: `pin:{source:"${source}",target:"pin-machine"}`;
	return `surface: interactions: ${
		id.replaceAll("-", "_")
	}: {kind:"${lib}-control",control:"${control}",screen:"discover",element:"${id}",commands:{${commands}}${output}}`;
}).join("\n") + `
surface: interactions: project_settings: {kind:"basecoat-control",control:"dropdown-menu",screen:"discover",element:"bc-project-menu",commands:{
 pin:{source:"bc-project-menu-items-1",target:"pin-machine"}
 unpin:{source:"bc-project-menu-items-2-2",target:"pin-machine"}
}}`;

export async function checkCommandRoster(
	page: Page,
	read: () => Promise<unknown>,
) {
	let pinned = false;
	async function toggled() {
		pinned = !pinned;
		await expect.poll(read).toBe(pinned ? "on" : "off");
	}
	const settings = page.getByRole("button", { name: "Project settings" });
	await settings.press("ArrowDown");
	await page.keyboard.press("Enter");
	await toggled();
	await settings.click();
	await expect(page.getByRole("menuitemcheckbox", { name: "Pin project" }))
		.toBeChecked();
	await page.getByRole("menuitemradio", { name: "By date" }).getByText(
		"By date",
	).click();
	await toggled();
	await settings.click();
	await expect(page.getByRole("menuitemradio", { name: "By date" }))
		.toBeChecked();
	await expect(page.getByRole("menuitemradio", { name: "By name" })).not
		.toBeChecked();
	await page.keyboard.press("Escape");
	for (
		const id of [
			"bc-button",
			"bc-group-pin",
			"toolbar-pin",
			"group-pin",
			"set-pin",
		]
	) {
		await page.locator("#" + id).press("Enter");
		await toggled();
	}
	await page.locator("#bc-bar > div > button").press("ArrowDown");
	await page.keyboard.press("Enter");
	await toggled();
	const edit = page.locator("#edit-tools button");
	const view = page.locator("#view-tools button");
	await edit.press("ArrowRight");
	await expect(view).toBeFocused();
	await view.press("ArrowLeft");
	await expect(edit).toBeFocused();
	await edit.press("ArrowDown");
	await page.locator("#edit-tools-pin").click();
	await toggled();
	for (const label of ["Basecoat palette", "SDK palette"]) {
		const input = page.locator("input").and(
			page.getByLabel(label, { exact: true }),
		);
		if (label === "SDK palette") {
			await expect(page.locator("#sdk-palette ui-command-list")).toHaveAttribute("data-has-icons", "");
			await expect(page.locator("#sdk-run")).toHaveAccessibleName("Profile");
			const text = page.locator("#sdk-run ui-command-item-text");
			await input.fill("prf");
			await expect(text.locator("mark")).toHaveText(["Pr", "f"]);
			await expect(text).toHaveText("Profile");
		}
		await input.fill("bookmark");
		if (label === "Basecoat palette") {
			const palette = page.locator("#bc-palette");
			await expect(
				palette.getByRole("group", { name: "Projects" }).getByRole("option"),
			).toHaveText("Pin");
			await expect(palette.getByText("Archive")).toHaveAttribute(
				"aria-hidden",
				"true",
			);
		} else {
			await expect(page.locator("#sdk-run mark")).toHaveCount(0);
			await expect(page.locator("#sdk-run")).toBeVisible();
		}
		await expect(input).toHaveValue("bookmark");
		await input.press("Enter");
		await toggled();
	}
	for (
		const [trigger, source] of [["Open popover", "bc-popover-pin"], [
			"Open actions sheet",
			"bc-sheet-pin",
		], ["Open sdk-drawer", "sdk-drawer-pin"]]
	) {
		const open = page.getByRole("button", { name: trigger, exact: true });
		await open.click();
		await page.keyboard.press("Escape");
		await expect(open).toBeFocused();
		await expect.poll(read).toBe(pinned ? "on" : "off");
		await open.click();
		const action = source === "sdk-drawer-pin"
			? page.locator("#sdk-drawer-pin button")
			: page.locator("#" + source);
		await action.press("Enter");
		await toggled();
		if (source === "sdk-drawer-pin") {
			await expect(page.locator("ui-drawer-content").filter({ has: action }))
				.toBeHidden();
		} else {
			await expect(action).toBeVisible();
			await action.click();
			await toggled();
			await page.keyboard.press("Escape");
		}
	}
	await page.keyboard.press("Alt+p");
	await toggled();
	const beforeDismissal = await read();
	const shortcut = page.locator("ui-dialog-shortcut");
	await expect(shortcut).toContainText(/K/i);
	await page.locator("#bc-button").focus();
	await page.keyboard.press("ControlOrMeta+k");
	await expect(page.locator("#sdk-dialog ui-dialog-content")).toBeVisible();
	await page.keyboard.press("Alt+p");
	await page.keyboard.press("Escape");
	await expect(page.locator("#sdk-dialog ui-dialog-content")).toBeHidden();
	await expect.poll(read).toBe(beforeDismissal);
	const palette = page.locator("#sdk-palette");
	await palette.locator("ui-command-item").evaluate((item) =>
		item.addEventListener("select", (e) => e.preventDefault(), { once: true })
	);
	await palette.locator("input").press("Enter");
	await expect.poll(read).toBe(beforeDismissal);
	for (const family of dialogs) {
		await page.getByRole("button", { name: "Open bc-" + family, exact: true })
			.click();
		await page.locator("#bc-" + family + "-pin").click();
		await toggled();
		await page.locator("#bc-" + family).getByRole("button", {
			name: "Close",
			exact: true,
		}).click();
		await page.getByRole("button", { name: "Open sdk-" + family, exact: true })
			.click();
		await page.locator("#sdk-" + family).getByRole("button", {name: "Pin and close"}).click();
		await toggled();
		await expect(page.locator("#sdk-" + family + " ui-" + family + "-content"))
			.toBeHidden();
	}
	await page.keyboard.press("Alt+p");
	await toggled();
}
