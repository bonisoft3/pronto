# Reach reads by EXISTS

Status: built; contract in [[../access#Reach]].

A shared entity's read policy asks whether the subject reaches a row with
`<t>.id IN (SELECT x.row_id FROM <t>_reach x)`, and a child under a shared
parent asks the same of the parent's key
(`emit.cue`, the `reached` fact of `_facts` and of the child's `_read`). This
record replaces both with the correlated form and ships it to installed
databases without changing an applied step.

## Why IN is slow where it is slow

Row security adds its predicates as security quals, and the planner does not
pull a sublink out of a security qual into a join. An `IN (SELECT …)` that
stays a sublink has one plan: a hashed subplan that gathers every row id the
subject reaches, then probes it. That costs the size of the subject's reach
on every query, however few rows the query touches.

`EXISTS (SELECT 1 FROM <t>_reach x WHERE x.row_id = <t>.id)` asks the same
question (the subquery yields no NULL, so the two agree row for row) and
leaves the planner both plans: a probe per row through the reach's primary
key `(row_id, group_id)`, or the same hashed subplan when the query reads
enough rows to make gathering cheaper.

| Measured | IN | EXISTS |
|---|---|---|
| onfly, size G, detail of a 300-expense report with its children (`expense_apportionment`, `expense_tag`) | 112.7 ms | 36.5 ms |
| onfly, administrator's movements page (a top-level table) | 37 ms | 35 ms |
| onfly, counter (a top-level table) | 35 ms | 38 ms |
| #3032 local fixture, a child's rows by its parent, indexed | 25 ms | 0.34 ms |

onfly measured idle, `jit off`, inside a rolled-back transaction, the same
rows returned in each case. The top-level rows are noise: the planner chose
the hashed subplan for EXISTS too. In #3032's fixture EXISTS was slower than
IN when the probe had no index to use, which is why the plan below asks
which index each probe uses.

## Decision

Every reach predicate the emitter writes becomes the correlated EXISTS, for
top-level shared entities and their children alike: the cost is the
planner's choice in both, and one form keeps one predicate to reason about.

It ships as an additive policy step, the way `799_write_permissions.sql`
does ([[../access#Roles|access]]): `006_policies.sql` keeps its
bytes, so the edge script ledger and the Drive fixture's checksum
(`drive-policy.test.ts`) hold, and every database, fresh or installed, takes
the new policies from the step.

## Plan

1. **The predicate.** Add the EXISTS form as the `reached` fact for both
   sites in `emit.cue`. Keep the IN form for the text `006_policies.sql`
   emits, so its bytes do not move; the new form is used only by the step.
   `#drivePredicate` substitutes facts textually, so the compiled Rego in
   `drive/authorization/drive.json` does not change.
2. **The step.** Emit `.pronto/database/migrations/799_read_reach.sql` for an
   app with any shared entity or child of one: for each, `DROP POLICY IF
   EXISTS` the read policy `006` created and create it again with the EXISTS
   predicate, the whole-key branch ([[../access#Wholes|Wholes]]) kept first. Use
   `799`, the prefix reserved for generated permission steps, as
   `799_field_behavior.sql` does beside `799_write_permissions.sql`.
3. **Native reapplication.** Check whether native releases need the step
   reapplied through the `migrate` service, as `public_access.sql` and
   `field_behavior.sql` are. If a database whose initdb predates the step
   would otherwise keep the IN policy, reapply it there too.
4. **Indexes.** The parent's reach is probed by its primary key, which leads
   with `row_id`. A child read by its parent (`WHERE child.<on> = $1`, the
   embed and lateral path) also needs an index on the child's `<on>` column.
   Confirm the emitter makes one for every `folder` child. If it does not,
   the step adds `CREATE INDEX IF NOT EXISTS`.
5. **Later entities.** An entity that arrives after the step is applied
   carries its own read policy in its own migration; emit it with EXISTS
   from the start, and never rewrite an applied `799_read_reach.sql`.

## Tests

* `drive-policy.test.ts`: the Drive fixture's `006` checksum is unchanged.
* A baseline test that the held `006_policies.sql` bytes do not move for an
  app that gains the step.
* An integration test over a reach the size of a company:
  * the read returns the same rows under IN and EXISTS for an owner, a
    granted collaborator, a group member and an unrelated subject;
  * `EXPLAIN` of a child read by its parent shows an index probe and no
    hashed subplan gathering the reach.
* A plan test that a large top-level page still uses the hashed subplan, so
  the change cannot regress the case onfly measured as neutral. Avoid
  `never executed` style assertions that depend on random ids (see the
  determinism fix in `wholes.integration.test.ts`).
* Release verification on an app that keeps its data (iris, snapcards,
  golaberto, broker): the step applies over an installed database.

## Alternatives

* **Change `006` in place.** One line, but every installed database refuses
  the changed applied SQL. Only apps that reset on release could take it.
* **EXISTS for children only.** That is all onfly asked for, but it is a
  special case. The top-level tables measure neutral, and one form is simpler.
* **Wholes for children.** `access.wholes` serves a `private` entity with
  grants that holds the key itself. A `folder` child under a whole-read
  parent still reads through the parent's reach. Extending wholes to children
  helps only subjects admitted to a whole, while EXISTS helps every subject.

## Open questions (resolved)

* **Native `migrate` reapplication is required and shipped.** `gcp.cue`,
  `k8s.cue`, and non-ledger volumes only replay the listed initdb steps when
  `pronto initdb` is already set, so `reconcile.read_reach` (`read_reach.sql`)
  reapplies the `EXISTS` policy and child `<on>` indexes through `migrate`.
* **Multi-group G-size reach verified on Postgres 18.** Over 68,000 reach rows
  for a 50-group member (`wholes.integration.test.ts` and direct benchmark),
  a child lookup by parent probes `advance_grant_advance_id` and
  `advance_reach_pkey` (1 index search, 4 buffer hits, ~0.36 ms) with no
  `hashed SubPlan`, while large top-level scans (`COUNT(*)`, `ORDER BY amount
  DESC LIMIT 20`) convert `EXISTS` into the same `hashed SubPlan` as `IN`.
