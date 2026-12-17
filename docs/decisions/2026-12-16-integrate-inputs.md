# Reuse integration checks by their test inputs

Status: proposed. The implementation narrows the inputs to the existing
BuildKit runners for `integrate`. It does not change `generate` or the host loop.

## A test edit currently reaches every check

Each `build.checks` entry already has a separate `ci-<name>` runner. Its
BuildKit layer runs the check against its own stack. But every `check-<name>`
source view includes `tests/**`. Editing a puzzle fixture therefore also
invalidates the cached payment check, even if neither the application nor the
payment tests changed.

## Let the check declare its test tree

Use the existing check as the unit of reuse. Give each independently runnable
state machine or cross-machine flow its own check. For example:

```cue
build: checks: {
	puzzle: {
		testSrcs: ["tests/puzzle/**", "tests/shared/**"]
		cmds: ["deno run --allow-read --allow-net tests/puzzle/run.ts"]
		note: "puzzle scoring"
	}
	payment: {
		testSrcs: ["tests/payment/**", "tests/shared/**"]
		cmds: ["deno run --allow-read --allow-net tests/payment/run.ts"]
		note: "payment settlement"
	}
}
```

The same list controls what reaches the container and what invalidates it.
There is no second list of files to hash. Keep the whole tree when a check
discovers tests dynamically across directories or its dependencies are unknown.
Include every fixture, imported helper, lockfile and warm-up entrypoint. A
missing required import fails inside the image; a missing optional fixture or
discovered case can silently reduce coverage. Compare the case inventory with
the original suite before opting in.

## What a warm run must prove

Run `./saytw integrate` twice with a persistent BuildKit cache. An unchanged
invocation can return before Docker. On a cache miss at that outer gate,
inspect each runner's execution layer, not just the image pull. Change only a puzzle
fixture: the puzzle check must run and the payment layer should remain reusable.
Change a shared helper: both must run. Break a required helper and confirm the
run fails. Restore the helper and compare with `./saytw integrate --no-cache`.

This does not infer which production code a test reads. Keep the cluster
description, stack sources, extra `srcs` and runner configuration in the
dependency graph. Keep release policies that require full execution. A shared
builder can reuse layers across jobs subject to its existing trust policy;
this proposal adds no new publisher, remote store or success marker.
