---
type: decision
title: "The pronto CLI: utilities of a few megabytes"
description: Proposed, partially built — pronto reduced to what its philosophy needs at runtime (relations maintained incrementally, pure transforms, statecharts), with CUE and every view, function and chart compiled at generation time, so a command-line utility ships as a native binary of a few megabytes; purity comes from a WebAssembly module with no imports compiled to C, measured within 2× of hand-written C and faster than GNU uniq, while QuickJS measured 129× slower.
status: accepted, partially built (state on SQLite, recomputed; state and views move to the Z-set core of 2026-12-29-incremental-core, and SQLite leaves the binary with them)
---

# The pronto CLI

[[../../PHILOSOPHY|The philosophy]] needs three things at runtime: relations
kept current by incremental view maintenance, transforms that are pure, and
statecharts over rows. CUE is generation time. Deno and PGlite are how the
browser tier carries those three into a tab and, with
[[2026-11-26-deno-target|the deno target]], out of it: about 163 MB unpacked
and 430 MB resident. The generator knows every view, function and chart before
the program runs, so it can compile most of that machinery ahead of time. A
utility then needs a runtime of a few megabytes.

## A utility in pronto's terms

- **Input is rows.** stdin, files and arguments fill tables; a line is a row.
- **Output is a view.** stdout is a materialized view's result, and the exit
  code is a chart's final state.
- **Flags are a chart.** The combinations where a utility hides its bugs are
  transitions, and the coverage walk fires every one.
- **File effects are a plan.** `rm`, `cp`, `mv` and `chmod` compute effect rows;
  a native host applies them. Dry run, audit and replay come with the ledger.
- **A live mode is the same program.** IVM buys nothing on input read once. On
  a followed input (`tail -f`, a watched directory) `sort`, `uniq -c`, `wc` and
  `du` are views that stay current, which no rewrite of coreutils offers.

## Transform: purity from a sandbox, not a language

Jessie is the LLMs' familiar, pure language. Running it in QuickJS costs
throughput; untyped JavaScript compiled ahead of time keeps boxed values and
property lookups, a few times slower than C. Native speed needs the types,
and pronto has them: CUE declares every row a function reads and returns.

C is no pure subset of itself: any pointer reaches anything. A WebAssembly
module with no imports is pure by construction whatever language produced it,
since it can reach no clock, file or network, and `wasm2c` turns it into C
compiled into the binary with no Wasm runtime. The language becomes a free
choice: AssemblyScript (TypeScript syntax, typed), Jessie typed by CUE through
our own compiler, or Rust and Zig for a kernel that must be fastest. Jessie
over bytes is a slightly different language from Jessie over UTF-16 strings and
doubles, and a typed compile has to define it.

`uniq -c` over 1 GB of sorted lines, same chunked algorithm, every output
identical to GNU's ([[evidence/pronto-cli/README|the evidence]]):

| implementation | wall (best of 3) | throughput | vs C |
|---|---|---|---|
| plain C | 0.44 s | ~2.3 GB/s | 1× |
| AssemblyScript → import-free Wasm → `wasm2c` | 0.83 s | ~1.2 GB/s | 1.9× |
| GNU `uniq -c` | 2.32 s | ~430 MB/s | 5.3× |
| QuickJS | 56.2 s | ~18 MB/s | 129× |

Most of the sandbox's 1.9× is the kernel, not the sandbox: the C version finds
newlines with libc's SIMD `memchr`, the module byte by byte. Both binaries,
host included, are under 75 KB.

| transform option | size | verdict |
|---|---|---|
| Import-free Wasm via `wasm2c` | KBs per function | chosen: native throughput, purity by construction |
| QuickJS (`rquickjs` 0.15) | 0.88 MB | development interpreter only: 129× slower |
| Hermes / Static Hermes | ~3–4 MB | typed JS to bytecode or native; a heavier toolchain |
| Duktape | ~350 KB | ES5.1, older than Jessie's syntax |

## Move: relations and their views

| option | size | shared runtime? | verdict |
|---|---|---|---|
| SQLite (bundled) | ~1 MB of 1.78 MB with QuickJS | yes | storage; IVM as triggers the generator emits |
| `@tanstack/db-ivm` | 29 KB minified | yes | differential dataflow in TypeScript, no IVM compiler of ours; in-memory, so views rebuild from tables at start; JS, so not the throughput path |
| Turso 0.8.4 | 8.30 MB, 8.87 MB with QuickJS | yes | IVM in the engine, below |
| DBSP 0.391 | 2.38 MB for one circuit | no | the algorithm the philosophy cites; a binary per program |
| DuckDB | 20–40 MB | — | no IVM in core |

**Turso.** Materialized views cover inner and outer joins, aggregates,
DISTINCT, set operations, semi and anti joins and chained views, maintained in
the same transaction as the source write, savepoints included. The rewrite
plans them with the regular planner and compiles a DBSP-style operator graph
into VDBE, so a view cannot disagree with a plain SELECT on SQL semantics, and
a differential fuzzer checks every view against its query after every
statement. It is experimental: off by default, its hidden storage format may
change (a view is dropped and recreated), no indexes on views, no window
functions. Measured: an integer `SUM` came back as `Real(2.0)` where SQLite
returns `2`, which its compatibility notes list as still being hardened. Views
are SQL in the schema, so one binary runs every program and a program ships in
KBs — the deno target's shape.

**DBSP** builds circuits in Rust with row types fixed at compile time;
Feldera's SQL compiler emits a Rust program per set of views. Ten utilities are
ten binaries of a few megabytes each, sharing nothing.

## Coordinate

CUE already holds every chart. The generator emits transition tables and a
stepper of a few KB, or triggers as Mecha runs machines in Postgres. The ledger
is an append-only table; replay is a fold over it.

## Where it fits

- The relational utilities: `sort`, `uniq`, `join`, `comm`, `cut`, `paste`,
  `wc`, `head`, `tail`, `tr`, `nl`, `tsort` are relational operators over lines.
- Live modes, and file utilities as plan and apply.
- About BusyBox's size: a shared runtime of a few MB and programs in KBs.

## Where it does not

- **Syscall-shaped utilities** (`ls`, `stat`, `df`, `chown`, `touch`) are nearly
  all effect; wrapping each syscall as a ledger effect buys little.
- **External sorting** of inputs larger than memory needs SQLite's on-disk
  sort; an in-memory dataflow cannot.
- **Locales.** Collation-aware text needs ICU, the 13 MB PGlite carries; byte
  order costs nothing.
- **GNU compatibility.** uutils spent years on GNU's test suite; a pronto set is
  a different set of utilities, not a drop-in replacement.

## Built: state on SQLite, recomputed

A program declares `state` as a server program does — `#Entity` and
`#DuckStreamSQL`, the SQL in SQLite's dialect — and its writes as a Mecha
machine does: rules record `context`, declared `effect:` lists and stream
raises write, compiled to SQLite at generation; fields' `cel` become `CHECK`s
([[../cli|the CLI tier]]). `du`'s totals, `rm`'s deepest-first plan and
`ls`'s ordering and column widths are duckstreams. A refresh recomputes the stream and diffs it
against its sink. On one node that is the delta stream IVM would yield, at
the query's cost each time: `du --watch` on 100,000 files prints a change in
0.20 s where hand-kept totals took 0.07 s (0.59 s before the query summed
files per directory ahead of its recursive walk and the refresh applied only
the rows that moved), and SQLite brings the binary from
9.35 MB to 10.2 MB. The Lean oracle checks the printed totals at every
barrier, as it did the hand-kept ones. The recomputation stays as the oracle
the incremental core is checked against, behind the same declarations.

**Turso, measured 2026-12-13.** Its views agreed with the Lean oracle on all
55 barriers of the recorded `du` runs, but 0.8.4 panics in its B-tree after
about 190 rows into a view, and 0.9.0-pre.9 took 41 s to fill one with 10,000
files (0.4 s without) and about 8 ms a change against 16 ms to recompute; the
library is 6.7 MB at `opt-level = "z"`. Re-read 2026-12-29 at 0.9.0-pre.12,
with 0.8.4 still the latest release: views experimental behind the `views`
flag, a hidden storage format that may change, no recursive CTEs, window
functions, `ORDER BY` or indexes on a view, and `SUM` parity across retraction
orders listed as being hardened. `du`, `ls` and `rm` each use one of those.

## Decision

A pronto CLI tier: views as Z-set circuits lowered at generation from the
declared SQL and run by a `no_std` core of pronto's own, which holds the rows
too, with the host keeping a ledger and a snapshot and SQLite leaving the
binary ([[2026-12-29-incremental-core|one incremental semantics]]);
transforms as import-free Wasm modules compiled by `wasm2c`;
charts as generated tables; one shared runtime. QuickJS and `db-ivm` serve a
development loop, not a release. Generated SQLite triggers and Turso are no
longer the path: each is a third implementation of the operators with no
shared statement of what they compute, and Turso's measurements above stand
as the record of why it was tried.

## Alternatives

- **Deno, compiled or not.** The deno target's 73 MB to pull and 430 MB
  resident are its PGlite and V8; `deno compile` does not tree-shake the
  runtime (88 MB for an empty script).
- **QuickJS at runtime.** Smallest JS and LLM-familiar; 129× slower than C.
- **Feldera's DBSP per program.** Native speed and the cited algorithm, but
  Feldera's compiler emits a Rust program per set of views: no shared runtime
  and a build per utility. The algebra without the compiler is what the core
  takes.
- **Turso now.** One engine with SQL views that persist; experimental storage
  and a semantic divergence measured.
- **A rewrite of coreutils.** Memory safety at the same speed is uutils'
  answer; pronto's is determinism, replay and generated tests, which pays only
  where those matter.

## First step

The staircase in [[2026-12-29-incremental-core#The staircase|the incremental
core]]: operators proven and implemented, then the `operators` declaration,
then `du`'s recursion against the 0.07 s hand-kept number above. After that,
`sort | uniq -c`, `join` and `wc` on the core with import-free Wasm
transforms, measured against GNU on the evidence's 1 GB file, with a
`--follow` live mode on one of them. Within a few times GNU, the live and
replay features carry the set; at a hundred, it narrows to live and plan-apply
tools.
