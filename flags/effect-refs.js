import { parse } from "npm:@babel/parser@7.29.9";
import babel from "npm:@babel/traverse@7.28.6";

export function checkEffectFlags(source, allowed, file) {
  const tree = parse(source, { sourceType: "module" });
  const check = (key) => {
    if (!allowed.has(key)) throw new Error(`${file}: ${JSON.stringify(key)} names no server flag`);
  };
  function pattern(node) {
    if (node?.type !== "ObjectPattern") return;
    for (const prop of node.properties) {
      if (prop.type !== "ObjectProperty") continue;
      if (prop.key.type === "StringLiteral") check(prop.key.value);
      if (!prop.computed && prop.key.type === "Identifier") check(prop.key.name);
    }
  }
  function inspect(fn) {
    if (!fn?.isFunction()) return;
    const argument = fn.node.params[3];
    const param = argument?.type === "AssignmentPattern" ? argument.left : argument;
    if (!param) return;
    pattern(param);
    if (param.type !== "Identifier") return;
    for (const ref of fn.scope.getBinding(param.name).referencePaths) {
      const parent = ref.parentPath;
      if ((parent.isMemberExpression() || parent.isOptionalMemberExpression()) && ref.key === "object") {
        const { computed, property } = parent.node;
        if (!computed && property.type === "Identifier") check(property.name);
        if (computed && property.type === "StringLiteral") check(property.value);
      } else if (parent.isVariableDeclarator() && ref.key === "init") pattern(parent.node.id);
    }
  }
  function binding(path, name) {
    const bound = path.scope.getBinding(name)?.path;
    inspect(bound?.isVariableDeclarator() ? bound.get("init") : bound);
  }
  babel.default(tree, {
    ExportNamedDeclaration(path) {
      const d = path.get("declaration");
      if (d.isFunctionDeclaration() && d.node.id?.name === "issue") inspect(d);
      if (d.isVariableDeclaration()) for (const v of d.get("declarations")) {
        if (v.node.id.name === "issue") inspect(v.get("init"));
      }
      for (const s of path.node.specifiers) if (s.exported.name === "issue") binding(path, s.local.name);
    },
  });
}
