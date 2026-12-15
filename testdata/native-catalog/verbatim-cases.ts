// Each projection has only the state and operations exercised by its recorded branch.
export type Probe = {
	control: string;
	marker: string;
	setup: string;
	run: string;
	html: string;
	browser: string;
	expect: unknown;
	denied?: string;
};

const option = (role: string) =>
	["a", "b"].map((id) =>
		`<button role="${role}" id="${id}" data-value="${id}">${id}</button>`
	).join("");
const choice =
	`const root = {}; const options = ["a","b"]; const state = {options, visibleOptions:options, activeIndex:0, popover:{getAttribute:()=>"false"}}; const states = new Map([[root,state]]); let result; const setActiveOption = (_, i) => result = options[i]; const scrollOptionIntoListbox = (_, item) => { if (item !== result) throw Error("scroll target mismatch"); };`;
const openLast =
	'const field = q("[aria-activedescendant]") || q("input[role=combobox], button"); key(field,"End"); return field.getAttribute("aria-activedescendant");';
const popupHtml =
	'<button aria-expanded="false">Show</button><div data-popover aria-hidden="true"><button autofocus>Inside</button></div>';
const accordion =
	'<div class="accordion"><details open><summary>First</summary></details><details><summary>Second</summary></details></div>';
const picker =
	'<div class="date-picker"><input type="date" hidden><input data-date-format="Y-m-d"><div class="popover"><button aria-expanded="false">Date</button><div data-popover><div class="calendar"></div></div></div></div>';

export const probes: Probe[] = [
	{
		control: "sidebar", marker: "const isOpen = ",
		setup: "const isMobile = () => false; const desktopOpen = true; const mobileOpen = false;",
		run: "return handler();",
		html: '<aside class="sidebar" data-initial-open="true"><nav>Pages</nav></aside>',
		browser: 'return q(".sidebar").getAttribute("aria-hidden") === "false";', expect: true,
	},
	{
		control: "chart", marker: "const valueFor = ",
		setup: "", run: 'return handler({label:"January"}, "label");',
		html: '<div class="chart"><canvas></canvas></div>',
		browser: 'return window.basecoat.chart(q("canvas"),{Chart:window.Chart,data:[{label:"January",hits:2}],series:{hits:{label:"Hits"}}}).data.labels[0];', expect: "January",
	},
	{
		control: "toast", marker: "const escapeHtml = ",
		setup: "", run: 'return handler("<saved>");',
		html: '<ol class="toaster"><li class="toast"><div class="toast-content"></div></li></ol>',
		browser: 'return q("ol").toast({title:"<saved>"}).querySelector("h2").innerHTML;', expect: "&lt;saved&gt;",
	},
	{
		control: "code-block", marker: "const reset = ",
		setup: 'const status = {textContent:"Copied"}; const button = {dataset:{copied:"true"}}; const root = {querySelectorAll:()=>[button]};',
		run: "handler(); return [status.textContent,!!button.dataset.copied];",
		html: '<div class="code-block"><button data-copy data-copied="true">Copy</button><pre><code>hello</code></pre><output>Copied</output></div>',
		browser: 'return [q("output").textContent,!!q("button").dataset.copied];', expect: ["",false],
	},
	{
		control: "accordion",
		marker: "const closeSiblings = ",
		setup:
			"const isMultiple = root => root.multiple; const items = [{open:true},{open:true}]; const root = {multiple:false, querySelectorAll:() => items};",
		run: "handler(root,items[1]); return items.map(item=>item.open);",
		html: accordion,
		browser:
			'const nodes = [...document.querySelectorAll("details")]; nodes[1].open = true; nodes[1].dispatchEvent(new Event("toggle")); return nodes.map(x=>x.open);',
		expect: [false, true],
	},
	{
		control: "tabs",
		marker: "const handleKeydown = ",
		setup:
			'const tabs = ["a","b","c"]; const isDisabled = tab => tab === "b"; const tablist = {getAttribute:()=>"horizontal"}; const getComputedStyle = () => ({direction:"ltr"}); let result; const root = {select(tab,focus){if (focus) result=tab;}};',
		run: 'handler(event("ArrowRight","a")); return result;',
		html: '<div class="tabs"><div role="tablist">' +
			["a", "b", "c"].map((id) =>
				`<button role="tab" id="${id}" aria-controls="p${id}" ${
					id === "b" ? "disabled" : ""
				}>${id}</button>`
			).join("") + "</div>" +
			["a", "b", "c"].map((id) => `<div role="tabpanel" id="p${id}"></div>`)
				.join("") +
			"</div>",
		browser: 'key(q("#a"),"ArrowRight"); return document.activeElement.id;',
		expect: "c",
	},
	{
		control: "navigation-menu",
		marker: 'root.addEventListener("keydown", ',
		setup:
			'const active = null; const root = {}; const getComputedStyle = () => ({direction:"rtl"}); let result; const items = ["a","b","c"].map(id=>({focus(){result=id;}})); const topItems = ()=>items;',
		run: 'handler(event("ArrowRight",items[0])); return result;',
		html:
			'<nav dir="rtl" class="navigation-menu"><ul><li><button id="a">Menu</button><div data-popover><button>Item</button></div></li><li><a href="#b" id="b">B</a></li><li><a href="#c" id="c">C</a></li></ul></nav>',
		browser: 'key(q("#a"),"ArrowRight"); return document.activeElement.id;',
		expect: "c",
		denied: "document",
	},
	{
		control: "command",
		marker: "const handleKeyNavigation = ",
		setup:
			'const state = {items:["a","b"],active:"a"}; const selectable = () => true; let result; const setActiveItem2 = (_,item) => result=item; const scrollItemIntoMenu = (_,item) => {if(item!==result) throw Error("scroll target mismatch");};',
		run: 'handler(event("End"),state); return result;',
		html: '<div class="command"><header><input></header><div role="listbox">' +
			option("option") + "</div></div>",
		browser:
			'const field=q("input"); key(field,"End"); return field.getAttribute("aria-activedescendant");',
		expect: "b",
	},
	{
		control: "combobox",
		marker: "const handleKeydown = ",
		setup: choice,
		run: 'handler(event("End"),root); return result;',
		html:
			'<div class="combobox"><input role="combobox" aria-controls="opts"><div data-popover><div id="opts" role="listbox">' +
			option("option") + '</div></div><input type="hidden"></div>',
		browser: 'q("input").focus(); key(q("input"),"ArrowDown"); ' + openLast,
		expect: "b",
	},
	{
		control: "select",
		marker: "const handleKeyNavigation = ",
		setup: choice,
		run: 'handler(event("End"),root); return result;',
		html:
			'<div class="select"><button><span>Choose</span></button><div data-popover><div role="listbox">' +
			option("option") + '</div></div><input type="hidden"></div>',
		browser: 'q("button").click(); ' + openLast,
		expect: "b",
		denied: "Date",
	},
	{
		control: "context-menu",
		marker: "function selectMenuItem",
		setup:
			"let toggled=false; const menu={}; const item={closest:()=>menu}; const available=()=>true; const toggleItem=()=>toggled=true;",
		run: "return [handler(menu,{target:{closest:()=>item}}),toggled];",
		html:
			'<div class="context-menu"><button>Context</button><div role="menu" popover="manual"><button role="menuitemcheckbox" aria-checked="false">View</button></div></div>',
		browser:
			'key(q("button"),"ContextMenu"); const item=q("[role=menuitemcheckbox]"); item.click(); return [q("[role=menu]").hidden,item.getAttribute("aria-checked")==="true"];',
		expect: [true, true],
	},
	{
		control: "dropdown-menu",
		marker: "const handleKeydown = ",
		setup:
			'const state={trigger:{getAttribute:()=>"false"}}; let result; const root={open:where=>result=where==="last"?"b":"a"};',
		run: 'handler(event("ArrowUp",state.trigger)); return result;',
		html:
			'<div class="dropdown-menu"><button aria-expanded="false">Show</button><div data-popover><div role="menu">' +
			option("menuitem") + "</div></div></div>",
		browser:
			'key(q("button"),"ArrowUp"); return q("[role=menu]").getAttribute("aria-activedescendant");',
		expect: "b",
	},
	{
		control: "popover",
		marker: "const closePopover = ",
		setup:
			'const attrs = {"aria-expanded":"true"}; let focused=false; const trigger={getAttribute:k=>attrs[k],setAttribute:(k,v)=>attrs[k]=v,focus:()=>focused=true}; const content={inert:false,setAttribute:(k,v)=>attrs[k]=v};',
		run:
			'handler(); return [attrs["aria-expanded"],attrs["aria-hidden"],content.inert,focused];',
		html: '<div class="popover">' + popupHtml + "</div>",
		browser:
			'const button=q("button"), panel=q("[data-popover]"); button.click(); key(panel.firstElementChild,"Escape"); return [button.getAttribute("aria-expanded"),panel.getAttribute("aria-hidden"),panel.inert,document.activeElement===button];',
		expect: ["false", "true", true, true],
	},
	{
		control: "range",
		marker: "function updateRange",
		setup:
			'let result; const element={min:"10",max:"50",value:"20",style:{setProperty(k,v){if(k==="--slider-value") result=v;}}};',
		run: "handler(element); return result;",
		html: '<input type="range" min="10" max="50" value="10">',
		browser:
			'const input=q("input"); input.value="20"; input.dispatchEvent(new Event("input")); return input.style.getPropertyValue("--slider-value");',
		expect: "25%",
	},
	{
		control: "resizable",
		marker: "handle.addEventListener('keydown', ",
		setup:
			"const min=0,max=100,value=50; const stacked=()=>false; const inlineSign=()=>1; let result; const setSize=n=>result=n;",
		run: 'handler(event("ArrowRight")); return result;',
		html:
			'<div class="resizable"><div></div><div role="separator"></div><div></div></div>',
		browser:
			'const bar=q("[role=separator]"); key(bar,"ArrowRight"); return Number(bar.getAttribute("aria-valuenow"));',
		expect: 55,
	},
	{
		control: "carousel",
		marker: "const onKeydown = ",
		setup:
			"const track={}, previous={}, next={}; const vertical=()=>false,rtl=()=>false; let result=0; const move=direction=>result=direction;",
		run: 'handler(event("ArrowRight",track)); return result;',
		html:
			'<div class="carousel"><ul tabindex="0" style="display:flex;overflow:auto;width:100px;margin:0;padding:0"><li style="min-width:100px">One</li><li style="min-width:100px">Two</li></ul><button>Prev</button><button>Next</button></div>',
		browser:
			'const track=q("ul"); key(track,"ArrowRight"); return Math.sign(track.scrollLeft);',
		expect: 1,
	},
	{
		control: "drawer",
		marker: "const handleCancel = ",
		setup: "let open=true; const drawer={close:()=>open=false};",
		run:
			'const e=event("Escape"); handler(e); return [e.defaultPrevented,open];',
		html: '<dialog class="drawer"><div><button>Close</button></div></dialog>',
		browser:
			'const dialog=q("dialog"); dialog.showModal(); const ev=new Event("cancel",{cancelable:true}); dialog.dispatchEvent(ev); return [ev.defaultPrevented,dialog.open];',
		expect: [true, false],
	},
	{
		control: "input-otp",
		marker: "const onFocus = ",
		setup:
			'const input={value:"42",maxLength:2,setSelectionRange(a,b){input.start=a;input.end=b;}}; const refresh=()=>{};',
		run: "handler(); return [input.start,input.end];",
		html:
			'<div class="input-otp"><input type="text" maxlength="2" value="42"><div><div><span></span><span></span></div></div></div>',
		browser:
			'const input=q("input"); input.focus(); return [input.selectionStart,input.selectionEnd];',
		expect: [1, 2],
	},
	{
		control: "date-picker",
		marker: 'root.addEventListener("keydown", ',
		setup:
			'const editor=true,input={},instance={}; let focused=false; const trigger={getAttribute:()=>"true"}; const currentDay=()=>({focus:()=>focused=true});',
		run: 'handler(event("ArrowDown",input)); return focused;',
		html: picker,
		browser:
			'q(".popover > button").setAttribute("aria-expanded","true"); key(q("[data-date-format]"),"ArrowDown"); return document.activeElement.classList.contains("flatpickr-day");',
		expect: true,
	},
];
