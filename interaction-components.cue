package pronto

import "strings"

#NativeInteractionComponent: {
	let C = self
	name:  string & =~"^[a-z][a-z0-9_]*$"
	kind:  "combobox" | "multiselect"
	label: string
	messages: {
		label: string
		if C.kind == "combobox" {open: string, empty: string}
		if C.kind == "multiselect" {groups: [string]: string}
	}
	templates?:   {option: {src: string & =~"^shell/templates/[a-zA-Z0-9_-]+[.]html$"}}
	screen:       string
	state:        {table: *"interaction_\(name)_state" | string, id: *output.id | string}
	options:      {table: string}
	output:       {table: string, id: string, field: string, writes?: string & !=field}
	optionPrefix: "\(name)-option-"
	if kind == "combobox" {views: {options: *"interaction_\(name)_options" | string}}
	if kind == "multiselect" {
		groups: [string, ...string]
		views: {
			groups: *{for i, group in C.groups {"interaction_\(name)_group\(i)": group}} | {[string]: string}
			chips:  *"interaction_\(name)_chips" | string
		}
	}
}

#InteractionComponent: #BasecoatControlComponent | #NativeInteractionComponent | #TokenEditorComponent | #SDKComboboxComponent | #SDKCalendarComponent | #SDKControlComponent

#TokenEditorComponent: {
	let C = self
	name:    string & =~"^[a-z][a-z0-9_]*$"
	kind:    "token-editor"
	state:   {table: "interaction_\(name)_state", id: "main"}
	screen:  string & =~"^[a-z][a-z0-9_-]*$"
	element: string & =~"^[a-z][a-z0-9_-]*$"
	options: table: string
	output: {table: string, id: string, field: string}
	mentions: {
		element: string & =~"^[a-z][a-z0-9_-]*$"
		filter: src: string & =~"^shell/callbacks/[a-z][a-z0-9_-]*[.]js$"
		where?: string & !=""
		char:  *"@" | string & =~"^.$"
		type:  *"mention" | string & =~"^[a-z][a-z0-9_-]*$"
		limit: *40 | int & >=1 & <=100
	}
	dom: #InteractionDOM & {
		profile: "ui-sdk/token-editor-v1"
		opaque:  [close({root: C.element, part: "ui-token-input-editor"})]
		effects: {
			presentation: [
				close({root: C.element, writes: ["editor-value", "token-state"], attributes: ["data-package-ready", "data-slot"]}),
				close({root: C.element, part: "ui-token-input-editor", writes: ["editor-accessibility"], attributes: ["data-slot", "role", "id", "aria-multiline", "contenteditable", "data-empty", "data-disabled", "data-readonly", "aria-disabled", "aria-readonly", "aria-placeholder", "tabindex", "aria-autocomplete", "aria-haspopup", "aria-controls", "aria-expanded", "aria-activedescendant"]}),
				close({root: C.mentions.element, writes: ["suggestion-state"], attributes: ["data-slot", "data-open", "data-closed"]}),
				close({root: C.mentions.element, part: "ui-trigger-menu-content", writes: ["popup-position"], attributes: #SDKPopupAttributes}),
				for selector in ["ui-trigger-menu-list", "ui-trigger-menu-item", "ui-trigger-menu-empty"] {
					close({root: C.mentions.element, part: selector, writes: ["option-accessibility"], attributes: #SDKOptionAttributes})
				},
				close({root: "interaction-\(C.name)-error", writes: ["hidden", "textContent"]}),
			]
			focus:     [close({root: C.element})]
			selection: [close({root: C.element, part: "ui-token-input-editor"})]
			output:    [{C.output, bridge: "interaction-\(C.name)-commit"}]
			document:  ["ui-sdk-shared-styles", "ui-sdk-live-announcer"]
		}
	}
}

#SDKComboboxComponent: {
	let C = self
	name:     string & =~"^[a-z][a-z0-9_]*$"
	kind:     "sdk-combobox"
	screen:   string & =~"^[a-z][a-z0-9_-]*$"
	// A repeated combobox is a field of its row's form, which carries the value.
	repeated?: string & =~"^[a-z][a-z0-9_-]*$"
	if repeated != _|_ {
		element?:     _|_
		state?:       _|_
		output?:      _|_
		query?:       _|_
		dialog?:      _|_
		maxSelected?: _|_
		options: {filter: "contains" | "startsWith" | false, overflow: "truncate", labelField: "label"}
	}
	if repeated == _|_ {
		element: string & =~"^[a-z][a-z0-9_-]*$"
		state: {table: "interaction_\(name)_state", id: "main"}
		output: {table: string, id: string, field: string}
	}
	multiple: *false | bool
	if !multiple {maxSelected?: _|_}
	if multiple {maxSelected?: int & >=1}
	query?: {table: string, id: string, field: string}
	options: {
		table:       string
		filter:      {src: string & =~"^shell/callbacks/[a-z][a-z0-9_-]*[.]js$"} | "contains" | "startsWith" | false
		where?:      string & !=""
		emptyWhere?: string & !=""
		order:       *"id.asc" | string & =~"^[a-z_][a-z0-9_]*\\.(?:asc|desc)(?:,[a-z_][a-z0-9_]*\\.(?:asc|desc))*$"
		labelField:  *"label" | string & =~"^[a-z_][a-z0-9_]*$"
		if C.repeated == _|_ {limit: *40 | int & >=1}
		if C.repeated != _|_ {limit?: int & >=1 | =~"^\\{[a-z_][a-z0-9_]*\\}$"}
		overflow:    "error" | "truncate"
	}
	if C.query == _|_ {
		options: filter: *"contains" | _
	}
	if C.query != _|_ {
		options: filter: *false | _
	}
	let _hasQueryPlaceholder = [
		if C.repeated == _|_ if C.options.where != _|_ if strings.Contains(C.options.where, "{query}") {true},
		false,
	][0]
	if !_hasQueryPlaceholder {
		options: emptyWhere?: _|_
	}
	let _clientFiltered = [
		if C.query == _|_ if C.options.filter != false {true},
		false,
	][0]
	if _clientFiltered if C.repeated == _|_ {
		options: overflow: *"error" | "truncate"
	}
	if !_clientFiltered {
		options: overflow: *"truncate" | "error"
	}
	dialog?: element: string & =~"^[a-z][a-z0-9_-]*$"
	let Root = {
		if C.repeated != _|_ {repeated: C.repeated}
		if C.repeated == _|_ {root: C.element}
	}
	dom: #InteractionDOM & {
		if C.dialog != _|_ {profile: "ui-sdk/combobox-dialog-v1"}
		if C.dialog == _|_ {profile: "ui-sdk/combobox-v1"}
		opaque: [
			if C.multiple {close({Root, part: "ui-combobox-chips", optional: true})},
			if _hasQueryPlaceholder {close({Root, part: "ui-combobox-list"})},
		]
		effects: {
			presentation: [
				close({Root, writes: ["input-value", "combobox-state"], attributes: ["data-package-ready", "data-slot", "data-open", "data-closed", "data-disabled", "data-readonly", "data-focused", "multiple"]}),
				close({Root, part: "ui-combobox-input input", writes: ["input-accessibility"], attributes: ["data-slot", "role", "id", "aria-expanded", "aria-controls", "aria-activedescendant", "aria-autocomplete", "aria-haspopup", "autocomplete", "spellcheck", "autocapitalize", "aria-disabled", "aria-readonly", "aria-labelledby", "aria-required", "readonly", "disabled", "data-open", "data-closed", "data-disabled", "data-readonly", "data-required"]}),
				for selector in ["ui-combobox-input", "ui-combobox-label"] {
					close({Root, part: selector, writes: ["input-label-accessibility"], attributes: ["data-slot", "id", "for", "data-disabled", "data-readonly", "data-required"]})
				},
				for selector in ["ui-combobox-trigger", "ui-combobox-trigger button", "ui-combobox-clear", "ui-combobox-clear button"] {
					close({Root, part: selector, writes: ["combobox-control-accessibility"], attributes: ["data-slot", "id", "type", "tabindex", "disabled", "hidden", "aria-expanded", "aria-controls", "data-open", "data-closed", "data-disabled", "data-readonly", "data-required"]})
				},
				for selector in ["ui-combobox-chips", "ui-combobox-chip", "ui-combobox-chip-remove", "ui-combobox-chip-remove button", "ui-combobox-chips-overflow"] {
					close({Root, part: selector, writes: ["combobox-chips-accessibility"], attributes: ["data-slot", "id", "role", "hidden", "tabindex", "disabled", "aria-label", "aria-labelledby", "aria-orientation", "aria-disabled", "data-disabled", "data-value", "data-readonly", "data-required"]})
				},
				close({Root, part: "ui-combobox-content", writes: ["popup-position"], attributes: #SDKPopupAttributes}),
				for selector in ["ui-combobox-list", "ui-combobox-item", "ui-combobox-item-text", "ui-combobox-item-indicator", "ui-combobox-item-icon", "ui-combobox-empty", "ui-combobox-status", "ui-combobox-group", "ui-combobox-group-label", "ui-combobox-separator", "ui-combobox-arrow"] {
					close({Root, part: selector, writes: ["option-accessibility"], attributes: #SDKOptionAttributes})
				},
				if C.dialog != _|_ {close({root: C.dialog.element, writes: ["dialog-state"], attributes: ["data-slot", "data-open", "data-closed"]})},
				if C.dialog != _|_ for selector in ["ui-dialog-content", "ui-dialog-backdrop"] {
					close({root: C.dialog.element, part: selector, writes: ["dialog-accessibility"], attributes: #SDKPopupAttributes})
				},
				if C.dialog != _|_ for selector in ["ui-dialog-title", "ui-dialog-description", "ui-dialog-close", "ui-dialog-close button"] {
					close({root: C.dialog.element, part: selector, writes: ["dialog-label-accessibility"], attributes: ["data-slot", "id", "role"]})
				},
				if C.dialog != _|_ for selector in ["ui-dialog-trigger", "ui-dialog-trigger button"] {
					close({root: C.dialog.element, part: selector, writes: ["dialog-trigger-accessibility"], attributes: ["data-slot", "id", "aria-haspopup", "aria-controls", "aria-expanded", "data-open", "data-closed"]})
				},
				if C.repeated == _|_ {close({root: "interaction-\(C.name)-error", writes: ["hidden", "textContent"]})},
			]
			if C.dialog != _|_ {focus: [close({root: C.dialog.element, restore: "previous-connected"})]}
			if C.dialog == _|_ {focus: [close({Root})]}
			selection: [close({Root, part: "ui-combobox-input input"})]
			output: [
				if C.repeated == _|_ {{C.output, bridge: "interaction-\(C.name)-commit"}},
				if C.query != _|_ {C.query, bridge: "interaction-\(C.name)-query"},
			]
			if C.dialog != _|_ {document: ["ui-sdk-shared-styles", "ui-sdk-live-announcer", "modal-outside-inert", "modal-scroll-lock"]}
			if C.dialog == _|_ {document: ["ui-sdk-shared-styles", "ui-sdk-live-announcer"]}
		}
	}
}

#InteractionDOMTarget: {
	root?:     string & =~"^[a-z][a-z0-9_-]*$"
	repeated?: string & =~"^[a-z][a-z0-9_-]*$"
	part?:     string
	scope?:    string & !=""
	...
} & ({root: _, repeated?: _|_} | {repeated: _, root?: _|_})

#InteractionDOM: {
	profile: string
	opaque:  [...#InteractionDOMTarget]
	effects: {
		presentation: [...{#InteractionDOMTarget, writes: [...string], attributes?: [...string], styles?: [...string]}]
		focus:        [...{#InteractionDOMTarget, restore?: "previous-connected"}]
		selection:    [...#InteractionDOMTarget]
		scroll?:      [...#InteractionDOMTarget]
		commands?:    [...{name: string, target: string, source?: string, value?: string, completion?: #CommandCompletion}]
		output:       [...{table: string, id: string, field: string, bridge?: string}]
		document:     [...string]
	}
}

#SDKPopupAttributes:  ["data-slot", "hidden", "role", "id", "tabindex", "data-open", "data-closed", "data-trigger", "popover", "style", "data-side", "data-align", "data-starting-style", "data-ending-style", "inert", "aria-labelledby", "aria-describedby", "aria-modal", "data-presentation", "data-modality"]
#SDKOptionAttributes: ["data-slot", "id", "role", "aria-busy", "aria-selected", "hidden", "data-highlighted", "data-selected", "tabindex"]

#SDKCallbackSource: close({
	src:     string & =~"^shell/callbacks/[a-z][a-z0-9_-]*[.]js$"
	inputs!: []
})

#SDKCalendarComponent: {
	let C = self
	name:    string & =~"^[a-z][a-z0-9_]*$"
	kind:    "sdk-calendar"
	state:   {table: "interaction_\(name)_state", id: "main"}
	screen:  string & =~"^[a-z][a-z0-9_-]*$"
	element: string & =~"^[a-z][a-z0-9_-]*$"
	output:  {table: string, id: string, field: string}
	calendar: {
		mode:         "single" | "multiple" | "range"
		today:        #SDKCalendarDate
		month:        string & =~"^[0-9]{4}-(0[1-9]|1[0-2])$"
		locale:       string & !=""
		timeZone:     string & !=""
		weekStartsOn: int & >=0 & <=6
		min?:         #SDKCalendarDate
		max?:         #SDKCalendarDate
		unavailable?: #SDKCallbackSource
		if mode == "range" {
			minDays?: int & >=1
			maxDays?: int & >=1
		}
	}
	dom: #InteractionDOM & {
		profile: "ui-sdk/calendar-v1"
		opaque:  [close({root: C.element})]
		effects: {
			presentation: [close({root: C.element, writes: ["calendar-value", "calendar-state", "calendar-descendants"], attributes: ["data-package-ready", "data-slot", "data-mode", "data-disabled", "data-readonly"]})]
			focus:        [close({root: C.element})]
			selection:    []
			output:       [{C.output, bridge: "interaction-\(C.name)-commit"}]
			document:     ["ui-sdk-shared-styles"]
		}
	}
}

#SDKCalendarDate: string & =~"^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$"

#CommandCompletion: close({success: string & !="", failure: string & !=""})

#ComponentCommands: [string & =~"^[a-z][a-z0-9_-]*$"]: close({
	completion?: #CommandCompletion
	source: string & =~"^[a-z][a-z0-9_-]*$"
	target: string & =~"^[a-z][a-z0-9_-]*$"
})

#ItemCommands: [string & =~"^[a-z][a-z0-9_-]*$"]: close({
	completion?: #CommandCompletion
	target: string & =~"^[a-z][a-z0-9_-]*$"
} & ({source: string & =~"^[a-z][a-z0-9_-]*$"} | {value: string & !=""}))

#SDKControlComponent: {
	let C = self
	let P = #SDKControlProfiles[C.control]
	name:    string & =~"^[a-z][a-z0-9_]*$"
	kind:    "sdk-control"
	control: #SDKControlName
	screen:  string & =~"^[a-z][a-z0-9_-]*$"
	config:  P.config
	local:   *false | bool
	let mode = [if C.local {"none"}, P.bindingMode][0]
	bindingMode: mode
	if C.local {control: #SDKLocalControl}
	if mode == "none" {input?: _|_, output?: _|_, state?: _|_}
	if mode == "read" {input: {table: string, id: string, field: string}, output?: _|_, state?: _|_}
	if mode == "write" {
		input?: _|_
		state:  {table: "interaction_\(name)_state", id: "main"}
		output: {table: string, id: string, field: string}
	}
	dom: #InteractionDOM & {
		profile: "ui-sdk/control-\(C.control)-v1"
		effects: {
			if C.commands != _|_ {commands: [for key, command in C.commands {close({name: key, for k, v in command {(k): v}})}]}
			if C.commands == _|_ {commands?: _|_}
			if mode != "write" {output: []}
			if mode == "write" {output: [{C.output, bridge: "interaction-\(C.name)-commit"}]}
			document: P.dom.document
		}
	}
} & ({
	let C = self
	let P = #SDKControlProfiles[C.control]
	element:   string & =~"^[a-z][a-z0-9_-]*$"
	repeated?: _|_
	if C.control == "menu" || C.control == "command" || C.control == "dialog" || C.control == "alert-dialog" || C.control == "drawer" {commands?: #ItemCommands}
	if C.control == "button" || C.control == "toolbar" || C.control == "field-set" || C.control == "field-group" {commands?: #ComponentCommands}
	if len(P.targets) == 0 {targets?: _|_}
	if len(P.targets) > 0 {
		targets: close({for slot, _ in P.targets {(slot): string & =~"^[a-z][a-z0-9_-]*$"}})
	}
	dom: {
		opaque: [for target in P.dom.opaque {close({root: C.element, for key, value in target {(key): value}})}]
		effects: {
			presentation: [
				for target in P.dom.presentation {close({root: C.element, for key, value in target {(key): value}})},
				for slot, target in P.targets {close({root: C.targets[slot], for key, value in target.presentation {(key): value}})},
			]
			focus: [
				for target in P.dom.focus {close({root: C.element, for key, value in target {(key): value}})},
				for slot, target in P.targets if target.focus {close({root: C.targets[slot]})},
			]
			selection: [for target in P.dom.selection {close({root: C.element, for key, value in target {(key): value}})}]
			scroll:    [for target in P.dom.scroll {close({root: C.element, for key, value in target {(key): value}})}]
		}
	}
} | {
	let C = self
	let P = #SDKControlProfiles[C.control]
	repeated:  string & =~"^[a-z][a-z0-9_-]*$"
	element?:  _|_
	control:   #SDKRepeatedControl
	commands?: _|_
	targets?:  _|_
	if P.bindingMode != "none" {local: true}
	dom: {
		opaque: [for target in P.dom.opaque {close({repeated: C.repeated, for key, value in target {(key): value}})}]
		effects: {
			presentation: [for target in P.dom.presentation {close({repeated: C.repeated, for key, value in target {(key): value}})}]
			focus:        [for target in P.dom.focus {close({repeated: C.repeated, for key, value in target {(key): value}})}]
			selection:    [if C.control != "input" && C.control != "textarea" for target in P.dom.selection {close({repeated: C.repeated, for key, value in target {(key): value}})}]
			scroll:       [for target in P.dom.scroll {close({repeated: C.repeated, for key, value in target {(key): value}})}]
		}
	}
})

#BasecoatNativeCommand: "button" | "button-group" | "dialog" | "alert-dialog"

#BasecoatControlComponent: {
	let C = self
	name:    string & =~"^[a-z][a-z0-9_]*$"
	kind:    "basecoat-control"
	control: "toast" | "chart" | "sidebar" | "code-block" | "button" | "button-group" | "dialog" | "alert-dialog" | "context-menu" | "menubar" | "navigation-menu" | "drawer" | "command" | "select" | "carousel" | "resizable" | "date-picker" | "combobox" | "accordion" | "range" | "tabs" | "input-otp" | "dropdown-menu" | "popover"
	screen:  string & =~"^[a-z][a-z0-9_-]*$"
	element: string & =~"^[a-z][a-z0-9_-]*$"
	let native = (#BasecoatNativeCommand & control) != _|_
	if native {commands: #ComponentCommands}
	if control == "accordion" || control == "tabs" || control == "drawer" || control == "popover" || control == "menubar" || control == "command" || control == "dropdown-menu" || control == "context-menu" {commands?: #ComponentCommands}
	if control == "sidebar" {triggers: [string & =~"^[a-z][a-z0-9_-]*$", ...string & =~"^[a-z][a-z0-9_-]*$"]}
	if control == "menubar" {arrows?: {src: string & =~"^shell/callbacks/[a-z][a-z0-9_-]*[.]js$"}}
	output?: {table: string, id: string, field: string}
	if output != _|_ {
		control: "date-picker" | "select" | "combobox" | "accordion" | "tabs" | "resizable" | "range" | "input-otp"
		state:   {table: "interaction_\(name)_state", id: "main"}
	}
	let popup = C.control == "combobox" || C.control == "dropdown-menu" || C.control == "popover"
	dom: #InteractionDOM & {
		profile: "basecoat/\(C.control)-v1"
		opaque:  [if C.control == "toast" {root: C.element}, if C.control == "chart" {root: C.element, jsonAttributes: ["data-chart-data","data-chart-series"]}, if C.control == "code-block" {root: C.element, part: ".code-block > output", scope: ".code-block"}, if C.control == "combobox" {root: C.element, part: ".combobox > button > span[data-basecoat-value-label]", scope: ".combobox", optional: true}, if C.control == "select" {root: C.element, part: "div.select > button > span", scope: "div.select"}, if C.control == "date-picker" {root: C.element, part: ".calendar", scope: ".date-picker"}, if C.control == "input-otp" {root: C.element, part: ".input-otp > div > div > span", scope: ".input-otp", many: true}]
		effects: {
			if C.commands != _|_ {commands: [for key, command in C.commands {close({name: key, for k, v in command {(k): v}})}]}
			if C.commands == _|_ {commands?: _|_}
			presentation: [
				if C.control == "dialog" || C.control == "alert-dialog" {root: C.element, writes: ["native-dialog"], attributes: ["open"]},
				if C.control == "sidebar" {root: C.element, writes: ["basecoat-sidebar-visibility"], attributes: ["aria-hidden","inert"]},
				if C.control == "sidebar" {root: C.element, part: ".sidebar > nav", scope: ".sidebar", writes: ["basecoat-sidebar-focus"], attributes: ["tabindex"]},
				if C.control == "sidebar" for button in C.triggers {root: button, writes: ["basecoat-sidebar-trigger"], attributes: ["aria-expanded"]},
				if C.control == "code-block" {root: C.element, part: "button[data-copy]", scope: ".code-block", writes: ["basecoat-copy-feedback"], attributes: ["data-copied"]},
				if !native {root: C.element, writes: ["basecoat-state"], attributes: ["data-\(C.control)-initialized"], if C.control == "range" {styles: ["--slider-value"]}},
				if C.control == "menubar" {root: C.element, part: ".menubar > * > button[role=menuitem]", scope: ".menubar", writes: ["basecoat-menu-trigger"], attributes: ["tabindex", "aria-expanded"]},
				if C.control == "menubar" {root: C.element, part: ".menubar > * > [data-popover][role=menu]", scope: ".menubar", writes: ["basecoat-menu-panel"], attributes: ["tabindex", "aria-hidden", "inert", "aria-activedescendant"]},
				if C.control == "menubar" {root: C.element, part: "[role=menu] [role^=menuitem]", scope: ".menubar", writes: ["basecoat-menu-item"], attributes: ["id", "class", "aria-checked"]},
				if C.control == "navigation-menu" {root: C.element, part: ".navigation-menu > ul > li > button", scope: ".navigation-menu", writes: ["basecoat-navigation-trigger"], attributes: ["aria-expanded"]},
				if C.control == "navigation-menu" {root: C.element, part: ".navigation-menu > ul > li > [data-popover]", scope: ".navigation-menu", writes: ["basecoat-navigation-panel"], attributes: ["aria-hidden", "inert", "data-instant"]},
				if C.output != _|_ && C.control == "range" {root: C.element, writes: ["basecoat-range-value"], attributes: ["value"]},
				if C.output != _|_ && C.control == "input-otp" {root: C.element, part: ".input-otp > input[type=text]", scope: ".input-otp", writes: ["basecoat-otp-value"], attributes: ["value"]},
				if C.control == "drawer" {root: C.element, writes: ["basecoat-dialog"], attributes: ["open", "data-closing"], styles: ["--_drawer-bottom", "--_drawer-viewport-height"]},
				if C.control == "carousel" {root: C.element, part: ".carousel > button", scope: ".carousel", writes: ["basecoat-carousel-navigation"], attributes: ["hidden", "disabled"]},
				if C.control == "resizable" {root: C.element, writes: ["basecoat-panel-size"], styles: ["--_resizable-value"]},
				if C.control == "resizable" {root: C.element, part: ".resizable > [role=separator]", scope: ".resizable", writes: ["basecoat-divider"], attributes: ["tabindex", "aria-orientation", "aria-valuenow", "aria-valuemin", "aria-valuemax"]},
				if C.control == "resizable" {root: C.element, part: ".resizable > :first-child,.resizable > :last-child", scope: ".resizable", writes: ["basecoat-panel-visibility"], attributes: ["inert"]},
				if C.control == "command" {root: C.element, part: "header input", scope: ".command", writes: ["basecoat-command-active"], attributes: ["aria-activedescendant"]},
				if C.control == "command" {root: C.element, part: "[role=option],[role=menuitem]", scope: ".command", writes: ["basecoat-command-item"], attributes: ["id", "class", "aria-hidden", "tabindex"]},
				if C.control == "select" {root: C.element, part: "div.select > button", scope: "div.select", writes: ["basecoat-select-trigger"], attributes: ["role", "aria-expanded", "aria-activedescendant"]},
				if C.control == "select" {root: C.element, part: "[role=option]", scope: "div.select", writes: ["basecoat-select-option"], attributes: ["class", "id", "aria-selected"]},
				if C.control == "select" {root: C.element, part: "[data-popover]", scope: "div.select", writes: ["basecoat-select-popup"], attributes: ["aria-hidden"]},
				if C.control == "select" {root: C.element, part: "input[type=hidden]", scope: "div.select", writes: ["basecoat-select-value"], attributes: ["value"]},
				if C.control == "tabs" {root: C.element, part: "[role=tab]", scope: ".tabs", writes: ["basecoat-tab"], attributes: ["aria-selected", "tabindex"]},
				if C.control == "tabs" {root: C.element, part: "[role=tabpanel]", scope: ".tabs", writes: ["basecoat-panel"], attributes: ["hidden"]},
				if C.control == "input-otp" {root: C.element, part: "span", scope: ".input-otp", writes: ["basecoat-otp"], attributes: ["data-active", "data-caret"]},
				if popup && C.control != "combobox" {root: C.element, part: ".\(C.control) > button", scope: ".\(C.control)", writes: ["basecoat-trigger"], attributes: ["aria-expanded"]},
				if popup {root: C.element, part: "[data-popover]", scope: ".\(C.control)", writes: ["basecoat-popup"], attributes: ["aria-hidden", "inert", "data-empty"]},
				if C.control == "context-menu" {root: C.element, part: ".context-menu > :first-child", scope: ".context-menu", writes: ["basecoat-trigger"], attributes: ["aria-expanded"]},
				if C.control == "context-menu" {root: C.element, part: ".context-menu > [role=menu]", scope: ".context-menu", writes: ["basecoat-menu"], attributes: ["hidden", "tabindex", "aria-activedescendant"], styles: ["left", "top", "transform-origin"]},
				if C.control == "context-menu" {root: C.element, part: "[role=menu] [role^=menuitem]", scope: ".context-menu", writes: ["basecoat-menuitem"], attributes: ["id", "class", "aria-checked"]},
				if C.control == "dropdown-menu" {root: C.element, part: "[role=menu]", scope: ".dropdown-menu", writes: ["basecoat-menu"], attributes: ["aria-activedescendant", "tabindex"]},
				if C.control == "dropdown-menu" {root: C.element, part: "[role^=menuitem]", scope: ".dropdown-menu", writes: ["basecoat-menuitem"], attributes: ["class", "id", "aria-checked"]},
				if C.control == "combobox" {root: C.element, part: ".input-group button[aria-haspopup=listbox],.combobox > button[aria-haspopup=listbox]", scope: ".combobox", writes: ["basecoat-trigger"], attributes: ["aria-expanded"]},
				if C.control == "combobox" {root: C.element, part: ".input-group button[data-clear]", scope: ".combobox", writes: ["basecoat-clear"], attributes: ["hidden"]},
				if C.control == "combobox" {root: C.element, part: "input[role=combobox]", scope: ".combobox", writes: ["basecoat-editor"], attributes: ["value", "aria-expanded", "aria-activedescendant"]},
				if C.control == "combobox" {root: C.element, part: "input[type=hidden]", scope: ".combobox", writes: ["basecoat-value"], attributes: ["value"]},
				if C.control == "combobox" {root: C.element, part: "[role=option]", scope: ".combobox", writes: ["basecoat-option"], attributes: ["aria-selected", "aria-hidden", "class", "id"]},
				if C.control == "date-picker" {root: C.element, part: "input", scope: ".date-picker", writes: ["basecoat-date-field"], attributes: ["value", "aria-invalid", "type", "class", "readonly", "tabindex"]},
				if C.control == "date-picker" {root: C.element, part: "button", scope: ".date-picker", writes: ["basecoat-date-trigger"], attributes: ["data-empty"]},
				if C.control == "accordion" {root: C.element, part: "details", scope: ".accordion", writes: ["basecoat-disclosure"], attributes: ["open"]},
			]
			focus:     [if C.control == "toast" {root: C.element}, if C.control == "sidebar" for button in C.triggers {root: button}, if C.control == "sidebar" || C.control == "dialog" || C.control == "alert-dialog" || C.control == "context-menu" || C.control == "menubar" || C.control == "navigation-menu" || C.control == "drawer" || C.control == "select" || C.control == "carousel" || C.control == "resizable" || C.control == "date-picker" || C.control == "tabs" || popup {root: C.element}]
			selection: [if C.control == "combobox" {root: C.element, part: "input[role=combobox]"}, if C.control == "input-otp" {root: C.element, part: "input[type=text]"}]
			scroll:    [if C.control == "context-menu" {root: C.element, part: ".context-menu > [role=menu]", scope: ".context-menu"}, if C.control == "menubar" {root: C.element, part: ".menubar > * > [data-popover][role=menu]", scope: ".menubar", many: true}, if C.control == "command" {root: C.element, part: "[role=menu],[role=listbox]", scope: ".command"}, if C.control == "select" {root: C.element, part: "[role=listbox]", scope: "div.select"}, if C.control == "carousel" {root: C.element, part: ".carousel > ul", scope: ".carousel"}, if C.control == "dropdown-menu" || C.control == "combobox" {root: C.element, part: "[data-popover]", scope: ".\(C.control)"}]
			output:    [if C.output != _|_ {C.output, bridge: "interaction-\(C.name)-commit"}]
			document:  [if C.control == "chart" {"basecoat-chart-theme-observer"}, if C.control == "code-block" {"clipboard-write-code-on-activation"}, if C.control == "context-menu" || C.control == "menubar" || C.control == "navigation-menu" || C.control == "select" || popup {"basecoat-popup-events"}]
		}
	}
}
