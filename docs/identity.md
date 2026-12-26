# Identity

How a reader of a pronto app becomes someone: what the app shows, the ways
in it offers, what a session carries, and where each piece runs. Most of it
is built; [More ways in](#more-ways-in) and most of [Recovery and step-up](#recovery-and-step-up) are the plan, marked as such. The
token contract, the device cookie and the provider settings are mecha's
[auth service reference](https://github.com/bonisoft3/mecha/blob/v0.81.0/services/auth/README.md);
the classes, copy keys and `data-auth-action` controls an app may style or
place are omnishell's [guide](https://github.com/bonisoft3/omnishell/blob/v0.81.0/GUIDE.md#signing-in). An app
never draws its own sign-in: the terminal does, the same in every app.

## What the reader sees

One account per browser. Three postures, one control at the nav's end:

| Posture | The control | Its panel |
| --- | --- | --- |
| **Visitor** | Sign in | "Continue with" each provider, then Passkey |
| **Guest** | "Guest" (Visitante), "This device", an open lock | "Signed in as guest" over "Keep it with" the same ways, then Sign out |
| **Person** | their name, the provider's address or "Passkey", a closed lock | their page, Rename, Sign out |

- **A guest** is minted lazily on the first remote write (or passkey
  registration on an unregistered device) of an app that keeps tables without
  `auth.required: true`, and shown once it writes — a favourite, a card;
  passive reading and server-side rendering stay subjectless (`anon`) with no
  `app_user` row inserted. Signing out of a guest forgets it and returns to
  visitor mode. The cluster of an app that keeps server rows runs the auth
  service that mints it whether or not the program declares `capabilities.auth`:
  the block configures the terminal's sign-in, not whether the service runs. The
  service keeps every account, a guest's too, in the program's own `app_user`
  table, so a served program declares that entity.
- **Passkey** opens onto the accounts this device signed in to, as faces (the
  most recent first, as many as the panel holds), and one field. A face asks
  for its own passkey alone, so no browser list opens. The field holds the
  browser's passkey autofill, which offers every passkey it has for the site;
  a name typed in it with Enter or → makes a passkey and its account. × on a
  face forgets it on this device only.
- **Nobody sees their own handle.** A handle is a name and four hex digits
  that keep it unique (`davi-91c0`); a guest's is a fruit and an animal
  (`mango-capybara-3fa2`). Both are for others — bylines, a details page,
  addresses. The reader sees their name, or "Guest"; the password manager
  shows the passkey under the name too. A name filled in as an address
  (`davi@example.com`) keeps only what precedes the `@`, so an address never
  becomes public.
- **A guest's work goes with it.** A guest that wrote is promoted by its first
  sign-in, keeping its id and every row. One whose sign-in finds an account
  already made is never merged: the panel names the account and offers
  "Switch to it" or "Stay here". A guest that wrote nothing has nothing to
  lose and simply becomes the account it reached.
- **In place.** Signing in, switching and signing out redraw the page with no
  reload, except in an app that requires a sign-in, which reloads into its
  gate.

An app can require a regular account with `capabilities.auth: {required: true,
guests: false}`. The web terminal then admits a passkey or provider session and
discards previously issued guest sessions. An optional `auth.entry` names a
`rpc`, the string result to `admit` and a same-origin `redirect` path. The
terminal calls the RPC with the account bearer before mounting a screen,
including when the reader follows a deep link. The app still owns its
server-side row, file and action permissions.

### Server-side session admission

Set `capabilities.auth.admission: true` to let the app decide which sign-ins it
accepts. This implies `guests: false` and `required: true`; with
`admission: {guests: true}` it decides guests too
([below](#guests-under-admission)). Install
`mecha_auth.admit_session(jsonb) RETURNS boolean` in an app migration. Only
SQL `true` admits the sign-in. A missing function or database error fails the
request. The terminal still offers its configured providers and passkeys; with
`capabilities.auth.passkeys: "enrolled"` a passkey makes no account, and is a
way into one only once its owner adds it from the account's ways in (the
auth service refuses `register`, and the shell asks no name); with
`capabilities.auth.passkeys: "step-up"` initial sign-in is provider-only (the
auth service refuses `register` and `login`, and the shell hides the login
passkey button and hint) while enrolled passkeys remain active for in-session
step-up; with `capabilities.auth.passkeys: "off"` passkeys are disabled
outright (the auth service refuses every passkey ceremony and ends passkey
sessions, and the shell hides the passkey button, login hint, and enroll
control). The mode is
each deployment's ([[release-targets#Layers|layers]]): the dev tier's passkeys
sign up, as it offers no provider to make an account through; the auth service
reads its deployment's section and answers the mode at `GET /auth/oidc`, which
the shell draws by. A registration is still admitted like any sign-in, and a
fresh passkey account has no links, so neither example below admits the
account `visualSession` registers: the policy needs a clause for its local
test accounts, such as a row the fixture writes that production never has.

For example, this migration admits a Google Workspace account when both its
hosted domain and its verified email domain match.

```sql
CREATE SCHEMA IF NOT EXISTS mecha_auth;
CREATE FUNCTION mecha_auth.admit_session(e jsonb) RETURNS boolean
LANGUAGE sql IMMUTABLE RETURN
  e->>'method' = 'provider' AND e->>'provider' = 'google'
  AND e->>'issuer' = 'https://accounts.google.com'
  AND e->>'hd' = 'example.com'
  AND split_part(e->>'email', '@', 2) = 'example.com';
```

A provider sign-in supplies `issuer` and `sub`. Direct sign-ins include the
configured `provider` and any signed `hd`. Both paths include `email` only
when verified. The broker shares it only with trusted clients. Never
authorize by `requested_provider`. A broker session can satisfy any route.

For the Google route, the broker can also sign `email_verification` with
`provider` set to `google` and `verified_at` in Unix seconds. This requires a
Google session for the same subject and a Google credential whose verified
Gmail or Workspace address matches the broker address. The timestamp dates
the Google ID token Kratos validated when linking the credential. It does
not measure session freshness. Check the broker issuer and exact email
alongside the verification.

Passkey and recovery sign-ins supply their method, the `account` and its
`links`. Each link includes the issuer, subject and last verified email if
available. A matching configured broker link can also carry the saved
`email_verification` from that sign-in. Only links matching a configured direct issuer carry `provider`.
An app admitting a provider's identity admits the passkeys its owner enrolled
by the link:

```sql
CREATE OR REPLACE FUNCTION mecha_auth.admit_session(e jsonb) RETURNS boolean
LANGUAGE sql STABLE RETURN
  (e->>'method' = 'provider' AND e->>'issuer' = 'https://accounts.google.com'
    AND e->>'sub' = '1234567890')
  OR (e->>'method' = 'passkey'
    AND e->'links' @> '[{"issuer": "https://accounts.google.com", "sub": "1234567890"}]');
```

The Google subject is the stable name; an address can change hands.

Browser and native renewal reuse the original sign-in evidence but read
`links` afresh, so a link removed ends the passkey sessions it admitted; the
auth service refuses to remove the link that admits the account's passkeys
(409). A session issued before this evidence was recorded needs a fresh
sign-in.

The accounts-only check applies to CRUD and to direct and token-based Electric
requests. Apps with session admission enabled also recheck the decision on
these paths. PostgREST then applies its grants and row policies. Container Electric
continues to use its table and shape predicates.

### Guests under admission

`capabilities.auth.admission: {guests: true}` lets admission decide guests as
well, for a client that is no browser and no person: a paired device, a
kiosk, a guest an owner invited. Nothing else changes: `guests` stays
`false`, so the terminal still gives a browser no guest and discards one it
holds, and without the opt-in a guest is refused at its mint as before, with
no `app_user` row made.

- **The mint.** `POST /auth/guest {"cookie": false, "refresh": true}` makes
  the guest and answers `{token, refresh_token, user: {id, handle, guest:
  true}, admitted}` with no cookie. It needs no browser. The guest is not
  admitted yet: its token reads and writes nothing (CRUD and Electric answer
  403, as they do an unadmitted person), and `POST /auth/refresh` is refused
  (403) without spending the refresh token.
- **Admission.** `admit_session` receives `{"method": "guest", "account":
  <id>, "handle": <handle>}` and admits the guest by its account, typically
  because a row the owner wrote names it; the handle (`mango-capybara-3fa2`)
  is what the device shows its owner to say which account it is:

  ```sql
  CREATE OR REPLACE FUNCTION mecha_auth.admit_session(e jsonb) RETURNS boolean
  LANGUAGE sql STABLE RETURN
    (e->>'method' = 'provider' AND e->>'issuer' = 'https://accounts.google.com'
      AND e->>'sub' = '1234567890')
    OR (e->>'method' = 'guest'
      AND EXISTS (SELECT 1 FROM public.device WHERE account = (e->>'account')::uuid));
  ```

  An admitted guest is an account on every path the accounts-only check
  guards, rechecked on each request and each renewal as any sign-in is:
  deleting the row that names it refuses its very next request, and its
  renewal. Its rows' policies see it as `auth_uid()`, like anyone else.
  Promoting one (a passkey, a provider) is still possible, and makes it a
  person, which admission then judges as such.
- **A claim at the mint.** A guest may present a claim the app handed out
  (an invitation, a pairing the owner started on a page):
  `POST /auth/guest {"cookie": false, "refresh": true, "claim": "<code>"}`.
  `admit_session` then sees `{"method": "guest", "account", "handle",
  "claim"}` once, at the mint, and may recognise the guest there and then,
  for instance by writing the account into the row the claim names and
  spending the claim (a `VOLATILE` function). The mint answers `admitted:
  true` when it did. Later checks carry no claim: the row the app wrote is
  what admits the guest from then on. A claim is at most 256 characters.
- **Abuse controls.** A door mints at most ten such guests a minute from one
  address (`cf-connecting-ip` on the edge, the first `x-forwarded-for`
  behind the container door), answering 429 past that; the count is the
  process's (the edge object's, or one auth service's). Each mint first
  deletes, a few at a time, the guests minted this way that admission never
  admitted and that are a day old (`mecha_auth.guest_admission`); one an
  app's rows still hold is kept. Both hold on the edge and the container
  tier alike, through the same auth core.
- **Renewal.** A device keeps its refresh token (90 days, rotating, its hash
  alone stored) and renews with `POST /auth/refresh`; its access token lasts
  a week. The device-session cookie is a browser's and plays no part.

For a person-only app, the local visual check defaults to calling
`visualSession(base, post)` from `tests/visual-session.ts`. The fixture registers
a test account in its local cluster and returns the auth service session after
any app-specific onboarding. Registration uses the supplied POST client so the browser also receives the device session cookies. The isolated compose runner uses its own door as
the passkey relying party. Production credentials are unnecessary.

Guest-enabled apps can seed viewer-owned rows with the same fixture. Include it
in the integration image by declaring
`build: project: targets: integrate: srcs: defaultGlobs: "visual-session": glob: "tests/visual-session.ts"`
in `program.cue`. The route resolver and browser share the returned
session, so both read the rows under the same access policies.

## The ways in today

| Way | Where it runs | Release modes |
| --- | --- | --- |
| **Guest** | mecha's auth service mints it | every mode with tables |
| **Passkey** | mecha's auth service, the passkey bound to the app's own domain | every mode on a secure origin |
| **Identity providers** (Google, Apple, GitHub and Facebook where configured) | the identity broker, or the app's own client, through mecha's auth service as an OpenID Connect provider | edge, container and cloud tiers; refused on `pages` |
| **Bluesky** | mecha's auth service, by AT Protocol's OAuth, the app's origin its client | edge, container and cloud tiers, on a public origin; refused on `pages` |
| **[Token exchange](#token-exchange)** (another service's token, held by the page) | mecha's auth service, by the deployment's keys and the app's mapping | edge, container and cloud tiers; refused on `pages` |

**The account is a row of `app_user`**, which the program declares whenever it
declares `capabilities.auth`: every guest, passkey and link the auth service
keeps references it, and the service writes its `id` and `handle`. A program
with the auth plane and no such entity is refused at `cue vet`
(`#App._authUserRefusal`); the smallest one is

```cue
AppUser: {
	table:      "app_user"
	durability: "live"
	access: {scope: "internal"}
	fields: [
		{name: "id", type: "uuid", pk: true},
		{name: "handle", type: "string", unique: true},
	]
}
```

**Passkeys** are discoverable credentials, one per account, named by the
person's name. The browser is asked to lead with this device
(`hints: ["client-device"]`). A passkey the server no longer holds is
reported to the device (WebAuthn's Signal API), which drops it where its
password manager honours the signal — Google's does; iCloud Keychain, reached
from Chrome, does not. Attestation is not requested: synced passkeys carry
none.

**The identity broker** lets an app offer social sign-in with no client,
secret or provider console of its own. One operator runs it in front of the
providers; every app signs in through it as its own tenant. The app side is
configuration: mecha's auth service signs in through any OpenID issuer put in
a provider's place, and `identity.#Signin` fills the program's providers
(`capabilities.auth.providers`, `capabilities.auth.provider`, see
[compiler](compiler.md)) with the broker, as defaults a deployment's
`OIDC_<NAME>_*` overrides:

```cue
import "github.com/bonisoft3/pronto/identity"

identity.#Signin & {signin: providers: ["google"]}
```

No code of `identity/` runs in the app, and the terminal never sees the
broker's settings. Adding it is the
[pronto-identity skill](../skills/pronto-identity/SKILL.md).

- **Clients and trust.** Every released app registers its own pairwise public PKCE
  client via Hydra Dynamic Client Registration ([register.ts](../identity/register.ts))
  with one exact redirect per provider (`<origin>/auth/oidc/<provider>/callback`),
  sending sanitized `client_name` and optional same-origin `logo_uri`
  ([brand.ts](../identity/brand.ts); open DCR does not accept `metadata`).
  Because subjects are pairwise (`supported_types: [pairwise]` and `sector_identifier_uri`
  refused at `/consent`), no two apps can correlate a person. A tenant whose origin
  holds a valid `_pronto-identity.<host>` TXT record with only exact app callback URLs
  (or an operator client with `skip_consent`) skips the broker's confirmation screen,
  receives requested `profile` and verified `email` claims, and gets custom visuals
  from operator-managed Electric `AppBrand` rows (plus `skip_consent` client metadata);
  untrusted clients prompt first via CSRF-protected `POST /consent` and receive only `sub`.
- **On Ory Hydra and Kratos (`plugins/broker`).** Hydra issues, signs, and
  redeems every code and token (`https://id.bonisoft3.com`, issuer with no trailing
  slash) and advertises DCR via `webfinger.oidc_discovery.client_registration_url`.
  Kratos handles identity credentials and verification codes (`code` passwordless +
  recovery + verification; social sign-in; passwords and unproven profile changes off)
  behind custom pronto shell screens (`broker-ui.js` talking same-origin Kratos JSON
  APIs), while `consent.ts` bridges `/start`, `/consent`, and `/broker-api/{brand,logo}`.
  It runs as an 8-container Cloud Run service (`ory-broker`: `caddy`, `crud`, `auth`,
  `electric`, `cloud-sql-proxy`, `hydra`, `kratos`, `consent`) backed by Cloud SQL
  `broker-db` (PostgreSQL 18, `kratos` + `hydra` + `broker` DBs), deployed via
  `./plugins/sayt/sayt.sh -d ./plugins/broker release@gcp --no-gate`.
- **Local stacks sign in by what needs no one else.** An app's `launch` and
  `integrate` run no broker and turn on no provider (the `dev` section of
  `config.json` names none): a person comes in as a guest or with a
  passkey, which signs up there even where the program's passkeys are
  enrolled. A release turns on the providers its deployment's section names, and the
  terminal draws only those the auth service names (`GET /auth/oidc`), so a
  way in shows where it works and nowhere else. Provider sign-in is tested
  against the broker in the auth service's and `plugins/pronto/identity/ory/compose.yaml`'s
  own suites, and end to end by an app's `verify` against its release.

| Where | How | Broker |
| --- | --- | --- |
| an app's `launch` / `integrate` | none | none: guest and passkey |
| Ory broker CI / local suite | `docker compose -f plugins/pronto/identity/ory/compose.yaml` | Hydra + Kratos + Mailpit (`signin` tests) |
| Cloud Run / k8s / Cloudflare | `./plugins/sayt/sayt.sh -d ./plugins/broker release@gcp --no-gate` (broker), `release@gcp` / `release@k8s` / `release@cloudflare` (apps) | Pronto app `plugins/broker` (`ory-broker` on `broker-db`), private admin APIs; apps register pairwise clients via DCR |
| `pages` | refused at compile time (`_authTargetRefusal`) | the browser tier runs guest sessions; providers need edge, container or cloud |

**Native hosts** (the Android and iOS apps) sign in through the same
service with what a browser has and an app lacks: Android passkeys verify
against the app's signing key (`ANDROID_APK_KEY_HASHES`), a provider's
sign-in returns to the app's own scheme with a one-time ticket the app
redeems with its PKCE verifier (`NATIVE_SCHEMES`), and every session comes
with a rotating refresh token in place of the browser's device session.
A guest signing in follows the browser's rule: an account that already
holds the subject is offered, never merged, the app showing it from the
ticket's `login_required` answer and switching with the ticket that answer
carries. Merging a guest's rows into an account needs the app's own say in
what merges, which no app declares yet. The contract
is mecha's [auth README](https://github.com/bonisoft3/mecha/blob/v0.81.0/services/auth/README.md).
No screen draws a sign-in: a native host has no terminal chip, so its
projection (`project-native.ts`) writes the account sheet its rail or bar
opens from the program's `auth` — a passkey, each provider, the way out and
deleting the account. An app names its hosts (`native: ["android", "ios"]`);
an iOS host ships on the App Store, which requires Sign in with Apple beside
any other provider (App Review Guideline 4.8), so a program with an `ios`
host and a provider but not `apple` is refused. Apple's sign-in needs a paid
Apple developer account, so an app without an iOS host need not offer it.

**Deleting an account** is the account panel's last row: the first press
asks, the second deletes the account and every row it owns
(`DELETE /auth/account`, which cascades), forgets it on this device, and
signs the device out.

An app signs in through the operator's broker (`signin: broker: <url>`),
running none of its own, or, with no broker, through its own client at each
provider (`signin: clients: <name>: {client}`). Its own client gives up the
broker's per-app subject (a provider names a person alike to every client
of one project) and gains what only a client of the app's own origins can
do: Google's own button (`credential: true`), the app's way in to Google
with no redirect. The app registers its origins with its client at the
provider (snapcards' is the Google Cloud project `snapcards-fun`), and its
deployment holds the client's secret (`OIDC_GOOGLE_CLIENT_SECRET`) for the
redirect a browser without FedCM takes: the auth service refuses to start
without it.

**Google's native FedCM sign-in** keeps the panel's own styled "Google" button
without rendering flips, and layers an invisible same-origin FedCM frame over
it when the panel opens:

- **Never in the app's page.** No third-party Google script runs in the app's
  page or the auth service's frame; the frame talks directly to Google's
  `fedcm.json` endpoint under a strict policy of its own, so the app's page
  admits nothing of Google's.
- **Top-right FedCM + active button.** Opening the panel starts FedCM passive
  mode (the browser's top-right chooser) when the browser supports it, and
  clicking the Google option switches cleanly to FedCM active mode, passing
  `params: {response_type: "id_token", scope: "email profile openid", ss_domain, nonce}`
  so Google's IdP endpoint accepts the credential request and returns `{id_token}`.
  Where FedCM is unavailable, disabled, or errors out, it falls back to the
  OIDC redirect flow (`/auth/oidc/google/start`).
- **The prompt** ("One Tap"), the browser's own account chooser on page
  interaction, remains opt-in (`prompt: true` on `identity.#Signin` /
  `capabilities.auth`, off by default).
  When enabled, a page not signed in offers it once after a person's first key
  or press outside the panel, and only where the browser draws it (FedCM). A
  crawler, a prerender, or a visit no one touches loads nothing of Google's and
  costs the auth service nothing; the browser's own cooldown spaces it after a
  dismissal, and signing in another way withdraws it.
- **The token** the button hands the page signs the device in only with the
  secret its nonce was made from, which only this browser's cookie holds
  (mecha's auth README): a token taken elsewhere signs no one in. A guest's
  work goes with it as it would by redirect.
- **What it cannot do:** there is no redirect, so a native host, whose sheet
  starts one, cannot sign in by it, and a program with a native host and a
  `credential` is refused. Snapcards' Android app is a TWA of the web one, so
  snapcards names no native host.

**Bluesky** signs a person in by AT Protocol's OAuth, through its client
library, with no broker, registration or secret: the client is the app's
origin, named by the metadata document the auth service serves there
(mecha's auth README). The person picks their account on Bluesky's pages,
so an account on a server of its own cannot sign in yet, and comes back as
the DID Bluesky vouches for,
which names them alike wherever their account moves; their display name and
avatar are read from Bluesky's public AppView. The sign-in asks for nothing
of their repository, keeps no token, and is offered only where a release
serves the app on a public origin, which the person's server fetches the
client from; no native host signs in by it yet.

### GitHub and Facebook on the Ory broker

Keep the app's existing `email` entry for **More options**. Kratos supplies
the buttons for enabled providers. For a dedicated button, declare `github`
or `facebook` in `identity.#Signin` with the broker issuer and enable it in
the deployment. A direct choice starts only a provider offered by that Kratos
flow. A provider name alone cannot provision a client.

Each deployment opts in separately. Register the callbacks below on its
broker origin. Append only the chosen entries to its existing
`SELFSERVICE_METHODS_OIDC_CONFIG_PROVIDERS` secret array, preserving Google.
Use the same value for `id` and `provider`, set `label` to the display name,
and set `mapper_url` to `file:///etc/ory/social.jsonnet`. Keep `client_id`
and `client_secret` in that secret. Roll out the broker image with the
mapper and schema before enabling the clients. Deploy the consent service
with Kratos. Its registration hook rejects an email credential unless
Kratos verified that exact address after merging the form and provider
claims. If consent is unavailable, OIDC registration fails closed.

| Provider | Display name | Scope array | PKCE | Callback path |
| --- | --- | --- | --- | --- |
| `github` | GitHub | `["read:user"]` | `"pkce": "force"` | `/self-service/methods/oidc/callback` |
| `facebook` | Facebook | `["public_profile"]` | default | `/self-service/methods/oidc/callback/facebook` |

Kratos identifies the person by provider and subject. Neither provider
proves current control of a mailbox. A new social account has no email
or email recovery until the reader proves an address in settings. A
provider-supplied address cannot grant Admin access or join two accounts.
To keep an existing account, link the provider from its signed-in settings.

### Token exchange

An app embedded in another service's product signs that service's person in
by the token the service already gave the page: no consent screen, no
client, no redirect. The page posts it, RFC 8693's form, to its own origin:

```
POST /auth/exchange/<name>
content-type: application/x-www-form-urlencoded

subject_token=<jwt>&subject_token_type=urn:ietf:params:oauth:token-type:jwt
```

and is answered as every sign-in is: the device's session cookies and
`{token, user}`, the way `{kind: "provider", provider: <name>, issuer, sub}`.
A session already on the device, another person's included, is replaced.

The program names each service in `capabilities.auth.exchange` (never a
provider's name) and defines its mapping; each deployment names the keys:

```cue
capabilities: auth: exchange: ["onfly"]
meta: tiers: production: identity: exchange: onfly: keys: [{alg: "EdDSA", key: "<base64 of the 32-byte public key>"}]
meta: tiers: dev: identity: exchange: onfly: keys: [{alg: "HS256", key: "${ONFLY_SIMULATOR_SECRET:-a-local-stand-in}"}]
```

- **Keys** are static and several, so a rotation lists the old and the new.
  Each pins its algorithm: a token is tried under its key's, never its own
  header's. A shared secret (`HS256`) signs test tokens only, in the `dev`
  deployment, the one stack whose auth service is given a deployment's
  variables, and is named by its variable, never stated; a released
  deployment, sandbox included, takes an Ed25519 key, which a simulator signs
  with as well (at generate, and again when the auth service starts).
  `issuer` and `audience` are stated, never a variable.
- **Claims**: `exp` is required; `exp` and `nbf` are read with 60 s of skew.
  `iss` and `aud` are checked only where the deployment names `issuer` and
  `audience`. Links are recorded under `issuer`, or `urn:pronto:exchange:<name>`
  where it names none.
- **The mapping** is the app's `public.auth_exchange_account(issuer text, claims
  jsonb) RETURNS TABLE (account uuid, subject text)`, called on every exchange
  in the transaction that signs in, so it may refresh what it binds to the
  account. It answers the `app_user` (creating it where it may) and the
  service's stable subject for that person; no row refuses the sign-in (403).
  It trusts the claims it is handed, which only the auth service has
  verified: revoke `EXECUTE` on it from `PUBLIC`, so no reader's role calls it.
  It needs no grant: the auth service calls it as the database's admin role,
  the one the migrations that define it run as (on the edge, PGlite's
  superuser). A permission error on it is never fixed by granting it to
  `PUBLIC`, `anon` or `app_user`.
- **The link**: the first exchange links `(issuer, subject)` to the account in
  `mecha_auth.identity_link`. A subject already another account's, or an
  account holding another subject of the issuer, is refused (409) and the
  mapping's writes are undone; nothing relinks. Removing the link ends the
  sessions it admitted, as a provider's does.
- **The token** is checked and dropped: the auth service keeps no copy and
  no `jti`; the page holds it for its own calls to the service.
- **Assurance**: the session claims no `acr`, `amr` or `auth_time` of the
  token's. A token the page holds is a bearer's, not proof of how or when its
  person authenticated, so it satisfies no [step-up](#step-up).

Guests stay as the app declares them: an exchange-signed session is a
person's, so [private blob reads](access.md#private-blob-reads) open to it
while a guest's token still reads nothing.

## What a session says

Sessions speak OpenID Connect's claims, not a vocabulary of pronto's own, so
any relying party reads them. Every value below is a standard one:

| Claim | Values | From |
| --- | --- | --- |
| `acr` | `"0"` for a guest; `phr` for a passkey; a provider's own for its sign-in | OpenID Connect Core (`0`), OpenID EAP ACR values (`phr`, `phrh`) |
| `amr` | `pop` for a passkey, a proof of possession of its key (where the key lives is unattested), plus `mfa` where it verified its person; a provider's own | RFC 8176's registry |
| `auth_time` | when the person last proved themselves, kept across renewals; absent where a provider does not say | OpenID Connect Core |

A policy for people asks for an `acr` other than `"0"`; an
app with sensitive actions asks for more (`mfa` in `amr`, a recent
`auth_time`) and refuses with RFC 9470's step-up error otherwise. `phrh` is
never claimed: it needs attested hardware, and the browser's flags are not
attestation.

The browser keeps the session in `localStorage`, every tab the same reader,
and the auth service keeps it in an HttpOnly cookie that brings it back when
the token lapses or storage is cleared — the
[device session](https://github.com/bonisoft3/mecha/blob/v0.81.0/services/auth/README.md#device-session).
What only the device knows of its guest (that it wrote, that it was shown)
outlives the token the cookie renews. The faces are the device's own list
(`pronto-device-accounts`), never the server's.

## More ways in

*Planned, not built.* Google and Passkey stay the first choices; a third row,
**⋯ More ways**, opens a step in the same panel listing what else the app
declares. An app declares its ways and their order in CUE; a check before
release refuses a way the release mode cannot serve.

**Every way here is the broker's.** These ways are offered only in release
modes that run it, where Ory Kratos already holds them — passwords, one-time
codes, recovery, rate limits, the sending — so mecha's auth service gains no
second implementation of any of them. Without the broker an app offers guest,
passkey and its identity providers, as today. The broker is Ory's own pieces,
unmodified, reached by an app as one OpenID Connect provider, `email`
([[decisions/2026-11-24-ory-broker|the Ory broker]]): it runs in CI against an
end-to-end test of emailed codes and is deployed at `https://id.bonisoft3.com`
via `plugins/broker`, taking custom visuals only from operator-controlled
`AppBrand` rows or first-party `skip_consent` clients; passwords wait for a
flow that adds one only after the address is proven.
Kratos reports `amr` in its own words (`code`, `password`, `oidc`).

| Method (pronto's name) | Channels | `amr` (standard) | Notes |
| --- | --- | --- | --- |
| **`sim`** — the SIM card holds the number | SMS, WhatsApp, voice | `sms`; `otp` for WhatsApp, which RFC 8176 does not name; `tel` for voice | One way: every channel confirms the same SIM. WhatsApp through Meta's authentication templates, whose autofill spares typing the code. Later, the operator's own check of the SIM with no code at all (GSMA Open Gateway / CAMARA Number Verification), where carriers offer it. |
| **`email`** | one message carrying a link and a code | `otp` | The link signs in where the sign-in started — the flow is bound to that browser — with nothing to copy; opened elsewhere, the message's code is typed where the sign-in waits. |
| **`password`** | — | `pwd` | With or without a way back. Without one it is the burner account: a username and a password, nothing to verify. Following NIST SP 800-63B-4: no composition rules, a check against known-breached passwords. Right after a password sign-in the browser may add a passkey with no prompt (WebAuthn conditional create), so a password is an on-ramp to passkeys. |

- **The code step is the terminal's**, the same for `sim` and `email`:
  - **One field drawn as six boxes**, never six inputs, so autofill, paste and
    screen readers each meet one field: `inputmode="numeric"`,
    `autocomplete="one-time-code"`, six digits at most. Paste keeps the
    digits of whatever it is given.
  - **A full code submits itself**; a wrong one clears the boxes and keeps
    the focus. Resending waits out a countdown, and `sim` switches channel in
    place ("Send by SMS instead").
  - **The code arrives filled in where the platform can:**
    - **SMS** ends in an origin-bound line, `@<host> #<code>` (WICG's
      origin-bound one-time codes): Safari offers it above the keyboard,
      and Chrome on Android reads it through the WebOTP API with one tap.
    - **WhatsApp** sends Meta's authentication template: one tap on
      Android, and, by Meta's account, the iOS notification from iOS 26.
    - **Email**: Safari offers codes from Apple Mail; anywhere else the
      message's link is the no-typing path.
    - **Native hosts**, later: Android's SMS User Consent and Retriever
      APIs.
- **Any way may be the only one.** None is "the recovery method": getting back
  in is signing in by another way the account has. A person's panel has
  **Ways to sign in**, to add or remove one while signed in; accounts are
  still never merged.
- **Assurance.** NIST SP 800-63B-4 classes delivery over the phone network as
  its one *restricted* authenticator, and an emailed code is no second factor.
  Both are sound first ways in at ordinary assurance; an app's sensitive
  actions ask for `phr` or a strong provider (gov.br for esocial) through the
  claims above.
- **Contact.** Signing in with a phone or an address verifies a contact point
  (`phone_number_verified`, `email_verified`); it is not consent to anything
  beyond the account's own notices. When an app later wants to market, a way
  that verified a contact point needs only the reader's consent, while the
  others need the contact collected first — a shorter funnel an app may weigh
  when it orders its ways.
- **Provider scope.** GitHub and Facebook are operator choices as described
  in [[#GitHub and Facebook on the Ory broker]]. Instagram is excluded.

## Completion sequence

Accepted on 2026-11-30. Passkey step-up, guarded enrollment and declared
effect policies provide the identity foundation for the generated Admin area
in [[decisions/2026-11-30-admin-area]]. Recovery and additional methods follow
separately; they do not block Admin. Implement and verify each identity slice
before moving to the next; the sections below carry its contract.

1. **Passkey step-up:** reauthenticate the same account with user verification,
   enforce assurance and freshness on the server, and resume the interrupted
   operation. Built for credential management, declared external effects and the browser
   machine's `identity` operation.
2. **Credential enrollment:** permit the first strong credential after verified
   onboarding, but require an existing strong credential for subsequent changes.
   First enrollment is explicit, serialized and distinct from replacement.
3. **Recovery:** saved single-use codes, delayed recovery when no strong
   credential remains, independent notifications and cancellation.
4. **Broker methods:** manage the broker's methods beside app-local passkeys,
   and prove a changed email before adopting it.
5. **More ways:** passwords and phone channels, then transaction-bound proofs
   and native step-up parity. Additional social providers are independent.

Email code sign-in, saved single-use recovery codes, delayed recovery with
cancellation, CAEP/RISC security notifications, `{op: "identity", recovery: {}}`,
and broker method management + proven email rotation (Slice 4) are built.
The initial Admin flow admits a verified email declared by the app, then
asks the operator to enroll a passkey. The app determines which operations
require step-up; the operator chooses a credential, not a weaker policy.

## Recovery and step-up

*Built*: Opt-in account recovery (`capabilities.auth.recovery: {delay, codes}`, emitting `AUTH_RECOVERY_DELAY_S` and `AUTH_RECOVERY_CODES`): saved single-use recovery codes (stored under HKDF-SHA256 from `RECOVERY_CODE_SECRET ?? PGRST_JWT_SECRET`) added, rotated, or revoked while signed in; delayed recovery requests with single-use token or session cancellation (requiring a configured webhook notifier `SECURITY_NOTIFY_URL` + dedicated `SECURITY_NOTIFY_SECRET` and at least one independent contactable recipient, delivering CAEP/RISC security notifications synchronously and failing with `503` without starting the timer if delivery fails); `{op: "identity", recovery: {}}` (including modal dialog support when `nav: "none"`); asking to set up recovery; browser passkey step-up for credential management, declared external effects, and machine identity requests; and unified broker method management (signed-in minimal popover + `Account & security` modal dialog, a bottom sheet on phones, whose closing Delete account row asks for confirmation in the dialog's place, app-to-broker `/auth/oidc/:provider/manage`, `POST /auth/oidc/:provider/start` `reauth` with `prompt=login`/`max_age` -> Kratos `refresh=true`, `GET /auth/oidc/:provider/start?sync=1`, two-step proven email rotation at `/broker-api/email-change/{start,confirm}`, and `email_changed` CAEP notification).
Admin asks for no step-up and refuses `recovery_code` sessions ([[admin#Authorization and enrollment|Admin]]). Delayed recovery only opens credential-recovery operations (`ways`, passkeys, provider linking, recovery codes) after its waiting period elapses, using either a recent session or the standing initiating session.
The same-account ceremony, single-use proof, recovery code, delayed recovery,
and enrollment race checks are
mecha's [auth contract](https://github.com/bonisoft3/mecha/blob/v0.81.0/services/auth/README.md#ways-in).
The terminal resumes the refused credential change after confirmation.

*Planned*: passwords and phone channels, transaction proofs, and native step-up
parity (Slice 5). The policy and defaults
below describe that target, not enforcement already enabled on every external effect.

### Recovery

Getting back in is signing in by another way the account has, then adding a
way to replace the one lost — NIST SP 800-63B-4's account recovery through a
bound authenticator. Two things join the ways in for it:

- **Recovery codes** — NIST's saved recovery codes: a handful of single-use
  codes the person downloads or prints, each replaced once used. They are the
  way back for an account with no email or phone, a burner's included.
  Kratos keeps them (its *lookup secrets*), so they are the broker's, as the
  other ways under ⋯ are.
- **A waiting period** for recovering the strongest way when only weaker ones
  remain: the new way works after a day, every other way is told at once, and
  any of them may cancel. A takeover is seen, not silent. (Apple's and
  Google's account recovery wait the same way; no standard sets the delay.)

An account is as strong as its weakest way in, so the rules sit where that
matters:

- **Signing in**: any of the account's ways. The session says which (`amr`,
  `acr`), and what needs more asks for more — step-up, below.
- **Adding a way** needs a recent sign-in — this device's, within ten
  minutes — at that way's level or above: an SMS session may add an email or
  a password, not a passkey or Google — else a SIM taken over would buy a
  passkey. Today's ways (passkeys, Google, Apple, Bluesky) stand at one
  level. Kratos's `privileged_session_max_age` holds the "recent" for the
  broker's ways.
- **Every way added or removed is told to the account's other ways**, through
  a channel independent of the one used, as NIST requires, and to other
  systems as OpenID Shared Signals events: CAEP's credential change, RISC's
  recovery information changed. Kratos's hooks after settings and recovery
  are where they leave from; Ory sends no Shared Signals of its own.
- **Removing a way** follows the adding rule; the last way goes only with the
  account, and the way this device came in by only from a sign-in by another.

**Set up recovery** is asked in the panel, which opens on it, when a reader
**signs in** to an account that had **an external effect** before that
sign-in (an effect of level 4, through the airlock: a payment, an order, a
message). The airlock's claim stamps the account of the request that moved
the machine, so every device knows it; the service's own moves stamp none.
Not now backs off exponentially — a day, two, four, … up to about two months
— on the account. It stops once the account is **recoverable**: two ways or
more (or one and recovery codes, once they are built). A burner — one
password, by choice — dismisses it and is asked less and less.

### Step-up

An effect that needs more than being signed in asks for it first, in the
panel, and the auth service refuses it otherwise with RFC 9470's
`insufficient_user_authentication`. What it needs is said in three
dimensions every platform shares — **how** the person proves it, **how
recently**, and whether the proof is **tied to this action** — as four
levels:

| Level | Means | Web | Android (native hosts) | iOS (native hosts) |
| --- | --- | --- | --- | --- |
| `session` | signed in at all | the session | — | — |
| `recent` | a way that verifies the person, within `maxAge` | a passkey limited to the reader's own (`allowCredentials`) with user verification required; `amr` `mfa` and a fresh `auth_time` | BiometricPrompt, a Class 2 biometric or the device credential; a key usable for `maxAge` after it | LocalAuthentication, biometrics or passcode, reused at most 5 minutes |
| `strong` | phishing-resistant, with user verification | as `recent`, its `acr` `phr` | a Class 3 biometric only, no credential fallback — Android's Identity Check for sensitive surfaces away from trusted places | biometrics only |
| `transaction` | a proof over this action's contents, used once | Secure Payment Confirmation for a payment; else a passkey over a challenge that hashes the action | BiometricPrompt with a CryptoObject, a key valid per use | a biometric over a Keychain key, no reuse |

- **User verification (UV)** is the authenticator saying it checked *who* —
  fingerprint, face, PIN, screen lock — not only that someone touched it
  (user presence, UP). `userVerification: "required"` asks for it, the server
  refuses a response whose UV flag is off, and `amr` carries `mfa` exactly
  when it was set.
- **Secure Payment Confirmation** (W3C) is the web's transaction proof: the
  browser itself shows the payment — amount, payee, instrument — and the
  passkey signs over exactly that, PSD2's dynamic linking. Chrome and Edge
  have it, Safari does not, and its passkeys are registered with its payment
  extension, so it suits a payment an app takes itself. Elsewhere a challenge
  over the action's hash ties the proof to it without the browser showing
  what is signed.
- **Between the app and the broker** step-up is plain OpenID Connect: the app
  asks with `max_age`, `acr_values` or `prompt=login`, which Hydra hands its
  login page; Kratos re-authenticates (`refresh=true`, `aal`) and Hydra's
  login accept carries `acr` and `amr` into the ID token.

**Planned defaults:** external effects `recent` within 10 minutes; a payment
`transaction` where Secure Payment Confirmation exists, `strong` elsewhere;
adding or removing a way `strong`, with the waiting period where no strong
way is left.

### How an app opts in

External-effect step-up is opt-in. Declare it under the app's capabilities:

```cue
capabilities: auth: stepUp: external: {level: "strong", maxAge: "5m"}
```

`recent` requires `amr: mfa` and fresh `auth_time`; `strong` also requires
`acr: phr`. `maxAge` defaults to `10m` and accepts positive whole seconds
(`30s`) or minutes (`5m`). Guest and stale proofs are refused. The database
allows at most 30 seconds of future clock skew between it and the auth service.
`session` and `transaction` are not accepted by this declaration.

Generated database triggers check the proof before claiming or queuing an
external effect, including writes made directly through the API. A refusal
rolls back the write. Trusted service work and the exact server-marked
signalled transition proceed without an interactive user. In the browser, a typed
refusal starts passkey verification and retries the write once with the
same account's refreshed token. Cancellation leaves the write unapplied.

A browser machine may request proof before its own next step:

```cue
{op: "identity", stepup: {level: "strong", maxAge: "5m"}}
```

The issuing chart receives `identified` or `refused`, with its optional
`token` echoed. This coordinates the UI; the server's declared effect policy
provides authorization. A fresh device proof satisfies the request without
another ceremony. Programs opt in to recovery codes and delayed recovery with
`capabilities.auth.recovery: {delay: "24h", codes: true}`, and machines can
prompt recovery setup via `{op: "identity", recovery: {}}`. Without an external policy, step-up is off for those effects;
the existing recovery reminder still applies.

**Open questions.** Kratos's documentation shows recovery by SMS, while
community reports say its schema refuses it; the pinned version decides.

## Token roles and trusted issuers

Another system can call an app's API as a named database role, with tokens
from an OAuth2 or OpenID issuer the release trusts. Two pieces make that, one
the program's and one the release's.

**The program declares the role.** Beside the cluster's own `anon`,
`app_user` and `service`, a program names the roles a token may name:

```cue
state: tokenRoles: residual_bot: note: "the expense automation, which derives an advance payment's residual"
```

Each is PostgreSQL's NOLOGIN role, granted to PostgREST's login as the
cluster's own are, so a token naming it is switched to it, with a request's
bounds; on Kubernetes it is among the token roles CloudNativePG keeps
granted. It holds nothing else: no table, no function, no default privilege,
never BYPASSRLS. What it may do is the app's own SQL in `state.rawMigrations`
or a migration, `GRANT EXECUTE` on a function or a policy naming it
([access](access.md#declared-token-roles)); a
[rewrite](rewrites.md#a-path-another-system-calls) can keep the path the caller
already calls. A role declared after a database was built reaches it on the
next release, ahead of that release's migrations, which may then grant it.
A role removed is refused from the release that removes it: crud is told
the roles the program declares (`PGRST_APP_SETTINGS_TOKEN_ROLES`, which
PostgREST sets in every request and no client can), and the floor admits a
registered role only while crud is told it, so a crud told nothing admits none.
The database is cleaned up behind it: the release leaves the role out of
`mecha.token_role` and revokes it from PostgREST's login, on a migrate step.
An app with no migrations of its own runs one only where it says `state:
tokenRoles: {}`, and generating one that deletes `tokenRoles` outright warns.
A token naming no issuer stays `anon`'s once the app has trusted one, since a
crud not yet restarted, or an operator's key set, may still hold the issuer's
keys. A database whose `app_pre_request` predates
this check keeps the older function until a migrate step restates the floor;
token roles shipped only with this floor's previous revision, so no deployed
database holds one.

**The release trusts an issuer.** PostgREST fetches no JWKS, so a release
gives crud the key set it verifies by, `PGRST_JWKS`: the stack's own secret as
an `oct` key beside the issuer's published public keys, which
[`trusted-keys.ts`](../trusted-keys.ts) composes from `PGRST_JWT_SECRET` and
`TRUSTED_JWKS`, refusing a private part, a symmetric key, a key without a
`kid` and one not for signatures. crud then holds a token naming an audience
to its own, `TRUSTED_AUDIENCE`, else `<origin>/crud`. The role is the token's
`role` claim, the one the stack's own tokens carry (PostgREST's
`jwt-role-claim-key` is not moved, or every `app_user` token would lose its
role).

| Where | crud's keys |
| --- | --- |
| docker appliance | the operator runs `trusted-keys.ts` with the appliance's `PGRST_JWT_SECRET`, the issuer's `TRUSTED_JWKS` and `TRUSTED_ISSUER`, and starts it with the output as `PGRST_JWKS` |
| k8s | `release@k8s` with `TRUSTED_JWKS` and `TRUSTED_ISSUER` set: it composes the set from the cluster's own secret into `<app>-trusted-keys`, through stdin, never a manifest, and rolls crud when the issuer's keys change |
| a local launch | none: it trusts no issuer, and [`dev-token.ts`](../dev-token.ts) gives a token for a declared role instead |
| gcp | not yet: crud there verifies the stack's own tokens alone |
| pages, cloudflare | a declared role is refused at compile time: neither has a role a token may switch to |

**An issuer's token is a declared role's alone, and the stack's are the
cluster's.** Every token the stack signs names the stack's own issuer,
`iss: "mecha:stack"` (mecha's `services/auth/jwt.ts`, and the floor's
`mecha.stack_issuer()`): the auth service's people and guests, the edge's,
and the service token in every release and in the development stack. The
tenancy floor's `app_pre_request` lets the cluster's own roles, `anon`,
`app_user`, `service` and any other it holds, act only on a token naming that
issuer, and a role listed in `mecha.token_role`, the declared ones the release
writes there, only on one naming another issuer and an audience; anything else
is refused (`42501`), whatever role the token wrote. A token another issuer
signed names its issuer, as OpenID's tokens and RFC 9068's access tokens
always do, Hydra's among them, so it reaches a declared role and nothing else;
one that leaves its issuer out reaches no role but `anon`. A release refuses
to trust an issuer that names itself as the stack does: `TRUSTED_ISSUER`, the
issuer's `issuer` as its discovery document states it, is required beside
`TRUSTED_JWKS`, and `trusted-keys.ts` refuses `mecha:stack`.

Tokens the stack signed before it named its issuer carry none. Such a token is
believed while the app trusts no other issuer, where only the stack's secret
verifies anything, so no deployed app's sessions or service token change:
an app trusts an issuer only through a declared token role, which no deployed
app has. Once an app declares one, a token naming no issuer acts as `anon`,
signed out, whatever role it wrote, and its people sign in again; every
release restates its service token, which then names the stack's issuer.

The residual is the issuer's key: PostgREST does not say which key verified a
token, so an outside issuer whose key signed a token naming the stack's issuer
would reach the cluster's roles. The issuer's keys are trusted that far.

Within the declared roles the issuer is trusted, so it puts a `role` claim only
in a token it issues to a client the operator registered for that role, never
one the client chose. A token naming its issuer must name an audience too,
which the floor refuses it without (`42501`), since PostgREST holds a token to
crud's audience only if it names one. A person's token from the same issuer
names no role and no audience of crud's: an ID token's audience is its app's
origin, never `<origin>/crud`.

Hydra, the broker's issuer, holds to it so. Its token hook asks the front
(`hydra/front.ts`, `POST /hooks/token`, behind `HYDRA_HOOK_SECRET`) for a
client credentials token's role, and the front answers it from the `role` the
operator wrote in the client's metadata when registering it, through the
admin API that is never public; dynamic registration stays off. It answers a
client credentials grant alone, refuses a role of the cluster's own and a
token naming no audience, and Hydra signs a client's token as a JWT only
where the client says so (`access_token_strategy: jwt`): a person's access
token stays opaque. The client's id is the token's `sub`, which the tenancy
floor reads as a subject: register it under a name, never a uuid a person
could hold. Registering one is the operator's, on Hydra's admin API, the
secret made there and handed to the caller out of band, never into a program,
a manifest or a log:

```sh
hydra create oauth2-client --endpoint http://127.0.0.1:28455 \
  --id residual_bot --grant-type client_credentials --token-endpoint-auth-method client_secret_basic \
  --access-token-strategy jwt --audience https://expense.example/crud --metadata '{"role":"residual_bot"}'
```

and the caller, with what it was handed:

```sh
curl -u residual_bot:$SECRET https://id.example/oauth2/token \
  -d grant_type=client_credentials -d audience=https://expense.example/crud
```

**On a local launch** no issuer is trusted and no key set composed. A
function a declared role alone may execute is called with a token
`dev-token.ts` signs with the stack's development secret, as the cluster's own
development service token is, naming an issuer of its own (`mecha:dev-token`,
never the stack's) and crud's audience (`TRUSTED_AUDIENCE`, else the origin's
`/crud`):

```sh
TOKEN=$(ORIGIN=https://localhost:<port> deno run --allow-read --allow-env plugins/pronto/dev-token.ts residual_bot apps/expense)
curl -X POST -H "Authorization: Bearer $TOKEN" https://localhost:<port>/expense/advance-payment/<id>/residual
```

It names only a role the app declares, and signs with the development secret
alone: a stack given its own `PGRST_JWT_SECRET`, as every release is, refuses
it, and the tool refuses to sign with any other secret.

**Rotation.** Hydra signs with the newest key of its set the moment one is
added, so a new key reaches crud first: make the pair outside Hydra as a JWK
with its own `kid`, add its public half to `TRUSTED_JWKS` and release, then
import it into Hydra (`hydra import jwk hydra.jwt.access-token key.jwk.json`,
which keeps that `kid` and signs with it from then on), and drop the old
public key once the last token it signed has expired. Without a staged key, a
token Hydra signs before the release is refused until it lands.

A [signal](signals.md) does not fit here: it is public and untrusted, one event
to one row. A token whose role the operator chose does.

## On a developer's machine

Every app and worktree on one machine shares the `localhost` relying party,
and each `launch` starts its database afresh, so the browser accumulates
passkeys for accounts that no longer exist, and other apps' besides. Picking
one is refused, and the device is told to drop it, which only Google's
password manager honours. Clearing them is the password manager's: Chrome's
`chrome://password-manager/passwords` and the macOS Passwords app. A
per-app, per-worktree host (`<app>.<worktree>.localhost`) would give each its
own passkeys; Chrome and Firefox resolve such names themselves, Safari needs
an `/etc/hosts` line.
