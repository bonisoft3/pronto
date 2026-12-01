# Cloudflare entry rollout and rollback

This procedure changes an entry Worker while retaining the immutable assets
needed by tabs from both releases. It does not reverse database migrations,
Durable Object namespace changes, queue consumers, compute Workers or external
effects. Those changes need their own compatibility plan before an entry canary.
See [[release-targets]] for the full release and database lifecycle.

## What is retained

`edge.ts` writes `public-manifest.json` after the public tree is complete. It
inventories every file, including headers, canonical URLs and retained assets
absent from the current page's import map. Publishing refuses missing, added or
changed files and verifies each immutable filename against its bytes.

Before deploying, `publish-edge.ts` uses the pinned Wrangler's dry-run bundler
to archive the entry and any renderer/database Worker configs, compiled modules,
and the complete public tree. The archive is a sibling of the build output,
under `<output>-releases/`, so rebuilding does not remove it. Runtime paths in
its configs are relative, aliases to the checkout are removed, and deployment
uses `no_bundle`. Each Worker keeps its compiled directory as the module root,
including rollback adapters, so bundled WASM and data imports retain their
deployment names. `release-manifest.json` inventories the package. Wrangler's
local `.wrangler/` workspace is excluded and is never copied into another
package. Local secrets, database files and seed blobs are not archived.

`archive-location.txt` in the build output names the deployed entry archive
relative to that output. Its sibling `<archive>.deployment.json` binds the
manifest digest to the Worker name and active provider version observed after
deployment. Preserve both. This is a local deployment receipt, not a signature
or protection against concurrent deployments; serialize releases to this Worker.

Passing `--previous-archive <archive>` to the publisher (also forwarded by
`sayt release@cloudflare`) requires its receipt to match the currently active
Worker. The publisher prepares two verified packages before deploying:

| Package | Entry code and canonical files | Immutable files |
| --- | --- | --- |
| `forward` | Candidate | Union of both archives |
| `rollback` | Predecessor | The same union |

Both packages serve immutable requests directly from their Assets binding
before delegating to their archived entry. The small adapter preserves asset
bytes and headers, gives successful addressed responses immutable caching, and
marks failures `no-store`. Logical documents and API calls keep the archived
entry's behavior. This also prevents an older origin-substitution wrapper from
rewriting a content-addressed template. No reverse-proxy asset mount is needed.
Repeated preparations reuse the original compiled entry, without stacking
adapters. Worker names and the `CLUSTER` binding must agree.

When a database migration is definitively refused, the publisher uses the
prepared rollback package for the entry if one was supplied. Companion Workers
retain their existing provider-version rollback behavior. A lost migration
response is still handled by the existing migration reconciliation protocol.
A prepared entry is not evidence that an accepted schema change is reversible.

## Prepare without deploying

From the repository root, with `SAYT_MISE_BIN` set by the normal bootstrap:

```sh
mise x -- deno run -A --config plugins/pronto/bundle/deno.json \
  plugins/pronto/bundle/edge-release.ts archive \
  apps/snapcards/dist/cloudflare /tmp/snapcards-candidate --mecha libraries/mecha
mise x -- deno run -A --config plugins/pronto/bundle/deno.json \
  plugins/pronto/bundle/edge-release.ts pair \
  /path/to/previous-archive /tmp/snapcards-candidate /tmp/snapcards-pair
mise x -- deno run -A --config plugins/pronto/bundle/deno.json \
  plugins/pronto/bundle/edge-release.ts verify /tmp/snapcards-pair/forward
mise x -- deno run -A --config plugins/pronto/bundle/deno.json \
  plugins/pronto/bundle/edge-release.ts verify /tmp/snapcards-pair/rollback
```

All output directories must be fresh. `archive` invokes only Wrangler dry-run;
`pair` and `verify` are local filesystem operations. Pair preparation verifies
package integrity, but does not contact Cloudflare to establish which package
is deployed; that additional receipt check belongs to publishing.

The local browser rehearsal is in
[omnishell/test/engine-confidence/README](https://github.com/bonisoft3/omnishell/blob/v0.42.0/test/engine-confidence/README.md). It uses these same package
operations and serves the resulting Assets bindings through an ordinary TLS
reverse proxy. It covers live updates, confirmed writes, navigation refresh,
open tabs across both switches, and every retained immutable file's HTTP hash.

A recovered Worker bundle plus the public page's advertised imports is **not**
an exhaustive historical Assets archive. Inventorying that reconstruction
cannot establish completeness of the original deployment. Obtain the original
release artifact and its provenance before treating it as a production
predecessor. Do not manufacture a deployment receipt for an unverified recovery.

## Snapcards canary procedure

Prepare and review the candidate, predecessor, pair manifests, current provider
version and rollback command before changing traffic. Keep the same Cluster,
authentication secrets, schema and external-service contracts. Keep the old and
new content-addressed renderer Workers available. The current archive mechanism
does not snapshot remote data or the whole application's companion deployments.

For a first renderer canary, use one app and a short monitored window; a
percentage rollout is not implied by this procedure. Do not overlap another
release. A full `sayt release@cloudflare --previous-archive <archive>
--keep-jwt-secret` follows the normal release lifecycle, including migrations
and effects deployment; use it only when those changes are also intended.
For an entry-only canary, deploy the already prepared entry config with the
repository-pinned Wrangler, leaving companion deployments and data untouched:

```sh
wrangler deploy --config /tmp/snapcards-pair/forward/wrangler.jsonc \
  --durable-objects-code-update-mode immediate
```

Wrangler keeps existing secret bindings unless explicitly replaced. Do not
supply new JWT secrets or reset/import data for this canary. Record the provider
version returned by the deployment and verify that it is the active version;
manual deployment does not generate the publisher's local receipt automatically.

Keep a pre-release tab open and open a fresh tab after deployment. Check cold
SSR, warm SWR, navigation/back, decoded images, guest identity, sign-in/sign-out
isolation, and a confirmed favorite write using a designated test account.
The live count must propagate to the other tab; the server-durability favorite
indicator refreshes on navigation. Retain request failures and render errors.
The local host runners deliberately reject production origins; do not bypass
that guard to run their fixture mutations on production.

Rollback immediately for leaked or incorrect identity-scoped content, a rejected
or falsely acknowledged write, missing immutable assets, or persistent rendering
or live-update failures. Keep the instrumented warm-reload timeout as a monitored
signal, not an unresolved preflight blocker. Preserve standard Lighthouse
warnings; the local Snapcards scores are not production field measurements.

The entry rollback command is a **new deployment of the prepared predecessor**:

```sh
wrangler deploy --config /tmp/snapcards-pair/rollback/wrangler.jsonc \
  --durable-objects-code-update-mode immediate
```

Do not substitute `wrangler rollback <old-version>`: that reactivates the old
Assets binding and may strand candidate tabs. After rollback, repeat the two-tab
write/live-count/navigation checks and confirm asset availability. Keep both
archives, both provider version IDs and observations through the rollback window.
Retiring immutable files or renderer Workers requires a separate retention policy.
