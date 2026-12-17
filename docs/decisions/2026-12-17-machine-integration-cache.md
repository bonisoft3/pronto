# Share integration verdicts by machine

Status: proposed. Reuse a passing `build.checks` runner before starting its
stack, even when a different worker ran it. Keep generation and the existing
integration gate in order. An app without `build.integrationCache` emits the
same commands as before.

## What can skip a stack?

BuildKit can reuse a runner when its entire stack is unchanged. A change to
one machine can invalidate that layer for every runner. Splitting test files
alone cannot fix that. Instead, an app can identify the files private to each
machine and which machines each deterministic check exercises. Put a flow
that exercises two machines in one check with two roots. A check that runs
the whole app, discovers arbitrary tests or talks to a live service stays
outside this map.

```cue
build: integrationCache: {
	machines: {
		cart: {files: ["machines/cart.sql", "tests/cart.ts"], dependsOn: ["shipping"]}
		shipping: files: ["machines/shipping.sql"]
		stock: files: ["machines/stock.sql"]
		chat: files: ["shell/handlers/chat.js"]
	}
	checks: {
		buy: ["cart"]
		send: ["shipping"]
		talk: ["chat"]
		combined: ["stock", "chat"]
	}
}
```

Pronto emits `.pronto/integration-cache.json` from this declaration and the
Mecha row machines. A machine touches its entity and physical table, tables
locked or changed by relational actions, and machines it sends to or spawns.
Follow those contacts in both directions, including through machines without
private files. Follow `dependsOn` from consumer to dependency. Stop when no
new nodes remain, even on a cycle.

Suppose shipping sends to dispatch, which touches the same table as stock.
After a green run, the next worker gets this selection:

| Change | Run | Reuse |
| --- | --- | --- |
| None | None of the four | All four |
| `machines/stock.sql` | buy, send, combined | talk |
| `machines/cart.sql` | buy | send, talk, combined |
| Unlisted helper, shared migration or compiler output | All four | None |

These are **ownership assertions**. Pronto cannot infer the effects of arbitrary
SQL, dynamic imports, hatches or external services. Declare additional edges or
leave such files shared. Only list a file if changing it cannot affect any
other machine, including during stack startup. Keep a full stack check for
startup and schema validity. A change that also rewrites shared generated SQL
or a shared manifest deliberately runs every check. No projection of a combined
artifact can hide such a change.

## What identifies a verdict?

Hash the app tree once per selection in sorted order, including file paths,
modes and content, untracked files, runner definitions and the dependency
graph. Omit only root Git metadata and the exact private files. For each
target add back the files of every reachable owner, plus the target name.
The selector's own bytes, Deno version, host platform and CI context also
participate. No Git history or checkout location enters the key.

Keep priority groups, runner order and Sayt's batching. Only passes from a
successful group with unchanged inputs produce records. A failed group gives
no evidence about individual checks. Write each record by atomic rename;
concurrent misses may duplicate work. A missing or broken record runs that
check. An unknown dependency, missing input, unreadable tree or symlink
disables selection for that group. If inputs move after partial reuse, run
the full group without publishing. Use immutable workspaces during a gate.

## Where may workers share results?

Set both variables only on trusted jobs:

* `PRONTO_INTEGRATE_CACHE`: an existing absolute directory outside the app,
  shared across workers with atomic rename. Use separate volumes per trust
  boundary. A writer can assert a pass. Never mount a trusted cache into an
  untrusted checkout. Expiring old entries only costs a miss.
* `PRONTO_INTEGRATE_CONTEXT`: a stable digest of everything outside the app
  that can affect the run: platform trees, image digests, environment and
  fixture revisions, toolchain and builder settings. Include local sibling
  contents when using checkout overrides. If CI cannot attest to those inputs,
  leave this unset. Never use a branch name as the digest.

Missing configuration runs the original batch. Forwarded arguments (including
`--no-cache`) force all targets and invalidate matching records without
publishing. The host battery, replay, visual checks and direct aggregate
Docker builds keep their existing policies. Leave the store unset on release
jobs that require execution and use `./saytw integrate --no-cache` for a cold
control. The selector does not override an outer gate that already returned.

Before adoption, run on two clean workers with the same context, then repeat
each edit in the table. Compare selected target names and verdicts against a
cold control. Break one dependency, confirm a nonzero exit and repair it.
Measure the time to hash the tree as well as the stacks avoided. Keep the
feature off if the checks are cheaper than scanning the tree.
