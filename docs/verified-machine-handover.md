# Pronto verified machine handover

Continue on `feat/pronto-favorite-dbsp` in `bonisoft3/pronto`. The branch includes
the ledger verifier from #2890 and the replay work from closed #2933. It also
includes the Lean proofs and the failure reproductions. Start from the PR head. Applying those earlier branches again
would duplicate work.

**Built: the optimistic count under reversed commit order.** The evidence
protocol is decided and in the construct: `#Pipeline.fold.evidence` names a
source column the emitted `807_fold_evidence.sql` step adds and its
`evidence_<pipeline>` trigger stamps with the write's own read of the other
rows, and `othersFor` never pairs the public total with the reader's row
again ([[access#A count the reader is inside of|the contract]],
[[../LEAN#What a count proves about a reader|the proof]]). The construct
side merged as #3130. The deployed fold test checks the stamped
value on both hosts; `hunt:favorite` now expects the paired orders to agree
with Lean and the unpaired display to be the row's evidence plus intent, and
has not yet been run against releases built from this change.

## Establish the baseline

Use the full monorepo. All commands below start in `plugins/pronto`. A remote
host without Docker can check the proofs with Lean 4.36.0. Use the tool versions in `apps/prontobox/.mise.toml`
and `apps/prontobox/mise.lock`. The proof check needs no cached build.

```sh
set -eu
(
  cd lean
  export LEAN_PATH="$(mktemp -d)"
  lean -o "$LEAN_PATH/CountFold.olean" CountFold.lean
  lean -o "$LEAN_PATH/Snapshot.olean" Snapshot.lean
  lean SnapshotReplay.lean
)
```

For deployment tests use Deno 2.9.7, Lean, Python, jq, Docker with Compose
and the browser dependencies used by `.github/workflows/pronto-distribution.yml`.
Use a disposable environment with image and package downloads. The fault
test pauses, disconnects and kills its own Compose worker. Run these tasks
sequentially. The last command still fails on this branch, on the favorite move alone.

```sh
deno task test:lean-diff
deno task test:machine-replay
deno task test:snapshot
deno task hunt:favorite
```

The snapshot test checks diagnostic SQL reads against Lean. The hunt also
checks OmniShell's arithmetic and reduces the article move to two HTTP writes.
Look for the move failure described in [[../LEAN#RealWorld failure reproduction|the reproductions]];
the commit-inversion case there now passes.
A setup exception or a timeout is a different outcome. The hunt replays
delivery orders over captured data. It does not measure browser delivery timing.

## What the evidence rests on

1. [[../lean/Snapshot.lean|The proof]] and
   [[../LEAN#What a count proves about a reader|the snapshot assumptions]].
   Two snapshots can have identical public totals and maximum transaction IDs
   while disagreeing on the same reader's membership, so no comparison of
   those fields selects the correct overlay; a receipt from one read does
   (`overlay_correct`), and the write's own read is one (`others_receipt`).
2. `#Pipeline.fold` in [[../schema.cue|the schema]], `#foldEvidenceSql` in
   [[../emit.cue|the emitter]] and `othersFor` in
   `plugins/omnishell/interpreter/data-sync.js`. `fold-projection.test.ts`
   pins every branch, including the captured commit inversion.
3. The pair table stays: a later read that has seen the row's version
   (`asOf` equals its txid) carries what others did since the write.

**Separate defect.** A PATCH can move an existing favorite from A to B.
Docker leaves A counted, indexed and privately attributed. Deno clears A.
Choose whether the API should disallow moving the natural key or all affected
pipelines should invalidate both groups. Keep that change separate. Until
then the hunt still reports the move; its arithmetic check now passes only
with the evidence column present.
If the API rejects moves, teach the diagnostic to verify the refusal and
unchanged projections on both hosts.

## Other work

The event store experiments — the Rust/DBSP runtime, the generated fold and
join with their differential tests, and the two 2026-12-14 decision records —
live on `feat/pronto-event-store`, branched from this one. They need Cargo,
Lake with the pinned hareL4 dependency, PostgreSQL and DuckDB, and no CI job
runs them. That branch becomes its own PR once this one merges.
