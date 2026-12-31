# Tab interaction components

Pronto packages an editable combobox, a grouped toggle multiselect, and a token editor with mentions. Their
options, interaction state and bound output are **tab-local**. This is a small
headless component package, not an SSR, durable-state or complete widget library.
The normal Omnishell store and restricted machine interpreter run the selection controls. The token editor adds a trusted SDK inner loop described below.
There is no application store, bootstrap, query factory or DOM adapter to write.

## Connecting a command to a screen machine

A command delivers one activation to a machine on the same screen. Give the machine a stable ID. For a Vercel button, use the ID of the
`ui-button` element as the source. Menus and command palettes can instead
use an item's upstream `value`. For example, `commands: rename: {value:
"rename", target: "file-machine"}` sends `command-rename` to the machine.
The value is local to the component. Existing `source` declarations still use
screen IDs.

On a Vercel-enabled screen, paste the component HTML and run `sayt build`. For these
two profiles the build reports each missing action in turn, with the screen,
component ID and item value. Add the command map to an interaction for that
component and rerun. A disabled item needs no command. For a menu item
whose only action is dismissal, declare `close-on-select="true"` explicitly.
Place a `ui-menu-sub` inside `ui-menu-content` or another `ui-menu-sub-content`.
Its direct children are `ui-menu-sub-trigger` and `ui-menu-sub-content`, in
that order. The SDK handles hover, arrow keys, Escape and focus return.
Set `delay` on the menu or submenu for pointer opening. Declare leaf commands
on the outer menu and give each action item a unique `value` across its
whole menu tree. An empty submenu and its trigger need no command metadata.
Labels and static spans are supported in item and submenu-trigger text.
Palettes can place a text-only `ui-command-empty` between the search field
and list. A standalone SDK import in a guide snippet is packaged with its
control on the opted-in screen.

Basecoat dropdowns and context menus accept a `div` or `button` with `role="menuitem"`
as a command source. For `control: "context-menu"`, place a focusable
`div tabindex="0"` or a button followed by a
`[role=menu][popover=manual]` directly inside `.context-menu`. Right-click
or Shift+F10 opens it.

```cue
surface: interactions: {
	pinbutton: {
		kind: "sdk-control", control: "button", screen: "home", element: "pin-button"
		commands: pin: {source: "pin-button", target: "pin-machine"}
	}
	options: {
		kind: "basecoat-control", control: "dropdown-menu", screen: "home", element: "options"
		commands: pin: {source: "pin-item", target: "pin-machine"}
	}
}
```

The same command map works with these library-native compositions.

| Composition | Basecoat source | Vercel source |
| --- | --- | --- |
| Buttons and groups | A `button.btn` root or a direct button in `.button-group`. Declare `button` or `button-group` explicitly. Ordinary styled buttons need no interaction declaration. | The button inside `ui-toolbar-button`, a direct button inside `ui-field-group`, or a button directly inside the native `fieldset` wrapped by `ui-field-set`. Use `type="button"` inside a form. |
| Menubar | The action item inside a trigger’s local menu panel. An arrow-key policy can coexist with commands. | A `ui-menubar` contains individual `ui-menu` roots. Declare each command on the menu that owns its item. |
| Searchable commands | An option inside the list of a `.command` palette. Basecoat’s Enter handler activates the highlighted item. | A `ui-command-input` wrapping an input and a `ui-command-list` with uniquely valued text items, either direct or in a `ui-command-group`. Bind the item by its value or source ID. Search and highlight are transient. The SDK lets an item cancel its native `select` event before the palette emits `action`. |
| Dialog, alert dialog, drawer and sheet | A plain action button in the dialog, or inside the first content element of `dialog.drawer` or `dialog.sheet`. Native invokers can open and close the dialog separately. | Put the source ID and native `action` attribute on `ui-dialog-close`, `ui-alert-dialog-close` or `ui-drawer-close`. The existing popup row binding tracks open state. Dismissing with Escape fires no confirmation command. |

A Basecoat popover also accepts a plain command button inside its direct `[data-popover]` panel. The trigger opens the panel. Nested components own their own actions.

Basecoat tabs and accordions can bind their selected panel to a row and declare commands on plain buttons inside panel content. Changing the selected tab or opening a disclosure updates its row. Activating a content button sends its command.

Basecoat dropdown, context menu and menubar commands accept `menuitemcheckbox` and `menuitemradio` buttons or divs. Basecoat updates the local checked state and radio group. The named command delivers the activation to the machine.

Search terms belong in the native markup. Basecoat command options accept `data-keywords="bookmark, save"`, including inside a group. Vercel command items accept `keywords="bookmark,save"`. Either can match a synonym and run the existing command with Enter. To highlight fuzzy matches in Vercel, wrap the plain label in `ui-command-item-text`. The SDK owns the generated `mark` elements inside that label. A Vercel palette accepts the native named filters `fuzzy` (default), `contains` and `startsWith`.

Vercel menus and command palettes accept static groups with an optional leading group label, and separators between groups. Grouping preserves the command values across the entire menu or palette. An item may contain a native `ui-menu-item-icon` or `ui-command-item-icon` with static decorative SVG geometry. The SDK handles icon spacing and the optional `mirror` attribute. Labels, icons and separators need no metadata. Filtering a palette hides groups with no matches.

The Vercel Command guide’s **Build Your Own** example defines new custom-element names with `createParts`. Custom-element registration is outside the app catalog. Use the registered `ui-command` parts for app palettes.

Vercel menu content and submenu content accept the same placement attributes as other anchored overlays, including `side`, `align`, numeric offsets and collision padding. The SDK reports the resolved placement on the open panel. A nonmodal menu may have empty content. Clicking another control dismisses the menu and activates that control on the same click.

For a row with a `pin` field seeded to `off`, the target can be:

```html
<div id="pin-machine" data-live="booking" data-filter="id=eq.main"
     data-machine='{"field":"pin","initial":"off","states":{"off":{"on":{"command-pin":"on"}},"on":{"on":{"command-pin":"off"}}}}'></div>
```

Each accepted pointer or keyboard activation delivers a payload-free
`command-pin` event directly to this region. The machine owns the row update.
Restoring a row or remounting the screen does not issue a command. Canceling
the source event or disposing the mount before delivery drops the pending
activation. The compiler checks source ownership and requires a handler for
the named command. Sources and targets must be static screen elements outside
repeated row templates.

### Screen shortcuts

Put `shortcut="mod+k"` on a Vercel `ui-dialog-trigger` that wraps a button. An optional `ui-dialog-shortcut` inside the button displays the platform keys. The same attribute on a native button, including a Basecoat button, activates its ordinary click action.

On a Vercel palette item, `<ui-command-item value="profile" shortcut="mod+p">Profile<ui-command-shortcut></ui-command-shortcut></ui-command-item>` runs the command bound to `profile`. The shortcut works while the palette is shown, including when its search hides that item or its group. The query stays in place. Keyboard activation uses the same cancelable selection, pending state and machine outcome as choosing the item directly.

Use a letter or digit with Control, Meta or Alt, optionally with Shift. `mod` resolves to Command on Apple platforms and Control elsewhere. Generation rejects shortcuts that overlap on either platform, including aliases and reordered modifiers. Static controls on different screens can reuse a chord. Held screens release their shortcuts and acquire them again when shown. Hidden, disabled and inert targets, canceled events, key repeats and IME composition do not activate a button.

### Command completion

A transition that only changes the machine row succeeds when the store accepts its write. A guard that declines the event produces a declined outcome. Existing commands such as `pin` need only their source and target.

A command that starts an effect, timer or state-scoped observer declares the two machine states that settle the invocation. The build resolves the source and target and emits the declared mapping. Run `omnishell check markup .` after `sayt build`. It checks the emitted command against its machine, following relative targets, raised events and immediate transitions. A missing mapping is a lint error even when generation succeeds.

```cue
commands: deploy: {
    value: "deploy", target: "deployment-machine"
    completion: {success: "deployed", failure: "failed"}
}
```

For example, `command-deploy` can enter `sending` and issue a store effect. The machine handles its `sync_ack` by entering `deployed` and its `refused` by entering `failed`. The terminal tracks the originating invocation through its writes and continuations. A second command to the same chart is declined while the mapped invocation is pending. The failure state can handle `command-deploy` again for a retry. Row replacement, an unrelated transition that supersedes the pending state, or the end of the chart lifetime cancels the receipt. Within the same chart lifetime, an accepted write still runs its effects and the chart receives their acknowledgements or refusals. Restoring a row issues no component command.

When a native action offers `waitUntil`, the adapter registers the receipt during event dispatch. A Vercel command item stays busy and suppresses repeat activation until settlement. Basecoat buttons use the same command declaration and machine outcomes. A mounted component emits `commandoutcome` with `command` and `status` (`succeeded`, `failed`, `declined` or `canceled`). Application state belongs in the machine row.

### Confirmation in Jessie

The SDK example awaits `confirm()` and then edits the selected project. In Jessie, keep the pending project ID in the machine row, bind the alert dialog's open state to a row, and send the affirmative answer to the machine. The project ID tells the machine which project the user agreed to edit, even after restoring the question.

```html
<ui-alert-dialog id="remove-project">
  <ui-alert-dialog-trigger><button>Remove project</button></ui-alert-dialog-trigger>
  <ui-alert-dialog-content hidden>
    <ui-alert-dialog-title>Remove this project?</ui-alert-dialog-title>
    <ui-alert-dialog-close><button>Cancel</button></ui-alert-dialog-close>
    <ui-alert-dialog-close action value="confirm"><button>Remove</button></ui-alert-dialog-close>
  </ui-alert-dialog-content>
</ui-alert-dialog>
```

```cue
surface: interactions: remove_project: {
	kind: "sdk-control", control: "alert-dialog"
	screen: "projects", element: "remove-project"
	output: {table: "project_settings", id: "main", field: "confirm_open"}
	commands: remove: {value: "confirm", target: "project-machine"}
}
```

The target must handle `command-remove`. If removing the project starts deferred work, declare the target's success and failure states under `commands.remove.completion`. Cancel closes the question. Restoring the boolean row field to `"true"` shows it again. Only activating the affirmative action sends the command. A value used as a command source must identify one close part in its dialog or drawer.

## Start with a working control

For a searchable select, combobox, tag picker or grouped multiple selection,
start with this package before writing event listeners. The declaration below,
placement markers and CSS are the authoring surface; the generated handlers
are not customization points. Read the binding and styling sections together.
An option template changes presentation; it does not wire the selected value
into the rest of the app. Use the bound output row in the app's normal query or
pure transformation to filter results and compute summaries.

The [[../testdata/native-catalog/program.cue|catalog fixture]] declares both libraries on a screen. Reuse the contract, then choose your own visual
composition. Do not synchronize DOM attributes or text back into application
state with a parallel `ui.js` event layer.

Keep schema imports and the compiler on the same Pronto revision. A source
checkout containing this feature cannot compile an app against an older
published schema that lacks `surface.interactions`. Follow the
[[monorepo|monorepo wiring]] for a source checkout, or use a published revision
that includes the contract for all resolved packages. A successful browser
bundle does not replace generation, identity and lint gates.

## Authoring with a native library

To keep generated IDs, ownership and machine wiring out of your edits, use the existing screen `markup` field with `vercel: true` or `basecoat: true`. With `@extern(embed)` in the CUE file, set for example `markup: _ @embed(file="shell/views/workers.html", type=text)`. Edit that HTML and run `sayt build`. The following stages share one route manifest.

- `generate` assembles the screen source in `shell/screens/workers.html`, derives machine reads and writes, and mints durable entity identities. It declares the build outputs for each screen.
- `build` links the assembled markup to `surface.interactions`. It writes the compiled HTML, a shared controller module and `ownership.json` under `shell/hatches/native/`. The directory belongs to the build. Never edit or commit its contents.
- `release` renders documents from the compiled screens and reads DOM ownership from `ownership.json` without running browser controllers. The browser loads the same screen markup and controller IDs.

Give controls an explicit ID whenever another declaration, a machine, a test, or another element refers to them. Anonymous IDs are local to the compiled screen and can change when markup is reordered. In repeated rows, use an authored `data-sdk-repeated` marker for an explicit binding. A component ID has no entry in `identity.json`.

See [eSocial](https://github.com/bonisoft3/pronto/blob/main/apps/esocial2/program.cue).

Enable a library on the screen where you use its markup. A screen can enable both. To use Vercel UI headless without its default stylesheet, add `options: vercel: style: false` alongside `vercel: true` (or on a screen with declared SDK interactions); it keeps discovery, validation, JS assets, hatches and repeated-row `data-slot` projection while leaving all styling to the screen CSS.

```cue
code: surface: screens: discover: {
	basecoat: true
	vercel:   true
}
```

On a Basecoat screen, Pronto’s Deno generator compiles the pinned Basecoat theme and component CSS together with Tailwind 4.3.5 utilities found in HTML class attributes. This includes nested and named screen templates, even before a row makes one visible. For example, `class="grid gap-4 md:grid-cols-2 max-w-[38rem]"` gives a form one column on a phone and two from the medium breakpoint. The shared stylesheet applies to the opted-in screens.

Write complete utility names. For row-dependent spacing, use `data-pin="{pin}" class="grid gap-2 data-[pin=on]:gap-6"` in the row template. Restoring the row restores the spacing. A partial utility such as `gap-{size}` fails during generation. A whole-class row binding such as `class="{cls}"` can select an existing CSS class; values held only in the database do not supply source tokens to Tailwind.

With Basecoat, write the upstream HTML and classes in the screen. The generator packages Basecoat’s stylesheet and recognizes accordion, carousel, command, context menu, single-selection combobox (inline editor with optional clear and open buttons, or editor inside a popup with a direct trigger), single-date and range pickers, drawer and sheet, dropdown menu, input OTP, menubar, navigation menu, popover, range, resizable panels, select and tabs markup. Drawer and sheet share the upstream drawer controller. Use a native dialog invoker with either. Select renders the selected option’s label as text. Each menubar trigger references a menu in its own wrapper. A navigation menu containing only a list of links uses native browser navigation. Adding a button with a local panel opts that menu into the Basecoat controller. For a simple popup, an ordinary button with `popovertarget` and a same-screen element with the matching `id` and `popover` works on a screen without a component opt-in. The browser manages dismissal and focus restoration. Use application rows for choices that need to survive screen disposal.

A Basecoat `.code-block` with a `button[data-copy]` copies the text of its single direct `pre > code` on a trusted click or keyboard activation. The browser applies its clipboard permission. Supply a direct `output` for feedback or let generation provide it. Row restoration never invokes the copy action.

A closed Basecoat menubar accepts an optional arrow-key policy. Declare it on the menubar interaction, keeping the ordinary Basecoat markup.

```cue
surface: interactions: actions: {
  kind: "basecoat-control", control: "menubar", screen: "home", element: "actions"
  arrows: src: "shell/callbacks/actions.js"
}
```

The callback receives the horizontal arrow key, a right-to-left flag, the current item handle, and a frozen array of eligible handles in markup order. Return one of those handles to consume the key and focus the item, or `null` to leave the key alone. Handles expire when the callback returns. This example moves to the logical end or start of the menubar. The default policy moves one item and wraps. Open-menu switching and other keys follow Basecoat’s native behavior.

```js
(key, rtl, current, items) =>
  (key === "ArrowRight") !== rtl ? items[items.length - 1] : items[0]
```

This accordion opens one panel at a time. Add Basecoat’s native `data-multiple` attribute to allow several open panels.

```html
<div class="accordion">
  <details open><summary>Arrival</summary><p>Check in after 15:00.</p></details>
  <details><summary>Departure</summary><p>Check out by 11:00.</p></details>
</div>
```

With Vercel, use the pinned UI SDK’s custom elements. The compiler recognizes reviewed stateless controls that require no external target, including button, avatar, separator and toolbar. Text controls, choice controls, tabs, accordions, sliders, ratings, progress indicators, trees, hex color pickers, and reviewed overlays can keep their native state on the screen. The [local control list](https://github.com/bonisoft3/omnishell/blob/v0.84.1/components/ui-sdk/src/native-controls.js) gives every family. A native input group can clear its text control and return focus to it. An explicit component declaration supplies a row binding when the app needs to store the value. Put reviewed static attributes on the root, such as `orientation` on the separator. Declare each static option once. Components with stored values still take their row bindings from `surface.interactions`. References to controls outside a composition still require a declared target.

```html
<ui-separator orientation="vertical"></ui-separator>
```

The build discovers static roots inside the route’s screen section, retains explicit IDs and supplies missing IDs. It derives the route’s controller declarations and asset list from the markup. Use explicit IDs for components referenced by other elements. The [[../testdata/native-catalog/program.cue|packaged test declaration]] enables both libraries. The Basecoat controls below accept an optional `output` with a tab-local string field. Keep ordinary Basecoat markup and give the bound root an explicit ID.

| Control | Row value |
| --- | --- |
| `select`, `combobox` | One static option value, or the empty string to clear. Each option needs a distinct nonempty literal value. A select with `aria-multiselectable="true"` on the listbox uses a compact JSON array of enabled values in markup order, such as `["design","eng"]`. Use `[]` to clear. |
| `tabs` | The active tab’s panel ID from `aria-controls`. Restoring it preserves keyboard focus. |
| `accordion` | The open details element’s ID, or the empty string to close all. Give each panel a distinct explicit ID. With `data-multiple`, use a compact JSON array of enabled panel IDs in markup order, or `[]` to close all. |
| `resizable` | The first panel’s percentage, within the separator’s limits, to one decimal place. |
| `range` | The range input’s canonical numeric string within its bounds and step. |
| `input-otp` | The edit so far, including the empty string, within the slot count and any enabled pattern filter. |
| `date-picker` | One ISO date or the empty string for a single date field. With two date fields and the Flatpickr input inside the calendar, use a compact JSON array: `[]`, `["2028-02-05"]` while selecting, or `["2028-02-05","2028-02-08"]`. Restoring a range updates both fields together. |

The [[../basecoat-components_test.ts|packaged browser test]] binds all eight controls. A Basecoat range and Vercel slider can share one row field when their numeric domains agree. For example, the single-date declaration below references its authored root. External updates refresh the formatted editor and calendar, and an invalid draft preserves the stored date.

```cue
code: surface: interactions: followup: {
	kind: "basecoat-control"
	control: "date-picker"
	screen: "discover"
	element: "followup"
	output: {table: "booking", id: "main", field: "date"}
}
```

For a Basecoat date picker, keep the date field and its formatted editor inside the bound root. The nested Basecoat popover owns the opening button. Its panel contains the calendar.

```html
<div class="date-picker" id="followup">
  <input type="date" hidden>
  <input aria-label="Follow-up date" data-date-format="Y-m-d">
  <div class="popover">
    <button type="button" aria-expanded="false">Choose date</button>
    <div data-popover aria-hidden="true"><div class="calendar"></div></div>
  </div>
</div>
```

## Declare and bind

Keep input and output entities in the app's normal schema. A combobox option has
`id`, `owner`, `label` (strings), `order` (int32), and `disabled` (bool).
A multiselect option also has `group` (string) and `groupOrder` (int32).
Each option's `owner` is the bound output row's ID. Option IDs use letters,
numbers, `_` and `-`; strings are at most 256 characters, labels are nonempty,
and each owner has at most 100 options. Combobox labels are unique per owner.

The combobox output field is a string: an option ID, or `""` for
no selection. New commits must name enabled options; later disabling an option
does not silently clear its existing selection. The multiselect output field is JSON containing unique option-ID
strings. Seed the output row; `[]` and `""` are valid initial selections.
Option removal retains committed multiselect membership and renders an
unavailable chip; adding a newly disabled or missing member is refused.

For example, with `places` and `features` option tables and a seeded `search`
row `{id: "filters", destination: "", amenities: []}`:

```cue
code: surface: interactions: {
    destination: {
        kind: "combobox"
        screen: "discover"
        label: "Destination"
        messages: {
            label: "destination_label"
            open: "destination_open"
            empty: "destination_empty"
        }
        options: table: "places"
        output: {table: "search", id: "filters", field: "destination"}
    }
    amenities: {
        kind: "multiselect"
        screen: "discover"
        label: "Amenities"
        groups: ["Comfort", "Outdoors"]
        messages: {
            label: "amenities_label"
            groups: {Comfort: "comfort_label", Outdoors: "outdoors_label"}
        }
        options: table: "features"
        output: {table: "search", id: "filters", field: "amenities"}
    }
}
```

Put those message keys in the screen's normal catalogue. Add placement markers
to `shell/screens/discover.html`; normal generation replaces their contents:

```html
<div class="filters">
  <!-- interaction:destination:start --><!-- interaction:destination:end -->
  <!-- interaction:amenities:start --><!-- interaction:amenities:end -->
</div>
```

Do not declare the internal state or projection entities. Generation writes
`program_interactions.cue`, including closed JSON fact shapes, adds the packaged host-adapter IR claim, and lets normal
identity minting stamp its IDs and ordinals. Keep that generated file and the
normal identity snapshot in source control. The defaults use
`interaction_<name>_state`, `interaction_<name>_options`, and multiselect group
and chip tables. Explicit `state`/`views` overrides exist for existing table
identities; collisions with app-owned or other component tables are refused.
Every component name also namespaces its DOM IDs, event selectors and ARIA
references, so two comboboxes can share a screen.

An optional `output.writes` names an int32 telemetry counter in the same output
row. Changed user selections increment it; absent counters emit no counter write.
Normal app effects can update the bound output or option rows. These writes pass
normal row validation plus component admission. Component state is tab-local;
projection tables and derived state columns refuse writes.

## Read the committed selection

For the declaration above, let each destination option's ID be its hotel's ID.
The outer query follows the `search` row; the inner query uses its committed
`destination`. Typing a draft does not change that query. Selecting an option
updates it; clearing the bound value removes the hotel result. The instruction
remains visible while the selection changes.

```html
<section id="selected-stay" data-live="search" data-filter="id=eq.filters">
  <template data-item>
    <div>
      <p>Choose a destination to see its stay.</p>
      <section data-live="hotel" data-filter="id=eq.{destination}" data-empty="">
        <template data-item>
          <article>
            <h2 data-text="{name}"></h2>
            <p data-text="{description}"></p>
          </article>
        </template>
      </section>
    </div>
  </template>
</section>
```

The archived [component browser checks](https://github.com/bonisoft3/pronto/blob/06d4fe368dfd14eb5d855d7d2eb4d83449ef739c/plugins/omnishell/spikes/interaction-sessions/templates/README.md) exercised this example against the
packaged hotel's ordinary tab-local store.
It shows the selected stay, not an all-hotels listing for an empty selection.
Use `data-text` for row text; a bare `{name}` text node is not a binding. No
selection callback, DOM listener, mirror boolean or application query factory
is needed. For intersecting several filters, the packaged hotel's declared
pure transformation remains the more complete example.

## Style

The package supplies semantics, not a visual theme. Style
`[data-widget=destination]`, `[data-widget=amenities]`,
`[data-component-role=input]`, `[data-component-role=trigger]`,
`[data-component-role=list]`, `[role=option]`, `.selected-chips` and `.popup`.
Active and selected styling are separate: `[data-active=true]` marks keyboard
focus and `[aria-selected=true]` marks committed membership.

The generated control binds native `hidden` attributes to derived view flags.
Closed or composing popups stay hidden, and the empty message appears only when
an open search has no candidates. No app visibility stylesheet or mirrored state
is required. Keep CSS from overriding `[hidden]`; choose layout, colors, borders,
typography, motion and responsive treatment freely. For example:

```css
[role=option][aria-disabled=true] { opacity: .45; }
[role=option][data-active=true] { outline: 2px solid currentColor; }
```

Style the trigger and option buttons too; the ordinary native-widget style gate
checks them. Catalogue bindings include group headings and accessible labels.

## Customize option content

Both component kinds accept an optional generation-time option template:

```cue
code: surface: interactions: destination: templates: option: {
    src: "shell/templates/destination.html"
}
```

Author the file as ordinary HTML:

```html
<span class="option-mark">↗</span><strong><slot name="label"></slot></strong><small>Explore this collection</small>
```

Generation replaces the named slot with the existing live label binding. The
package retains the option button, IDs, ARIA, event selectors, machine and
maintained projections. No template code or additional renderer runs in the
browser. This is build-time composition, not Shadow DOM or reactive Lit.

The template must contain exactly one empty `<slot name="label"></slot>`.
Decoration permits `span`, `strong`, `small` and `em`, with static `class` and
`title` attributes. Use the screen stylesheet for presentation. Tags must be
closed and attributes quoted in canonical HTML. Comments, inline styles,
additional bindings, controls, links and effect attributes are refused. Files
must be named `shell/templates/<name>.html`; symlinks cannot escape the app.
There is no authored JavaScript to evaluate or expression compiler. Existing
components with no template retain their original generated markup.

The template customizes the option interior, not the component anatomy. CSS
can still make a label invisible or create poor contrast; this contract does
not replace visual or assistive-technology testing. See
[template evidence and limits](https://github.com/bonisoft3/pronto/blob/06d4fe368dfd14eb5d855d7d2eb4d83449ef739c/plugins/omnishell/spikes/interaction-sessions/templates/README.md).

## Build and verify

Use the ordinary app commands:

```sh
./saytw generate
./saytw lint
./saytw build
./saytw test
./saytw --platform host integrate
```

For a local standalone preview, the normal browser bundle
uses the generated shell and `createShell`:

```sh
mise exec -- deno run -A --config ../../plugins/pronto/bundle/deno.json \
  ../../plugins/pronto/bundle/bundle.ts . \
  --omnishell ../../plugins/omnishell --mecha ../../libraries/mecha \
  --out dist/browser
cp -R assets dist/browser/
python3 -m http.server 4193 --bind 127.0.0.1 --directory dist/browser
```

These relative paths are the [[monorepo|checkout layout]]. In a published app,
resolve Pronto, Omnishell and Mecha with `mise where github:bonisoft3/<name>`.
The standard generated `mise.local.toml` is local bootstrap output, not a path
to copy between worktrees. Use the ordinary runtime vendor bundle build if a
checkout lacks ignored generated interpreter dependencies.

## Ownership and verification

Maintained TanStack queries over the normal store derive ordered options,
filtered enabled candidates, active/selected flags and unavailable chips.
The renderer remains Omnishell. The trusted packaged host-DOM module handles
focus, pointer default suppression, outside events and input-property sync only;
the normal screen lifecycle aborts listeners and unsubscribes it.

The generated contracts reuse the published interaction-effect-boundary state
charts and selection leaves. The normal store remains the sole admission path.
Guarded leaf battery checks are domain checks, not reachability proofs; the
production-store machine walk and mutation-interleaving browser tests exercise
the maintained projections and complete interactions. There is no assertion
that arbitrary structured arrays are reachable component states.

## Token editor with mentions

`kind: "token-editor"` packages UI SDK's editing and mention interaction.
Unlike the controls above, its transient focus, selection and undo history live
inside the SDK; only the declared value crosses into the tab store. It does not
promise replay of that browser-owned state or whole-SDK coverage.

```cue
surface: interactions: composer: {
 kind: "token-editor"
 screen: "notes"
 element: "composer"
 options: table: "people"
 output: {table: "draft", id: "main", field: "content"}
 mentions: {
  element: "mentions"
  filter: src: "shell/callbacks/people.js"
  type: "person"
  limit: 40
 }
}
```

Both entities must be tab-local. Options have string `id`, `label`, and `badge`
fields. Seed the output row with a string containing a JSON token array; plain
text is a string item. The callback is a Jessie function such as
`(item, query) => item.label.toLowerCase().includes(query.toLowerCase())`.
The host compiles it in SES without DOM or store authority. Boolean results
filter; finite numbers rank. Callback inputs are copied and hardened.

Author the normal UI SDK `ui-token-input` and nested `ui-trigger-menu` elements
with those IDs, plus a direct token `<template>`. The mention list uses a normal
Omnishell `data-live` item template. Generation enforces the declared row bound
and `id.asc` order; the runtime rejects overflow rather than silently truncating
suggestions. A failed read exposes an alert; the next query can recover.

A complete minimal screen anatomy is below. Interaction map keys use lowercase
letters, digits and underscores (`dispatch_composer`, not `dispatchComposer`).
Every screen file has one `section.screen` whose `data-screen` matches its CUE
screen name. A token input needs its editable part; ordinary buttons cannot
replace SDK suggestion items.

```html
<section class="screen" data-screen="notes">
 <ui-token-input id="composer">
  <ui-token-input-editor aria-label="Note"></ui-token-input-editor>
  <template>
   <ui-token-input-token class="person-chip">
    <strong data-text="{label}"></strong><small data-text="{badge}"></small>
    <ui-token-input-token-remove aria-label="Remove {label}">×</ui-token-input-token-remove>
   </ui-token-input-token>
  </template>
  <ui-trigger-menu id="mentions">
   <ui-trigger-menu-content hidden>
    <ui-trigger-menu-empty>No matching people.</ui-trigger-menu-empty>
    <ui-trigger-menu-list><div data-live="people">
     <template data-item>
      <ui-trigger-menu-item value="{id}" label="{label}">
       <strong data-text="{label}"></strong><small data-text="{badge}"></small>
      </ui-trigger-menu-item>
     </template>
    </div></ui-trigger-menu-list>
   </ui-trigger-menu-content>
  </ui-trigger-menu>
 </ui-token-input>
</section>
```

Token slots allow `ui-token-input-token`, `ui-token-input-token-remove`, `span`,
`strong`, `small`, and `em`, with static presentation attributes and bindings to
`id`, `label`, `kind`, and `badge`. They cannot carry effects or nested reads.
Omnishell binds their text; the SDK handles editing and keyboard interaction.

Generation supplies the hatch declaration, confined callback source, value
bridge, bounded output-row admission read and shared prebuilt runtime. Apps install no SDK dependencies and run no
JavaScript bundler during generation. The runtime resolves through the selected
Omnishell distribution using Mise, including monorepo source overrides.

The public adoption fixture is [Margin](https://github.com/bonisoft3/pronto/blob/main/apps/ui-sdk/README.md).

## SDK combobox (standalone or inside a dialog)

Use `kind: "sdk-combobox"` for UI SDK's `ui-combobox` either standalone on a
screen or composed inside an SDK dialog. This is distinct from the
restricted-machine `combobox` above: SDK focus, popup state and keyboard
interaction stay inside the trusted inner loop, while selection and optional
search query text cross the declared output boundaries.

```cue
surface: interactions: reviewer: {
 kind: "sdk-combobox"
 screen: "dispatch"
 element: "reviewer-picker"
 dialog: element: "reviewer-dialog"
 options: {table: "people", filter: src: "shell/callbacks/people.js", limit: 40}
 output: {table: "assignment", id: "main", field: "reviewer"}
}
```

### Options, placement, and server-backed search

- **Placement (`dialog`)**: omit `dialog` for an inline/standalone combobox
  (`ui-sdk/combobox-v1`, without modal inertness or scroll lock), or declare
  `dialog: element: "<id>"` to compose it inside `ui-dialog-content`
  (`ui-sdk/combobox-dialog-v1`).
- **Cardinality (`multiple`, `maxSelected`)**: default `multiple: false` binds a
  scalar string field (`""` for empty, or an option ID). Set `multiple: true`
  with the `multiple` attribute on `ui-combobox` to bind a JSON string array of
  distinct IDs, optionally capped by `maxSelected`. Render selected chips with
  `ui-combobox-chips`, `ui-combobox-chip`, `ui-combobox-chip-remove`, and
  optional `ui-combobox-chips-overflow`; the SDK owns generated chips inside
  `ui-combobox-chips`.
- **Search query row (`query`)**: bind `query: {table, id, field}` to a writable
  non-key string field (`tab`, `device`, `live`, or `offline`). Typing commits
  search text to `interaction-<name>-query` on each keystroke (skipping IME
  composition), so prefer `tab` durability unless a server-side view needs a
  persisted `live` query row; for single-value mode, non-typing resets
  (`item-press`, close) clear the query row without wiping the displayed
  selected label.
- **Durability**: `output` and `query` accept `tab`, `device`, `live`, or
  `offline` entities (`tab` entities require seeded rows; `live`/`offline`
  bridges emit a `refused` arrow automatically). `options.table` accepts any
  entity durability (`tab`, `device`, `live`, `offline`, or `server`).
- **Label and option fields**: `options.labelField` defaults to `"label"` and
  must name a string field on `options.table`. `id` may be `string` or `uuid`.
  `badge` is optional. Selected IDs missing from the current result set resolve
  their labels via an `id=in.(...)` lookup.
- **Filtering, ordering, and bounds**: `options.filter` may be a confined
  callback `{src: "..."}`, `"contains"`, `"startsWith"`, or `false` (defaults to
  `"contains"` when `query` is omitted and `false` when `query` is bound).
  `options.order` defaults to `"id.asc"` and accepts any PostgREST order (e.g.
  `"rank.desc,name.asc"`). `options.limit` defaults to `40` with no 100-row cap
  (`>=1`). `options.overflow` defaults to `"error"` for client-filtered
  declarations without `query` and `"truncate"` otherwise.
- **Parameterized server filters (`{query}`)**: `options.where` may contain
  `{query}` (with optional `emptyWhere` when the query text is empty) when
  `query` is bound. The list element carries no `data-live` and starts empty so
  the SDK renders rows returned by the store query.

```cue
surface: interactions: tags: {
 kind: "sdk-combobox"
 screen: "expense"
 element: "tags-picker"
 multiple: true
 maxSelected: 10
 options: {
  table: "tags"
  labelField: "name"
  where: "name=ilike.*{query}*"
  emptyWhere: "active=is.true"
  order: "name.asc"
  limit: 200
 }
 query: {table: "tag_search", id: "main", field: "q"}
 output: {table: "expense_draft", id: "main", field: "tag_ids"}
}
```

### Inside a row template

Pickers in a drawer, an edit form or any other `template[data-item]` take
`repeated` in place of `element`. The combobox is then a field of its row's
form: `data-value` loads the column and the form's submit writes it, so there
is no `output`, `query` or `dialog`. One declaration covers every template on
the screen that carries the marker, so create and edit can share a fragment.

```cue
surface: interactions: category: {
 kind: "sdk-combobox"
 screen: "expenses"
 repeated: "category"
 options: table: "category"
}
```

```html
<form data-action="update" data-entity="expense">
 <ui-combobox data-sdk-repeated="category" name="category_id" data-value="{category_id}"
              data-on-valuechange="pick-category" data-on-openchange="category-popup">
  <!-- label, input, content and the data-live list, as below, without ids -->
 </ui-combobox>
</form>
```

- **Reacting to a selection**: `data-on-valuechange` names a handler that
  receives the row as `event.id` and the choice as `event.detail.value` (`null`
  when cleared). It fires for the reader's choice and stays silent when the row
  loads its stored value.
- **Reaching a machine**: `data-on-openchange` reports the popup in
  `event.detail.value`. To hold the phase in the row, where a chart can also set
  it, use [`data-bind-open`](#overlays-in-a-row).
- **Options**: the live list renders them and the SDK filters by each item's
  `label` attribute (`"contains"` or `"startsWith"`), so any column can supply it. `options.limit` is unset by default. A limit
  makes the options past it unreachable without an error unless the list pages.
  `multiple` submits an array, so its column must hold one.
- **Naming an unloaded selection**: `data-value-label="{category_name}"` states
  the label from the row, or an array in step with the values under `multiple`.
  Without it a value outside the list shows its ID. Whatever writes the value
  writes the label with it: a screen rebuilt from a row that pairs a new value
  with the old label shows the old label.

A select with a search field puts the input inside the popup, behind a button.
The popup opens beside that button with an empty search, and focus returns to
the button when it closes. `multiple` keeps the popup open while choosing, and
`ui-combobox-clear` empties the selection:

```html
<ui-combobox data-sdk-repeated="category" name="category_id" data-value="{category_id}"
             data-on-valuechange="pick-category">
 <ui-combobox-label hidden>Category</ui-combobox-label>
 <!-- with multiple: <ui-combobox-chips></ui-combobox-chips> -->
 <ui-combobox-trigger><button type="button" data-text="{category_name}"></button></ui-combobox-trigger>
 <ui-combobox-content hidden>
  <ui-combobox-input><input autofocus aria-label="Search categories"></ui-combobox-input>
  <ui-combobox-empty>No match</ui-combobox-empty>
  <!-- the data-live list -->
 </ui-combobox-content>
</ui-combobox>
```

The button shows what the row holds, so `pick-category` writes `category_name`
for the button to follow a choice before the form is sent.

A catalog too large to load searches and pages through the row. `where` and
`limit` take the row's fields as placeholders, and `filter: false` leaves the
matching to the server:

```cue
options: {
 table: "cost_center"
 filter: false
 where: "name=ilike.*{cc_query}*"
 order: "name.asc"
 limit: "{cc_page}"
}
```

`data-on-querychange` on the `ui-combobox` names the handler that writes the
search text and resets the page. The event also fires when a choice or a close
rewrites the input, so take the text only from typing:

```js
({ context, event }) => {
  const typed = event.detail.reason === "input-change" ? event.detail.value : "";
  return { updates: [{ op: "patch", id: event.id, row: { cc_query: typed, cc_page: 50 } }] };
}
```

To load more, make `ui-combobox-content` the scroller and put
`data-on-scrollend` there, where `event.id` is still the row, and raise the page
field when `event.atEnd`. Keep both fields on a `tab` draft: on a live row every
keystroke is a server write.

For IVM-backed lists (without `{query}`), place `data-live` on the combobox
list itself so its item elements are direct children, as required by SDK
authored-list membership. Author the SDK composition directly:

```html
<ui-dialog id="reviewer-dialog">
 <ui-dialog-trigger><button>Choose reviewer</button></ui-dialog-trigger>
 <ui-dialog-backdrop hidden></ui-dialog-backdrop>
 <ui-dialog-content hidden>
  <ui-dialog-title>Choose a reviewer</ui-dialog-title>
  <ui-dialog-description>Assign someone to review this brief.</ui-dialog-description>
  <ui-combobox id="reviewer-picker">
   <ui-combobox-label>Reviewer</ui-combobox-label>
   <ui-combobox-input><input placeholder="Search people"></ui-combobox-input>
   <ui-combobox-content hidden>
    <ui-combobox-empty>No matching people.</ui-combobox-empty>
    <ui-combobox-list data-live="people">
     <template data-item>
      <ui-combobox-item value="{id}" label="{label}">
       <strong data-text="{label}"></strong><small data-text="{badge}"></small>
      </ui-combobox-item>
     </template>
    </ui-combobox-list>
   </ui-combobox-content>
  </ui-combobox>
  <ui-dialog-close><button>Done</button></ui-dialog-close>
 </ui-dialog-content>
</ui-dialog>
```

Style the tags and SDK state attributes with ordinary CSS. Put popup backgrounds
and padding on the content part, not its always-mounted component root.
Use `[data-highlighted]` for the keyboard-highlighted item; it is a presence
attribute, not `[data-active=true]`. The dialog needs
fixed-position backdrop/content geometry and a visible focus indicator. The SDK
supplies focus containment, restoration, Escape and outside dismissal; do not
add application listeners for those behaviors. Omnishell owns the authored
option list, and generation supplies its bounded read and the declared output
bridge. The build marks SDK-owned dialog buttons with the selected host hatch;
ordinary buttons still need normal Pronto wiring. The dialog content receives
`data-host-modal` naming the selected hatch, so SDK modal management is not
applied a second time by the shell. No application JavaScript
host adapter is necessary.

To display the selected row outside the SDK, use an ordinary nested read:

```html
<section data-live="assignment" data-filter="id=eq.main">
 <template data-item>
  <div data-live="people" data-filter="id=eq.{reviewer}"
       data-empty="No reviewer selected yet.">
   <template data-item><strong data-text="{label}"></strong></template>
  </div>
 </template>
```

### Progressive loading with scroll observations

Both `sdk-combobox` and `token-editor` accept an optional `where` filter on `options` / `mentions` (for example `where: "shown=eq.yes"`). Generation combines it with the declared `limit` on the list's `data-filter` and forwards it as `filter` in the component contract (`limit=` and `order=` are rejected inside `where`).

To load more rows with a pure reduce and no extra hatch:

1. Give the `data-live` list element its own `id`, `data-reads` naming the option table, and `data-on-scrollend` naming the reduce.
2. Make that `data-live` list element the scroller (`overflow-y: auto` and a bounded `max-height`) and set `--scroll-reach` in CSS — `scrollend` does not bubble from `ui-combobox-content` or `ui-trigger-menu-content` down to a nested region.
3. In the reduce, return `{ updates: [] }` when `!event.atEnd`; otherwise patch the next slice of hidden rows from `context.rows` to match `where`.
</section>
```

Each item template has one root element. `data-empty` supplies the empty copy;
it is not a boolean state marker. The renderer emits that copy in an `.empty`
element. Keep screen read/write/chart metadata generated rather than copying
it into the authored screen declaration.

## SDK presentation defaults

In a repeated `template data-item` form, `<ui-button><button type="submit">Send</button></ui-button>` compiles to the SDK button slot on the HTML button. Reset works the same way. The row owns the action. An SDK command or controller option on that wrapper fails generation.

In a repeated row, a plain `ui-collapsible` with `ui-collapsible-trigger > button` and `ui-collapsible-panel` compiles to a native disclosure styled with the SDK trigger slot. Each row opens independently. Give the wrapper a class for styling. A shared ID, controlled open state or disabled trigger fails generation.

Other verified self-contained Vercel controls inside `template[data-item]` (or `[data-live]` slots) compile as repeated local SDK controls keyed by `repeated` (`data-sdk-repeated`), with no shared static `id`, no store output bridge, effective static config materialized onto the template for late-stamped rows, and screen-wide transient cleanup on pause/dispose. Form-associated controls (`ui-date-picker`, `ui-select`, `ui-password-input`, `ui-otp-input`, `ui-slider`, `ui-input`, `ui-textarea`) require an enclosing row `<form data-action>` using `name`, `data-value="{field}"`, and optional `locale`/`required`; `ui-tooltip` works anywhere in a row, and so do overlays that [bind their open state](#overlays-in-a-row) and [choices their row holds](#choices-in-a-row). Static `id` attributes inside repeated controls, external `form` attributes, orphan form controls outside `form[data-action]`, and controller-backed controls are rejected. Headless screens (`options: vercel: style: false`) omit `shell/shared/ui-sdk.css` and `data-ui-sdk-style` on repeated controls as well.

### Choices in a row

`ui-radio-group`, `ui-checkbox`, `ui-switch` and `ui-tabs` show the field in
`data-value`, and a change reaches the row in one of two ways.

A handler writes it. This needs no form, and an option can hold any markup:

```html
<ui-radio-group data-value="{reimbursable}" data-on-valuechange="expense-kind" aria-label="Paid with">
  <ui-radio class="card" value="true"><strong>My money</strong> <small>Paid back to you</small></ui-radio>
  <ui-radio class="card" value="false"><strong>Company</strong></ui-radio>
</ui-radio-group>
```

```js
({ event }) => ({
  updates: [{ op: "patch", id: event.id, row: { reimbursable: event.detail.value === "true" } }],
})
```

The control always follows its row, so the handler must write the field it
binds. A radio group and tabs report `valuechange` with the option's text; a
checkbox and a switch report `checkedchange` with a boolean.

Or it is a field of the row's `<form data-action>`, under its `name`. With a
submit button the pick waits for it; without one, each pick is saved. Tabs are
no form field and always take a handler.

A checkbox or switch is on for `true` or its text `"true"`, and a checkbox
shows the mixed state for `"mixed"`. Radio options and tab panels can hold
`data-live` regions, so a list can state the options.

### Overlays in a row

`ui-dialog`, `ui-alert-dialog`, `ui-popover` and `ui-drawer` keep their Vercel
markup inside a row. `data-bind-open` names the row's `bool` field that holds
whether the overlay is open:

```html
<template data-item>
  <article>
    <ui-popover data-bind-open="{editing}">
      <ui-popover-trigger><button type="button">Edit</button></ui-popover-trigger>
      <ui-popover-content hidden>…</ui-popover-content>
    </ui-popover>
  </article>
</template>
```

The terminal writes the field when the reader opens or closes the overlay, and
moves the overlay when the field changes: a handler or chart closes a drawer by
patching the row, and rebuilding a screen from its rows reopens what was open.
A `data-on-openchange` handler reads the new state from `event.detail.value`,
since `context.items` can still hold the row as last rendered; what it writes
lands after the terminal's own write. A refused write returns the overlay to the
row's value.

An overlay in a row needs the binding, since state the store never sees cannot
be replayed. The table must be `tab` or `device`: a replicated column would open
the overlay for every reader. A named template's binding must hold for every
list that renders it. For rows of a replicated table, put the overlay in
a nested tab-local slot, directly and without a template:

```html
<div data-live="expense_ui" data-filter="id=eq.{id}" data-empty-row='{"id":"{id}","editing":false}'>
  <ui-popover data-bind-open="{editing}">…</ui-popover>
</div>
```

Its row is created on the first open, under the `id` the fallback row states
beside a literal `true` or `false` for the open field. A row's `ui-combobox` accepts the same attribute.
A static overlay declares an `output` instead.

A form with `method="dialog"` closes the nearest overlay around it once its save
is accepted, by writing the open field as the reader's own close does:

```html
<form method="dialog" data-entity="expense" data-action="update">…</form>
```

A refused save leaves the overlay open with its error; one refused after the
overlay closed opens it again. Text typed during the save keeps it open.
Without `method="dialog"` the overlay stays open. Elsewhere the generator
refuses the attribute on a form with a `data-action`, except in a named
template, whose lists may draw it inside an overlay.

### A toast in a row

A `ui-toast-region` in a row holds one `ui-toast`, authored `hidden`, and shows
it while the row's `bool` field is true. Its words and buttons are the row's
own markup:

```html
<ui-toast-region align="center" data-bind-open="{toast_open}">
  <ui-toast duration="8000" hidden>
    <ui-toast-title data-text="{msg.report_created}"></ui-toast-title>
    <ui-toast-description data-text="{msg.report_period}"></ui-toast-description>
    <ui-toast-close><button type="button" aria-label="{msg.close}">×</button></ui-toast-close>
  </ui-toast>
</ui-toast-region>
```

The binding follows the rules of [overlays in a row](#overlays-in-a-row).
Closing the toast, swiping it away or running out its `duration` writes false.
Without a `duration` it stays until closed. The time stops while the pointer or
focus is on it, and starts over each time the field turns true, so a rebuilt
screen shows an open toast for its whole time. New words in the title or
description, or a new `type="{kind}"`, make an open toast a new one: it is read
out and has its whole time again. Screen readers hear the title
and description politely, or at once for `type="error"`, and focus stays where
it was. Toasts open in several rows stack; a screen that shows one at a time
keeps one row.

For a chart that owns the toast, set `dismissible="false"`, leave out `duration`
and `ui-toast-close`, and use ordinary buttons: the toast then never writes the
field, and the chart times it and takes the clicks. To show one of several
messages, let the row name which one and replace the words.

A region outside a row stays an empty queue filled by `--notify` buttons.

For standalone documents, `code.surface.vercelAssets: ["button", "collapsible"]` packages the pinned modules and stylesheet. Import `/shell/hatches/ui-sdk/controls/collapsible.js` from the page and link `/shell/shared/ui-sdk.css`. This list serves files only. It grants no host access or state binding to a screen.

A screen with `vercel: true` receives the pinned SDK stylesheet. For native form controls inside live rows, put `data-ui-sdk-style` on their container and use SDK presentation slots on the HTML elements, such as `<button type="submit" data-slot="button" data-variant="solid">`. The form retains its native submission and validation, and this composition loads only CSS.

Set `options: vercel: style: false` (alongside `vercel: true` or declared SDK interactions) to adopt `@ui-sdk/web` as an unstyled primitive layer over an existing design system; `options.vercel` is rejected if neither is present, and `style: false` is rejected when `files.shared` explicitly includes `shell/shared/ui-sdk.css`. Headless screens omit `shell/shared/ui-sdk.css`, the screen stylesheet `@import` and generated `data-ui-sdk-style` attributes, stripping previously generated ones when switching from default styling (use screen `markup` when toggling repeated-row projection for `ui-button` or `ui-collapsible`, as file-authored screens rewrite those elements in place). Mixed apps can combine styled and unstyled screens; `shell/shared/ui-sdk.css` is emitted only when a styled screen, non-headless SDK interaction or `vercelAssets` requires it, and is deleted when unused only if byte-identical to the current pinned stylesheet (a simultaneous SDK upgrade and switch to headless leaves the older unreferenced file behind). Style `[data-slot]`, `data-*` state attributes and ARIA attributes directly in screen CSS. Because `@ui-sdk/web` sets `hidden` / `hidden="until-found"`, `popover="manual"`, `anchor-name`, `--available-height` and `--available-width` from JS, any app rule setting `display` on `[data-slot]` should preserve `[data-slot][hidden]:not([hidden="until-found"]) { display: none }` alongside its own dialog, backdrop, drawer and slider positioning.

Declared SDK controls also include the stylesheet. Generation marks the
outer token editor or dialog with `data-ui-sdk-style`, copies the packaged CSS,
and includes it in the screen's shared assets and stylesheet imports. Do not
copy SDK button styling or import its global `web.css` yourself.

The stylesheet uses native CSS `@scope` around each marked root and the
`ui-sdk` cascade layer. Its theme defaults are installed on that root; links,
buttons and `data-slot` attributes outside it are not selected. This is a
presentation boundary, not a security sandbox. It requires browser support for
CSS scopes; there is no unscoped fallback.

Use screen CSS for the visual identity. Unlayered app rules override the SDK
layer; set SDK theme variables on the marked root, not only on an ancestor:

```css
.my-screen [data-ui-sdk-style] {
  --ui-background: var(--paper);
  --ui-foreground: var(--ink);
  --ui-primary: var(--accent);
}
.my-screen ui-dialog-trigger button {
  height: auto;
  min-height: 44px;
  justify-content: space-between;
}
```

Button alignment, spacing and icon sizing come from upstream. Explicit app
sizes remain app policy. The scoped defaults cover the maintained component profiles. Importing the
stylesheet alone does not qualify other SDK components or their generated markup.

## SDK DOM ownership and effects

The maintained SDK profiles declare structural ownership separately from
presentation, focus, text selection, application outputs and document effects.
Pronto resolves each profile against the element IDs already supplied by the
component declaration and emits it with the host hatch. Authors do not repeat
vendor behavior facts or grant ownership by adding a markup attribute.

Every authored SDK element must belong to a declared interaction. Generation
checks all screen files, including screens without declarations and markup inside
templates. Nested declared roots establish their own owner; otherwise an element
must be a reviewed part of its enclosing component. Importing an SDK entry point
does not authorize its other components or parts. Component roots remain static;
qualified option rows may still use IVM templates.

The token editor delegates its editing descendants to the SDK, while its
suggestion rows remain ordinary IVM-owned nodes. The combobox keeps its
authored option rows under IVM ownership. The calendar delegates its generated
children and uses the vendor's specialized keyed reconciliation without adding
a second application-wide renderer.

These profiles cover the in-place SDK configuration. Portal containers, sheet
presentation and custom focus targets require a different effect contract;
the packaged compiler refuses those overrides rather than silently extending
the declared boundary.

The renderer's obligations and the trusted-code limitation are specified in
[the terminal contract](https://github.com/bonisoft3/omnishell/blob/v0.84.1/docs/terminal.md#declared-host-dom-ownership).

## Calendar and date ranges

Use `sdk-calendar` for the SDK's generated calendar. Its root stays owned by
Omnishell; its heading, navigation and day grid belong to the SDK. Author an
empty `<ui-calendar id="travel-calendar" aria-label="Travel dates"></ui-calendar>`.

```cue
surface: interactions: travel: {
 kind: "sdk-calendar"
 screen: "planning"
 element: "travel-calendar"
 output: {table: "travel_window", id: "main", field: "value"}
 calendar: {
  mode: "range"
  today: "2026-10-17"
  month: "2026-10"
  locale: "en-US"
  timeZone: "UTC"
  weekStartsOn: 1
  maxDays: 7
 }
}
```

The output is a seeded, tab-local string field containing JSON: `null` or an
ordered pair of ISO dates for `range`, `null` or one ISO date for `single`, and
a sorted unique array of at most 100 dates for `multiple`. Date context is
explicit; the adapter does not infer today or locale from the browser.
Optional `min` and `max` constrain dates; `minDays` and `maxDays` constrain range
length including both endpoints. Invalid dates and incomplete ranges cannot
cross the commit bridge. The range anchor, preview, month navigation and focus
remain transient SDK state.

To mark unavailable dates, declare a confined predicate with explicit zero
captures:

```cue
calendar: unavailable: {
 src: "shell/callbacks/booked.js"
 inputs: []
}
```

The callback file completes in a function, for example
`date => date === "2026-12-25" || date.endsWith("-01")`. It receives one ISO date
string and must return a boolean synchronously. The existing SES callback role
supplies no DOM, network, clock, row reads or SDK handles. Omitted or nonempty
`inputs`, undeclared callback slots, and ambient references are refused. The
compiler installs only the fixed unavailable-date hook; the declaration grants
no arbitrary method access.

Unavailable dates cannot be selected by a user gesture. Existing valid output
rows remain authoritative, including an externally supplied selection that the
predicate marks unavailable. The predicate is restored after row admission and
removed when the interaction session ends.

Use the normal `data-live` surface outside the calendar for a committed summary.
Do not put templates, bindings or custom children inside the generated calendar.
This contract covers one generated month grid, not captured-data predicates,
date-input parsing or a date-picker popup. See [Margin](https://github.com/bonisoft3/pronto/blob/main/apps/ui-sdk/README.md)
for the planning screen and browser acceptance checks.

## Declared SDK controls

Use `sdk-control` with a reviewed family and its upstream element markup.
Configuration is a literal object using the upstream attribute names; state
comes from a seeded tab-local string field containing JSON.

```cue
surface: interactions: notifications: {
 kind: "sdk-control"
 screen: "settings"
 element: "notifications"
 control: "switch"
 config: {}
 output: {table: "preferences", id: "notifications", field: "value"}
}
```

Author `<ui-switch id="notifications" aria-label="Notifications"></ui-switch>`
and seed `value` with `"false"`. The package validates incoming state and commits
accepted changes through the generated restricted machine. External updates do
not become new user commits. Text and OTP values include edits and clearing;
OTP completion is not treated as the only application-state change. Progress and meter use `input` instead of `output`;
they have no write bridge.

The reviewed families are checkbox, switch, toggle, radio-group,
segmented-control, tabs, accordion, collapsible, number-input, slider, rating,
pagination, input, textarea, password-input, otp-input, listbox, select,
progress and meter. Their configuration and ownership facts come from one
pinned package registry; generated CUE closes the allowed contract rather than
letting an app broaden vendor authority.

Use ordinary `data-live` rows for listbox and select options. Generated slider,
rating and pagination content, OTP slot contents and select value content have
narrow SDK ownership. Authored panel content remains available to Omnishell. SDK-reflected state and
configuration attributes are retained during screen updates; keeping only node
identity would still allow a value or bound to reset.
Number-input scrub cursors and select sheet/modal presentation are outside this
profile. Select uses an in-place, nonmodal popover.

Build emits only the selected controls and their shared dependency closure.
A component declaration does not imply loading every SDK registration. See
[Margin](https://github.com/bonisoft3/pronto/blob/main/apps/ui-sdk/README.md) for authored markup and executable flows.

`field-input` binds one `ui-field` containing one static `ui-input > input`.
Its output is a JSON string, with field configuration on the declaration and
native input attributes on the authored input. The maintained composition loads
both SDK entries and binds the child `ui-input` under one DOM owner; apps cannot
replace the state target or add entry points. A field label's optional `for`
must name that input's authored ID. Field sets, additional controls in the same
field, and external label targets are outside this profile.

For a separate label, use `control: "label"` with
`targets: {control: "contact-input"}` and author a `ui-label` root plus a native
input, textarea, or select carrying that ID in the same screen. Text-like inputs
are supported; hidden inputs and button, checkbox, radio, or file activation
are outside this profile. The target must be unique and static, outside
templates, live regions, and SDK-owned content. The maintained profile gives the
label authority over only its target's `aria-labelledby` and focus. A second
label or a field-input owner writing that same naming attribute is rejected.
The declaration derives the SDK reference; do not author `for`, target selectors,
or a nested native control inside `ui-label`. No DOM reference enters app code.

`timeline` has no row binding. Author item `value` and `status` (`complete`,
`current`, or `upcoming`) in static markup; configure orientation, loop, feed,
and busy on the declaration. Generation preserves item and presentation-part
identities, including authored IDs. Part redirection through `for` or `as-child`
is not supported.

`carousel` binds a positive, integral page number. Author one static viewport
and content part containing at least one item; the SDK's measured page count
supplies the upper bound at runtime. The control becomes interactive after that
measurement and initial row admission. Static item count is not a substitute
for page count. This profile supports manual previous/next and indicator
controls; playing, loop, drag, drag-free, and skip-snaps must remain false.
Dynamic slides, external parts, and controller commands are outside this profile.

`resizable` binds a JSON array of finite numeric panel sizes. Author static panels
and intervening handles under one root; array cardinality must match the panels.
Panel content remains available to the renderer. The SDK computes layout and
constraints; the adapter checks its setter's readback and rejects an externally
stored layout that the engine cannot represent exactly. Completed pointer or
keyboard gestures commit; previews and cancelled gestures do not.

The maintained profile declares the document cursor effect used during dragging.
On disposal it stops the row binding and disables the retained root to release
that effect. Remount restores the declared disabled state and committed layout.
Storage/autosave, CSS-length panel sizes, external parts, callbacks and controller
commands still require qualification.

`autocomplete` binds a JSON string. A user can type any name or complete it
from a suggestion. Put a native input inside `ui-autocomplete-input` and
render suggestions inside `ui-autocomplete-list` with the ordinary row
template. The SDK manages the nonmodal popup, filtering and inline completion.
The renderer owns suggestion nodes. External row updates set the text silently,
and leaving the screen closes the popup. See [Margin](https://github.com/bonisoft3/pronto/blob/main/apps/ui-sdk/README.md).

For a form on a Vercel screen, put `name="hired_on" locale="pt-BR" required` on `ui-date-picker`. The form receives an ISO date. An empty optional picker contributes null. The draft stays local until submission. Declare an output when other parts of the app must observe and restore each edit.

`date-picker` binds a single ISO calendar date or JSON `null`. Put a labeled native
input inside `ui-date-picker-input`, a button inside `ui-date-picker-trigger`,
and an empty `ui-date-picker-content hidden` inside the root. The SDK renders
the calendar there. Typing a valid date and selecting a day use the same
row binding. Leaving the screen closes the popup.

### Coverage boundary

The maintained catalogs cover all 57 entries in `@ui-sdk/web@0.1.0-beta.26` (`stepper`, `checkbox-group`, and `toggle-group` are supported as row-bound or local controls; `menu` supports context triggers, arrows, shortcuts, and indicators; `date-picker` supports clear, hint, and ISO-date presets; `select` and `autocomplete` support clear, empty/status, groups, icons, and arrows; `listbox` supports groups and item icons; `tabs` supports indicator and tab icons; `field-set` supports `ui-field-legend`; `color-picker` supports area canvas and hex swatches; non-replayable browser APIs such as `ui-color-picker-eye-dropper`, `ui-carousel-play-toggle`, and `ui-number-input-scrub-area` and uncontrolled menu checkbox/radio items remain excluded to preserve deterministic replay) and all 20 individual JavaScript controllers in Basecoat 1.4.5. A family counts when it has a reviewed authoring path, including the specialized calendar, token editor and combobox integrations. CSS-only Basecoat markup uses the same compiled screen stylesheet. The bundle entry and global Basecoat registry are excluded from the controller count.

For the global Vercel preferences example, keep the native `<ui-preferences>` wrapper and declare the document attribute once in the app. The keys `data-view`, `data-color-scheme` and `data-pref-*` accept values from a seeded string field on a tab row. The shell observes the row even on routes without the wrapper. Updating or restoring the row updates the attribute. Component-local preference stores and pre-paint storage scripts remain outside this contract.

```cue
surface: preferences: "data-view": {
	table: "settings", id: "main", field: "view"
	values: ["list", "grid"]
}
```

To browse from a Vercel button inside an upload form, use `<ui-button><button type="button" data-file-choose="photo">Choose photo</button></ui-button>`. Keep the declared upload input named `photo` in that same form. Choosing a file makes no store write. The form submits its normal image value or uploaded object key. A replay uses that value without invoking the file picker.

A Vercel `<ui-file-input>` supports a local browse trigger, drop zone and file list. Native `accept`, `multiple`, `max-files`, `min-size` and `max-size` constrain intake. The SDK owns the selection until removal or screen disposal. Route changes discard it, including on cached screens. Displaying a filename in the list creates no app row. The existing form upload path commits an uploaded object key on submission. A picker inside a form, document-wide drop or paste targets, directory traversal and restoring raw files from history require separate contracts.

In a Vercel OTP input, place `ui-otp-input-separator` between runs of `ui-otp-input-slot`. The separator is decorative and takes no digit position. The native input retains the accessible label and value.

A static Vercel tree accepts nested groups, keyboard expansion and single selection. A bound tree stores a JSON string item key or `null`. A color picker with one authored text input accepts the native area, hue slider, swatch and channel inputs. Its bound row stores a JSON string containing a lowercase hex color. A navigation menu can keep its popup next to its trigger and render native links. A shared navigation viewport moves panels to a different subtree and needs a separate ownership contract.

The [[../maintenance/audit-native-guide-markup.ts|guide audit]] runs the HTML fences in every pinned Vercel component guide through native discovery and generation. Run `deno run --no-lock -A maintenance/audit-native-guide-markup.ts` from `plugins/pronto` after installing the pinned UI SDK dependencies. The [[../testdata/native-catalog/guide-coverage.json|pinned guide results]] include each heading, line number and actual diagnostic. Of the 202 HTML fences, 78 compile as pasted and 82 return a diagnostic. Another 26 include imperative scripts and 16 contain custom parts or fragments without a registered root. The audit excludes TypeScript and CSS fences. Pass `--check` to verify the saved results. A passing snippet has compiled. The [[../basecoat-components_test.ts|packaged browser suite]] exercises behavior, row restore and route disposal for its fixtures. The [API inventory](https://github.com/bonisoft3/omnishell/blob/v0.84.1/components/ui-sdk/src/parity-catalog.js) separately classifies the pinned attributes, members and events.

The following native compositions complete the component roster.

| Component | Authoring contract |
| --- | --- |
| Basecoat chart | Place a canvas with static JSON in `data-chart-data` inside its own `div.chart`. The pinned Chart.js renderer owns the canvas, legend and tooltip for the lifetime of the screen interaction. |
| Basecoat sidebar | Give the sidebar an ID and point a same-screen button’s `aria-controls` at it. One sidebar per screen owns its mobile focus behavior. Its open state is transient. Use the shell’s button shortcut for keyboard invocation. |
| Basecoat toast, Vercel toast and Vercel overlays | Use an empty `ol.toaster`, `ui-toast-region` or `ui-overlay-host` with an ID. A same-screen button selects the receiver with `commandfor` and sends `command="--notify"`. Supply `data-title` and optionally `data-description` and `data-duration` in milliseconds. Each receiver owns its queue. For a confirmation that changes app state, use the row-bound alert dialog and command described above. |
| Vercel image cropper | Set a relative packaged image path on the root’s `src`. Inside the viewport, author the image part with an `img` and alt text, a selection and optional handles. Rotate, flip and zoom controls edit a transient crop. Screen disposal resets that geometry. Image export and saving bytes need an explicit effect. |
| Vercel waterfall | Bind the root’s `input` to a row field containing an array. Each item has a unique string `value`, a string `label`, finite numeric `start` and nonnegative `duration`, and optional `children` in the same format. Author headers, column headers, axes and marks. The SDK generates the treegrid rows from the current trace, including after row restore. Keyboard expansion stays local. |

Within adopted families, Basecoat’s multiple combobox reparents the text editor and creates removable chips. A chip region needs ownership independent of that editor. The Vercel color picker’s canvas and eyedropper, tree loading, checking and reordering, cross-root portals, external targets, render callbacks and caller-held controllers also need their own contracts. For compositions with an existing contract, supply the required row, command, named target or explicit locale. An isolated part or an ellipsis in a guide still needs the surrounding component markup. Composing a field with a second writer for a control’s accessible name, grouping independently bound toggles or checkboxes, and forwarding native form submission require an explicit owner for the shared state or effect.

The current gallery uses SPA screens and tab-local rows. It does not establish
coherent M-SSR restoration, native-terminal translation or arbitrary upstream
callback/method compatibility. Those require separate conformance cases.

## Stateless SDK primitives and composition

`button`, `avatar`, `separator`, `toolbar` and `scroll-area` also use
`sdk-control`, but have no application-state binding. Their fixed registry
binding mode is `none`: supplying an input, output or state row is an error.
The compiler emits no dummy entity, commit bridge or machine.

```cue
surface: interactions: notebook_tools: {
 kind: "sdk-control"
 control: "toolbar"
 screen: "workspace"
 element: "notebook-tools"
 config: {}
}
```

Author the upstream parts beneath `<ui-toolbar id="notebook-tools">`.
A nested toggle is a separate declaration with its real output row. The toolbar
coordinates keyboard movement; the toggle owns its pressed-state attributes.
Ordinary button actions still need an app action or navigation target. Registering
an SDK button does not exempt an otherwise unwired button from lint.

Component roots may nest if their concrete attribute, editing and scrolling
claims are disjoint. A parent cannot write through a child's opaque content.
Profile-specific part attributes are validated by element selector and type;
a part's options do not become available on every other SDK element.

Scroll-area viewports declare scroll-position ownership. SDK inline styles are
listed per property, including shorthand footprints, so a screen update can
preserve SDK overflow while changing authored dimensions. Conflicting authored
inline properties fail generation. See [Margin](https://github.com/bonisoft3/pronto/blob/main/apps/ui-sdk/README.md)
for the working-surfaces composition and its browser checks.


## Overlay controls

`dialog`, `alert-dialog`, `popover`, `tooltip`, `hover-card` and `drawer`
use the same `sdk-control` declaration with a boolean encoded in the output
row's JSON string. The SDK owns transient interaction; the ordinary generated
machine admits the declared row output. External row admission is silent.

```cue
surface: interactions: visit_dialog: {
 kind: "sdk-control"
 control: "dialog"
 screen: "workspace"
 element: "visit-dialog"
 config: {}
 output: {table: "panels", id: "visit", field: "open"}
}
```

Author the upstream trigger, content, title, description and close parts. On a Vercel-enabled screen, generation supplies the native drawer viewport around direct content and the native OTP input when only slots are authored. The host resolves ownership and focus against those nodes before mounting. Explicit declarations on other screens still need their authored structural parts.
Content may contain ordinary IVM regions; it is not made opaque to the renderer.
Tooltip and hover-card triggers that are links keep their app navigation action;
a hover explanation does not turn an otherwise unwired button into an action.

The reviewed modes are dialog presentation, popover presentation, and pointer
drawers. Modal document effects are explicitly declared. Pending hover/focus
intent is canceled on disposal. Modal inertness covers newly inserted outside
nodes by the next mutation-observer delivery and releases reference counts when
the modal closes. Renderer updates preserve current SDK attributes while their
authored defaults are unchanged; an explicit authored change still applies.

These profiles do not yet cover external portals/anchor references, sheet/auto
presentation, callback completion, payloads, drawer snap bindings or touch-scroll
handoff. The upstream public API inventory tracks those remaining contracts. [Margin](https://github.com/bonisoft3/pronto/blob/main/apps/ui-sdk/README.md) exercises the
reviewed overlay modes with live collaborator lists and route teardown.

## Segmented date and time inputs

`date-input` and `time-input` bind one nullable value through the ordinary
`sdk-control` output row. The row contains JSON text: `null` for an empty or
partial edit, or a canonical date/time string. Both controls require explicit
`locale`, `hour-cycle` (12 or 24), and `granularity`. Date inputs also require a
canonical `reference-date` so stepping an empty segment does not depend on the
wall clock.

```cue
surface: interactions: appointment_date: {
 kind: "sdk-control"
 control: "date-input"
 screen: "workspace"
 element: "appointment-date"
 config: {
  locale: "en-US"
  "hour-cycle": 24
  granularity: "day"
  "reference-date": "2024-02-29"
 }
 output: {table: "appointments", id: "main", field: "date"}
}
```

Author an empty `<ui-date-input id="appointment-date"></ui-date-input>` root;
the SDK generates and owns its editable segments. The root's descendants are
opaque to IVM and screen morphing preserves active editing and segment identity.
For a time input, use `ui-time-input` and omit `reference-date`.

Date granularity supports `day`, `hour`, `minute`, and `second`; time granularity
supports `hour`, `minute`, and `second`. Values must round-trip the pinned SDK
exactly. A day value is `2024-02-29`; a minute date-time is
`2024-02-29T23:59`; a minute time is `23:59`. Hour precision retains the `:00`
minutes in its canonical string. Extra precision, invalid leap dates, malformed
bounds, and values outside `min`/`max` fail validation instead of being silently
truncated or clamped. Date-only bounds apply to the whole date at finer precision.

The compiler and selected browser entry load the same trusted codec module.
Unrelated controls do not load temporal primitives. Unavailable-date callbacks,
native form submission, and native form reset are outside these profiles.

## Shared control adapter

The Basecoat and Vercel catalogs use [the terminal’s control adapter](https://github.com/bonisoft3/omnishell/blob/v0.84.1/components/interaction-adapter.js) for scoped mounting, disposal and bound values. A profile resolves its native parts under a single declared root and registers cleanup as it acquires listeners or subscriptions. Stopping a mount invalidates its signal and releases its resources in reverse order. Profiles retain their own markup, codecs and declared DOM effects.

For a bound control, the adapter reads and subscribes to the declared row. The profile decodes a user event and presents an admitted row value to the widget. A valid user edit commits through the generated machine bridge. Presenting a different admitted value invalidates older queued edits. Synchronous vendor events during that presentation produce no commit. Hover, focus and selection ranges stay with the mounted widget unless the component has an explicit state binding for the interaction.

App declarations select reviewed profiles and restricted callbacks. The mount, DOM and store objects belong to the trusted terminal implementation.

## daisyUI and native HTML controls

Set `daisyui: true` on the screen. Pronto packages the daisyUI 5.8.3 light theme, all 61 component stylesheets and the four daisyUI utility sheets in upstream cascade order. The shared stylesheet scopes those styles to opted-in screens. The stylesheet adds no JavaScript or host-DOM hatch. The [[../daisyui-components_test.ts|roster test]] checks one rendered style per component family both inside and outside the opted-in screen.

Use native elements for keyboard behavior. A button can open a popover, Tab reaches its links, and Escape dismisses it. A summary toggles a disclosure, a select accepts type-ahead, and arrow keys move within a radio group. The form submits the browser’s committed change. Rebinding the row updates both controls silently. A styled list of links uses normal tab order. A composite menu with roving arrow-key focus needs a controller that implements that interaction.

CSS coverage includes the upstream calendar skins. Cally, React DayPicker and Vanilla Calendar Pro each require a separate runtime. The package also leaves theme switching, Tailwind’s general utilities, document resets and page-wide scroll rules to the surrounding app. Use an existing Pronto binding or machine when a snippet needs stored progress, a running timer or an application action.

A popover or dialog can open and dismiss entirely in the browser. To persist a choice, bind the select to a row with the usual update form and `data-value`. To send a machine event from a native button, declare a screen command on the owning screen.

```cue
surface: screens: away: {
    daisyui: true
    commands: archive: {source: "archive-confirm", target: "archive-machine"}
}
```

The archive confirmation button uses `type="button" commandfor="archive-question" command="close"` inside that dialog. The machine handles `command-archive`. A cancel button can use the same native close attributes without a command mapping. A plain button is also a supported source. The source and machine must each have a unique static ID on the screen. The markup checker validates ownership, the event and any deferred completion mapping at build time. See [[../testdata/native-catalog/daisyui.html|the packaged HTML examples]].
