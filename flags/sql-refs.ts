import { loadModule, parseSync, scanSync } from "npm:@libpg-query/parser@17.6.10";

export async function sqlFlagKeys(sql: string): Promise<Set<string>> {
  const keys = new Set<string>();
  if (!/pronto_flags/i.test(sql) || !/value/i.test(sql)) return keys;
  await loadModule();
  const stringValue = (literal: string): string => {
    const tree = parseSync("SELECT " + literal) as unknown as {
      stmts: [{ stmt: { SelectStmt: { targetList: [{ ResTarget: { val: { A_Const: { sval: { sval: string } } } } }] } } }];
    };
    return tree.stmts[0].stmt.SelectStmt.targetList[0].ResTarget.val.A_Const.sval.sval;
  };
  function inspect(text: string) {
    const tokens = scanSync(text).tokens.filter(t => !t.tokenName.includes("COMMENT"));
    const identifier = (i: number) => {
      const word = tokens[i]?.text;
      return word?.startsWith('"') ? word.slice(1, -1) : word?.toLowerCase();
    };
    for (let i = 0; i < tokens.length; i++) {
      if (identifier(i) === "pronto_flags" && tokens[i + 1]?.text === "." && identifier(i + 2) === "value" &&
          tokens[i + 3]?.text === "(" && tokens[i + 4]?.tokenName === "SCONST" && (tokens[i + 5]?.text === ")" || (tokens[i + 5]?.text === "::" && identifier(i + 6) === "text" && tokens[i + 7]?.text === ")"))) {
        keys.add(stringValue(tokens[i + 4].text));
      }
    }
  }
  // SQL and PL/pgSQL bodies are string constants in the outer parse tree.
  // Treating every quoted value as code also reads documentation and plv8's JavaScript.
  inspect(sql);
  type Arg = { String?: { sval: string }; List?: { items: Arg[] } };
  type Options = { DefElem: { defname: string; arg: Arg } }[];
  const tree = parseSync(sql) as unknown as { stmts: { stmt: { CreateFunctionStmt?: { options: Options }; DoStmt?: { args: Options } } }[] };
  for (const { stmt } of tree.stmts) {
    const fn = stmt?.CreateFunctionStmt;
    const options = fn?.options ?? stmt?.DoStmt?.args;
    if (!options) continue;
    const opt = (name: string) => options.find(o => o.DefElem?.defname === name)?.DefElem?.arg;
    const language = opt("language")?.String?.sval ?? (stmt?.DoStmt && "plpgsql");
    if (language !== "sql" && language !== "plpgsql") continue;
    const body = opt("as");
    for (const part of body?.List?.items ?? [body]) {
      const text = part?.String?.sval;
      if (text && /pronto_flags/i.test(text)) inspect(text);
    }
  }
  return keys;
}
