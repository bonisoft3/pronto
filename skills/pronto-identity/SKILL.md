---
name: pronto-identity
description: "Add social sign-in (Google, and the providers the identity broker offers) to a pronto app beside its passkey, with no client, secret or cloud console of the app's own: the app's auth service signs people in through the identity broker the framework's operator runs, each app its own tenant with its own users. Also how the operator runs that broker. Use when the user wants Google login, social login or \"Sign in with …\" on a pronto app, or to run the broker."
---

# pronto-identity

Two halves, both in pronto's `identity/` ([docs/identity.md](../../docs/identity.md)):

- **The broker**, run once by the framework's operator: Ory Hydra as the
  OpenID Connect provider, behind a front (`identity/hydra/front.ts`) in front
  of the social providers, whose clients the operator registers once. An app
  is never asked for any of it.
- **The app side**, configuration alone: the app embeds `identity.#Signin`,
  which names the providers and puts the broker in each one's place, so
  mecha's own auth service signs in through it and the terminal draws the way
  in.

## Tenants

Each application is its own tenant, and tenants are never merged:

- Its client id is its origin; it is a public client proving its code with
  PKCE, holding no secret, needing no registration.
- Its one redirect per provider is its origin's `/auth/oidc/<provider>/callback`
  (mecha's), exact. The broker refuses any other without redirecting, and an
  error goes to the redirect only once the redirect is known to be the
  tenant's.
- The subject the broker vouches for is pairwise: a keyed hash of tenant,
  provider and the provider's subject. One person is a stranger to every other
  app. Unverified origins receive `sub` alone (scope `openid`); operator-owned
  domains verified by `_pronto-identity.<host>` DNS TXT also receive requested
  `profile` (`name`, `picture`) and verified `email` claims.
- A code is single-use and redeemable only by the tenant and redirect it was
  issued to; the ID token's audience is that tenant alone.

## Adding it to an app

From a pronto app whose auth plane is on (`capabilities.auth`) and whose four
verbs are green:

1. Write `identity_signin.cue` in the app's package (not `identity.cue`: sayt
   vets a file against the directory of its name):

   ```cue
   package <the app's package>

   import "github.com/bonisoft3/pronto/identity"

   identity.#Signin & {signin: {broker: "https://id.example.com", providers: ["google"]}}
   ```

   The broker is the operator's; the app runs none. `launch` and `integrate`
   offer guest and passkey only; a release turns the providers on. With no
   broker, the app's own client signs it in:
   `signin: {providers: ["google"], clients: google: {client: "<id>.apps.googleusercontent.com", credential: true}}`
   draws Google's own button and its prompt, for a web client whose
   JavaScript origins are the app's (registered in the Google Cloud console).
   Its deployment holds the client's secret too (`OIDC_GOOGLE_CLIENT_SECRET`),
   for the redirect a browser without FedCM takes; the auth service refuses to
   start without it.
   It has no redirect, so the program may name no native host. `bluesky` in
   `providers` needs no client and no broker (AT Protocol's client is the
   app's origin), only a public origin; it has no native sign-in yet.
2. Add a decision for the sign-in to `ir.html` (and `code.decisions` in CUE); `saytw generate` re-pins `meta.ir.sha256` automatically.
3. The nav's Sign in opens in place onto each provider beside the passkey. An
   app that hides the nav places `data-auth-provider="<name>"` and
   `data-auth-action="device"` controls in its own markup
   (omnishell's GUIDE.md#signing-in).
4. `mise x -- ./saytw generate && mise x -- ./saytw lint && mise x -- ./saytw test && mise x -- ./saytw integrate`.

The broker's pins move with pronto's version: nothing to refresh.

## Local stacks

`launch` and `integrate` run no broker and turn on no provider, so the panel
offers guest and passkey alone. A release turns on the providers its
deployment's section of `config.json` names, and the terminal draws those the
auth service names. An
app's `verify` signs in through the provider against its release.

## Deploy targets

- **`gcp`, `k8s` & `cloudflare`**: An app points auth (`mecha-auth` or `mecha-edge`) to the operator's production broker
  via `OIDC_<NAME>_ISSUER` with client `origin` (or a direct `OIDC_<NAME>_CLIENT_ID`). No client secret is required with the broker.
- **`pages`**: Refused at compile time (`_authTargetRefusal`). Browser-tier
  apps run guest sessions; social provider sign-in requires edge, container or cloud tiers.

## Running the broker (the operator, once)

1. Each provider's client, registered once by the operator: for Google, a "Web
   application" OAuth client whose only redirect URI is
   `<broker issuer>/callback/google` (`http://localhost:28443/callback/google`
   on the operator's machine). Never an app's own URL.
2. `~/.config/pronto-identity/broker.env`, mode 600, never committed:
   `BROKER_ISSUER`, `BROKER_SECRET` (32+ characters; it derives every pairwise
   subject, so rotating it gives every person a new subject in every app), and
   `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET`. Ask the operator to fill the
   secrets in themselves.
3. `identity/serve.sh` serves it on Hydra at the issuer's port (28443), Hydra
   on SQLite under `~/.local/state/pronto-identity`. It speaks plain HTTP; TLS
   is the platform's.
4. `identity/serve.sh release --project P --domain D --google-client-id C`
   releases the broker to Cloud Run.
5. `identity/serve.sh txt --project P --domain D <https://app.example>...`
   mints the `_pronto-identity.<host>` DNS TXT record (`pronto-identity=<mac>`)
   that lets an operator-owned domain `302`-redirect straight to the provider
   without stopping on the broker's confirmation page.

## Limits

- Google's consent screen names the operator's client, not each app; unverified
  origins see the broker's origin-naming confirmation page before leaving for
  Google, while domains publishing a valid `_pronto-identity.<host>` TXT record
  redirect straight through.
- One way in per account: a passkey or a provider, never both, and a provider
  never promotes a guest.
