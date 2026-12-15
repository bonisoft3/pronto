import { expect, type Page } from "npm:@playwright/test@1.61.1";

export const layoutMarkup =
	`<div class="carousel" style="width:200px"><ul tabindex="0"><li>First photo</li><li>Second photo</li></ul><button type="button" aria-label="Previous photo">Previous</button><button type="button" aria-label="Next photo">Next</button></div>
<div class="resizable" id="split"><div>Filters</div><div role="separator" aria-label="Panel width"></div><div>Results</div></div>`;

export async function checkLayout(page: Page) {
	const track = page.locator(".carousel > ul");
	await expect(page.getByRole("button", { name: "Previous photo" }))
		.toBeDisabled();
	await track.press("ArrowRight");
	await expect.poll(() => track.evaluate((el) => el.scrollLeft))
		.toBeGreaterThan(0);
	await expect(page.getByRole("button", { name: "Next photo" })).toBeDisabled();
	const divider = page.getByRole("separator", { name: "Panel width" });
	await divider.press("Home");
	await expect(page.locator(".resizable > :first-child")).toHaveAttribute(
		"inert",
		"",
	);
	await divider.press("ArrowRight");
	await expect(divider).toHaveAttribute("aria-valuenow", "5");
	await expect(page.locator(".resizable > :first-child")).not.toHaveAttribute(
		"inert",
		"",
	);
}

export const choicesMarkup =
	`<div class="command" id="file-commands"><header><input aria-label="Find command"></header><div role="listbox"><button type="button" role="option">Print</button><button type="button" role="option">Export</button></div></div>
<div class="combobox" id="station-choice"><button type="button" aria-haspopup="listbox"><span data-value data-placeholder="Choose station">Choose station</span></button><div data-popover aria-hidden="true"><input role="combobox" aria-label="Find station"><div role="listbox"><div role="option" data-value="luz">Luz</div></div></div><input type="hidden"></div>
<div class="select" id="room-choice"><button type="button" aria-label="Room"><span>Choose</span></button><div data-popover><div role="listbox"><div role="option" data-value="suite"><strong>Suite</strong></div></div></div><input type="hidden"></div>`;

export async function checkChoices(page: Page) {
	const station = page.locator("#station-choice");
	await station.getByRole("button").click();
	await expect(station.getByRole("combobox")).toBeFocused();
	await station.getByRole("option", { name: "Luz" }).click();
	await expect(station.getByRole("button")).toHaveAccessibleName("Luz");
	await expect(station.getByRole("button")).toBeFocused();
	const search = page.getByRole("textbox", { name: "Find command" });
	await search.fill("Export");
	await expect(page.locator("#file-commands [role=option]").first())
		.toHaveAttribute(
			"aria-hidden",
			"true",
		);
	await expect.poll(() => search.getAttribute("aria-activedescendant")).toBe(
		await page.locator("#file-commands [role=option]").last().getAttribute(
			"id",
		),
	);
	await page.locator("#file-commands [role=listbox]").evaluate((list) => {
		const item = list.ownerDocument.createElement("button");
		item.type = "button";
		item.setAttribute("role", "option");
		item.textContent = "Archive";
		item.id = "archive-command";
		list.append(item);
	});
	await search.fill("Archive");
	await expect(search).toHaveAttribute(
		"aria-activedescendant",
		"archive-command",
	);
	const root = page.locator("#room-choice");
	await root.getByRole("combobox").click();
	await root.getByRole("option", { name: "Suite" }).click();
	await expect(root.locator("input[type=hidden]")).toHaveValue("suite");
	await expect(root.locator("button > span")).toHaveText("Suite");
	await expect(root.locator("button strong")).toHaveCount(0);
}

export const dialogsMarkup =
	`<button type="button" commandfor="test-drawer" command="show-modal">Open drawer</button><dialog class="drawer" id="test-drawer"><div><button autofocus>Inside drawer</button></div></dialog><button type="button" commandfor="test-sheet" command="show-modal">Open sheet</button><dialog class="sheet" id="test-sheet"><div><button autofocus>Inside sheet</button></div></dialog>`;

export async function checkDialogs(page: Page) {
	for (const kind of ["drawer", "sheet"]) {
		const trigger = page.getByRole("button", { name: "Open " + kind });
		await trigger.click();
		await expect(page.locator("#test-" + kind)).toHaveAttribute(
			"data-drawer-initialized",
			"true",
		);
		await expect(page.getByRole("button", { name: "Inside " + kind }))
			.toBeFocused();
		await page.keyboard.press("Escape");
		await expect(page.locator("#test-" + kind)).not.toHaveAttribute("open", "");
		await expect(trigger).toBeFocused();
	}
}

export const menusMarkup =
	`<nav class="navigation-menu"><ul><li><button>Browse</button><div data-popover><button id="browse-item">Browse all</button></div></li></ul></nav><div class="menubar" role="menubar"><div><button role="menuitem" aria-controls="menu-File">File</button><div role="menu" data-popover id="menu-File"><button role="menuitem">Action</button></div></div><div><button role="menuitem" aria-controls="menu-View">View</button><div role="menu" data-popover id="menu-View"><button role="menuitem">Action</button></div></div><div><button role="menuitem" aria-controls="menu-Edit">Edit</button><div role="menu" data-popover id="menu-Edit"><button role="menuitem">Action</button></div></div></div>` +
	'<div class="menubar" role="menubar" id="jumps">' +
	["Start", "Middle", "Finish"].map((name) =>
		`<div><button role="menuitem" aria-controls="jump-${name}">${name}</button><div role="menu" data-popover id="jump-${name}"><button role="menuitem">Choose</button></div></div>`
	).join("") + "</div>";

export async function checkMenus(page: Page) {
	const browse = page.getByRole("button", { name: "Browse", exact: true });
	await browse.press("ArrowDown");
	const item = page.locator("#browse-item");
	await expect(item).toBeFocused();
	const animation = await item.evaluateHandle((el) =>
		el.animate([{ opacity: 1 }, { opacity: 1 }], 60000)
	);
	await item.press("Escape");
	await expect(browse).toBeFocused();
	expect(await animation.evaluate((a) => a.playState)).toBe("running");
	await animation.evaluate((a) => a.cancel());
	const file = page.getByRole("menuitem", { name: "File", exact: true });
	const edit = page.getByRole("menuitem", { name: "Edit", exact: true });
	const start = page.getByRole("menuitem", { name: "Start" });
	const finish = page.getByRole("menuitem", { name: "Finish" });
	await start.press("ArrowLeft");
	await expect(start).toBeFocused();
	await start.evaluate((node) => {
		node.closest(".menubar")!.addEventListener("focusin", () => {
			const count = Number(node.getAttribute("data-focus-count") || 0);
			node.setAttribute("data-focus-count", String(count + 1));
		});
	});
	await start.press("ArrowRight");
	await expect(finish).toBeFocused();
	await expect(start).toHaveAttribute("data-focus-count", "1");
	const view = page.getByRole("menuitem", { name: "View", exact: true });
	await file.evaluate((node) =>
		node.closest(".menubar")!.setAttribute("dir", "rtl")
	);
	await file.press("ArrowRight");
	await expect(edit).toBeFocused();
	await edit.press("ArrowLeft");
	await expect(file).toBeFocused();
	await file.evaluate((node) =>
		node.closest(".menubar")!.removeAttribute("dir")
	);
	await view.evaluate((node) => node.setAttribute("disabled", ""));
	await file.press("ArrowRight");
	await expect(edit).toBeFocused();
	await edit.press("ArrowDown");
	await expect(page.locator("#menu-Edit")).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(edit).toBeFocused();
	await expect(edit).toHaveAttribute("aria-expanded", "false");
}
