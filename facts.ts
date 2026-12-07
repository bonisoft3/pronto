// The fact store: what an app states, as rows.
//
// Two rungs contribute, and every row says which one it came from. `claim` is
// where they meet: an id asserted by a rung under a kind. What must agree with
// what, and in which direction disagreement is a finding, is `pairing` — rows,
// not queries. invariants.sql states the modality rule the pairings encode.
//
// Written to .pronto/facts/*.jsonl at generate, read by check-facts.ts at lint.
// The tables are the seam: nothing downstream re-reads program.cue or ir.html.

import type { IrAccept, IrPath } from "./acceptance.ts";
import type { Edge, Node } from "./diagrams.ts";
import { labelledKind } from "./diagrams.ts";
import { parseHTML } from "npm:linkedom@0.18.4";
import type { Exception, Literal, Step } from "./styles.ts";

export type Facts = Record<string, Record<string, unknown>[]>;

export type FactEntity = {
  table: string;
  durability: string;
  fields?: { name: string; type?: string; cel?: string }[];
};
export type FactScreen = { name: string; entities: string[] };
export type FactChart = { screen: string; table: string; machine: string };

type Chart = {
  field: string;
  initial: string;
  on?: Record<string, unknown>;
  states: Record<string, { on?: Record<string, unknown>; after?: Record<string, unknown> }>;
};

/** The target a transition names, whatever spelling it wears: a bare string, a
 * candidate object, or the first of a candidate list. */
function target(t: unknown): string | null {
  if (typeof t === "string") return t;
  if (Array.isArray(t)) return t.length > 0 ? target(t[0]) : null;
  if (t !== null && typeof t === "object") {
    const v = (t as { target?: unknown }).target;
    return typeof v === "string" ? v : null;
  }
  return null;
}

/** Rows from what the program states and its markup carries. */
export function programFacts(
  entities: Record<string, FactEntity>,
  screens: FactScreen[],
  charts: FactChart[],
): Facts {
  const entity: Record<string, unknown>[] = [];
  const field: Record<string, unknown>[] = [];
  for (const [name, e] of Object.entries(entities)) {
    entity.push({ name, "table": e.table, durability: e.durability });
    for (const f of e.fields ?? []) {
      field.push({ entity: name, name: f.name, type: f.type ?? null, cel: f.cel ?? null });
    }
  }
  const screen = screens.map((s) => ({ name: s.name }));
  const reads = screens.flatMap((s) => s.entities.map((e) => ({ screen: s.name, entity: e })));

  const chart: Record<string, unknown>[] = [];
  const chart_state: Record<string, unknown>[] = [];
  const transition: Record<string, unknown>[] = [];
  for (const c of charts) {
    const m = JSON.parse(c.machine) as Chart;
    chart.push({ screen: c.screen, "table": c.table, field: m.field, initial: m.initial, machine: c.machine });
    for (const [state, body] of Object.entries(m.states)) {
      chart_state.push({ screen: c.screen, "table": c.table, field: m.field, state });
      const own = body.on ?? {};
      // No invariant reads these yet. The obvious one — a state no arrow
      // targets — is unsound: a chart's field is a column, and a row already
      // holding a value renders that state without any transition producing it.
      // shadcnui's checkbox reaches `mixed` exactly that way.
      //
      // The table rides along because a screen may mount two charts over one
      // field name — the gallery does — and a row keyed on screen and field
      // alone joins each chart to the other's entity.
      //
      // from_state/to_state, because `from` and `to` are SQL keywords and a
      // quoted identifier in every query that touches them is a tax.
      const arrow = (event: string, tr: unknown) => {
        const to = target(tr);
        if (to === null) return;
        transition.push({
          screen: c.screen,
          "table": c.table,
          field: m.field,
          from_state: state,
          event,
          to_state: to,
        });
      };
      for (const [event, tr] of Object.entries(own)) arrow(event, tr);
      // An arrow is an arrow however the terminal arms it: `after` is a delayed
      // transition under the trace key canonical.ts gives it, and a root-level
      // `on` applies in every state that does not declare the same key
      // (machine.cue).
      for (const [delay, tr] of Object.entries(body.after ?? {})) arrow(`after:${delay}`, tr);
      for (const [event, tr] of Object.entries(m.on ?? {})) {
        if (!(event in own)) arrow(event, tr);
      }
    }
  }
  return { entity, field, screen, reads, chart, chart_state, transition };
}

/** Rows from the ir's diagrams. `name` and `kind` are null where the label is
 * prose rather than the `Article (crud)` convention — most of the corpus. */
export function diagramFacts(nodes: Node[], edges: Edge[]): Facts {
  return {
    diagram_node: nodes.map((n) => {
      const k = labelledKind(n.label);
      return {
        diagram: n.diagram,
        id: n.id,
        label: n.label,
        shape: n.shape,
        name: k?.name ?? null,
        kind: k?.kind ?? null,
      };
    }),
    diagram_edge: edges.map((e) => ({
      diagram: e.diagram,
      source: e.source,
      target: e.target,
      // The ir's own convention: dotted is a read, solid a write. No invariant
      // reads it yet — the read edge cannot be checked until a screen's derived
      // `reads` witnesses an embedded read, which it does not.
      stroke: e.stroke,
      label: e.label,
    })),
  };
}

/** Writes each non-empty table to `.pronto/facts/<table>.jsonl` and sweeps stale files. */
export async function writeFactFiles(appDir: string, facts: Facts): Promise<void> {
  const dir = `${appDir}/.pronto/facts`;
  await Deno.mkdir(dir, { recursive: true });
  const keep = new Set<string>();
  for (const t of Object.keys(facts).sort()) {
    const rows = facts[t];
    if (rows.length === 0) continue;
    const file = `${t}.jsonl`;
    keep.add(file);
    const body = rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
    const path = `${dir}/${file}`;
    const prior = await Deno.readTextFile(path).catch((e) => {
      if (e instanceof Deno.errors.NotFound) return null;
      throw e;
    });
    if (prior !== body) await Deno.writeTextFile(path, body);
  }
  for await (const entry of Deno.readDir(dir)) {
    if (entry.isFile && entry.name.endsWith(".jsonl") && !keep.has(entry.name)) {
      await Deno.remove(`${dir}/${entry.name}`);
    }
  }
  await Deno.remove(`${appDir}/.pronto/facts.json`).catch((e) => {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  });
}

/** Reads every `.pronto/facts/*.jsonl` file into a `Facts` map. */
export async function readFactFiles(appDir: string): Promise<Facts> {
  const dir = `${appDir}/.pronto/facts`;
  const facts: Facts = {};
  const files: string[] = [];
  for await (const entry of Deno.readDir(dir)) {
    if (entry.isFile && entry.name.endsWith(".jsonl")) files.push(entry.name);
  }
  for (const file of files.sort()) {
    const table = file.slice(0, -".jsonl".length);
    const text = await Deno.readTextFile(`${dir}/${file}`);
    facts[table] = text.split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l) as Record<string, unknown>);
  }
  return facts;
}

/**
 * Rows from the acceptance ledger and the two rungs that cite it. `where` names
 * the citing field so a finding can say which one made the promise, and the ir
 * and program path tables are separate so a gap is blamed on whichever side is
 * missing rather than on the ledger.
 */
export function acceptanceFacts(
  claimIds: string[],
  irPathRows: IrPath[],
  irAcceptRows: IrAccept[],
  tests: Record<string, string[]>,
  paths: Record<string, Record<string, string[]>>,
): Facts {
  const accept_citation: Record<string, unknown>[] = [];
  for (const [test, ids] of Object.entries(tests)) {
    for (const id of ids) accept_citation.push({ id, where: `tests.${test}` });
  }
  const path: Record<string, unknown>[] = [];
  for (const [screen, named] of Object.entries(paths)) {
    for (const [name, ids] of Object.entries(named)) {
      path.push({ screen, name });
      for (const id of ids) accept_citation.push({ id, where: `screens.${screen}.paths.${name}` });
    }
  }
  return {
    claim: [
      ...claimIds.map((id) => ({ rung: "acceptance", kind: "accept", id, where: null })),
      ...accept_citation.map((c) => ({ rung: "program", kind: "accept-citation", ...c })),
      ...irAcceptRows.map((r) => ({
        rung: "ir",
        kind: "accept-citation",
        id: r.accept,
        where: `tests.${r.test}`,
      })),
      ...path.map((p) => ({ rung: "program", kind: "path", id: `${p.screen}.${p.name}`, where: null })),
      ...irPathRows.map((r) => ({ rung: "ir", kind: "path", id: `${r.screen}.${r.name}`, where: null })),
    ],
    pairing: [
      {
        severity: "error",
        kind_a: "accept-citation",
        rung_a: "program",
        kind_b: "accept",
        rung_b: "acceptance",
        noun: "acceptance id",
        a_missing: "is accepted by the program, and acceptance.md does not promise it",
        b_missing: null,
      },
      {
        severity: "error",
        kind_a: "accept-citation",
        rung_a: "ir",
        kind_b: "accept",
        rung_b: "acceptance",
        noun: "acceptance id",
        a_missing: "is cited by an ir test, and acceptance.md does not promise it",
        b_missing: null,
      },
      {
        // Only the program-side direction. An ir path the program has not
        // declared is reported against the claim it would have settled, which
        // names what the gap costs; saying it again per path would report the
        // same gap once more for every path.
        severity: "error",
        kind_a: "path",
        rung_a: "ir",
        kind_b: "path",
        rung_b: "program",
        noun: "storyboard path",
        a_missing: null,
        b_missing: "is declared by the program, and no storyboard in ir.html designs it",
      },
    ],
    unique_claim: [
      { rung: "acceptance", kind: "accept" },
      { rung: "ir", kind: "path" },
      { rung: "program", kind: "path" },
    ],
    ir_path_accept: irPathRows.flatMap((r) =>
      r.accepts.map((accept) => ({ screen: r.screen, name: r.name, accept }))
    ),
  };
}

/**
 * The bijection surface as rows: every id the ir defines under a compared kind,
 * every id a program object claims back through its `ir` field, and each
 * screen's route on both sides. `where` names the program field so a finding can
 * point at the declaration rather than the id.
 *
 * A frame id is composed, not parsed: objects.ts builds it as
 * `${screen.ir}-${state}` and compares it whole, and these rows keep that.
 */
export function bijectionFacts(
  comparedKinds: readonly string[],
  irByKind: Map<string, string[]>,
  irRouteByScreen: Map<string, string | null>,
  decls: { kind: string; id: string; where: string; owed?: boolean }[],
  code: Record<string, unknown>,
): Facts {
  const claim: Record<string, unknown>[] = [];
  for (const [kind, ids] of irByKind) {
    for (const id of ids) claim.push({ rung: "ir", kind, id, where: null, owed: null });
  }
  // `owed`: a program claim the ir must answer; one reaching no further than a
  // tab is machine-checked only (objects.ts owedAt).
  for (const d of decls) claim.push({ rung: "program", kind: d.kind, id: d.id, where: d.where, owed: d.owed ?? true });
  const screens = (code as { surface?: { screens?: Record<string, { ir: string; route?: string }> } })
    .surface?.screens ?? {};
  return {
    claim,
    unique_claim: comparedKinds.flatMap((kind) => [
      { rung: "ir", kind },
      { rung: "program", kind },
    ]),
    // One row per set two rungs must agree about, and per direction in which
    // disagreement is a finding. A tenth compared kind is a row; the query that
    // reads them does not change. The wording is authored here rather than
    // generated, because what a finding says is what makes it actionable.
    pairing: comparedKinds.map((kind) => ({
      severity: "error",
      kind_a: kind,
      rung_a: "ir",
      kind_b: kind,
      rung_b: "program",
      noun: kind,
      a_missing: "has no counterpart in program.cue",
      b_missing: "has no counterpart in ir.html",
    })),
    ir_route: [...irRouteByScreen].map(([id, route]) => ({ id, route })),
    program_route: Object.entries(screens).map(([key, s]) => ({
      id: s.ir,
      route: s.route ?? null,
      where: `screens.${key}`,
    })),
  };
}

/**
 * What the derivation read and what it wrote, each with the sha256 it had at
 * the time. check-facts re-hashes them before running a query, which is the one
 * precondition a query cannot state: every row below assumes the files these
 * name have not moved since. A source that has moved means the rows are stale;
 * a derived file that has moved was edited by hand.
 */
export function artifactFacts(hashes: { path: string; sha256: string; derived: boolean }[]): Facts {
  return { artifact: hashes.map((h) => ({ path: h.path, sha256: h.sha256, derived: h.derived })) };
}

/** Every constraint the program states, and every one the checked-in IR holds:
 * the two must name the same set, which invariants.sql asks. */
export function celFacts(sites: { entity: string; col: string | null; cel: string }[], irs: string[]): Facts {
  return {
    cel_site: sites.map((s) => ({ entity: s.entity, col: s.col, cel: s.cel })),
    cel_ir: irs.map((cel) => ({ cel })),
  };
}

/** Which design object encloses which, as a parser builds the tree and not as
 * the text reads: objects.ts and derive.ts scan the ir with patterns, which see
 * an element's attributes and never its ancestors, so one `</section>` dropped
 * from an entity leaves every object after it inside that entity with nothing
 * noticing. Only enclosed objects yield a row. */
export function nestingFacts(irHtml: string): Facts {
  type El = { id: string; getAttribute(n: string): string | null; parentElement: { closest(sel: string): El | null } | null };
  const { document } = parseHTML(irHtml) as unknown as { document: { querySelectorAll(sel: string): El[] } };
  const ir_nest: { id: string; kind: string; inside: string; inside_kind: string }[] = [];
  for (const el of document.querySelectorAll("[data-kind]")) {
    const up = el.parentElement?.closest("[data-kind]");
    if (up) ir_nest.push({ id: el.id, kind: el.getAttribute("data-kind") ?? "", inside: up.id, inside_kind: up.getAttribute("data-kind") ?? "" });
  }
  return { ir_nest };
}

/** Several builders contribute to one table — `claim` and `pairing` each come
 * from two — so parts are concatenated. Spreading them into one object literal
 * would keep only the last. */
export function mergeFacts(...parts: Facts[]): Facts {
  const out: Facts = {};
  for (const part of parts) {
    for (const [table, rows] of Object.entries(part)) out[table] = [...(out[table] ?? []), ...rows];
  }
  return out;
}

/**
 * Custom properties, by the stylesheet that declares them. The shared layer's
 * are `owned`; a screen's are its own. invariants.sql asks for the overlap.
 */
export function styleFacts(
  owned: Iterable<string>,
  app: { path: string; tokens: Iterable<string> }[],
): Facts {
  return {
    owned_token: [...owned].map((token) => ({ token })),
    app_token: app.flatMap((s) => [...s.tokens].map((token) => ({ path: s.path, token }))),
  };
}

/**
 * The literal rule's two sides, both off one cue export: what the shared layer
 * publishes under a name, and what an app's stylesheets write as a number.
 *
 * `exception_reason` carries the closed enum so the query joins against data
 * rather than restating the list, the way `denied_identifier` already does; and
 * `design_budget` carries the declared pending count, because a ceiling the
 * query invented would not be a diff a reviewer sees.
 */
export function literalFacts(
  steps: Step[],
  sheets: { path: string; literals: Literal[]; exceptions: Exception[] }[],
  reasons: readonly string[],
  pendingLiterals: number,
): Facts {
  return {
    scale_step: steps,
    app_literal: sheets.flatMap((s) => s.literals.map((l) => ({ path: s.path, ...l }))),
    literal_exception: sheets.flatMap((s) => s.exceptions.map((e) => ({ path: s.path, ...e }))),
    exception_reason: reasons.map((reason) => ({ reason })),
    design_budget: [{ pending_literals: pendingLiterals }],
  };
}

/**
 * The bytes a vendored vocabulary declares, and the names this platform refuses
 * of them. One hop upstream of the design.css rules below: those hold each
 * app's block equal to the export, and these hold the export equal to the
 * archive it quotes.
 */
export function vendorFacts(vendored: {
  sources: { name: string; origin: string; version: string }[];
  declarations: { source: string; token: string; value: string }[];
  exclusions: { source: string; pattern: string; reason: string }[];
}): Facts {
  return {
    vendor_source: vendored.sources.map(({ name, origin, version }) => ({ name, origin, version })),
    vendor_declaration: vendored.declarations,
    vendor_exclusion: vendored.exclusions,
  };
}

/**
 * What #scale publishes, and where each step's bytes are answerable. A step's
 * `source` is its bucket's, so the quotation joins it to the archive its own
 * bucket names rather than to whichever tree declares the name; `kind` says
 * whether there is an archive at all.
 */
export function scaleFacts(
  sources: { name: string; kind: string; origin: string; version: string }[],
  published: { token: string; value: string; source: string; kind: string }[],
): Facts {
  return {
    scale_source: sources,
    scale_declaration: published,
  };
}

/**
 * The emitted design.css read back as rows. It comes out of the same export as
 * the CSS itself, so these grade the emission rather than whatever happens to be
 * checked in.
 *
 * `block` is the selector a token is declared under; the emitter owns exactly
 * two — `:where(html)` for the rungs and `:root` for the roles — and the
 * invariants name the third if one ever appears.
 */
export function designCssFacts(
  declarations: {
    selector: string;
    token: string;
    value: string;
    colored: boolean;
    refs: string[];
  }[],
): Facts {
  return {
    design_declaration: declarations.map((d) => ({
      block: d.selector,
      token: d.token,
      value: d.value,
      colored: d.colored,
    })),
    design_reference: declarations.flatMap((d) =>
      d.refs.map((ref) => ({ block: d.selector, token: d.token, ref }))
    ),
  };
}

/** What the image serves, and what each stylesheet asks it for; invariants.sql's
 * import rule says why that is a join. */
export function importFacts(
  served: { file: string; target: string }[],
  imports: { path: string; target: string; line: number; resolved: string | null }[],
): Facts {
  return {
    served_file: served,
    app_import: imports,
  };
}

/** The scripts an app serves that are not Jessie and are still accounted for:
 * a declared unit's or host-DOM hatch's files, and the terminal's own. */
export function scriptFacts(declared: string[], platform: string[]): Facts {
  return {
    script_declared: declared.map((path) => ({ path })),
    script_platform: platform.map((path) => ({ path })),
  };
}

/**
 * What each Jessie module reaches for and what it evaluates to, beside the list
 * of identifiers it may not reach for. The scan and the query read one list.
 */
export function jessieFactRows(
  denied: { name: string; reason: string; exceptRole?: string }[],
  modules: { path: string; references: string[]; completion: string; role: string }[],
): Facts {
  return {
    // "" is no exception, because a join against NULL would drop the row and
    // with it the rule.
    denied_identifier: denied.map((d) => ({ name: d.name, reason: d.reason, except_role: d.exceptRole ?? "" })),
    handler_reference: modules.flatMap((m) => m.references.map((name) => ({ path: m.path, name }))),
    handler: modules.map((m) => ({ path: m.path, completion: m.completion, role: m.role })),
  };
}

export type FactTemplateMsgRef = { screen: string; path: string; key: string };
export type FactTemplateProse = { screen: string; path: string; selector: string; text: string };

export function scanTemplateI18n(html: string, screen: string, path: string): {
  msgRefs: FactTemplateMsgRef[];
  prose: FactTemplateProse[];
} {
  const msgRefs: FactTemplateMsgRef[] = [];
  const prose: FactTemplateProse[] = [];

  const refMatches = html.matchAll(/\{msg\.([a-zA-Z0-9_]+)\}/g);
  const seenKeys = new Set<string>();
  for (const m of refMatches) {
    const key = m[1];
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      msgRefs.push({ screen, path, key });
    }
  }

  const clean = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "");

  const { document } = parseHTML(clean) as unknown as { document: { querySelectorAll(sel: string): unknown[] } };

  for (const el of (document.querySelectorAll ? (document.querySelectorAll("*") as any[]) : [])) {
    const tag = (el.tagName ? el.tagName.toLowerCase() : "element");
    const cls = el.className ? `.${String(el.className).split(" ")[0]}` : "";

    for (const attr of ["aria-label", "placeholder", "title"]) {
      if (el.hasAttribute && el.hasAttribute(attr)) {
        const val = (el.getAttribute(attr) || "").trim();
        if (val && !/^\{[^{}]+\}$/.test(val) && /[a-zA-ZÀ-ÿ]{2,}/.test(val)) {
          prose.push({
            screen,
            path,
            selector: `${tag}${cls}[${attr}]`,
            text: val.length > 50 ? val.slice(0, 47) + "..." : val,
          });
        }
      }
    }

    const hasDataText = (el.hasAttribute && el.hasAttribute("data-text") && el.getAttribute("data-text")?.startsWith("{")) ||
      (el.closest?.("[data-text]")?.getAttribute("data-text")?.startsWith("{") ?? false);
    if (hasDataText) continue;

    for (const child of el.childNodes || []) {
      if (child.nodeType === 3) {
        const raw = (child.textContent || "").trim();
        if (!raw) continue;
        if (/^\{[^{}]+\}$/.test(raw)) continue;
        if (/^[0-9\s.,:+\/()·—✕♣♥♠♦%#$@!?|<>=\x22\x27\*-]+$/.test(raw)) continue;
        if (/[a-zA-ZÀ-ÿ]{2,}/.test(raw)) {
          prose.push({
            screen,
            path,
            selector: `${tag}${cls}`,
            text: raw.length > 50 ? raw.slice(0, 47) + "..." : raw,
          });
        }
      }
    }
  }

  return { msgRefs, prose };
}

export function i18nFacts(
  defaultLocale: string | null,
  locales: string[],
  catalogs: Record<string, Record<string, unknown>>,
  msgRefs: FactTemplateMsgRef[],
  prose: FactTemplateProse[],
): Facts {
  if (defaultLocale === null) return {};
  return {
    i18n_meta: [{ default_locale: defaultLocale }],
    i18n_locale: locales.map((locale) => ({ locale })),
    // One row per arm, because a fact column is a scalar: the view unnests the
    // file recursively and a nested struct would stop binding. A sentence with
    // no arms is one row whose `arm` is empty.
    message_catalog: Object.entries(catalogs).flatMap(([locale, msgs]) =>
      Object.entries(msgs).flatMap(([key, value]) =>
        typeof value === "string"
          ? [{ locale, key, arm: "", value }]
          : Array.isArray(value)
          ? [{ locale, key, arm: "", value: JSON.stringify(value) }]
          : Object.entries(value as Record<string, string>).map(([arm, text]) => ({ locale, key, arm, value: text }))
      )
    ),
    template_msg_ref: msgRefs,
    template_prose: prose,
  };
}

/** A SHA-256 digest as lowercase hex, the one spelling every artifact row uses. */
// Uint8Array is generic over its buffer since TypeScript 5.7, while
// WebCrypto takes only ArrayBuffer; casting inside keeps the signature
// open to standard callers like TextEncoder whose buffers are ArrayBufferLike.
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>))]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}
