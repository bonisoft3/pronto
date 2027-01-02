---
type: concept
title: Access
description: How an entity's declared access becomes the scope column, the tenancy-floor call and the policies at the cluster and the same rule in the browser, what a grant's role and a group allow, who stamps a row's owner, and how a reader inside an aggregate they cannot see gets an exact count.
---

# Access

By default, an app declares who may see and change a row using each cluster entity’s
`#Access` in [`schema.cue`](../schema.cue), and enforced as row-level
security, never as a filter a screen remembers to write. A `tab` or `device`
entity takes none ([the lattice](lattice.md#the-durability-ladder)).
Pronto compiles the declaration into what mecha's tenancy floor needs, a
`scope_id` per row and one call, and into the permissive policies that decide
who inside the floor may do what. An app can replace those permissive policies
with [[#App-authored Rego policies|a versioned Rego policy]]. The floor, its audit and its tests are
[mecha's](https://github.com/bonisoft3/mecha/blob/v0.84.2/services/database/rls/README.md); the
author's examples are [the guide's](../GUIDE.md#access).

## The modes

The model is Google Drive's, in its words where it is taken
([[decisions/2026-11-13-drive-roles-and-event-origin#Where this is not Drive|and not all of it is]]). `#policySql` and `#tableSql` in
[`emit.cue`](../emit.cue) write, per mode, into `006_policies.sql` and the
table:

| Mode | `scope_id` | Floor | What `app_user` may do |
|---|---|---|---|
| `private` (`owner`) | `'user:' \|\| owner`, generated | `rls_protect` | select, update and delete rows where `owner = auth_uid()`; insert only with that check |
| `private` with `shared` (`via`, `on`, `user`, `group`, `role`) or `groups` (`group`, `of`, `role`) | the same | exempt: the floor is restrictive, and a grantee holds no scope the owner's row carries | the above, or what [the role](#roles) a grant gives them allows, through a `SECURITY DEFINER` helper so the tables' policies do not recurse |
| `private` with `anyone: "reader"` | `'public:'`, generated | `rls_protect` | select every row, as `anon` does unless `auth.required`; insert, update and delete as plain `private` |
| `folder` (`parent`, `on`) | the parent's, copied by `mecha.scope_from_parent` | as its parent | everything on a row whose unshared `private` parent they may see; under a shared parent, what their role on the parent allows |
| `public` | `'public:'`, generated | `rls_protect` | select; `write: true` also grants all writes; `write: "update"` permits updates to non-key fields only |
| `internal` | none; `app_user`'s is its own id | exempt | nothing, except `app_user` reading its own row |
| `group` (`group`, `user`) | `'user:' \|\| user`, generated | `rls_protect` | select the rows addressed to them; nothing else, so only `service` writes one |

## Roles

A grant carries one of Drive's roles, and the emitted `<table>_role(row)`
answers the caller's: `owner`, `writer`, `reader`, or none.

| | reads the row and what is under it | changes them | edits its grant table | deletes the row, sets another owner |
|---|---|---|---|---|
| `reader` | yes | | | |
| `writer` | yes | yes | unless `writersCanShare: false` | |
| the owner | yes | yes | yes | yes |

`shared.role` names the grant table's column holding the role, a required
`string` the table checks to be `reader` or `writer`; a grant table without one
grants `writer`. The grant table is the entity's own composition, `{scope:
"folder", parent: <the entity>, on: <shared.on>}`, and no other entity's, or its
rows would be written under another's policies; a shared entity's key is `id`.
What a role refuses is an error and never zero
rows: an update finds the row and fails its check, and a `BEFORE` trigger
refuses a delete, an owner change and a composition moved out from under its
parent, none of which a policy, which sees one version of the row, can.

A writer shares the row, as Drive's editor does: they add, change and remove
its grants, to no role above their own, since a grant holds none. `shared:
{writersCanShare: false}`, Drive's setting by its name, keeps the grant table
to the owner. An owner who sets another is left the row's writer, as Drive
leaves them: the cluster replaces the grants of the two with one `writer`
grant to the previous owner, so the grant table's other fields have defaults.
What is under the row takes the new owner's scope with it, which no lifecycle
guard of a composition judges: the row itself did not change.
An entity shared by `groups` alone has no grant table to write that in, and
its previous owner keeps what a group gives them.

A grant row shares one row, with a user or with a group. `shared.group` names
a second column of the grant table, holding a group's id as the membership
list writes it, and a row fills its user or its group, never both and never
neither: which column it fills is the grantee's type, Drive's `user` or
`group`. Both columns are `required: false`.

An entity also names the groups every row of it is shared with, which no
grant row has to say:

```cue
Company: access: {scope: "private", owner: "owner_id",
	groups: [{group: "everyone", role: "reader"}, {group: "admins", role: "writer"}]}
Advance: access: {scope: "private", owner: "requester_id",
	shared: {via: "advance_grant", on: "advance_id", user: "user_id", group: "group_id", role: "role"},
	groups: [{group: "finance", of: "company_id", role: "reader"}]}
GroupMember: access: {scope: "group", group: "group_id", user: "user_id"}
```

The declared form is for what a whole entity owes a group, and the grant row
for what its owner decides afterwards. Either way the table syncs as one shape
([Reach](#reach)).

A declared group is `<value>:<group>`, the value being the row's key, or the
column `of` names: company `c1` is read by the members of `c1:everyone`, and an
advance of company `c1` by the members of `c1:finance`, and an advance with
no company by no group. A group granted row by row that ends as one of these does
is told from it where the key is a `uuid`; over a `string` key it is named so
that it cannot be read as `<key>:<group>`. A membership names no entity, so one group name is
read over one entity's keys: `finance` of a company and `finance` of a project
is refused, as is one entity naming a group twice. The program's one
`scope: "group"` entity is the membership list, written by the service from
wherever the program's people are administered.

A group named by `of` adds a generated column `group_<name>` to the table and
to each composition under it; a row moved to another group takes its
compositions along. `of` is a `ref` to a private
or public entity, and the row is written only by someone who reads the row it
names (its owner, where that entity is unshared), so nobody files a row into a
group they are no part of; only the owner files it under another afterwards.
That row's entity is declared first, since the policy calls its role function.
A group over the row's own key is named by the key's text, so that key is a
`uuid` or a `string`.

Who may take a step that depends on the row's state is not a role: it is a
[[../GUIDE#Validations|lifecycle guard]] reading `event._origin`. The origin is
who sent the write; a write a trigger makes, as a handover's grant, has none.
The `pages`, `deno` and `cloudflare` targets refuse a shared entity: the
page's cluster and the edge serve its reach, and no test holds it there to
what the policies show.

`write: "update"` uses column grants as well as an UPDATE policy: a reader
cannot create or delete rows, or rename a primary key to replace a seeded row.
Pronto reserves migration prefix `799` for write permissions, after authored
schema migrations and before the generated schedule and seed steps. The additive
`799_write_permissions.sql` drops the previous public write arm and restricts
grants without changing `006_policies.sql`. Fresh databases and the edge script
ledger apply this step. Subsequent changes to an edge deployment still require
an explicit migration: the immutable script ledger refuses changed applied SQL.

Native releases with `write: "update"` also emit `public_access.sql` into the
existing `migrate` service. After pending pgroll migrations, that runner reapplies
only those update-only restrictions in a transaction, even on a database whose
initdb marker is set. Compose readers wait for it; Kubernetes and GCP execute
its Job before rolling readers. A lock waits at most five seconds and a
statement sixty seconds; failure rolls back the reconciliation and fails the
release. Other public tables and their authored policies and grants are untouched.
Leaving `write: "update"`, changing an access scope or removing a table requires
an authored migration. Reconciliation does not reverse earlier restrictions.

Every table grants `service` everything. An exempt table gets a row in
`mecha.rls_exempt` with its reason in words, the short list a reviewer reads.
A shared entity and what is under it each state their reach in `mecha.reach`,
so the sync path can deliver a row the floor does not ([Reach](#reach)).
`access` is optional at the cluster rungs, and an entity that omits it gets no
policy, no floor and no `rls_exempt` reason while `002_grants.sql` grants
`app_user` every table, so every signed-in reader may read and write all its
rows; `mecha.rls_unprotected` would name it, and no app check queries that
([pending](../PENDING.md#access)).

**The generator never writes the floor's text.** It emits `CALL
rls_protect('<table>')` and the `scope_id` derivation, so it cannot emit a
subtly wrong floor, and a correction to the floor reaches every app by
migration rather than by regeneration. The floor holds even when the
generator is bypassed.

## Append-only entities

Set `appendOnly: true` on a server entity to preserve each inserted row.
Use a new row for a reversal. Keep mutable workflow state on another entity.
Release reconciliation revokes UPDATE (including column grants), DELETE,
TRUNCATE and TRIGGER from non-owners. Refusing triggers also cover cascading
changes and later grants. Existing read and insert policies still apply.
Use plain INSERT or ON CONFLICT DO NOTHING. The statement trigger rejects
ON CONFLICT DO UPDATE even when no row conflicts. Pronto rejects update-only
public access, row state transitions and declared writers that change existing
rows. A `folder` child carries its parent's owner and groups, so Pronto rejects
`appendOnly: true` on the child of a mutable `private` parent unless the
parent's `owner` field and every `groups[*].of` field are `immutable: true`
([field behaviour](#field-behaviour)): a change of either would update child
rows. Raw SQL and custom handlers still rely on database enforcement.
Roles without UPDATE cannot use SELECT FOR UPDATE or FOR SHARE.

A `ref` cascades deletes. Once a ledger row references a parent, deleting
that parent fails too. Keep referenced identities for the ledger's lifetime
or store a snapshot if the parent must be deletable.

pgroll backfills issue UPDATE even when they only populate a new column.
Pronto rejects structured migrations with an `up` expression targeting an
append-only table, including retained migrations. To add a column, use a
nullable column or a constant default without `up`. For a correction, append
a compensating row. Review raw SQL migrations separately.

The guards reject ordinary mutations even by the owner. A process holding
owner credentials can disable the triggers or drop the table. Removing the
flag alone leaves the guards in place. Use an explicit owner migration to
remove `pronto_append_row` and `pronto_append_statement` and restore the
intended grants. Partitioned tables and inheritance parents are unsupported.

Pronto keeps column order and the heap's default fillfactor of 100. It sets
`autovacuum_freeze_min_age = 0` unless the table already has a setting.
This lets autovacuum freeze eligible rows on its first visit, moving some
I/O and WAL generation earlier.

On an empty heap, Pronto adds a BRIN index for a required, unindexed
`created_at` timestamp with a default of `now()`, `CURRENT_TIMESTAMP` or
`transaction_timestamp()`. It costs a little extra work on inserts and helps
time-range scans when insertion order tracks the timestamp. Backdated inserts
can reduce its effectiveness. For an existing populated table, schedule
`CREATE INDEX CONCURRENTLY` separately to avoid blocking writes during a scan.

## Field behaviour

A role decides who may write a row; a field's behaviour decides which of its
fields any client may write, the same for every caller. The words are Google
[AIP-203](https://google.aip.dev/203)'s, and the model is Drive's, whose API
marks a file's `modifiedTime`, `version` and `lastModifyingUser` "Output only".
No role reaches a column.

- `outputOnly: true`: the server sets it. A value a client sends is cleared
  and never refused, as AIP-203 asks: a client's insert takes the column's
  default (the machine's initial for its state field, NULL where none is
  stated), and its update keeps the column's value.
- `immutable: true`: set when the row is created and never changed, by any
  role: a client, the service, a machine, the table's owner, a replica's
  apply. An update stating the value the row holds passes, and one changing it
  raises SQLSTATE 22023 `invalid_parameter_value`, which PostgREST answers 400.
  A `json` or `geojson` value is compared as the value it states, as `jsonb`
  compares it, so an object restated with its keys in another order passes.
- Both on one field: the server sets it as the row is created, and nobody
  changes it afterwards. A client's value is cleared, not refused.

A client is a role a token names, the one a write through PostgREST runs as:
any role `authenticator` may switch to (`001_roles.sql` grants it `anon`,
`app_user`, `service` and each declared token role), but `service`, whose
token is the server's own. The trigger asks the membership rather than a
list, so a token role declared after it was emitted is held too. Each entity
stating either word gets one BEFORE INSERT OR UPDATE trigger,
`0_<table>_field_behavior`, whose function is not SECURITY DEFINER, so it
reads `current_user` as the statement's own role. A write a machine or
lifecycle trigger makes runs as that trigger's owner, since those are
SECURITY DEFINER, and no token names the owner; the service, a computation's
sink, a seed and a migration are no client either: all of them write an
output-only field. A database with no `authenticator` takes no write through
PostgREST, and that trigger holds nobody. A table's
triggers fire in the order of their names, and a digit sorts before every
name the program gives one, so a machine's interpreter reads NEW after the
client's values are cleared or refused, and its own assigns stand.

Each entity stating `immutable` also gets one AFTER UPDATE trigger,
`0_immutable_<table>`, enabled ALWAYS, which holds every other role: it judges the row every BEFORE trigger
has finished with, and before any other AFTER trigger acts on it. An authored
migration is held too. pgroll's `alter_column` rewrites the values of an
immutable field through its `up`, since it fills a new column; a raw SQL
`UPDATE` of one disables the trigger around itself, and the release's
reconcile enables it again where the migration did not.

The first trigger is `799_field_behavior.sql`, a step of its own beside
`799_write_permissions.sql`, and the second `808_immutable.sql`, so no applied
step changes, which an edge database would refuse; a later entity's
migration carries its own, but for a released one, whose bytes stand: a
native release's reconcile adds the trigger, and an app that targets
Cloudflare is refused until a migration carries it. Native releases reapply them as
`field_behavior.sql` and `immutable.sql` in the `migrate` service, as
`public_access.sql` is, so a database whose initdb ran before a field stated
its behaviour holds it. A healthy immutable trigger is left alone, since
replacing one would lock the table's writers out.
Reconciliation also drops each trigger from every server table that no longer
states a word it holds, so a database that held one agrees with a fresh one;
the drop locks a table only where its trigger stands. It rides a reconcile the
release runs anyway, as the token roles' prune does, and starts none of its
own: a program whose last behaviour goes, with nothing else to reconcile,
takes the triggers off in an authored migration.

The rest of the app is held to the same words before anything reaches the
database: `cue vet` refuses either word on a key, a generated or a retired
field, or a row machine's state field (a client moves the machine by writing
it, and the interpreter reads the value written as the target, so either word
would make every move a silent no-op or a refusal; a Cortex machine, whose
events arrive as command rows, may state `outputOnly`), a form naming an
output-only field and an update form naming an immutable one. It refuses the
cluster's own changes of an immutable field: a machine's `assign` anywhere but
`on.insert`, an `update`, `upsert` or `accumulate` effect that sets it on a
row that stands, and the `count` of a read or a signal. An upsert whose row
may stand states `updateValues` without the field. What a SQL hatch, a
computation or the service writes is the database's to refuse. The
terminal's markup check refuses a chart
whose assigns, transitions, empty row or effects write an output-only field
or change an immutable one, and a form control naming one; the battery
refuses a handler's update doing the same; and the store drops an output-only
value and refuses an immutable change before its optimistic row stands,
which for a `tab` or `device` entity is the whole of the enforcement.

## Emitted database access model

For a program with a server tier, `#emit.access` exposes the desired database
roles, role settings, authenticator memberships and schema/table grants as
CUE data. `001_roles.sql`, `002_grants.sql` and the grant in
`008_publication.sql` render from this model in [[../emit.cue]]. It is derived
from the program; it is not an operator-supplied access policy.

### Generated or checked

With `state.provisioning` omitted or set to `"generated"`, Pronto creates
and grants the roles. Existing roles can retain attributes that differ from
the model. For example, generated provisioning leaves an existing role's
`SUPERUSER` attribute alone.

Set `state.provisioning: "checked"` on a server program to generate a check
for an owner-provisioned PostgreSQL database. The owner runs the emitted
`services/database/provision.sql` once on a cluster with none of the runtime
roles. Use a dedicated cluster for each checked app because roles and their
memberships are cluster-wide.

Run the check as the login that will migrate the database. Fresh initdb runs
it at the start of `001_roles.sql`. Mecha's migration runner runs the same
check in `reconcile.roles` before opening its ledger or reconciling token
roles. On a difference, PostgreSQL reports repair statements in `DETAIL`.
A database administrator reviews and applies the statements, then the migration
login reruns the check. If a runtime role owns the database, the suggested
repair transfers ownership to the migration login. If a runtime role owns
`public`, the repair restores `pg_database_owner` as the schema owner.
Migrations continue to manage tables, policies, table grants and default privileges.

| What the check reads | What must hold |
|---|---|
| Role attributes and ownership | Each runtime role has the model's login, inheritance, superuser, role creation, database creation, RLS bypass and replication attributes; with `state.database: "managed"`, membership in `rds_replication` stands for replication. Database and application schema ownership stay separate from runtime roles. |
| Memberships | Each declared membership permits `SET`, has the expected inheritance and lacks `ADMIN`. Runtime roles have only their declared memberships. Grants of `authenticator`, RLS-bypassing roles and replication roles are restricted to declared members. PostgreSQL's admin-only grants to a delegated database owner can remain when issued by a superuser. |
| Role settings | Timeout values match the model's spelling and have no override for this database. |
| Schema privileges | Roles hold the declared privileges on `public`. Neither runtime roles nor `PUBLIC` have a grant of `CREATE` there. |
| Migration login | A separate login can bypass RLS, has `CREATE` on the database and has `USAGE` and `CREATE` on `public`, the first schema in its effective search path. `read_reach.sql` also needs `TEMPORARY` on the database, which `PUBLIC` holds by default, and checks it itself. |

**Requirements.** Membership options require PostgreSQL 16 or later. The
migration login needs ownership of the app's tables for subsequent migrations.
Provisioning requires an administrator with permission to create roles with
`BYPASSRLS` and `REPLICATION`. Amazon RDS and Aurora give no role
`REPLICATION`: a program whose database may be one sets
`state.database: "managed"`, and `provision.sql` and generated provisioning
give a replicating role `rds_replication` there instead. The check then takes
that membership for replication and repairs with it, and its repairs alter
only the attributes that differ, since `ALTER ROLE` refuses an administrator
who lacks an attribute it names, even unchanged. The field is never assumed, since it rewrites `001_roles.sql`, which a database that applied
it refuses changed ([[schema-change-admission]]). The owner supplies credentials and installs
extensions that require elevated privileges. The check covers the catalog
state listed above. Passwords, other settings, database-level grants,
table and function ownership, object grants, and installed extensions require
separate validation.

**Release support.** Current release targets provision their own database.
On a fresh cluster their initdb reaches the check before the owner can apply
the provisioning script, and Mecha's password initialization still uses
`ALTER ROLE`. Checked mode currently supports generating and running the SQL
against a separately prepared database. On retained Kubernetes and GCP
databases, the schema job replays policies before the migration runner, so a
missing role can surface as a PostgreSQL policy error first.

## Declared token roles

A [declared token role](identity.md#token-roles-and-trusted-issuers) is a
Postgres role a token names, in `state.tokenRoles`, and the policies above
stand unchanged for it: each names `app_user`, so none admits it, and it holds
no grant `002_grants.sql` gives the others. Unlike `service` it never
bypasses the floor: a release refuses a declared role holding BYPASSRLS. What
it may do is the app's own SQL, in the order of preference:

- `GRANT EXECUTE` on a function it alone calls, after `REVOKE EXECUTE ... FROM
  PUBLIC`, since Postgres lets PUBLIC execute a new function. A `SECURITY
  DEFINER` function owned by the migration role writes what it writes, past
  the floor, and nothing else;
- a grant on a table with a policy `TO` the role, under the floor: its
  subject is its token's `sub`, so `current_scopes()` is `public:` and
  `user:<sub>`, and the rows it reaches are those, or what the policy adds.

```sql
CREATE FUNCTION advance_residual() RETURNS json LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$ ... $$;
REVOKE EXECUTE ON FUNCTION advance_residual() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION advance_residual() TO residual_bot;
```

A token another issuer signed acts as a declared role and nothing else, and
the cluster's own roles act only on a token naming the stack's own issuer: the
floor's `app_pre_request` refuses a declared role to a token naming the stack's
issuer or none, and the cluster's roles to one naming another
([identity](identity.md#token-roles-and-trusted-issuers)).

A role the database already holds is taken for a token role only if it holds
no more than one: the emitted SQL refuses one that logs in, is a superuser,
bypasses row-level security, creates roles or databases, replicates, or owns
the database.

## Reach

Who reads a shared row is stated once, as rows. A shared entity `t` has a
table `t_reach(row_id, group_id)`: one edge for its owner, one for each group
it names, one for each grant, a subject's own id being a group of one,
`user:<id>`. Triggers keep it as the owner, the columns `of` names and the
grant table change, and fire for a row written with triggers set aside, as a
bulk load writes one. The policies' script, which a database that outlives a
release has applied again at every start, brings the catalog the reach is
stated in (mecha's `rls/reach.sql`) and writes every row's edges before the
policy that reads them stands, then keeps on the edge table what they were
written from. An apply that states the same reach reads no row; one that
states another, a group dropped or a column renamed, writes them all again
behind the writes already under way, since an edge left from the release
before would go on admitting whoever it names. Over 50,000 rows with two
edges each that took four seconds, the table held against writes meanwhile,
and an apply that changed nothing a tenth of one. The script is a migration like any other, one
transaction under the bounds every emitted migration opens with: behind a
write that does not end it gives up after five seconds, and a statement has
sixty, which a shared table of several hundred thousand rows would pass. The
start fails with either, and nothing of the script stays. The tables and the question an earlier release synced a shared row by
are left where a database has them, so the image before this one serves
beside it, and after it.

Every tier asks the one question of it. The row policies read it for
`SELECT` through a correlated `EXISTS (SELECT 1 FROM <t>_reach pronto_reach
WHERE pronto_reach.row_id = ...)`, probing the reach's primary key
`(row_id, group_id)` per row
when a query touches few rows (or a `folder` child's parent key `<child>.<on>`,
on an index `CREATE INDEX IF NOT EXISTS <child>_<on> ON <child> (<on>)` when
no leading btree index exists on `<on>`) and leaving the planner free to gather
a hashed subplan on large top-level scans. `006_policies.sql` keeps its
`IN (SELECT ...)` bytes so released baselines and the edge script ledger hold,
while `806_read_reach.sql` (and `read_reach.sql` in native `migrate`
reconciliation) replaces those `SELECT` policies over installed and fresh
databases alike, keeping any whole-key branch first before `OR`. Native
`migrate` runs `read_reach.sql` on every release, over a database that is
serving, so it first compares each table with what the step states: the policy
whole (expression, roles, command, permissive or restrictive), row security on,
the child's index present and valid. A table that matches is not locked. Those
that differ are locked in `ACCESS EXCLUSIVE` with `NOWAIT`, all or none, tried
ten times a second apart with no table held in between; if one stays in use the
release stops, names it, and has changed nothing.

Two cases still lock. Where an init file changed, the Kubernetes and Cloud Run
targets and the docker appliance on an external database replay
`006_policies.sql` before `migrate` runs: that replay drops and creates every
policy itself, and leaves the `IN` predicates, so `read_reach.sql` then finds
every shared table different. And a missing child index is built
under the locks: every table that differs waits for every build, and the tries
and builds share the step's one `statement_timeout` of 60 s. Before upgrading a
database with large child tables, build each index first with
`CREATE INDEX CONCURRENTLY <child>_<on> ON <child> (<on>)`; the step accepts a
valid index of that name. Entities added
after a baseline emit correlated `EXISTS` and the child index in their own
migration from the start without rewriting `806_read_reach.sql`
([[archive/2026-12-21-reach-reads-by-exists|the decision record]]). The
role (`<t>_role`) still judges writes. The sync path mints one shape per
table, for the entity and for what is under it by the parent's key
(`mecha.reach_where`, rls.sql):

```sql
company_id IN (SELECT row_id FROM company_reach
               WHERE group_id = 'user:<me>'
                  OR group_id IN (SELECT group_id FROM group_member WHERE user_id = '<me>'))
```

The predicate is constant per subject, so a shape is not replaced when a
grant, a membership or an owner changes: Electric moves the rows in and out.
A reader who loses a row is sent a move-out, and nothing written to the row
after it. What was written before stays in the shape's log: a read made by
hand from an early offset is still sent the rows as they stood while the
reader held them, then the move-out, until Electric restarts or drops the
shape. That is Electric's design, and accepted: the reader could read those
rows then.

Withdrawing access takes time to propagate, and that is accepted too. Measured
on Electric 1.8.1, a row can still be sent, then taken back, when it is written:

- in the transaction that removes the reader from its group, always;
- within about 20 ms of that removal, sometimes, and later the further the
  database is from Electric;
- after a grant is withdrawn that Electric had not finished loading.

A page holds such a row for a few milliseconds. Removing a row's settled edge
from the reach table, with the write or before it, sent nothing. No reader who
never had access was sent a row.

An entity that stops sharing says so in an authored migration, which deletes
its row and those of what is under it from `mecha.reach`: the gate reads a
stated reach before the floor, and the emitted policies do not withdraw one.

`drive-access.integration.test.ts` holds the shape, the policy and the role to
one another after every step of Drive's scenario, and
`drive-sync.integration.test.ts` holds what the pinned Electric delivers
through the client's collection to what the policies show.

The alternatives, and why not:

- **One shape per row and per group, followed by the client.** What stood
  before: a predicate stayed constant and a shape was shared by everyone it
  reached, at one long poll per shape, a hundred for an administrator, a
  table that could not load by pages, and the rule restated in the terminal.
- **The owner, each group column and the grant table as clauses of one
  `where`.** Constant per subject too. Electric 1.8.1 loses a row's arrival
  under a disjunct over a nullable column and does not narrow a subset under
  a disjunction at the top; one edge table has neither.
- **A table of (subject, row).** A plain equality, and a row per reader per
  row: the members of a group times what the group reads.
- **A view, or an incrementally maintained one.** Electric follows tables. An
  extension that maintains one is not offered by every managed PostgreSQL.
- **OPA, Cedar, OpenFGA.** Each decides a request or lists objects; none
  yields a predicate Electric evaluates.

## Wholes

A reach is per row, so a subject who reads a whole company through it
gathers every row id the company holds on each query, before its `LIMIT`. A
`private` entity with grants can instead name a key under which a subject
reads every row, and the app's own rule admitting them to it:

```cue
access: {scope: "private", owner: "owner_id", groups: [...]
	wholes: company_id: {from: "company_admin", column: "company_id", admit: "company_admin.user_id = pronto_actor.id"}}
```

`admit` is a predicate over `from` (by its table's name) and
`pronto_actor.id`, the shape an app's [[#App-authored Rego policies|compiled
Rego]] writes. Pronto emits `<table>_whole_<key>()`, the keys its subject is
admitted to, an index on the key, and a read branch
`<table>.<key> IN (SELECT <table>_whole_<key>())` placed before the reach in
the read policy: `OR` keeps its order, so an admitted subject never runs the
reach's subplan. Over 68,000 rows of one company, a page of 20 took 0.3 ms
for a subject admitted to the company and 61 ms through the reach; a count, 24 ms and 46 ms.
A collaborator, admitted to nothing, reads as before.
The function's comment names its table and key, the binding the gate
checks, since `<table>_whole_<key>` alone splits more than one way at a
`_whole_`; a name past PostgreSQL's 63 bytes is refused at generation.
A key is filing, like a group's column: only the owner moves a row under
another key, whatever `writersCanShare` says.
Declaring a whole changes `006_policies.sql`: a database that already applied
it takes the function, the index and the new read policy through a versioned
migration, as any change to an installed policy does.

The gate serves a key's whole shape, `"<key>" = '<value>'`, to a subject the
rule admits ([mecha's auth](https://github.com/bonisoft3/mecha/blob/v0.84.2/services/auth/whole.ts)),
and asks the rule again on every poll, so a revoked admission ends the
stream at its next renewal: the shape is authorized whole or not at all
([[decisions/2026-12-09-opa-authorization#Electric renews authority per whole shape|whole-shape sync]]).
The rows a whole shape delivers are those the read policy shows the
subject, because both ask the one function.

Not yet: the browser's client holds one shape per table and does not ask
for a whole beside the subject's reach; the in-browser and edge clusters
serve no whole; and a `folder` under a whole-read parent reads through the
parent's reach alone.

## The browser's mirror

`shell.yaml` carries each table's access. A synced table's rows are those its
shape admits, so the store does not judge them again; for a table of the tab's
own, `visible()` re-applies the rule on every read: a `private` row is the reader's, or granted
through the `via` rows they hold or a group whose membership row they hold, a
`folder` row is visible exactly when its parent is, `internal` is never
visible, and a row the session wrote and the cluster has not confirmed is
always visible. A change to a grant table, the membership list or a parent
re-renders the regions that depend on it. The mirror is of reading only: a reader's write is run and
then refused by the cluster
([pending](../PENDING.md#access)).

So a policy added in raw SQL widens what a subject reads through the CRUD
path and nothing they sync, which is the reach; it may narrow freely.

"Everyone reads, the owner writes" (a comment section, a guestbook) is
`private` with `anyone: "reader"`, Drive's general access on an owned file
that anyone finds. `public` cannot say it: it names no owner, and its write
arm applies to everyone. The row's scope is `public:`, so the floor, the
shape and a public screen deliver it as they do a public row, and the
terminal is told `scope: "public"` with the `owner` it states on an insert.
Widening a plain `private` table's SELECT in SQL instead would make it mean
"mine" to the browser and "everyone's" to the server. An entity anyone reads
names no grant table or group and is no composition's parent: each states a
narrower reach than everyone. An edit window and a second party who removes
others' rows (Drive's file owner over its comments) are not expressed;
`immutable` on a field freezes it for its author too
([field behaviour](#field-behaviour)). realworld's `article` and `comment`
use the mode; a comment's author holds its UPDATE arm, and `immutable` on its
article and its words is what leaves them nothing to edit.

## Who the owner is

The owner column names a row's subject, and `WITH CHECK (owner =
auth_uid())` refuses a spoofed one. When the client omits it, the apps fill it
with a column default, `default: "auth_uid()"` on the field, so `auth_uid()`,
which mecha's database image defines in its tenancy floor `003_rls.sql`, must
exist before `005_create_tables.sql` creates the table. Moving the stamp to an
emitted trigger beside the policies is
[owner stamping](decisions/2026-08-31-owner-stamping.md), which is not built.

## A count the reader is inside of

Ask first whether the reader can see the rows the aggregate is over. If they
can, count them in a live query and the optimistic overlay is exact in both
directions. If they cannot — a favourite count over private favourites — the
number to show is

    shown = others + intent

where `intent` is whether this reader wants their own contribution counted,
a local fact, and `others = total − mine_counted`. `mine_counted` is not
whether the reader has a row: it is **whether the read that produced this
total counted them**, a property of that read. Nothing local can recover it,
because a bounded row cannot carry unbounded history. So the pipeline that did
the read states it, per reader, in a private pair table: `counted`, `total`
and `asOf` in one row
([the fold that writes it](pipelines-and-schedules.md#the-shapes)). A count
discloses nobody, only the acting reader's row is written, and `total` rides
in the same row because Electric streams per shape: two tables never arrive
together, even from one transaction.

The pair arrives on another shape than the row it describes, so between a
write's acknowledgement and its pair the terminal holds a public total it
cannot pair with anything: whether that read counted this reader is not a
function of the total, its watermark and the reader's txid. Three readers
each insert once; a read that saw 102 and 103 and one that saw 101 and 103
both report two with maximum 103, and disagree about reader 101
([`no_public_overlay`](../lean/Snapshot.lean)). So the write
carries its own read: a trigger the emitter writes stamps
`fold.evidence.column` on the row with what the writing transaction saw of
the group's other rows (`others_at_write`), a receipt from that read — the
total with the reader's own contribution taken out
([`others_receipt`](../lean/CountFold.lean)) — that reaches the terminal
with the acknowledgement itself.

The store evaluates one read's view of the others from synced collections, so
the value is there at boot and offline (`othersFor` in omnishell's
`data-sync.js`):

1. **No row of the reader's**: no read has counted them, `others = total`.
2. **A pair whose `asOf` is the row's txid**: its read saw this version, so it
   is at least as recent as the write's own; `total − counted`.
3. **Otherwise the row's own evidence**, kept through a pending write, since
   no uncommitted write can have been counted by anyone.
4. **A first write still in flight**: `others = total`.

An acknowledged row without evidence is a broken deployment and is refused.
Each answer is older than the sink and never wrong; the public total is never
paired with the reader's row. `others` cannot change under the reader's own
writes, so nothing is held or reconciled, and offline is not a special case.
The pair is a table because logical replication publishes tables only; a
per-reader view would not sync. When testing optimistic UI, the converged
database is the oracle, not the frames on screen.

## Private blob reads

A stored object is read by whoever holds its key unless the app decides each
read: under `auth.guests: false`, or with `capabilities.privateBlobs: true`
while guests stay allowed. Then the door asks the auth service for every
`GET`/`HEAD` on `/blobs/*`, which reads the session from the `Authorization`
header (or, with none, the device cookie), and allows the read only for a
person's session from this stack: `role` `app_user`, a `sub`, an `exp` not yet
passed, no `guest` claim and an `acr` other than `"0"`. It then runs the app's

```sql
public.blob_read_allowed(object_path text) RETURNS boolean
```

as `app_user` with the reader's claims in `request.jwt.claims`, where
`object_path` is the path as requested, `/blobs/<bucket>/<key>` with no query.
A missing function, or anything but `true`, refuses. `/img` is closed,
since it transforms the bucket's objects past that decision.

`privateBlobs` changes only reads: `/crud`, `/auth` and uploads stay as they
are, and an upload is still `upload_allowed`'s to decide. Under `guests:
false` a read also needs an account (a passkey or a linked identity), as
`/crud` does. The edge decides reads only without guests, so `privateBlobs`
is refused on `cloudflare`.

## Rejected

- **A grant that carries the owner's power**: a grantee set the owner to
  themself and deleted the row
  ([[decisions/2026-11-13-drive-roles-and-event-origin|the record]], which
  holds the other alternatives to roles and groups).
- **Visibility as a filter a screen writes** — one forgotten filter is a
  breach, and the policy is the one place a reviewer reads it.
- **Emitting the floor's policy text from the generator** — a guarantee that
  lives in the generator is weaker than one that holds when it is bypassed.
- **Declaring `private` and widening SELECT in SQL** — the browser keeps
  believing the declared mode, so one table means two things.
- **Inferring `mine_counted` locally.** From the sink's watermark against the
  reader's acknowledged txid: a lower txid can commit after a higher one was
  counted, and `hunt:favorite` showed one reader of two; the proof says no
  comparator can be right. From the sink's `txid`: stamped when
  the sink is written, after the read, so rows committed in between look
  counted. From last-assertion and last-retraction txids: wrong at the third
  unseen change. From parity: two changes look like none, and the guess moves
  with every pending → synced transition. From a client version trace: the
  optimistic overlay hides the server versions a lagging sink reads.
- **Holding the displayed value during a gap** — a symptom of tracking
  `total − mine` instead of `others`.

## Built-in Drive policy

Apps declare ownership, groups, grants, public reads and folder inheritance in `#Access`. Pronto ships the [[../drive/authorization/drive.rego|Drive policy]] and its PostgreSQL predicates. Pronto’s own generate step runs the pinned OPA compiler. Generating an app that uses the default only binds the shipped predicates to the app’s tables and columns.

Rego decides which role wins and which facts admit each operation. PostgreSQL resolves those facts from the authenticated subject, grant rows, group memberships and reach tables. The owner guard checks the old row during an ownership change. The handover trigger transfers the row and adjusts both users’ grants in the same transaction. Bulk reads and Electric continue to use the indexed reach tables.

The switch to Rego preserves the generated policy SQL, including its migration checksum. Existing apps can upgrade Pronto without changing declarations, rewriting grants, or applying a new policy migration. An intentional change to a policy already installed in a database still needs a versioned migration.

## App-authored Rego policies

An app can take ownership of a resource’s permissive database grants. Declare the versioned Rego module and its named filters in `authorization/policy.cue` under `revisions`. Each filter selects a Rego rule, supplies its known inputs and maps unknowns to PostgreSQL relations and columns using OPA’s mapping format. An optional `schemaBindings: pronto.#RegoBindings` dictionary maps table names to column names and Pronto types. Generation checks those bindings against the current entities and rejects missing, retired or mistyped columns. RealWorld derives the dictionary and OPA mappings from the same owner declaration. Generate runs the pinned OPA 1.23.1 compiler locally and writes one predicate dictionary per revision. An undefined entrypoint or a change to an existing compiled revision stops generation. Introduce a new revision for a policy change. SQL `true` means an unconditional grant and SQL `false` represents a denial.

Embed the dictionary in CUE and supply the four `app_user` predicates and the anonymous read predicate to `#RegoResourcePolicy`. Install its SQL through a versioned `state.migrations` entry. The helper replaces the standard app and anonymous grants, resolves `pronto_actor.id` using the transaction’s `auth_uid()`, and checks for competing permissive grants. An update checks both the visible row and its proposed replacement. SQL privileges govern editable columns. The migration preserves service grants and tenancy policies. It installs its own permissive grant and a restrictive predicate per operation so subsequent Drive policy replay cannot widen or narrow the app’s grants. Anonymous writes are denied. Keep released revisions intact and introduce a later migration to change the rules.

The migration author binds additional relational inputs in the surrounding SQL. A shared document can admit its owner directly or admit a group member through a correlated `EXISTS` over the grant and membership tables. Those relations must be readable in the caller’s security context. The [[../testdata/rego-drive/policy.cue|Drive fixture]] builds that predicate in CUE. Before shipping a migration, freeze the emitted pgroll JSON and embed it by revision, as the monorepo’s `apps/realworld/access.cue` does. Later template changes then apply only to new migrations.

`#RegoResourcePolicy` controls database access. The existing sync declaration still determines which whole shapes the app serves. Preserve the read contract on a port or implement the corresponding whole-shape gate before exposing the resource through sync. [[decisions/2026-12-09-opa-authorization|Design and verification]]


### Shared read policy for reach shapes

Use `#RegoReachPolicy` when a row grants access to a fixed set of audiences.
Map OPA’s unknown `input.row` to `resource`. Each grant pairs one compiled
filter with a direct UUID subject, a UUID folder and group name, or a UUID
folder and owner column. Filters accept constants and single-column
`IS NULL` or `IS NOT NULL` checks. A predicate that depends on the caller
cannot be materialized on a row change. Generation rejects other filter forms.

The generated function returns group IDs. The restrictive SELECT policy calls
it on the candidate row, including during INSERT RETURNING. A trigger stores
the same IDs in the reach table and the migration reconciles existing rows.
The audience relation resolves current membership at read time. Reserve
`sqlOnly` for transaction-local checks or principals outside live sync.

The migration expects existing RLS and permissive read grants, immutable
`id` keys, a protected audience table with `group_id` and `user_id`, and
protected, published `<table>_reach(row_id, group_id)` tables with composite
primary keys and cascading foreign keys. Use `#ReachChild` for a leaf that
inherits its parent's grants through a foreign key. Use `#ReachBranch` for
an intermediate table with its own reach table. Propagation listens for
parent grant inserts and deletes. Install parents before children in one
transaction and preserve the installed revision.

Kandor uses a joined group for organization names, an active team for
paired machines, administrators for pending machines and an active owner
or administrator for agents. Turns inherit from agents and stream events
inherit from turns. Whole-shape admission remains a separate contract.
