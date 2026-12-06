---
type: reference
title: Feature flags
description: Declare flagd variants, select deployment defaults, read evaluated values and change a running deployment.
---

# Feature flags

Put `flags.flagd.json` beside `program.cue`. Each flag has a state, named
variants and an explicit `defaultVariant`. To expose a flag to the page,
set `metadata.flagSetId` to `client`. Omit it for a server flag.
Shared targeting rules live in `$evaluators` and can reference other rules
by name. Generation checks the flagd schema and rejects unresolved or circular
references.

```json
{
  "flags": {
    "banner": {
      "state": "ENABLED",
      "variants": {"control": "Welcome", "offer": "Try the new plan"},
      "defaultVariant": "control",
      "metadata": {"flagSetId": "client"}
    },
    "billing": {
      "state": "ENABLED",
      "variants": {"on": true, "off": false},
      "defaultVariant": "on"
    }
  }
}
```

## Deployment defaults

A tier or deployment can select another declared variant as its default.
The generated `config.json` records the selection for each deployment.
Variants and targeting belong in the declaration. See [[release-targets#Deployments]].

```cue
meta: tiers: sandbox: flags: banner: "offer"
meta: deployments: production: with: flags: billing: "on"
```

On a shared database, migration seeds the definitions. An operator override
selects the effective default until cleared. Targeting still applies when
a session has a subject. Before applying schema migrations, the runner seeds
the candidate definitions and checks existing overrides. Removing an actively overridden variant reports the flag
and variant. Clear the override and retry.
Removing a flag keeps its definition for one release so existing readers can
finish using it. Keep the generated `program_flags.cue` when removing the
last declaration so subsequent container deployments retire the stored rows.

## Reading a value

* A screen reads one terminal-owned `flags` row. A handler, guard or reducer
  reads the same values from its context. An open page follows changes to the
  client definitions over Electric. A reducer that reads flags waits until the first snapshot
  contains the client keys declared by the page. During an edge rollout, SSR returns HTTP
  503 while those keys are being seeded.
  During a disconnection the OpenFeature provider retains the last synced values.
* SQL calls `pronto_flags.value('billing')` and receives `jsonb`. The
  evaluator uses the verified session subject as its targeting key. Without a
  session, it returns the effective default.
* An effect receives server values as the fourth argument to
  `issue(input, sink, secrets, flags)`. The airlock resolves them before each
  attempt, including retries. Effects have no targeting subject. The handler
  decides whether to return a failure for `onError` or a result that settles
  the run.
* A [[release-targets#pages|standalone Pages release]] embeds only the
  selected client default values and variant names. They work offline.
  Changing a Pages default takes a new publication.

```html
<div data-live="flags"><span data-text="{banner}"></span></div>
```

A client definition and its reachable targeting rules are visible to the
reader. Keep private targeting in server flags and enforce access in the
database. Page and track events carry the resolved client **variant names**
in `flags`, including when two variants have the same value. The events lake
stores this map as JSON. Events recorded before the first flag snapshot and historical rows can have a null map. First-party
events include variants regardless of conversion consent. Forwarding a variant
to a third party follows the conversion consent decision.

## Operator overrides

In [[admin|Admin]], the flags section shows the declared default, deployment
default and current override. Select a variant to change the effective default
or select the deployment default to clear the selection override. A variant’s value can also be overridden for
this deployment. Admin shows a structured value’s top-level fields separately.
Enter string fields directly and use JSON for other types. Saving
a value keeps the selected variant. Restoring the release value keeps that
selection and picks up the latest seeded value. Value overrides survive a
release, and seeding rejects removal or a change in JSON type of an overridden
variant until its value override is cleared. Each change records a
`flag_override` event with the flag and operator. For selection changes,
`from` and `to` are variant names. For value changes, `variant` names the
edited variant, `from` and `to` are its values, and `cleared` records whether
the operator restored the release value. An audit property larger than 8 KiB
of UTF-8 JSONB text is recorded as `<property>_digest` with its SHA-256 and byte count.
Credentials belong in deployment secrets.
Public event ingestion reserves this event name. Pending changes retry delivery
after a sink outage. For a staged rollout, edit the flagd fractional targeting rule and release it.
