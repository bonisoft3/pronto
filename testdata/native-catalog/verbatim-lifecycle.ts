export const lifecycles = {
	range: {
		helpers: ["function onFormReset", "function updateRange"],
		init: "function initRange",
		setup: `
      let reset, deferred, input, percent;
      const form = {};
      const setTimeout = fn => { deferred = fn; };
      function AbortController() {
        const signal={aborted:false};
        return {signal,abort:()=>signal.aborted=true};
      }
      const formRoot = {addEventListener(type, fn, options) {
        if (type !== "reset" || !options.capture) throw Error(type);
        reset = event => {if (!options.signal.aborted) fn(event);};
      }};
      const root = {
        dataset:{}, form, min:"10", max:"50", value:"10",
        getRootNode:()=>formRoot,
        style:{setProperty(name,value){if (name !== "--slider-value") throw Error(name); percent=value;}},
        addEventListener(type,fn){if(type !== "input") throw Error(type); input=fn;},
        removeEventListener(type,fn){if(type !== "input" || input !== fn) throw Error(type); input=null;}
      };
      const change = value => {root.value=value; input?.();};
    `,
		run: `
      init(root);
      const trace = [percent];
      change("20"); trace.push(percent);
      reset({target:form}); root.value="10"; deferred(); trace.push(percent);
      change("30"); reset({target:form}); root.value="10"; root._destroy(); deferred();
      change("50"); trace.push(percent);
      return trace;
    `,
		html: '<form><input type="range" min="10" max="50" value="10"></form>',
		browser: `
      const root=q("input"), form=q("form");
      const read=()=>root.style.getPropertyValue("--slider-value");
      const change=value=>{root.value=value;root.dispatchEvent(new Event("input"));};
      const settle=()=>new Promise(resolve=>setTimeout(resolve,10));
      const trace=[read()];
      change("20"); trace.push(read());
      form.reset(); await settle(); trace.push(read());
      change("30"); form.reset(); root._destroy(); await settle();
      change("50"); trace.push(read());
      return trace;
    `,
		expect: ["0%", "25%", "0%", "50%"],
	},
	accordion: {
		helpers: [
			"const isDisabled = ",
			"const isMultiple = ",
			"const closeSiblings = ",
		],
		init: "const initAccordion = ",
		setup: `
      const handlers=new Map();
      const CustomEvent = class {};
      const root={
        dataset:{},multiple:false,hasAttribute(name){if(name!=="data-multiple") throw Error(name);return root.multiple;},
        querySelectorAll(selector){if(selector!==":scope > details[open]") throw Error(selector);return items.filter(x=>x.open);},
        dispatchEvent(){},
        addEventListener(type,fn){handlers.set(type,fn);},
        removeEventListener(type,fn){if(handlers.get(type)!==fn) throw Error(type);handlers.delete(type);}
      };
      const items=[true,false].map(open=>({open,parentElement:root,dataset:{},
        querySelector(selector){if(selector!==":scope > summary") throw Error(selector);return null;},
        getAttribute(name){if(name!=="aria-disabled") throw Error(name);return null;}
      }));
      const toggle = i=>{items[i].open=true;handlers.get("toggle")?.({target:items[i]});};
      const read=()=>items.map(item=>item.open);
    `,
		run: `
      init(root);
      const trace=[read()];
      toggle(1); trace.push(read());
      root.multiple=true; toggle(0); trace.push(read());
      root.multiple=false; items[0].dataset.disabled="true"; toggle(0); trace.push(read());
      root._destroy(); toggle(0); trace.push(read());
      return trace;
    `,
		html:
			'<div class="accordion"><details open><summary>First</summary></details><details><summary>Second</summary></details></div>',
		browser: `
      const root=q(".accordion"),items=[...root.querySelectorAll("details")];
      const read=()=>items.map(item=>item.open);
      const toggle=i=>{items[i].open=true;items[i].dispatchEvent(new Event("toggle"));};
      const trace=[read()];
      toggle(1);trace.push(read());
      root.setAttribute("data-multiple","");toggle(0);trace.push(read());
      root.removeAttribute("data-multiple");items[0].dataset.disabled="true";toggle(0);trace.push(read());
      root._destroy();toggle(0);trace.push(read());
      return trace;
    `,
		expect: [[true, false], [false, true], [true, true], [false, true], [
			true,
			true,
		]],
	},
};
