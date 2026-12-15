import assert from "node:assert/strict";
import { join } from "node:path";
import { expect, type Page } from "npm:@playwright/test@1.61.1";
import { materializeInteractions } from "../../interaction-components.ts";

const populatedSubmenu =
	`<ui-menu id="recent-files"><ui-menu-trigger><button>Recent files</button></ui-menu-trigger>
<ui-menu-content><ui-menu-sub delay="0"><ui-menu-sub-trigger>Projects</ui-menu-sub-trigger>
<ui-menu-sub-content><ui-menu-item value="project">Last project</ui-menu-item>
<ui-menu-sub delay="0"><ui-menu-sub-trigger>Older</ui-menu-sub-trigger>
<ui-menu-sub-content side="bottom" align="end"><ui-menu-item value="archive">Archive</ui-menu-item></ui-menu-sub-content>
</ui-menu-sub></ui-menu-sub-content></ui-menu-sub></ui-menu-content></ui-menu>`;

const samples = [
	{ family: "menu", fixture: "menu-usage", values: ["rename", "duplicate"] },
	{ family: "menu", fixture: "menu-groups", values: ["pin", "unpin"] },
	{ family: "command", fixture: "command-groups", values: ["pin", "unpin"] },
	{
		family: "command",
		fixture: "command-usage",
		values: ["new-file", "new-folder"],
	},
	{ family: "menu", fixture: "menu-keyboard", values: ["busy"] },
	{
		family: "menu",
		fixture: "populated-submenu",
		values: ["project", "archive"],
	},
];

const localGuides = [
	"drawer",
	"otp-input",
	"field",
	"autocomplete",
	"carousel",
	"resizable",
	"input",
	"tooltip",
	"popover",
	"dialog",
	"alert-dialog",
	"hover-card",
	"toggle",
	"color-picker",
	"tree",
	"tabs",
	"accordion",
	"collapsible",
	"number-input",
	"slider",
	"listbox",
	"segmented-control",
	"password-input",
	"rating",
	"pagination",
	"select",
	"meter",
	"progress",
];

async function guideExample(name: string, heading?: string) {
	const guide = await Deno.readTextFile(
		new URL(
			"../../../omnishell/components/ui-sdk/node_modules/@ui-sdk/web/docs/components/" +
				name + ".md",
			import.meta.url,
		),
	);
	const section = heading
		? guide.split("\n## " + heading + "\n")[1]?.split("\n## ")[0]
		: guide;
	const usage = section && /^`{3}html\n([\s\S]*?)^`{3}/m.exec(section);
	if (!usage) {
		throw Error(
			"Missing pinned HTML example for " + name +
				(heading ? "/" + heading : ""),
		);
	}
	return '<div class="guide-' + name + '">' + usage[1] + "</div>";
}

export async function addUpstreamSnippets(app: string) {
	const screen = join(app, "shell/screens/discover.html");
	const original = await Deno.readTextFile(screen);
	const fixtures = await Promise.all(
		[
			"menu-submenu",
			"menu-modal",
			"basecoat-vertical-tabs",
			"basecoat-link-nav",
			"basecoat-mixed-nav",
			"checkbox-usage",
			"switch-usage",
			"textarea-usage",
			"button-disabled",
			"toggle-disabled",
		].map((name) =>
			Deno.readTextFile(new URL(name + ".html", import.meta.url))
		),
	);
	fixtures.push(
		'<ui-navigation-menu id="library-nav" aria-label="Library links" open-on-hover="false"><ui-navigation-menu-list><ui-navigation-menu-item value="books"><ui-navigation-menu-trigger><button>Books</button></ui-navigation-menu-trigger><ui-navigation-menu-content side="bottom" align="start"><ui-navigation-menu-link><a href="#shelf">On the shelf</a></ui-navigation-menu-link></ui-navigation-menu-content></ui-navigation-menu-item></ui-navigation-menu-list></ui-navigation-menu>',
	);

	const guides =
		(await Promise.all(localGuides.map((name) => guideExample(name)))).join(
			"\n",
		);
	fixtures.push(await guideExample("menubar", "Disabled"));
	await Deno.writeTextFile(
		screen,
		original.replace(
			"</section>",
			() => fixtures.join("\n") + guides + "</section>",
		),
	);
	await materializeInteractions(app);
	for (const { family, fixture, values } of samples) {
		const snippet = fixture === "populated-submenu"
			? populatedSubmenu
			: await Deno.readTextFile(new URL(fixture + ".html", import.meta.url));
		const markup = await Deno.readTextFile(screen);
		await Deno.writeTextFile(
			screen,
			markup.replace("</section>", () => snippet + "</section>"),
		);
		let id = "";
		await assert.rejects(() => materializeInteractions(app), (error) => {
			if (!(error instanceof Error)) return false;
			const match =
				/Unwired ui-(\S+)-item value="([^"]+)" in discover#([\w-]+)\./.exec(
					error.message,
				);
			if (!match || match[1] !== family || match[2] !== values[0]) return false;
			id = match[3];
			return true;
		});
		const commands = Object.fromEntries(
			values.map((
				value,
				i,
			) => [i === 0 ? "pin" : "unpin", { value, target: "pin-machine" }]),
		);
		await Deno.writeTextFile(
			join(app, "booking.cue"),
			"\ncode: surface: interactions: sample_" + fixture.replaceAll("-", "_") +
				": " +
				JSON.stringify({
					kind: "sdk-control",
					control: family,
					screen: "discover",
					element: id,
					commands,
				}) + "\n",
			{ append: true },
		);
		await materializeInteractions(app);
	}
}

export async function checkUpstreamSnippets(
	page: Page,
	read: () => Promise<unknown>,
) {
	for (const guide of localGuides) {
		await expect(
			page.locator(".guide-" + guide + " > [data-package-ready=true]"),
		).toHaveCount(1);
	}
	await expect(
		page.locator(".guide-menubar").getByRole("menuitem", { name: "Share" }),
	).toBeDisabled();
	const otp = page.locator(".guide-otp-input");
	const code = otp.locator("ui-otp-input-control input");
	await code.fill("1234");
	await expect(otp.locator("ui-otp-input-slot")).toHaveText([
		"1",
		"2",
		"3",
		"4",
	]);
	const drawer = page.locator(".guide-drawer");
	await drawer.getByRole("button", { name: "Filters" }).click();
	await expect(drawer.locator("ui-drawer-viewport > ui-drawer-content"))
		.toBeVisible();
	await drawer.getByRole("button", { name: "Done" }).click();
	await expect(drawer.locator("ui-drawer-content")).toBeHidden();
	const nav = page.getByRole("navigation", { name: "Library links" });
	const books = nav.getByRole("button", { name: "Books" });
	await books.press("Enter");
	await expect(books).toHaveAttribute("aria-expanded", "true");
	await expect(nav.getByRole("link", { name: "On the shelf" })).toBeVisible();
	await books.press("Escape");
	await expect(books).toHaveAttribute("aria-expanded", "false");
	const group = page.locator(".guide-input ui-input-group");
	const searchField = group.getByRole("searchbox");
	await searchField.fill("Olinda");
	await group.getByRole("button", { name: "Clear search" }).click();
	await expect(searchField).toHaveValue("");
	await expect(searchField).toBeFocused();
	const color = page.locator(".guide-color-picker ui-color-picker");
	const hex = color.getByRole("textbox", { name: "Hex" });
	await hex.fill("#ff0088");
	await hex.press("Enter");
	await expect(color).toHaveJSProperty("value", "#ff0088");
	const tree = page.getByRole("tree", { name: "Project files" });
	const branch = tree.getByRole("treeitem", { name: "src", exact: true });
	await branch.focus();
	await branch.press("ArrowRight");
	await expect(branch).toHaveAttribute("aria-expanded", "true");
	await branch.press("ArrowRight");
	const leaf = tree.getByRole("treeitem", { name: "index.ts" });
	await expect(leaf).toBeFocused();
	await leaf.press("Enter");
	await expect(leaf).toHaveAttribute("aria-selected", "true");
	const guideTabs = page.locator(".guide-tabs");
	await guideTabs.getByRole("tab", { name: "Password" }).click();
	await expect(guideTabs.getByRole("tab", { name: "Password" }))
		.toHaveAttribute("aria-selected", "true");
	const links = page.getByRole("navigation", { name: "Guide links" });
	const start = links.getByRole("link", { name: "Start" });
	await start.focus();
	await page.keyboard.press("Tab");
	await expect(links.getByRole("link", { name: "Reference" })).toBeFocused();
	const mixed = page.getByRole("navigation", { name: "Guide sections" });
	const navTrigger = mixed.getByRole("button", { name: "Examples" });
	await navTrigger.press("ArrowDown");
	await expect(mixed.getByRole("link", { name: "Forms" })).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(navTrigger).toBeFocused();
	const terms = page.locator("label").filter({
		hasText: "Accept terms and conditions",
	}).getByRole("checkbox");
	const nonmodal = page.locator('ui-menu[modal="false"]').filter({
		has: page.getByRole("button", { name: "Actions", exact: true }),
	}).filter({ hasNot: page.locator("ui-menu-item") });
	const menuButton = nonmodal.getByRole("button");
	await menuButton.click();
	await expect(menuButton).toHaveAttribute("aria-expanded", "true");
	await terms.click();
	await expect(menuButton).toHaveAttribute("aria-expanded", "false");
	await expect(terms).toHaveAttribute("aria-checked", "true");
	await terms.press("Space");
	await expect(terms).toHaveAttribute("aria-checked", "false");
	await terms.press("Space");
	await expect(terms).toHaveAttribute("aria-checked", "true");
	const airplane = page.locator("label").filter({ hasText: "Airplane mode" })
		.getByRole("switch");
	await airplane.click();
	await expect(airplane).toHaveAttribute("aria-checked", "true");
	const message = page.getByRole("textbox", { name: "Message", exact: true });
	await message.fill("line one\nline two");
	await expect(message).toHaveValue("line one\nline two");
	await expect(
		page.locator("ui-button").getByRole("button", {
			name: "Disabled",
			exact: true,
		}),
	).toBeDisabled();
	const pinned = page.locator("ui-toggle[disabled]").getByRole("button", {
		name: "Pin",
		exact: true,
	});
	await expect(pinned).toBeDisabled();
	await expect(pinned).toHaveAttribute("aria-pressed", "true");
	const tabs = page.locator("#account-tabs");
	const profile = tabs.getByRole("tab", { name: "Profile" });
	const notifications = tabs.getByRole("tab", { name: "Notifications" });
	await profile.press("ArrowDown");
	await expect(notifications).toBeFocused();
	await expect(tabs.getByRole("tabpanel", { name: "Notifications" }))
		.toBeVisible();
	await notifications.press("ArrowUp");
	await expect(profile).toBeFocused();
	await expect(tabs.getByRole("tabpanel", { name: "Profile" })).toBeVisible();
	const actions = page.locator("ui-menu").filter({
		has: page.locator('ui-menu-item[value="rename"]'),
	}).getByRole("button", { name: "Actions" });
	await actions.press("ArrowDown");
	await page.keyboard.press("Enter");
	await expect.poll(read).toBe("on");
	await actions.click();
	await page.getByRole("menuitem", { name: "Duplicate", exact: true }).click();
	await expect.poll(read).toBe("off");
	const grouped = page.getByRole("button", { name: "Grouped files" });
	await grouped.press("ArrowDown");
	await expect(
		page.getByRole("group", { name: "Projects", exact: true }).getByRole(
			"menuitem",
		),
	).toBeFocused();
	await page.keyboard.press("Enter");
	await expect.poll(read).toBe("on");
	await grouped.press("ArrowDown");
	await page.keyboard.press("ArrowDown");
	await expect(
		page.getByRole("group", { name: "Settings", exact: true }).getByRole(
			"menuitem",
		),
	).toBeFocused();
	await page.keyboard.press("Enter");
	await expect.poll(read).toBe("off");
	const search = page.getByRole("combobox", { name: "Grouped commands" });
	const paletteRoot = page.locator("ui-command").filter({ has: search });
	await search.fill("Unpin");
	await expect(paletteRoot.locator("ui-command-group").first()).toBeHidden();
	await expect(paletteRoot.locator("ui-command-separator")).toBeHidden();
	await search.fill("");
	await expect(paletteRoot.getByRole("group", { name: "Projects" }))
		.toBeVisible();
	await paletteRoot.getByText("Pin project", { exact: true }).click();
	await expect.poll(read).toBe("on");
	await search.fill("Unpin");
	await search.press("Enter");
	await expect.poll(read).toBe("off");
	const emptyMenu = page.locator("ui-menu").filter({
		has: page.getByRole("button", { name: "File", exact: true }),
	});
	await emptyMenu.getByRole("button").press("ArrowDown");
	await page.keyboard.press("ArrowRight");
	await expect(emptyMenu.locator("ui-menu-sub-trigger")).toHaveAttribute(
		"aria-expanded",
		"true",
	);
	await page.keyboard.press("Escape");
	await expect(emptyMenu.locator("ui-menu-sub-trigger")).toBeFocused();
	await page.keyboard.press("Escape");
	await expect.poll(read).toBe("off");
	const recent = page.getByRole("button", {
		name: "Recent files",
		exact: true,
	});
	await recent.press("ArrowDown");
	await page.keyboard.press("ArrowRight");
	await expect(page.getByRole("menuitem", { name: "Last project" }))
		.toBeFocused();
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("ArrowRight");
	await expect(page.getByRole("menuitem", { name: "Archive", exact: true }))
		.toBeFocused();
	const archivePanel = page.locator("ui-menu-sub-content").filter({
		has: page.locator('ui-menu-item[value="archive"]'),
	}).last();
	await expect(archivePanel).toHaveAttribute("data-align", "end");
	await expect(archivePanel).toHaveAttribute("data-side", /^(top|bottom)$/);
	await page.keyboard.press("ArrowLeft");
	await expect(page.getByRole("menuitem", { name: "Older", exact: true }))
		.toBeFocused();
	await expect.poll(read).toBe("off");
	await page.keyboard.press("ArrowUp");
	await page.keyboard.press("Enter");
	await expect.poll(read).toBe("on");
	await expect(recent).toHaveAttribute("aria-expanded", "false");
	await recent.click();
	await page.getByRole("menuitem", { name: "Projects", exact: true }).hover();
	await page.getByRole("menuitem", { name: "Older", exact: true }).hover();
	await page.getByRole("menuitem", { name: "Archive", exact: true }).click();
	await expect.poll(read).toBe("off");
	await expect(recent).toHaveAttribute("aria-expanded", "false");
	const input = page.getByRole("combobox", {
		name: "Search commands",
		exact: true,
	});
	const palette = page.locator("ui-command").filter({ has: input });
	await input.fill("no such command");
	await expect(palette.getByText("No commands found.")).toBeVisible();
	await expect.poll(read).toBe("off");
	await input.fill("New file");
	await expect(palette.getByText("No commands found.")).toHaveCount(0);
	await input.press("Enter");
	await expect.poll(read).toBe("on");
	await input.fill("New folder");
	await palette.getByRole("option", { name: "New folder" }).click();
	await expect.poll(read).toBe("off");
	const trigger = page.getByRole("button", { name: "Status", exact: true });
	await trigger.press("ArrowDown");
	const item = page.getByRole("menuitem", { name: /Do not disturb/ });
	await expect(item.locator("span")).toHaveText("Notifications are muted");
	await page.keyboard.press("Enter");
	await expect.poll(read).toBe("on");
	await trigger.click();
	await item.locator("span").click();
	await expect.poll(read).toBe("off");
}
