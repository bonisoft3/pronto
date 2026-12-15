import postcss from "npm:postcss@8.5.6";
import parseValue from "npm:postcss-value-parser@4.2.0";

// @scope confines selectors, but CSS registers properties, layers and animation names document-wide.
export function scopeBasecoatNames(css: string) {
	const sheet = postcss.parse(css);
	const properties = new Map<string, string>();
	const animations = new Map<string, string>();
	sheet.walkAtRules((rule) => {
		if (rule.name === "property") {
			properties.set(rule.params, "--pronto-basecoat-" + rule.params.slice(2));
			rule.params = properties.get(rule.params)!;
		} else if (rule.name === "keyframes") {
			animations.set(rule.params, "pronto-basecoat-" + rule.params);
			rule.params = animations.get(rule.params)!;
		} else if (rule.name === "layer" && rule.params) {
			rule.params = rule.params.split(",").map((name) =>
				"pronto-basecoat-" + name.trim()
			).join(", ");
		}
	});
	sheet.walkRules((rule) => {
		if (
			rule.selector === ":root, :host" || rule.selector === "html, :host" ||
			rule.selector === ":root"
		) {
			rule.selector = ":scope";
		}
	});
	sheet.walkDecls((decl) => {
		decl.prop = properties.get(decl.prop) ?? decl.prop;
		const animation = decl.prop === "animation" ||
			decl.prop === "animation-name" || decl.prop.startsWith("--animate-");
		if (!animation && !decl.value.includes("var(--")) return;
		const parsed = parseValue(decl.value);
		parsed.walk((node) => {
			if (node.type === "function" && node.value === "url") return false;
			if (node.type !== "word") return;
			const property = properties.get(node.value);
			// The upstream resizer also reads this author-facing property from JS.
			if (node.value === "--resizable-size" && property) {
				node.value += ", var(" + property + ")";
			} else if (property) node.value = property;
			else if (animation && animations.has(node.value)) {
				node.value = animations.get(node.value)!;
			}
		});
		decl.value = parsed.toString();
	});
	return sheet.toString();
}
