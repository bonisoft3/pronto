---
type: concept
title: Types and identity
description: "What a field's value is and what an entity is: fifteen portable types, each equal exactly when its canonical strings are, and a minted type id with ordinals, so a name is a label nothing is keyed on."
---

# Types and identity

A field holds one of fifteen **portable types**, and an entity is a **durable
identity**: a type id minted once, with an ordinal per field. Both belong to the
compiler. No engine owns a type system. mecha and omnishell expose hooks at
their boundaries, and pronto fills each one from the same table. The set, each
type's standard and its canonical form are
[SPEC's field types](../SPEC.md#field-types). How an author mints identities
and changes a schema is [the guide](../GUIDE.md#identity).

## Portable types

**A type has a standard and a canonical form, and two values are equal exactly
when their canonical strings are.** String equality is then correct at every
tier, including those with no type system: a parquet file, `localStorage`, an
event on the bus. Cross-tier agreement has one oracle: a value pushed down a
path comes out as the same string (`type-sql.integration.test.ts` drives
Postgres, PostgREST and Electric).

**Canonical form buys equality, not order.** Four engines run `order=`, and
`"10" < "9"` in every one that compares strings. Each entry's `order` says how
two values compare: `text` is a plain `<`, `number` and `boolean` are native,
`integer`, `decimal` and `duration` need a comparator, and `none` (`bytes`,
`timezone`, `json`, `geojson`) is refused wherever a column asks for order.
Text order is not one order: the terminal compares UTF-16 code units, as the
view engine does, and the server's text columns take the cluster's ICU root
collation.

The rules that make a form canonical:

- **`timestamp` carries exactly six fractional digits.** With variable
  precision, `…00.5Z` sorts before `…00Z`.
- **`duration` is total seconds**, so `1h30m` and `90m` are both `PT5400S`. A
  month is refused because it has no fixed length in seconds.
- **`int64` is a JSON string**, because a JavaScript reader holds no integer
  past 2⁵³ and `to_json` of a `bigint` is a bare number it rounds silently. The
  platform's `txid` is the case that matters: `columnOrder` in omnishell's
  `data-sync.js` types it as `int64` on every table.
- **`json` keeps the text it was given** (RFC 8259), so two spellings of one
  value both stand and a `json` column has no order. What is inside it has no
  ordinals; its shape, where the column has one, is the column's own `cel`.

### A json column with a shape

A machine's seat view, its command's request and its open's input hold
values of the machine's own shape (`mecha.#Shape`: closed records, bounded
lists, strings with a length or a set, integers with a range, booleans). The
column is `json`, and its `cel` is the shape as one CEL statement, rendered
in CUE from the machine's declaration (`cel-shape.cue`: `#ShapeCel`,
`#RequestCel`) so the app writes no constraint by hand and `cue vet` holds
the seat's cel equal to the machine's view (`_surfaceViolations`). The
spelling is fixed, one per constructor: `type(x) == map && size(x) == N &&
has(x.f) && …` for a record, `type(x) == list && size(x) <= n && x.all(e1,
…)` for a list, `type(x) == string` with `x.size() <= n` or `x in [...]`,
`x == int(x)` with its range, `type(x) == bool`. The integer spelling is one a
CEL evaluator agrees with over a JSON number, which it holds as a double.

The derivation reads that one text back as a tree (`cel-emit.ts` `shapeTree`,
refusing any other spelling rather than reading it narrower) and every reader
gets its own rendering of the tree: the Postgres `CHECK` calls
`portable_shape_valid(column, tree)`, a walk written once in `004_types.sql`
because a `CHECK` holds no subquery; the CUE constraint closes the record
(`close({...})`, `list.MaxItems`) for the seed vet; `bounds` carries the tree
(`kind`, `fields`, `items`, `maxItems`) into shell.yaml, where the battery
draws values inside it. The step-time check (`mecha-runtime.js`) walks the
same shape over the machine's own values, so a settle never writes what the
column refuses. Electric hands the terminal the value, so a handler reads
`row.view` as the record it is. A request's payload and an open's input are
open records: their shape depends on the event's or the open's kind, a union
the grammar does not state.

Pronto has no money type. An app assembles money from the primitives the
way it prefers: a `decimal` of the precision and scale its amounts need, or
an integer of minor units, with a currency column beside it. The rules a
currency brings, a scale no finer than its minor units and sums only within
one currency, are the app's to check. Display formatting with currency symbols
or fixed fraction digits (such as preserving trailing zeros on a decimal like
`143,072.70`) belongs in an app renderer under `shell/renderers/` granted
`Intl` via `surface.endowments` and bound with `data-text-format`, never in a
handler. Some fields carry physical labels (`text`,
`int`, `bigint`, `timestamptz`, `tsvector`), which `#typeAlias` maps to their
types; `tsvector` is an index, not a value anyone states
([pending](../PENDING.md#types-and-identity)). A generated column searches
without accents through `immutable_unaccent(text)`, so `Reuniao` finds
`Reunião`: `generated: "to_tsvector('simple', immutable_unaccent(coalesce(title, '')))"`.
`unaccent()` itself is only STABLE, which a generated column refuses. An
entity whose generated column calls it brings the extension and the wrapper
in the step that creates its table (`000_extensions.sql` for a baseline
entity, its own migration for a later one), in every database a release
runs: PostgreSQL, a page's PGlite and the edge's.

## The type table

`types.cue` states each type once, as data: the PostgreSQL type a column of it
is built over (`pg`), how the column holds it (`column`, below), its domain
where it has one (`sql`), whether Electric compares it (`subset`), the base
names a transport may report it under, its JSON kind, the canonical `pattern`
(written in the intersection of RE2 and JavaScript: no lookaround, no
backreference), its range, its `order`, and `beyond`, the checks a pattern
cannot express, named from a closed vocabulary (`calendar`, `int64-range`,
`duration-range`, `tzdb`, `decimal-profile`, `scalar-values`,
`finite-numbers`, `ring-closure`).

Every reader judges by that entry:

- **CUE** unifies every seed row with `#TypeConstraint[type].valid` — a stated
  one at `cue vet`, a held one when `derive.ts` judges the seed file — and the
  `beyond` checks then run over both (`type-check.ts`).
- **The terminal** reads the table from `shell.yaml` as `carriers`. The client
  canonicalizes each value with its own code and asserts the result against the
  entry. A table naming a type it cannot write, or a check it does not run, is
  refused whole, because the alternative is a check the program states and
  nothing performs. That client is mecha's
  (`libraries/mecha/packages/client/src/types.ts`); pronto's
  `portable-types.ts` is a generated copy that `portable-types.test.ts` holds
  equal to it.
- **`type-agreement.test.ts`** holds the two halves together: whatever the
  client accepts as canonical the pattern admits, and whatever the pattern
  admits and the client refuses is named by a `beyond` check.

## A domain only where the output needs one

PostgREST is the boundary, and it follows the robustness principle: liberal in
what it accepts, strict in what it sends. So a type needs a `portable_*` domain
only where Postgres's default JSON output is not the canonical spelling, and
the domain carries the representation functions PostgREST calls as casts. That
is six types, each `column: "domain"`: `int64` (a bare number, where canonical
is a string), `decimal` (`1.50`, where canonical is `"1.5"`), `timestamp`
(`+00:00` and no micros), `time` (no fraction), `duration` (`01:00:00`, where
canonical is `PT3600S`) and `bytes` (`\x01`, where canonical is base64).

A JSON null is absence, for `json` as for every other type: PostgREST hands a
column with no cast a JSON null as SQL NULL, `900_seed.sql` writes SQL NULL,
the clients read either as `null`, and a required `json` field refuses a null
as a required field of any type does. A domain could read that null as the json
value null instead (a `CALLED ON NULL INPUT` representation), and it is not
kept: it would make `json` the one type whose null is a value, a required
`json` field the one that takes a null, and the stored value one that no
client can tell from absence.

Every other type is a column of its `pg` type. `string`, `bool`, `int32` and
`uuid` are bare (`plain`); `double` (finite), `date` (in range), `timezone` (in
the tz database), `json` and `geojson` carry a named column `CHECK` calling
`portable_<type>_valid`, the predicate their domain carried, written once in
`004_types.sql` (`checked`). Input PostgREST no longer refuses, `"1"` into an
`int32` or an uppercase `uuid`, is accepted on purpose; the output stays
canonical, which `type-sql.integration.test.ts` measures for all fifteen.

A domain is opaque to Electric's where-clause evaluator: `"home_score" = 1`
fails "Could not select an operator overload", and no cast out of a domain
parses. Measured against Electric 1.8.0, every base column but a json or
geojson one compares, so `subset` is true for those seven and for no domain, and the
integration test holds each entry to Electric. A table whose views filter on a
column `subset` refuses syncs whole ([screens](screens.md#the-reads-decide-how-a-table-is-read)).
DuckDB reads a base column as its own type rather than as text.

## Where each boundary makes a value canonical

| holder | hook | what it does |
|---|---|---|
| PostgreSQL | `type-sql.ts` → `004_types.sql` | a `portable_*` domain and the representation functions PostgREST calls as casts, for the six types whose default output is not canonical; a `portable_<type>_valid` predicate each `checked` column's `CHECK` calls |
| Electric | the mecha client's `normalizeRow(t.fields, value, "electric")`, in the shape's `write` wrapper | canonicalizes each synced row on arrival, before it can become an optimistic original or reach the outbox |
| a write from the terminal | the mecha client's `normalizeRow` | canonicalizes before the write, and a value it cannot canonicalize throws |
| the bus | `assets/cdc-types.blobl`, prepended to every pipeline | turns Conduit's output into canonical form: a domain as Postgres's text, a base column as Conduit decodes it natively (a `timestamptz` column, the base type and not `timestamp`'s domain, as RFC 3339 under a carrier of its own); an unexpected spelling throws, and the pipeline logs and drops the event |
| the lake | `libraries/mecha/packages/lake/src/lake-types.ts` | projects typed columns inside DuckDB, before Arrow builds JavaScript values |
| the emitted `.proto` | `type-proto.ts` | `timestamp` and `duration` as well-known types, `json` and `geojson` as `Value`, the rest as scalars or strings |

The bus transform has a measured spelling for fourteen types. Conduit reads a
`json` or `geojson` column as bytes, which its JSON encoding of the row spells
as base64 of the text (measured 2026-10-19, v0.20.4, a json and a jsonb column
over logrepl), and the transform decodes it into the value. A `server` entity,
whose rows the change feed carries, cannot declare `bytes`: `_busTypes` in
`emit.cue` refuses it at `cue vet`, because at runtime the column would wedge
its table, every change dropped with only a log line.

## Identity

An entity is what everything points at. Prose, invariants, machines, policies
and validations attach to it, and every holder keeps rows that belong to it.
Remove every statement and the entity is still there. Its name is a label over
that identity, free to change, because nothing downstream should be keyed on it.

| | form | borrowed from | answers |
|---|---|---|---|
| **type id** | `0xdbb9ad1f14bf0b36`: 64 random bits, top bit set (`#TypeId`) | Cap'n Proto | is this the same entity? |
| **ordinal** | a positive integer, stable for the field's life | Cap'n Proto | which field of it? |
| **name** | `article_tag` | proto3's identifier grammar | what do we call it today? |

A field's identity is *(type id, ordinal)*, the composition proto and Cap'n
Proto both use, so minting stays one value per entity. A proto field tag is
message-local, and nothing identifies a definition across a rename; that is
what the type id adds. It is not the row's `id`.

**Ordinals are gap-free, and a field is never removed.** An entity's ordinals
are `1..n`. A field no longer wanted is **retired** in place (`retired: true`),
its ordinal and last label kept for the entity's life. A retired field cannot be
required or carry a `cel`; the database keeps its column, the proto `reserve`s
its number and name, and the bundle is told of neither. CUE keeps what it can
see alone, no ordinal above the count and no two alike, so two branches that
each mint ordinal 7 fail to merge on `_ordinals."7"`.

**Identity is append-only, and no model mints it.** A model rewriting the ir
from a changed brief cannot be trusted to copy 64 random bits, and a mistyped
id is an add beside a silent retirement. A hop writes a new entity or field
with no identity, and `identity.ts mint` stamps the program and the ir and is
the only writer of `.pronto/identity.json`. `identity.ts check`, at `lint`,
refuses an identity that disappeared, changed type or came back from
retirement, and an id or ordinal the snapshot never recorded, since one changed
hex digit is otherwise indistinguishable from corruption. CUE keeps the half
that is true of a program alone; the check keeps the half that needs a past,
and the one CUE must not keep, that every field *has* an ordinal, because mint
has to read the program it stamps.

| holder | identity |
|---|---|
| `ir.html` | `data-type-id` on the entity's section, `data-ordinal` on each field row |
| `program.cue` | `id:` on the entity, `ordinal:` on each field |
| PostgreSQL | the physical column number, kept by a rename and never reissued after a drop |
| `.pronto/identity.json` | every identity ever minted |
| the emitted `.proto` | field numbers are the ordinals; the message carries the entity's label |
| the lake | DuckLake's own `field_id`, which a catalog rename leaves alone |

Nothing in PostgreSQL says which entity a table is, so that map lives in the
snapshot, the only copy an app with no database has. In the ir an identifier is
present but never primary: a reviewer learns that an identity moved, not what
it moved to.

What a schema change may do with an identity is [schema changes](schema-change-admission.md).

## What keeps each statement

**A language is either wired or it is prose.** It is wired when something
parses it, an engine keeps what it says, and a reader can see it. A formal
statement is a promise that something checks it; SQL quoted in an ir is prose
that nobody checks. The statements an entity carries today, each more general
than the last and each only a prohibition, which is why they compose. Most are
kept only at the cluster rungs; at `tab` and `device` a write is judged by its
validations alone ([the lattice](lattice.md#the-validation-ladder)):

| statement | forbids | kept by |
|---|---|---|
| `cel` on a field | values a field may not take | a SQL `CHECK` at the cluster rungs and a CUE constraint on seed rows, both rendered from `.pronto/cel.json`; nothing at `tab` or `device`. Generate holds the rule to its [examples](#examples) |
| `invariant` on an entity | rows that may not exist | a SQL `CHECK` at the cluster rungs; nothing at `tab` or `device`. Generate holds the rule to its [examples](#examples) |
| `unique`, `uniques` | rows that may not coexist | a unique index at the cluster rungs, and `reconcile()` when a browser collection loads |
| a validation | rows inconsistent with those they reference | the store at every rung, and a plv8 trigger at the cluster rungs ([Jessie in the database](decisions/2026-11-05-database-jessie.md#validations)) |
| a machine | transitions a field may not make | the terminal, for a `tab` or `device` row only ([machines](https://github.com/bonisoft3/omnishell/blob/v0.47.0/docs/machines.md#the-chart)) |
| `access` | readers a row may not reach | RLS policies at the cluster rungs ([access](access.md)) |

The reviewer's question with a right answer is *could this have been said one
level up?* CEL is the value and row vocabulary because an ir vocabulary must be
human-readable, parsed rather than interpreted, kept by more than one engine and
legible to a model, and CEL is all four. `cel.ts` parses each expression once
into `.pronto/cel.json`, and every rendering reads that file.

Every field is a column, and `json` is the way out when a value has no fields
worth naming.

### Examples

A keeper proves a rule is kept, not that it is the right rule. A field's
`cel` and an entity's `invariant` carry `admits` and `refuses` beside them:
values (rows, for an invariant) the rule must admit and refuse. Generate
evaluates each against `.pronto/cel.json` with the parser's own evaluator
(`cel-cases.ts`) and fails on any it contradicts, and on a set that pins
nothing:

- each conjunct of a top-level `&&` is broken alone by some refused example;
- each comparison over an integer, a length (`size()`, `trim().size()`) or two
  integer columns has an admitted example on its edge and a refused one just
  past it: `this >= 0` admits `0` and refuses `-1`, `this.size() > 0` admits
  `"a"` and refuses `""`, `this.last >= this.first` admits a row with them
  equal.

```cue
{name: "flags", type: "int32", cel: "this >= 0 && this <= 81", admits: [0, 81], refuses: [-1, 82]}
invariant: {cel: "(this.mode == 'focus' && this.left <= 1500) || (this.mode == 'break' && this.left <= 300)",
	admits: [{mode: "focus", left: 1500}, {mode: "break", left: 300}],
	refuses: [{mode: "break", left: 301}, {mode: "focus", left: 1501}]}
```

**A rule cannot be its own oracle.** Cases derived from the rule on every run
follow it through any edit: `>=` weakened to `>` derives cases the weakened
rule passes, and so does `&&` turned `||`. So cases are derived once, by mint,
with the identity of what states the rule: beside a field it stamps an ordinal
on and beside the invariant of an entity it stamps an id on, the edges above,
written as CUE (`strings.Repeat` for a long string). From then on they are the
author's, like the rule, and change only with it; an edit that moves a
boundary fails generate until both say the same thing.

Mint derives nothing where the edge is not mechanical: a comparison under a
`||` or a call, over a type with no next value (`double`, `timestamp`), beside
a conjunct the case does not meet (`matches()`), or an invariant whose
comparisons share a column. A rule with no comparison (`in`, `==`, `matches()`)
has no edge to miss. For the rest the author writes the examples: the rows at
the edges the brief names, and one past each. A `json` column's shape rule
derives none. What the examples do not reach is
[pending](../PENDING.md#types-and-identity).

What the statements do not yet cover, a keeper for every statement and the
shape fingerprint among them, is [pending](../PENDING.md#types-and-identity).

## Rejected

- **A type system owned by an engine.** omnishell and mecha each publish as a
  repository of their own and know nothing of pronto or of each other; a type
  system in either would make the other, and every app, depend on it.
- **A shared package of type code every engine imports.** It couples the
  engines through a leaf they all pin. Each engine exposes a hook at its
  boundary instead, and the compiler emits into it.
- **The canonical string stored as `TEXT` under a `CHECK`.** Equality would
  hold at every tier with no decoder, and SQL arithmetic, `order=` and `gt.`
  would break, moving every comparator into Postgres. Native columns with a
  canonicalizing hook per path is the choice.
- **CUE's `time.Time` and `time.Duration` as the validators.** `time.Time`
  validates RFC 3339, not the canonical form; `time.Duration` validates Go's
  syntax (`1h30m`), not the RFC's.
- **RFC 8785 for `json`.** Nothing canonicalizes key order: the client keeps the
  order it was handed and the `json` column keeps its text.
- **Nested types as named records with field numbers**, protobuf's way, for a
  shaped json column. Field numbers buy evolution across readers of different
  versions; the runtime's records are closed and a machine versions whole, so
  the seat's values never meet a reader of another version, and CUE's
  definitions already name the records.
- **A `shape` slot on `#Field` beside `cel`.** A second way to state what a
  column admits, for the three emitters to read twice. `cel` is the one
  statement, and the shape is read back out of it.
- **CUE evaluated at runtime, or a CUE-to-CEL translator.** The check a nested
  value needs at a step is a walk the runtime already makes in twenty-five
  lines; the translator needed is a CUE function over the Shape grammar, which
  runs at generation and is `#ShapeCel`.
- **The `CHECK` rendered node by node** (`jsonb_typeof`, `?`, `NOT EXISTS`
  over `jsonb_array_elements`). A `CHECK` holds no subquery, and the per-node
  text ran to a kilobyte for a small record; the tree handed to one function
  says the same in a line.
- **A domain for every type.** It made input strict at PostgREST, at the price
  of a column no Electric subset can compare and DuckDB reads as text. Where
  the default output is already canonical, the domain bought only the input
  check, and the robustness principle says not to buy that at the boundary.
- **Encodings as types** (`sint32`, `fixed64`, `uint32`): the same values with
  different wire bytes. An encoding is a construction, not a statement.
- **`email` and `uri` as types.** They have an RFC syntax and no canonical form
  anyone implements, so they are strings whose CEL states their shape.
- **A content hash as the entity's identity.** It answers *same shape?* and
  changes on every edit.
- **Deleting a field.** A deleted ordinal can be minted again under a new
  meaning, and a holder bringing old rows forward cannot tell a retired field
  (drop it) from one it has never seen (refuse the rows).
- **The model or `build` writing the snapshot.** A program that lost an
  identity would launder the loss by regenerating.
- **Fields as a map keyed by ordinal.** The authoring hop would choose the key,
  which is minting.
- **A whole message in one JSONB column**, as `libraries/pbtables` stores it.
  It buys migration-free change at the price of PostgREST, Electric's shapes,
  RLS and `CHECK`, which all key on columns.
