// The gcp target's resources (gcp/schema): one Cloud Run service whose
// containers share localhost, beside Cloud SQL, and the Job that builds its
// schema. Rendered here as release@gcp renders them, so no project is touched.
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { fileURLToPath } from "node:url";
import { cue, paymentProgram } from "./effects-fixtures.ts";

const digest = (c: string) => "sha256:" + c.repeat(64);

async function built(release: string, field = "plan") {
  const code = `package probe\nimport "github.com/bonisoft3/pronto/gcp/schema"\nout: (schema.#Build & {release: ${release}}).${field}\n`;
  const res = await cue(["export", "-", "-e", "out", "--out", "json"], code);
  return { ...res, value: res.success ? JSON.parse(res.stdout) : undefined };
}

const pushed = `{${["caddy", "crud", "auth", "electric", "database", "migrate"].map((s, i) => `${s}: {tag: "latest", digest: "${digest(String(i))}"}`).join(", ")}}`;
const release = (extra = "") => `{name: "battlechess", service: "bonk-chess", project: "brawl-chess", domain: "bonkchess.com", image: pushed: ${pushed}, database: tokenRoles: ["anon", "app_user", "service"]${extra}}`;

Deno.test("the release signs the service token with its pinned runtime", async () => {
  const result = await new Deno.Command("nu", {
    args: ["-c", "source gcp/release.nu; service-jwt test-secret"],
    cwd: new URL(".", import.meta.url), stdout: "piped", stderr: "piped",
  }).output();
  const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
  assertEquals(result.success, true, text(result.stderr));
  assertEquals(text(result.stdout), "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJtZWNoYTpzdGFjayIsInJvbGUiOiJzZXJ2aWNlIiwic3ViIjoiMDAwMDAwMDAtMDAwMC0wMDAwLTAwMDAtMDAwMDAwMDAwMDAwIn0.3AS7TlxXoUPLZnMpqt8NyTkxfbsxYvoAqcDncjlRVrw");
});

// Regression: the migrate Job took compose's migrate environment whole, so a
// production lake role got compose's development password, and lake_reader
// would have too. The release states the database and the lake's secret; the
// reader's password waits for a release that runs one.
Deno.test("the migrate Job takes none of compose's development passwords", async () => {
  const compose = { services: { migrate: { environment: {
    DATABASE_URL: "postgres://postgres:postgres@database:5432/app",
    LAKE_PASSWORD: "dev-lake-password",
    LAKE_READER_PASSWORD: "dev-lake-reader-password",
    REQUIRED_TABLES: "schedule",
  } } } };
  const result = await new Deno.Command("nu", {
    args: ["-c", `source gcp/release.nu; migrate-env ('${JSON.stringify(compose)}' | from json) | to json`],
    cwd: new URL(".", import.meta.url), stdout: "piped", stderr: "piped",
  }).output();
  assertEquals(result.success, true, new TextDecoder().decode(result.stderr));
  assertEquals(JSON.parse(new TextDecoder().decode(result.stdout)), { REQUIRED_TABLES: "schedule" });
});

Deno.test("generated database secrets are URL-safe and use the pinned runtime", async () => {
  const result = await new Deno.Command("nu", {
    args: ["-c", "source gcp/release.nu; [ (random-secret) (random-secret) ] | to json"],
    cwd: new URL(".", import.meta.url), stdout: "piped", stderr: "piped",
  }).output();
  assertEquals(result.success, true, new TextDecoder().decode(result.stderr));
  const secrets: string[] = JSON.parse(new TextDecoder().decode(result.stdout));
  assert(secrets.every(secret => /^[A-Za-z0-9_-]{48}$/.test(secret)));
  assert(secrets[0] !== secrets[1]);
});

Deno.test("the door dials each upstream at its own port in the shared instance", async () => {
  const r = await built(release(), "service");
  assertEquals(r.success, true, r.stderr);
  const [caddy, crud, , electric] = r.value.spec.template.spec.containers;
  const env = Object.fromEntries(caddy.env.filter((e: { value?: string }) => e.value).map((e: { name: string; value: string }) => [e.name, e.value]));
  assertEquals(env.PRONTO_UPSTREAM_CRUD, "127.0.0.1:3000");
  assertEquals(env.PRONTO_UPSTREAM_AUTH, "127.0.0.1:9999");
  // Not compose's 3000, which crud holds in the shared instance.
  assertEquals(env.PRONTO_UPSTREAM_ELECTRIC, "127.0.0.1:3002");
  assertEquals(electric.env.find((e: { name: string }) => e.name === "ELECTRIC_PORT").value, "3002");
  assertEquals(crud.env.find((e: { name: string }) => e.name === "PGRST_SERVER_PORT").value, "3000");
  assertEquals(crud.env.find((e: { name: string }) => e.name === "PGRST_DB_AGGREGATES_ENABLED").value, "true");
  // Cloud Run probes a container at the instance's address, not loopback: a
  // crud bound to 127.0.0.1 never answered /ready (found on a real revision).
  assertEquals(crud.env.find((e: { name: string }) => e.name === "PGRST_SERVER_HOST").value, "*");
  // Fresh revisions must load their schema cache before Cloud Run admits them.
  assertEquals(crud.startupProbe.httpGet.path, "/ready");
  assertEquals(env.ORIGIN, "https://bonkchess.com");
});

// A revision resolves a tag once (mecha's docs/deployment.md, what bites).
Deno.test("every image is named by the digest the release pushed", async () => {
  const r = await built(release(), "service");
  assertEquals(r.success, true, r.stderr);
  for (const c of r.value.spec.template.spec.containers) assert(/@sha256:[0-9a-f]{64}$/.test(c.image), c.image);
  assertStringIncludes(r.value.spec.template.spec.containers[0].image, "us-central1-docker.pkg.dev/brawl-chess/pronto/battlechess-caddy@");
});

Deno.test("no secret is a literal: each comes from Secret Manager", async () => {
  const r = await built(release(), "plan");
  assertEquals(r.success, true, r.stderr);
  for (const doc of [r.value.serviceYaml, r.value.jobYaml]) {
    assert(!doc.includes("postgres://"), doc);
    assert(!/PASSWORD\n\s+value:/.test(doc), doc);
  }
  assertStringIncludes(r.value.serviceYaml, "name: battlechess-crud-db-uri");
  assertStringIncludes(r.value.jobYaml, "name: battlechess-postgres-password");
});

// electric is one instance (mecha's docs/deployment.md#clouds-as-built), and so
// is the service it shares; none while nobody plays.
Deno.test("the service is one instance at most and none at rest", async () => {
  const r = await built(release(), "service");
  assertEquals(r.success, true, r.stderr);
  const a = r.value.spec.template.metadata.annotations;
  assertEquals([a["autoscaling.knative.dev/minScale"], a["autoscaling.knative.dev/maxScale"]], ["0", "1"]);
  assertEquals(JSON.parse(a["run.googleapis.com/container-dependencies"]).caddy, ["crud", "auth", "electric"]);
});

Deno.test("initdb builds the schema once and checks generated steps for changes over the Cloud SQL socket", async () => {
  const r = await built(release(), "job");
  assertEquals(r.success, true, r.stderr);
  assertEquals(r.value.spec.template.metadata.annotations["run.googleapis.com/cloudsql-instances"], "brawl-chess:us-central1:battlechess-db");
  const c = r.value.spec.template.spec.template.spec.containers[0];
  assert(c.command[2].indexOf("ALTER ROLE postgres BYPASSRLS") >= 0);
  assert(c.command[2].indexOf("ALTER ROLE postgres BYPASSRLS") < c.command[2].indexOf("docker_process_init_files"), "validation migrations require the owner’s RLS bypass before installation");
  assertStringIncludes(c.command[2], `if [ "$marker" = "pronto initdb" ]; then echo "initdb: already built"\n`);
  // A guard the app changed reaches a database built before it (a friend's
  // refused seat, found in production), and so does a new entity's table.
  assertStringIncludes(c.command[2], `for f in /docker-entrypoint-initdb.d/000_extensions.sql /docker-entrypoint-initdb.d/005_create_tables.sql /docker-entrypoint-initdb.d/006_policies.sql /docker-entrypoint-initdb.d/007_txid.sql /docker-entrypoint-initdb.d/008_publication.sql /docker-entrypoint-initdb.d/[0-7][0-9][0-9]_functions.sql /docker-entrypoint-initdb.d/[0-7][0-9][0-9]_machines.sql /docker-entrypoint-initdb.d/[0-7][0-9][0-9]_validations.sql /docker-entrypoint-initdb.d/[0-7][0-9][0-9]_mecha_actors.sql /docker-entrypoint-initdb.d/800_schedule.sql /docker-entrypoint-initdb.d/801_schedule_seed.sql /docker-entrypoint-initdb.d/802_signals.sql /docker-entrypoint-initdb.d/807_fold_evidence.sql; do`);
  assertStringIncludes(c.command[2], `pronto_generated_set apply "\${replayed[@]}"\nelse`);
  // Cloud SQL's postgres is no superuser: without the roles granted, PostgREST
  // cannot switch into anon on the first request (found on a real instance).
  assertStringIncludes(c.command[2], String.raw`GRANT \"anon\", \"app_user\", \"service\" TO postgres WITH INHERIT FALSE, SET TRUE`);
  assertEquals(c.env.find((e: { name: string }) => e.name === "PGHOST").value, "/cloudsql/brawl-chess:us-central1:battlechess-db");
});

Deno.test("the job grants the roles the schema has, and auth gets its statement bound", async () => {
  // An app without auth has no app_user; a literal grant would die on it.
  const job = (await built(release().replace('["anon", "app_user", "service"]', '["anon", "service"]'), "job")).value;
  assertStringIncludes(job.spec.template.spec.template.spec.containers[0].command[2], String.raw`GRANT \"anon\", \"service\" TO postgres WITH INHERIT FALSE, SET TRUE`);
  const keyword = (await built(release().replace('["anon", "app_user", "service"]', '["anon", "select"]'), "job")).value;
  assertStringIncludes(keyword.spec.template.spec.template.spec.containers[0].command[2], String.raw`GRANT \"anon\", \"select\" TO postgres WITH INHERIT FALSE, SET TRUE`);
  const auth = (await built(release(), "service")).value.spec.template.spec.containers[2];
  // The service refuses to start without it; the bound is resilience's client statement, in ms.
  assertEquals(auth.env.find((e: { name: string }) => e.name === "AUTH_STATEMENT_TIMEOUT_MS").value, "5000");
  // Compose's own, where it gives one.
  const own = (await built(release(`, auth: env: {AUTH_STATEMENT_TIMEOUT_MS: "9000"}`), "service")).value.spec.template.spec.containers[2];
  assertEquals(own.env.filter((e: { name: string }) => e.name === "AUTH_STATEMENT_TIMEOUT_MS").map((e: { value: string }) => e.value), ["9000"]);
});

Deno.test("a passkey's relying party is the domain, else the run.app host the release fills", async () => {
  const withDomain = await built(release(), "service");
  const auth = withDomain.value.spec.template.spec.containers[2];
  assertEquals(auth.env.find((e: { name: string }) => e.name === "WEBAUTHN_RP_ID").value, "bonkchess.com");
  const bare = await built(`{name: "battlechess", project: "brawl-chess", runHost: "battlechess-504479523278.us-central1.run.app"}`, "service");
  assertEquals(bare.success, true, bare.stderr);
  const env = bare.value.spec.template.spec.containers[2].env;
  assertEquals(env.find((e: { name: string }) => e.name === "WEBAUTHN_ORIGIN").value, "https://battlechess-504479523278.us-central1.run.app");
});

Deno.test("a provider's settings are values and its client secret a reference", async () => {
  const r = await built(release(`, auth: {oidc: {OIDC_GOOGLE_CLIENT_ID: "abc"}, oidcSecrets: {OIDC_GOOGLE_CLIENT_SECRET: "battlechess-google-client-secret"}}`), "service");
  assertEquals(r.success, true, r.stderr);
  const env = r.value.spec.template.spec.containers[2].env;
  assertEquals(env.find((e: { name: string }) => e.name === "OIDC_GOOGLE_CLIENT_ID").value, "abc");
  assertEquals(env.find((e: { name: string }) => e.name === "OIDC_GOOGLE_CLIENT_SECRET").valueFrom.secretKeyRef.name, "battlechess-google-client-secret");
});

// Stage 3 refused an identity layer on gcp, whose auth read OIDC_PROVIDERS:
// the service reads its deployment's section, as on every node runtime, so
// the release names the deployment and never the providers.
Deno.test("the auth service reads its deployment's providers from the configuration its image holds", async () => {
  const r = await built(release(`, auth: {deployment: {name: "live", config: "/auth/config.json"}, providers: ["google"], oidc: {OIDC_GOOGLE_CLIENT_ID: "abc"}}`), "service");
  assertEquals(r.success, true, r.stderr);
  const env = Object.fromEntries(r.value.spec.template.spec.containers[2].env.map((e: { name: string; value?: string }) => [e.name, e.value]));
  assertEquals([env.PRONTO_CONFIG, env.PRONTO_DEPLOYMENT], ["/auth/config.json", "live"]);
  assert(!("OIDC_PROVIDERS" in env));
  const named = await built(release(`, auth: {oidc: {OIDC_PROVIDERS: "google"}}`), "service");
  assertEquals(named.success, false, "OIDC_PROVIDERS is the section's to say");
});

Deno.test("a name Cloud SQL or Cloud Run would refuse is refused here", async () => {
  for (const bad of [`{name: "Battle", project: "brawl-chess"}`, `{name: "battlechess", project: "x"}`, `{name: "battlechess", project: "brawl-chess", domain: "https://bonkchess.com"}`]) {
    assertEquals((await built(bad)).success, false, bad);
  }
});

Deno.test("an app targeting gcp gets release@gcp, a deploy as k8s's is", async () => {
  const code = paymentProgram().replace("targets: []", 'targets: ["gcp"]');
  const res = await cue(["export", "-", "-e", "_loop.surface.sayYaml.say.release.rulemap", "--out", "json"], code);
  assertEquals(res.success, true, res.stderr);
  const rule = JSON.parse(res.stdout).gcp;
  assertEquals(rule.platform, "gcp");
  // Under mise's environment: nu, gcloud and cue are its tools, on no PATH
  // of their own where sayt runs a rule.
  assertStringIncludes(rule.cmds[0].do, "run-mise exec -- nu ($pronto | path join gcp release.nu)");
  const none = await cue(["export", "-", "-e", "_loop.surface.sayYaml.say.release.rulemap.gcp", "--out", "json"], paymentProgram());
  assertEquals(none.success, false);
});

// The smallest Cloud SQL tier admits about 25 connections, fewer than the
// pools' defaults together: electric met "remaining connection slots are
// reserved" on a real revision.
Deno.test("the pools fit the database's connections", async () => {
  const r = await built(release(), "service");
  assertEquals(r.success, true, r.stderr);
  const [, crud, , electric] = r.value.spec.template.spec.containers;
  assertEquals(crud.env.find((e: { name: string }) => e.name === "PGRST_DB_POOL").value, "5");
  assertEquals(electric.env.find((e: { name: string }) => e.name === "ELECTRIC_DB_POOL_SIZE").value, "5");
  const plan = await built(release(), "plan");
  assertEquals(plan.value.sqlFlags, "cloudsql.logical_decoding=on,max_connections=50");
});

// A page load asks for every hatch file at once while electric's live requests
// hold theirs open, and the one instance is all there is: at Cloud Run's
// default of 80 a reload met "Rate exceeded" (found on a real revision).
Deno.test("the one instance takes Cloud Run's most requests at once", async () => {
  const r = await built(release(), "service");
  assertEquals(r.success, true, r.stderr);
  assertEquals(r.value.spec.template.spec.containerConcurrency, 1000);
});

// Electric keeps its shape metadata in SQLite, which a GCS bucket mounted over
// FUSE cannot lock: a restarted instance failed its ShapeDb migration (found on
// a real revision). Its storage is the instance's; a new one rebuilds shapes
// from Postgres, and clients refetch.
Deno.test("electric's storage is the instance's, no bucket", async () => {
  const r = await built(release(), "service");
  assertEquals(r.success, true, r.stderr);
  const spec = r.value.spec.template.spec;
  assertEquals(spec.volumes, undefined);
  const electric = spec.containers[3];
  assertEquals(electric.volumeMounts, undefined);
  assertEquals(electric.env.find((e: { name: string }) => e.name === "ELECTRIC_STORAGE_DIR").value, "/tmp/electric");
});

// An alias (www) reaches the same service and is sent on to the origin: a
// passkey's relying party is the origin alone, so a reader signed in at www
// would be refused.
Deno.test("an alias is mapped and redirected to the origin", async () => {
  const r = await built(release(`, aliases: ["www.bonkchess.com"]`), "service");
  assertEquals(r.success, true, r.stderr);
  const caddy = r.value.spec.template.spec.containers[0];
  assertEquals(caddy.env.find((e: { name: string }) => e.name === "PRONTO_ALIASES").value, "www.bonkchess.com");
  const plan = await built(release(`, aliases: ["www.bonkchess.com"]`), "plan");
  assertEquals(plan.value.aliases, ["www.bonkchess.com"]);
  const none = await built(release(), "service");
  assertEquals(none.value.spec.template.spec.containers[0].env.some((e: { name: string }) => e.name === "PRONTO_ALIASES"), false);
  assertEquals((await built(`{name: "battlechess", project: "brawl-chess", aliases: ["www.bonkchess.com"]}`)).success, false, "an alias needs a domain to send readers to");
});

Deno.test("the door sends an alias host on to the origin", async () => {
  const caddyfile = await Deno.readTextFile(new URL("./assets/Caddyfile", import.meta.url));
  assertStringIncludes(caddyfile, "@alias host {$PRONTO_ALIASES:alias.invalid}");
  assertStringIncludes(caddyfile, "redir @alias {$ORIGIN}{uri} 308");
});

// A database built before a change is carried forward by the cluster's pgroll runner, as
// compose's migrate step and the k8s release's Job do, after initdb and before any reader starts:
// in the schema job itself, from the release's `schema` image, so the job starts once.
Deno.test("an app with migrations carries its schema forward in the schema job, over the Cloud SQL socket", async () => {
  const withSchema = `${pushed.slice(0, -1)}, schema: {tag: "latest", digest: "${digest("9")}"}}`;
  const app = `{name: "battlechess", service: "bonk-chess", project: "brawl-chess", domain: "bonkchess.com", image: pushed: ${withSchema}, database: tokenRoles: ["anon", "app_user", "service"], migrate: env: {REQUIRED_TABLES: "schedule", PGHOST: "database"}}`;
  const r = await built(app, "plan");
  assertEquals(r.success, true, r.stderr);
  assertEquals(r.value.migrateJobYaml, undefined);
  const job = (await built(app, "job")).value;
  assertEquals(job.metadata.name, "battlechess-initdb");
  assertEquals(job.spec.template.metadata.annotations["run.googleapis.com/cloudsql-instances"], "brawl-chess:us-central1:battlechess-db");
  const [c, ...more] = job.spec.template.spec.template.spec.containers;
  assertEquals(more.length, 0);
  assert(/battlechess-schema@sha256:9{64}$/.test(c.image), c.image);
  assert(c.command[2].trimEnd().endsWith('exec "/migrate.sh" "/pgroll" "00_initdb"'), c.command[2]);
  assertEquals(c.env.find((e: { name: string }) => e.name === "DATABASE_URL").valueFrom.secretKeyRef.name, "battlechess-migrate-database-url");
  assertEquals(c.env.find((e: { name: string }) => e.name === "REQUIRED_TABLES").value, "schedule");
  // initdb's own socket wins over a compose host that names its database service.
  assertEquals(c.env.filter((e: { name: string }) => e.name === "PGHOST").map((e: { value: string }) => e.value), ["/cloudsql/brawl-chess:us-central1:battlechess-db"]);
  assert(!r.value.jobYaml.includes("postgres://"));
  const none = (await built(release(), "job")).value.spec.template.spec.template.spec.containers[0];
  assert(/battlechess-database@sha256:/.test(none.image), none.image);
  assert(!none.command[2].includes("migrate.sh"));
  assert(!none.env.some((e: { name: string }) => e.name === "DATABASE_URL"));
});

// A provider configured against a developer's machine, released as is, sends every reader to
// their own localhost. One the program offers and the deployment leaves off is no fault: the
// terminal draws what the auth service names (regression: a deployment serving a subset was refused).
Deno.test("a release refuses a provider at a developer's address, and admits one the program offers left off", async () => {
  const google = (issuer: string, internal = issuer) => `providers: ["google"], oidc: {OIDC_GOOGLE_CLIENT_ID: "origin", OIDC_GOOGLE_ISSUER: "${issuer}", OIDC_GOOGLE_INTERNAL: "${internal}"}`;
  for (const [oidc, why] of [
    [google("http://localhost:28443", "http://host.docker.internal:28443"), "localhost"],
    [google("https://id.example.com", "http://host.docker.internal:28443"), "host.docker.internal"],
    [google("http://127.0.0.1:9000"), "127.0.0.1"],
  ]) {
    const r = await built(release(`, auth: {${oidc}}`));
    assertEquals(r.success, false, oidc);
    assertStringIncludes(r.stderr, why);
  }
  const off = await built(release(`, auth: {providers: [], oidc: {OIDC_GOOGLE_ISSUER: "http://localhost:28443"}}`));
  assertEquals(off.success, true, off.stderr);
  const served = await built(release(`, auth: {${google("https://id.example.com")}}`));
  assertEquals(served.success, true, served.stderr);
  // Google's own issuer, the preset, named by leaving the issuer unset.
  const preset = await built(release(`, auth: {providers: ["google"], oidc: {OIDC_GOOGLE_CLIENT_ID: "x.apps.googleusercontent.com", OIDC_GOOGLE_ISSUER: "", OIDC_GOOGLE_INTERNAL: ""}}`));
  assertEquals(preset.success, true, preset.stderr);
  const none = await built(release());
  assertEquals(none.success, true, none.stderr);
});

// A pull request's preview beside the released app: everything of its own
// that two releases could not share, at its run.app address.
Deno.test("a preview is its own service, instance, jobs and secrets, with no domain", async () => {
  const preview = await built(release(`, preview: "pr-32", runHost: "bonk-chess-pr-32-504479523278.us-central1.run.app"`), "plan");
  assertEquals(preview.success, true, preview.stderr);
  const p = preview.value;
  assertEquals(p.service, "bonk-chess-pr-32");
  assertEquals(p.preview, "pr-32");
  assertEquals(p.names.instance, "battlechess-pr-32-db");
  assertEquals([p.names.job, p.names.migrateJob], ["battlechess-pr-32-initdb", "battlechess-pr-32-migrate"]);
  for (const s of Object.values(p.names.secrets) as string[]) assert(s.startsWith("battlechess-pr-32-"), s);
  // Its own instance, so the database keeps the app's name.
  assertEquals(p.names.database, "battlechess");
  assertEquals(p.names.serviceAccount, "battlechess-preview@brawl-chess.iam.gserviceaccount.com");
  assertEquals(p.domain, undefined);
  assertEquals(p.aliases, []);
  const service = await built(release(`, aliases: ["www.bonkchess.com"], preview: "pr-32", runHost: "bonk-chess-pr-32-504479523278.us-central1.run.app"`), "service");
  assertEquals(service.success, true, service.stderr);
  assertEquals(service.value.metadata.name, "bonk-chess-pr-32");
  const [caddy, , auth] = service.value.spec.template.spec.containers;
  const env = (c: { env: { name: string; value?: string }[] }) => Object.fromEntries(c.env.filter((e) => e.value).map((e) => [e.name, e.value]));
  assertEquals(env(caddy).ORIGIN, "https://bonk-chess-pr-32-504479523278.us-central1.run.app");
  assertEquals(env(caddy).PRONTO_ALIASES, undefined);
  // A passkey made on a preview belongs to the preview's address alone.
  assertEquals(env(auth).WEBAUTHN_RP_ID, "bonk-chess-pr-32-504479523278.us-central1.run.app");
});

Deno.test("the released app's names are unchanged by previews", async () => {
  const r = await built(release(), "plan");
  assertEquals(r.success, true, r.stderr);
  assertEquals([r.value.service, r.value.names.instance, r.value.domain], ["bonk-chess", "battlechess-db", "bonkchess.com"]);
  assertEquals(r.value.names.serviceAccount, "battlechess-run@brawl-chess.iam.gserviceaccount.com");
  assertEquals(r.value.preview, undefined);
});

// Two gcp deployments of one app both released GCP.name's service, instance
// and secrets, the second over the first. Each is named for its deployment
// now; the one running as the app keeps release.cue's service and domain.
Deno.test("two deployments are two services, instances, jobs, secrets and accounts", async () => {
  const own = await built(release(`, deployment: "battlechess", aliases: ["www.bonkchess.com"]`), "plan");
  const sandbox = await built(release(`, deployment: "battlechess-sandbox", aliases: ["www.bonkchess.com"]`), "plan");
  assertEquals(own.success, true, own.stderr);
  assertEquals(sandbox.success, true, sandbox.stderr);
  const [o, s] = [own.value, sandbox.value];
  assertEquals([o.service, o.names.instance, o.domain, o.aliases], ["bonk-chess", "battlechess-db", "bonkchess.com", ["www.bonkchess.com"]]);
  assertEquals([s.service, s.names.instance, s.domain, s.aliases], ["battlechess-sandbox", "battlechess-sandbox-db", undefined, []]);
  assertEquals(s.names.serviceAccount, "battlechess-sandbox-run@brawl-chess.iam.gserviceaccount.com");
  const named = (p: { names: Record<string, unknown> }) => {
    const n = p.names as { instance: string; serviceAccount: string; job: string; migrateJob: string; clock: string; scrapeConfig: string; secrets: Record<string, string> };
    return [n.instance, n.serviceAccount, n.job, n.migrateJob, n.clock, n.scrapeConfig, ...Object.values(n.secrets)];
  };
  assertEquals(named(o).filter((x) => named(s).includes(x)), []);
  // One asset: both run the images the app's name keys. Codex: both
  // deployments' gates built and read back the same `rc` tag, so one release
  // could test and promote the other's images; each deployment's are its own.
  assertEquals(o.registry, s.registry);
  assertEquals([o.tag, o.candidateTag, s.tag, s.candidateTag], ["release", "candidate", "battlechess-sandbox--release", "battlechess-sandbox--candidate"]);
  const previews = await Promise.all(["battlechess", "battlechess-sandbox"].map((d) => built(release(`, deployment: "${d}", preview: "rc"`), "plan")));
  assertEquals(previews.map((p) => p.value.tag), ["rc", "battlechess-sandbox--rc"]);
  // Codex: app's preview qa-release was the qa deployment's release tag,
  // and app's preview staging-pr-32 app-staging's pr-32.
  assertEquals(previews.map((p) => [p.value.service, p.value.names.instance]), [["bonk-chess-rc", "battlechess-rc-db"], ["battlechess-sandbox--rc", "battlechess-sandbox--rc-db"]]);
  for (const bad of [`, deployment: "battle--chess"`, `, preview: "pr--32"`, `, preview: "release"`, `, preview: "candidate"`]) {
    assertEquals((await built(release(bad), "plan")).success, false, bad);
  }
  const services = await Promise.all(["battlechess", "battlechess-sandbox"].map((d) => built(release(`, deployment: "${d}"`), "service")));
  const images = services.map((r) => r.value.spec.template.spec.containers.map((c: { image: string }) => c.image));
  assertEquals(images[0], images[1]);
  assertEquals(services.map((r) => r.value.metadata.name), ["bonk-chess", "battlechess-sandbox"]);
});

// Codex: the gate's preview `rc` of battlechess was a deployment named
// battlechess-rc, whose live database emptying the preview dropped; and a
// deployment named as release.cue's service replaced that service.
Deno.test("a release refuses a plan whose services or resources another deployment holds", async () => {
  const plan = async (extra: string) => {
    const r = await built(release(extra), "plan");
    assertEquals(r.success, true, r.stderr);
    return r.value;
  };
  const taken = async (mine: unknown, theirs: unknown) => {
    const result = await new Deno.Command("nu", {
      args: ["-c", `source gcp/release.nu; collisions ($env.MINE | from json) ($env.THEIRS | from json) | to json`],
      cwd: new URL(".", import.meta.url), stdout: "piped", stderr: "piped",
      env: { MINE: JSON.stringify(mine), THEIRS: JSON.stringify(theirs) },
    }).output();
    assertEquals(result.success, true, new TextDecoder().decode(result.stderr));
    return JSON.parse(new TextDecoder().decode(result.stdout));
  };
  const own = await plan(`, deployment: "battlechess"`);
  const rc = await plan(`, deployment: "battlechess", preview: "rc"`);
  assertEquals(await taken(rc, await plan(`, deployment: "battlechess-rc"`)), ["brawl-chess/battlechess-rc"]);
  assertEquals(await taken(await plan(`, deployment: "bonk-chess"`), own), ["brawl-chess/bonk-chess"]);
  assertEquals(await taken(await plan(`, deployment: "battlechess-sandbox"`), own), []);
  assertEquals(await taken(await plan(`, deployment: "battlechess", preview: "sandbox-rc"`), await plan(`, deployment: "battlechess-sandbox", preview: "rc"`)), []);
  // A preview in a project of its own takes nothing of the release's.
  assertEquals(await taken(await plan(`, deployment: "battlechess", preview: "rc", previewProject: "brawl-chess-previews"`), await plan(`, deployment: "battlechess-rc"`)), []);
});

// Whoever deploys previews then holds no role where the release runs.
Deno.test("a preview in a project of previews names nothing in the release's", async () => {
  const preview = await built(release(`, previewProject: "brawl-chess-previews", preview: "pr-32"`), "plan");
  assertEquals(preview.success, true, preview.stderr);
  const p = preview.value;
  assertEquals(p.project, "brawl-chess-previews");
  assertEquals(p.registry, "us-central1-docker.pkg.dev/brawl-chess-previews/pronto");
  assertEquals(p.names.connection, "brawl-chess-previews:us-central1:battlechess-pr-32-db");
  assertEquals(p.names.serviceAccount, "battlechess-preview@brawl-chess-previews.iam.gserviceaccount.com");
  assert(!JSON.stringify(p).replaceAll("brawl-chess-previews", "").includes("brawl-chess"), "the release's project is named");
  const released = await built(release(`, previewProject: "brawl-chess-previews"`), "plan");
  assertEquals(released.success, true, released.stderr);
  assertEquals([released.value.project, released.value.names.serviceAccount], ["brawl-chess", "battlechess-run@brawl-chess.iam.gserviceaccount.com"]);
});

Deno.test("a preview name Cloud Run, Cloud SQL or a secret would refuse is refused here", async () => {
  for (const bad of ["PR-32", "pr_32", "-pr", "pr-", "a-preview-name-too-long"]) {
    const r = await built(release(`, preview: "${bad}"`), "plan");
    assertEquals(r.success, false, bad);
  }
});

Deno.test("an app with SSR render and airlock+tsbifrost AI gateway wires localhost ports and GEMINI_API_KEY secret", async () => {
  const aiPushed = `{${["caddy", "crud", "auth", "electric", "database", "render", "airlock", "tsbifrost"].map((s, i) => `${s}: {tag: "latest", digest: "${digest(String(i))}"}`).join(", ")}}`;
  const spec = `{
    name: "snapcards",
    service: "snapcards",
    project: "trash-362115",
    domain: "snapcards.fun",
    image: pushed: ${aiPushed},
    database: tokenRoles: ["anon", "app_user", "service"],
    render: enabled: true,
    airlock: {
      enabled: true,
      deployment: "snapcards",
      tsbifrost: true,
      secrets: GEMINI_API_KEY: "snapcards-gemini-api-key"
    }
  }`;
  const svcRes = await built(spec, "service");
  assertEquals(svcRes.success, true, svcRes.stderr);
  const containers = svcRes.value.spec.template.spec.containers;
  const byName = Object.fromEntries(containers.map((c: { name: string }) => [c.name, c]));
  const envOf = (c: { env: { name: string; value?: string; valueFrom?: { secretKeyRef: { name: string } } }[] }) =>
    Object.fromEntries(c.env.map((e) => [e.name, e.value ?? e.valueFrom?.secretKeyRef.name]));

  // Caddy routes SSR requests to render on 127.0.0.1:8091 (avoiding tsbifrost on 8090)
  assertEquals(envOf(byName.caddy).PRONTO_SSR, "1");
  assertEquals(envOf(byName.caddy).PRONTO_UPSTREAM_RENDER, "127.0.0.1:8091");
  assertEquals(envOf(byName.render).PORT, "8091");
  assertEquals(envOf(byName.render).DOOR, "http://127.0.0.1:8080");

  // tsbifrost runs on 8090 the deployment's models, its section of the
  // config.json its image holds, with GEMINI_API_KEY from Secret Manager
  assertEquals(envOf(byName.tsbifrost).TSBIFROST_PORT, "8090");
  assertEquals([envOf(byName.tsbifrost).PRONTO_CONFIG, envOf(byName.tsbifrost).PRONTO_DEPLOYMENT], ["/airlock/config.json", "snapcards"]);
  assertEquals(envOf(byName.tsbifrost).AI_TARGET, undefined);
  assertEquals(envOf(byName.tsbifrost).GEMINI_API_KEY, "snapcards-gemini-api-key");

  // Airlock connects to Cloud SQL proxy on 127.0.0.1:5432 and tsbifrost on 127.0.0.1:8090
  assertEquals(envOf(byName.airlock).MESH_URL, "http://127.0.0.1:8090");
  assertEquals(envOf(byName.airlock).DATABASE_URL, "snapcards-auth-database-url");
  // crud tells the floor the roles the program declares, none here.
  assertEquals(envOf(byName.crud).PGRST_APP_SETTINGS_TOKEN_ROLES, "");
  // A release's airlock, which takes no development seal key (seal.ts sealLocal),
  // run as the deployment the release chose.
  assertEquals([envOf(byName.airlock).AIRLOCK_RELEASE, envOf(byName.airlock).AIRLOCK_SEAL_DEV], ["gcp", undefined]);
  assertEquals(envOf(byName.airlock).PRONTO_DEPLOYMENT, "snapcards");

  const deps = JSON.parse(svcRes.value.spec.template.metadata.annotations["run.googleapis.com/container-dependencies"]);
  assertEquals(deps.caddy, ["crud", "auth", "electric", "render"]);
  assertEquals(deps.airlock, ["cloud-sql-proxy", "tsbifrost"]);

  const planRes = await built(spec, "plan");
  assertEquals(planRes.success, true, planRes.stderr);
  assert(planRes.value.oidcSecretKeys.includes("snapcards-gemini-api-key"));
});

Deno.test("AI, SSR, the scheduler and a generic sidecar share the instance without port or capacity collisions", async () => {
  const services = ["caddy", "crud", "auth", "electric", "database", "render", "airlock", "tsbifrost", "ticker", "billing"];
  const images = `{${services.map((s, i) => `${s}: {tag: "latest", digest: "${digest(String(i))}"}`).join(", ")}}`;
  const spec = `{name: "snapcards", project: "trash-362115", image: pushed: ${images},
    render: enabled: true, airlock: {enabled: true, deployment: "gcp", tsbifrost: true},
    ticker: env: WAKE_URLS: "http://airlock:9997/healthz", sidecars: billing: {port: 8688}}`;
  const plan = await built(spec);
  assertEquals(plan.success, true, plan.stderr);
  assertEquals(plan.value.sidecars, ["billing"]);
  assertEquals(plan.value.peers.billing["render:8090"], "127.0.0.1:8091");
  assertEquals(plan.value.peers.billing["tsbifrost:8090"], "127.0.0.1:8090");
  const svc = await built(spec, "service");
  assertEquals(svc.success, true, svc.stderr);
  const containers = svc.value.spec.template.spec.containers;
  assertEquals(containers.length, 10);
  const ticker = containers.find((c: { name: string }) => c.name === "ticker");
  assertEquals(ticker.env.find((e: { name: string }) => e.name === "WAKE_URLS").value, "http://127.0.0.1:9997/healthz");
  const deps = JSON.parse(svc.value.spec.template.metadata.annotations["run.googleapis.com/container-dependencies"]);
  assertEquals(deps.caddy, ["crud", "auth", "electric", "ticker", "render"]);
  assertEquals(deps.airlock, ["cloud-sql-proxy", "tsbifrost"]);
  const collided = await built(spec.replace("port: 8688", "port: 8090"));
  assertEquals(collided.success, false);
  assertStringIncludes(collided.stderr, "which the cluster holds");
});

// An app's own containers (a plugin's collector): built and pushed as the
// cluster's images, dialed by the door, and, where one exports Prometheus
// metrics, scraped into Managed Service for Prometheus by its sidecar.
const sidecarPushed = `{${["caddy", "crud", "auth", "electric", "database", "migrate", "perf-collector"].map((s, i) => `"${s}": {tag: "latest", digest: "${digest(String(i))}"}`).join(", ")}}`;
const withSidecar = (sidecar: string) => `{name: "battlechess", service: "bonk-chess", project: "brawl-chess", domain: "bonkchess.com", image: pushed: ${sidecarPushed}, sidecars: "perf-collector": ${sidecar}}`;

Deno.test("a sidecar runs beside the cluster, by its pushed digest, behind the door", async () => {
  const r = await built(withSidecar(`{port: 8687}`), "plan");
  assertEquals(r.success, true, r.stderr);
  assertEquals(r.value.sidecars, ["perf-collector"]);
  assertEquals(r.value.scrapeConfig, "");
  const s = await built(withSidecar(`{port: 8687}`), "service");
  const containers = s.value.spec.template.spec.containers;
  const by = (n: string) => containers.find((c: { name: string }) => c.name === n);
  assertStringIncludes(by("perf-collector").image, `battlechess-perf-collector@${digest("6")}`);
  assertEquals(by("perf-collector").startupProbe.tcpSocket.port, 8687);
  const caddy = Object.fromEntries(by("caddy").env.filter((e: { value?: string }) => e.value).map((e: { name: string; value: string }) => [e.name, e.value]));
  assertEquals(caddy.PRONTO_UPSTREAM_PERF_COLLECTOR, "127.0.0.1:8687");
  // Unscraped: no collector of Google's, no volume.
  assertEquals(by("gmp-collector"), undefined);
  assertEquals(s.value.spec.template.spec.volumes, undefined);
  // The door does not wait on it: a collector down is no outage.
  const deps = JSON.parse(s.value.spec.template.metadata.annotations["run.googleapis.com/container-dependencies"]);
  assertEquals(deps.caddy.includes("perf-collector"), false);
});

// A sidecar that talks to the cluster (a plugin's service): compose's environment, its peers at
// their loopback ports, the cluster's secrets from Secret Manager, and readers' origin.
Deno.test("a sidecar's environment: the cluster's secrets mounted, the origin the release's", async () => {
  const env = `{CRUD_URL: "http://127.0.0.1:3000", SERVICE_JWT: "the-development-token", ORIGIN: "https://localhost:28102", BILLING_DOCUMENT: "{\\"plans\\":{}}"}`;
  const s = await built(withSidecar(`{port: 8687, env: ${env}}`), "service");
  assertEquals(s.success, true, s.stderr);
  const c = s.value.spec.template.spec.containers.find((c: { name: string }) => c.name === "perf-collector");
  const by = Object.fromEntries(c.env.map((e: { name: string }) => [e.name, e]));
  assertEquals(by.SERVICE_JWT.valueFrom, { secretKeyRef: { name: "battlechess-service-jwt", key: "latest" } });
  assertEquals(by.SERVICE_JWT.value, undefined, "never compose's development token");
  assertEquals(by.ORIGIN.value, "https://bonkchess.com");
  assertEquals(by.CRUD_URL.value, "http://127.0.0.1:3000");
  assertEquals(by.BILLING_DOCUMENT.value, '{"plans":{}}');
  // Where the release finds each peer compose names, the sidecar's own among them.
  const plan = await built(withSidecar(`{port: 8687}`), "plan");
  assertEquals(plan.value.loopback["crud:3000"], "127.0.0.1:3000");
  assertEquals(plan.value.loopback["electric:3000"], "127.0.0.1:3002");
  assertEquals(plan.value.loopback["perf-collector:8687"], "127.0.0.1:8687");
  // A sidecar given none has none.
  const bare = await built(withSidecar(`{port: 8687}`), "service");
  assertEquals(bare.value.spec.template.spec.containers.find((c: { name: string }) => c.name === "perf-collector").env, undefined);
});

Deno.test("a sidecar's metrics are scraped into Managed Prometheus, its config a mounted secret", async () => {
  const r = await built(withSidecar(`{port: 8687, metrics: port: 9599}`), "plan");
  assertEquals(r.success, true, r.stderr);
  assertEquals(r.value.names.scrapeConfig, "battlechess-gmp-config");
  assertStringIncludes(r.value.scrapeConfig, "kind: RunMonitoring");
  assertStringIncludes(r.value.scrapeConfig, "port: 9599");
  assertStringIncludes(r.value.scrapeConfig, "path: /metrics");
  const s = await built(withSidecar(`{port: 8687, metrics: port: 9599}`), "service");
  const spec = s.value.spec.template.spec;
  const gmp = spec.containers.find((c: { name: string }) => c.name === "gmp-collector");
  assert(/cloud-run-gmp-sidecar:[0-9.]+@sha256:[0-9a-f]{64}$/.test(gmp.image), gmp.image);
  assertEquals(gmp.volumeMounts, [{ name: "gmp-config", mountPath: "/etc/rungmp" }]);
  assertEquals(spec.volumes, [{ name: "gmp-config", secret: { secretName: "battlechess-gmp-config", items: [{ key: "latest", path: "config.yaml" }] } }]);
  const deps = JSON.parse(s.value.spec.template.metadata.annotations["run.googleapis.com/container-dependencies"]);
  assertEquals(deps["gmp-collector"], ["perf-collector"]);
  // A preview runs the sidecar but scrapes nothing.
  const preview = await built(withSidecar(`{port: 8687, metrics: port: 9599}`).replace(/}$/, `, preview: "pr-9"}`), "plan");
  assertEquals(preview.success, true, preview.stderr);
  assertEquals(preview.value.scrapeConfig, "");
  assertStringIncludes(preview.value.serviceYaml, "name: perf-collector");
  assert(!preview.value.serviceYaml.includes("gmp-collector"));
});

Deno.test("a sidecar on a port the cluster holds, or two on one port, is refused", async () => {
  for (const bad of [`{port: 3000}`, `{port: 8080}`, `{port: 8687, metrics: port: 8687}`, `{port: 80}`]) {
    const r = await built(withSidecar(bad), "plan");
    assertEquals(r.success, false, bad);
  }
});

// Cloud Run caps an instance's containers at 8 CPUs together, and gives one
// with no limit a whole CPU: the light ones ask for a share.
Deno.test("the whole cluster, scraped sidecar and all, fits Cloud Run's 8 CPUs", async () => {
  const all = `{${["caddy", "crud", "auth", "electric", "database", "migrate", "ticker", "perf-collector"].map((s, i) => `"${s}": {tag: "latest", digest: "${digest(String(i))}"}`).join(", ")}}`;
  const full = (sidecar: string) => `{name: "battlechess", service: "bonk-chess", project: "brawl-chess", domain: "bonkchess.com", image: pushed: ${all}, ticker: {}, sidecars: "perf-collector": ${sidecar}}`;
  const s = await built(full(`{port: 8687, metrics: port: 9599}`), "service");
  assertEquals(s.success, true, s.stderr);
  const cpu = s.value.spec.template.spec.containers.map((c: { name: string; resources?: { limits?: { cpu?: string } } }) => [c.name, c.resources?.limits?.cpu ?? "1000m"]);
  const total = cpu.reduce((n: number, [, c]: string[]) => n + Number(c.replace(/m$/, "")), 0);
  assert(total <= 8000, JSON.stringify(cpu));
  assertEquals(Object.fromEntries(cpu)["perf-collector"], "250m");
  const r = await built(full(`{port: 8687, cpu: 4000}`), "plan");
  assertEquals(r.success, false, "a sidecar asking for more than is left is refused");
  assertStringIncludes(r.stderr, "over Cloud Run's 8000");
});

// A sidecar apart: a Cloud Run service of its own, since one revision holds at most 10
// containers. The door dials it at its run.app address, and it reaches the gateway through
// the door.
const apartPushed = `{${["caddy", "crud", "auth", "electric", "database", "migrate", "billing", "perf-collector"].map((s, i) => `"${s}": {tag: "latest", digest: "${digest(String(i))}"}`).join(", ")}}`;
const withApart = (perf: string, extra = "") => `{name: "battlechess", service: "bonk-chess", project: "brawl-chess", domain: "bonkchess.com", runHost: "bonk-chess-123.us-central1.run.app", image: pushed: ${apartPushed}, sidecars: {billing: {port: 8688}, "perf-collector": ${perf}}${extra}}`;

Deno.test("a sidecar apart runs as its own service, dialed by the door at its address", async () => {
  const r = await built(withApart(`{port: 8687, apart: {}}`), "plan");
  assertEquals(r.success, true, r.stderr);
  assertEquals(r.value.sidecars, ["billing", "perf-collector"]);
  assertEquals(r.value.names.sidecarServices, { "perf-collector": "bonk-chess-perf-collector" });
  assertEquals(Object.keys(r.value.sidecarServicesYaml), ["perf-collector"]);
  const s = await built(withApart(`{port: 8687, apart: {}}`), "service");
  const names = s.value.spec.template.spec.containers.map((c: { name: string }) => c.name);
  assert(names.includes("billing") && !names.includes("perf-collector"), names.join(","));
  const caddy = Object.fromEntries(s.value.spec.template.spec.containers[0].env.filter((e: { value?: string }) => e.value).map((e: { name: string; value: string }) => [e.name, e.value]));
  assertEquals(caddy.PRONTO_UPSTREAM_BILLING, "127.0.0.1:8688");
  assertEquals(caddy.PRONTO_UPSTREAM_PERF_COLLECTOR, "https://bonk-chess-perf-collector-123.us-central1.run.app");
  const own = (await built(withApart(`{port: 8687, apart: {}}`), "sidecarServices")).value["perf-collector"];
  assertEquals(own.metadata.name, "bonk-chess-perf-collector");
  const [c] = own.spec.template.spec.containers;
  assertStringIncludes(c.image, `battlechess-perf-collector@${digest("7")}`);
  assertEquals(c.ports, [{ name: "http1", containerPort: 8687 }]);
  assertEquals(own.spec.template.spec.serviceAccountName, "battlechess-run@brawl-chess.iam.gserviceaccount.com");
  // None at rest, as the cluster: it wakes on the door's requests.
  assertEquals(own.spec.template.metadata.annotations["autoscaling.knative.dev/minScale"], "0");
  assertEquals(own.spec.template.metadata.annotations["run.googleapis.com/cpu-throttling"], undefined);
  // A preview's is named for it.
  const preview = await built(withApart(`{port: 8687, apart: {}}`, `, preview: "rc"`), "plan");
  assertEquals(preview.value.names.sidecarServices, { "perf-collector": "bonk-chess-rc-perf-collector" });
});

Deno.test("a sidecar apart reaches the gateway through the door, one inside at loopback", async () => {
  const r = await built(withApart(`{port: 8687, apart: {}}`), "plan");
  assertEquals(r.success, true, r.stderr);
  assertEquals(r.value.peers["perf-collector"]["http://crud:3000"], "https://bonk-chess-123.us-central1.run.app/crud");
  assertEquals(r.value.peers["perf-collector"]["http://perf-collector:8687"], "https://bonk-chess-perf-collector-123.us-central1.run.app");
  assertEquals(r.value.peers.billing["crud:3000"], "127.0.0.1:3000");
  assertEquals(r.value.peers.billing["perf-collector:8687"], undefined, "one apart is no peer at loopback");
});

Deno.test("a worker apart keeps an instance, its CPU unthrottled between requests", async () => {
  const own = (await built(withApart(`{port: 8687, apart: minScale: 1}`), "sidecarServices")).value["perf-collector"];
  assertEquals(own.spec.template.metadata.annotations["autoscaling.knative.dev/minScale"], "1");
  assertEquals(own.spec.template.metadata.annotations["run.googleapis.com/cpu-throttling"], "false");
});

Deno.test("a sidecar apart's metrics are scraped by a collector in its own service", async () => {
  const r = await built(withApart(`{port: 8687, metrics: port: 9599, apart: {}}`), "plan");
  assertEquals(r.success, true, r.stderr);
  assertEquals(r.value.scrapeConfig, "", "the cluster's instance scrapes nothing");
  assertEquals(r.value.names.sidecarScrapeConfigs, { "perf-collector": "battlechess-perf-collector-gmp-config" });
  assertStringIncludes(r.value.sidecarScrapeConfigs["battlechess-perf-collector-gmp-config"], "port: 9599");
  const own = (await built(withApart(`{port: 8687, metrics: port: 9599, apart: {}}`), "sidecarServices")).value["perf-collector"];
  const spec = own.spec.template.spec;
  assertEquals(spec.containers.map((c: { name: string }) => c.name), ["perf-collector", "gmp-collector"]);
  assertEquals(spec.volumes[0].secret.secretName, "battlechess-perf-collector-gmp-config");
  assertEquals(JSON.parse(own.spec.template.metadata.annotations["run.googleapis.com/container-dependencies"]), { "gmp-collector": ["perf-collector"] });
  const main = await built(withApart(`{port: 8687, metrics: port: 9599, apart: {}}`), "service");
  assert(!main.value.spec.template.spec.containers.some((c: { name: string }) => c.name === "gmp-collector"));
});

Deno.test("a revision of more than 10 containers is refused, and fits with sidecars apart", async () => {
  const many = ["s1", "s2", "s3", "s4", "s5", "s6"];
  const pushedAll = `{${["caddy", "crud", "auth", "electric", "database", "migrate", "ticker", ...many].map((s, i) => `"${s}": {tag: "latest", digest: "${digest(String(i % 10))}"}`).join(", ")}}`;
  const full = (apart: string[]) => `{name: "battlechess", service: "bonk-chess", project: "brawl-chess", runHost: "bonk-chess-123.us-central1.run.app", image: pushed: ${pushedAll}, ticker: {}, sidecars: {${many.map((n, i) => `${n}: {port: ${8700 + i}, cpu: 100${apart.includes(n) ? ", apart: {}" : ""}}`).join(", ")}}}`;
  const over = await built(full([]), "plan");
  assertEquals(over.success, false, "12 containers in one revision");
  assertStringIncludes(over.stderr, "over Cloud Run's 10");
  const fits = await built(full(["s1", "s2"]), "plan");
  assertEquals(fits.success, true, fits.stderr);
});

// An app that acts for its owner alone (Pronto Studio, which drives Claude and git for them):
// Identity-Aware Proxy in front, so only the people the project's owner admits reach it.
Deno.test("an app behind IAP is the owner's alone; a preview of it is not, so its drivers reach it", async () => {
  const r = await built(release(", iap: true"), "plan");
  assertEquals(r.success, true, r.stderr);
  assertEquals(r.value.iap, true);
  const s = await built(release(", iap: true"), "service");
  assertEquals(s.value.metadata.annotations["run.googleapis.com/iap-enabled"], "true");
  const p = await built(release(", iap: true, preview: \"pr-7\""), "plan");
  assertEquals(p.value.iap, false);
  const ps = await built(release(", iap: true, preview: \"pr-7\""), "service");
  assertEquals(ps.value.metadata.annotations["run.googleapis.com/iap-enabled"], undefined);
  const plain = await built(release(), "plan");
  assertEquals(plain.value.iap, false);
});

// A preview's electric fell behind the replication stream under its tests and Postgres cut it
// (wal_sender_timeout): a preview keeps its CPU and its database waits longer; a release's
// database keeps its flags, so it isn't restarted for this.
Deno.test("a preview keeps electric's CPU and waits longer on its replication", async () => {
  const pv = await built(release(", preview: \"rc\""), "service");
  assertEquals(pv.success, true, pv.stderr);
  assertEquals(pv.value.spec.template.metadata.annotations["run.googleapis.com/cpu-throttling"], "false");
  const plan = await built(release(", preview: \"rc\""), "plan");
  assertEquals(plan.value.sqlFlags, "cloudsql.logical_decoding=on,max_connections=50,wal_sender_timeout=300000");
  const live = await built(release(), "plan");
  assertEquals(live.value.sqlFlags, "cloudsql.logical_decoding=on,max_connections=50");
});

Deno.test("an app always on keeps its CPU between requests; by default it is throttled", async () => {
  const on = await built(release(", alwaysOn: true"), "service");
  assertEquals(on.success, true, on.stderr);
  assertEquals(on.value.spec.template.metadata.annotations["run.googleapis.com/cpu-throttling"], "false");
  const off = await built(release(), "service");
  assertEquals(off.value.spec.template.metadata.annotations["run.googleapis.com/cpu-throttling"], undefined);
});

Deno.test("a sidecar's memory is its container's, inside the instance or apart", async () => {
  const s = await built(withSidecar(`{port: 8687, memory: "4Gi"}`), "service");
  assertEquals(s.success, true, s.stderr);
  const inside = s.value.spec.template.spec.containers.find((c: { name: string }) => c.name === "perf-collector");
  assertEquals(inside.resources.limits, { cpu: "250m", memory: "4Gi" });
  const apart = (await built(withApart(`{port: 8687, memory: "2Gi", apart: {}}`), "sidecarServices")).value["perf-collector"];
  assertEquals(apart.spec.template.spec.containers[0].resources.limits.memory, "2Gi");
  const bad = await built(withSidecar(`{port: 8687, memory: "lots"}`), "service");
  assertEquals(bad.success, false);
});

Deno.test("an existing database follows its configured tier, combining changes without patching an unchanged instance", async () => {
  const result = await new Deno.Command("nu", {
    args: ["-c", `source gcp/release.nu
      let plan = {sqlTier: "db-custom-1-3840", sqlFlags: "cloudsql.logical_decoding=on,max_connections=50"}
      let live = {settings: {tier: "db-f1-micro", databaseFlags: [{name: "max_connections", value: "50"}, {name: "cloudsql.logical_decoding", value: "on"}]}}
      [
        (sql-drift $live $plan)
        (sql-drift ($live | upsert settings.tier $plan.sqlTier) $plan)
        (sql-drift ($live | upsert settings.databaseFlags []) $plan)
        (sql-drift {settings: {tier: $plan.sqlTier}} $plan)
      ] | to json`],
    cwd: new URL(".", import.meta.url), stdout: "piped", stderr: "piped",
  }).output();
  assertEquals(result.success, true, new TextDecoder().decode(result.stderr));
  assertEquals(JSON.parse(new TextDecoder().decode(result.stdout)), [
    ["--tier", "db-custom-1-3840"],
    [],
    ["--tier", "db-custom-1-3840", "--database-flags", "cloudsql.logical_decoding=on,max_connections=50"],
    ["--database-flags", "cloudsql.logical_decoding=on,max_connections=50"],
  ]);
});

Deno.test("extra databases and sidecars with secrets, dependencies, extra ports and HTTP probes", async () => {
  const pushedBroker = `{${["caddy", "crud", "auth", "electric", "database", "hydra", "kratos", "consent"].map((s, i) => `${s}: {tag: "latest", digest: "${digest(String(i))}"}`).join(", ")}}`;
  const broker = `{
    name: "broker", service: "ory-broker", project: "bonisoft3", domain: "id.bonisoft3.com", alwaysOn: true,
    image: pushed: ${pushedBroker},
    database: {tokenRoles: ["anon", "app_user", "service"], extra: ["kratos", "hydra"]},
    electric: {cpu: 250, memory: "256Mi"},
    sidecars: {
      hydra: {
        port: 4444, extraPorts: [4445], cpu: 500, memory: "256Mi",
        dependsOn: ["cloud-sql-proxy"], healthPath: "/health/ready", healthPort: 4445,
        secrets: {DSN: "broker-hydra-dsn", SECRETS_SYSTEM: "ory-broker-hydra-system"},
        env: {DSN: "postgres://ignored", SERVE_PUBLIC_CORS_ENABLED: "false"},
      },
      kratos: {
        port: 4433, extraPorts: [4434], cpu: 500, memory: "256Mi",
        dependsOn: ["cloud-sql-proxy", "hydra"], healthPath: "/admin/health/ready", healthPort: 4434,
        secrets: {DSN: "broker-kratos-dsn", SECRETS_COOKIE: "ory-broker-kratos-cookie"},
      },
      consent: {
        port: 4456, cpu: 250, memory: "128Mi",
        dependsOn: ["kratos", "hydra"], healthPath: "/health",
        secrets: {BROKER_SECRET: "identity-broker-secret"},
        env: {HYDRA_ADMIN: "http://hydra:4445", KRATOS_ADMIN: "http://kratos:4434"},
      },
    },
  }`;
  const plan = await built(broker, "plan");
  assertEquals(plan.success, true, plan.stderr);
  assertEquals(plan.value.names.extraDatabases, ["kratos", "hydra"]);
  assertEquals(plan.value.names.extraDatabaseSecrets, { kratos: "broker-kratos-dsn", hydra: "broker-hydra-dsn" });
  assertEquals(plan.value.names.extraDatabasePasswords, { kratos: "broker-kratos-password", hydra: "broker-hydra-password" });
  assertEquals(plan.value.sidecarSecretKeys, ["identity-broker-secret", "ory-broker-hydra-system", "ory-broker-kratos-cookie"]);
  assertEquals(plan.value.loopback["hydra:4445"], "127.0.0.1:4445");
  assertEquals(plan.value.loopback["kratos:4434"], "127.0.0.1:4434");

  const job = await built(broker, "job");
  assertEquals(job.success, true, job.stderr);
  const jobContainer = job.value.spec.template.spec.template.spec.containers[0];
  assertEquals(jobContainer.env.find((e: { name: string }) => e.name === "EXTRA_DB_PASSWORD_KRATOS").valueFrom.secretKeyRef.name, "broker-kratos-password");
  assertEquals(jobContainer.env.find((e: { name: string }) => e.name === "EXTRA_DB_PASSWORD_HYDRA").valueFrom.secretKeyRef.name, "broker-hydra-password");
  assertStringIncludes(jobContainer.command[2], "LOGIN NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION");
  assertStringIncludes(jobContainer.command[2], "must not be superuser");
  assert(!jobContainer.command[2].includes("NOSUPERUSER"));
  assertStringIncludes(jobContainer.command[2], 'REVOKE CONNECT ON DATABASE');

  const svc = await built(broker, "service");
  assertEquals(svc.success, true, svc.stderr);
  const containers = svc.value.spec.template.spec.containers;
  assertEquals(containers.length, 8);
  const deps = JSON.parse(svc.value.spec.template.metadata.annotations["run.googleapis.com/container-dependencies"]);
  assertEquals(deps.hydra, ["cloud-sql-proxy"]);
  assertEquals(deps.kratos, ["cloud-sql-proxy", "hydra"]);
  assertEquals(deps.consent, ["kratos", "hydra"]);
  const hydra = containers.find((c: { name: string }) => c.name === "hydra");
  assertEquals(hydra.startupProbe.httpGet, { path: "/health/ready", port: 4445 });
  assertEquals(hydra.env.filter((e: { name: string }) => e.name === "DSN").length, 1);
  assertEquals(hydra.env.find((e: { name: string }) => e.name === "DSN").valueFrom.secretKeyRef.name, "broker-hydra-dsn");
  assert(!plan.value.serviceYaml.includes("postgres://"));
});

// A browser verify of gcp checked meta.domain, the app's public host,
// whatever deployment or preview it named. It is handed the address the
// release configured the deployment for: the domain mapped to the one that
// runs as GCP.name, another's or a preview's own run.app address.
Deno.test("a gcp deployment's browser address is its mapped domain or its run.app address", async () => {
  const stub = await Deno.makeTempDir();
  await Deno.writeTextFile(`${stub}/gcloud`, "#!/bin/sh\necho 123456\n");
  await Deno.chmod(`${stub}/gcloud`, 0o755);
  const nu = async (script: string, cwd = new URL(".", import.meta.url)) => {
    const out = await new Deno.Command("nu", {
      args: ["-c", `$env.PATH = ($env.PATH | prepend '${stub}'); ${script}`], cwd, stdout: "piped", stderr: "piped",
    }).output();
    assertEquals(out.success, true, new TextDecoder().decode(out.stderr));
    return new TextDecoder().decode(out.stdout).trim();
  };
  assertEquals(await nu(`use gcp/verify.nu [address-of]; address-of {project: "p", region: "us-central1", service: "app", domain: "app.example"}`), "https://app.example");
  assertEquals(await nu(`use gcp/verify.nu [address-of]; address-of {project: "p", region: "us-central1", service: "app-staging--pr-3"}`), "https://app-staging--pr-3-123456.us-central1.run.app");
  await Deno.remove(stub, { recursive: true });
});

// Codex on #2780: the GKE address rendered the release's manifests, whose
// compose config expands every service's required variables, so a verify
// without the release's secrets failed; and it named https where the gateway
// serves plain HTTP. The fixtures hold release.cue alone, no compose or facts.
Deno.test("a GKE deployment's browser address is its gateway's host, https only where the gateway terminates TLS", async () => {
  const address = async (fixture: string) => {
    const out = await new Deno.Command("nu", {
      args: [fileURLToPath(new URL("./gcp/verify.nu", import.meta.url)), "address", "--name", "shop-staging"],
      cwd: new URL(`./k8s/testdata/gke-address/${fixture}/`, import.meta.url), stdout: "piped", stderr: "piped",
    }).output();
    assertEquals(out.success, true, new TextDecoder().decode(out.stderr));
    return new TextDecoder().decode(out.stdout).trim();
  };
  assertEquals(await address("tls"), "https://shop-staging.example.test");
  assertEquals(await address("plain"), "http://shop-staging.example.test");
});

Deno.test("Cloud Run blobs pin rclone combine to explicit GCS buckets and wire imgproxy and airlock", async () => {
  const missing = await built(release(`, blobs: {enabled: true}`), "plan");
  assertEquals(missing.success, false);
  assertStringIncludes(missing.stderr, "GCP.blobs.buckets must list at least one GCS bucket");

  const withBlobs = `{name: "battlechess", service: "bonk-chess", project: "brawl-chess", domain: "bonkchess.com", image: pushed: ${pushed.slice(0, -1)}, "rclone-s3": {tag: "latest", digest: "${digest("7")}"}, imgproxy: {tag: "latest", digest: "${digest("8")}"}, airlock: {tag: "latest", digest: "${digest("6")}"}}, database: tokenRoles: ["anon", "app_user", "service"], blobs: {enabled: true, buckets: ["app-invoices", "app-archive.v1"]}, airlock: {enabled: true, deployment: "prod"}}`;
  const plan = await built(withBlobs, "plan");
  assertEquals(plan.success, true, plan.stderr);
  assertEquals(plan.value.blobBuckets, ["app-invoices", "app-archive.v1"]);
  assertEquals(plan.value.blobImgproxy, true);
  assertEquals(plan.value.loopback["rclone-s3:3900"], "127.0.0.1:3900");
  assertEquals(plan.value.loopback["imgproxy:8081"], "127.0.0.1:8081");

  const svc = await built(withBlobs, "service");
  assertEquals(svc.success, true, svc.stderr);
  const containers = svc.value.spec.template.spec.containers;
  const byName = Object.fromEntries(containers.map((c: { name: string }) => [c.name, c]));
  const envMap = (c: { env: Array<{ name: string; value?: string }> }) =>
    Object.fromEntries(c.env.filter((e) => e.value !== undefined).map((e) => [e.name, e.value!]));

  const caddyEnv = envMap(byName.caddy);
  assertEquals(caddyEnv.PRONTO_UPSTREAM_RCLONE_S3, "127.0.0.1:3900");
  assertEquals(caddyEnv.PRONTO_UPSTREAM_IMGPROXY, "127.0.0.1:8081");
  assertEquals(caddyEnv.PRONTO_BLOB_BUCKETS, "app-archive\\.v1|app-invoices|mecha-objects");

  const authEnv = envMap(byName.auth);
  assertEquals(authEnv.PRONTO_BLOB_BUCKETS, "app-archive\\.v1|app-invoices|mecha-objects");

  const rcloneEnv = envMap(byName["rclone-s3"]);
  assertEquals(byName["rclone-s3"].command, ["rclone"]);
  assertEquals(byName["rclone-s3"].args, ["serve", "s3", "--addr=0.0.0.0:3900", "--vfs-cache-mode=off", "blobs:"]);
  assertEquals(rcloneEnv.RCLONE_CONFIG_GCS_TYPE, "google cloud storage");
  assertEquals(rcloneEnv.RCLONE_CONFIG_BLOBS_TYPE, "combine");
  assertEquals(rcloneEnv.RCLONE_CONFIG_BLOBS_UPSTREAMS, "mecha-objects=gcs:app-invoices app-invoices=gcs:app-invoices app-archive.v1=gcs:app-archive.v1");

  const imgEnv = envMap(byName.imgproxy);
  assertEquals(imgEnv.IMGPROXY_S3_ENDPOINT, "http://127.0.0.1:3900");

  const airlockEnv = envMap(byName.airlock);
  assertEquals(airlockEnv.BLOBS_S3_URL, "http://127.0.0.1:3900");
  assertEquals(airlockEnv.BLOB_URL, "/img/insecure/plain/s3://mecha-objects/");
  assertStringIncludes(byName.airlock.args[3], "127.0.0.1:3900");

  const deps = JSON.parse(svc.value.spec.template.metadata.annotations["run.googleapis.com/container-dependencies"]);
  assertEquals(deps.caddy, ["crud", "auth", "electric", "rclone-s3", "imgproxy"]);
  assertEquals(deps.imgproxy, ["rclone-s3"]);
  assertEquals(deps.airlock, ["cloud-sql-proxy", "rclone-s3"]);

  const noImg = `{name: "battlechess", service: "bonk-chess", project: "brawl-chess", domain: "bonkchess.com", image: pushed: ${pushed.slice(0, -1)}, "rclone-s3": {tag: "latest", digest: "${digest("7")}"}, airlock: {tag: "latest", digest: "${digest("6")}"}}, database: tokenRoles: ["anon", "app_user", "service"], blobs: {enabled: true, buckets: ["app-invoices"], imgproxy: false}, airlock: {enabled: true, deployment: "prod"}}`;
  const noImgPlan = await built(noImg, "plan");
  assertEquals(noImgPlan.success, true, noImgPlan.stderr);
  assertEquals(noImgPlan.value.blobImgproxy, false);
  assertEquals(noImgPlan.value.loopback["imgproxy:8081"], undefined);
  const noImgSvc = await built(noImg, "service");
  assertEquals(noImgSvc.success, true, noImgSvc.stderr);
  const noImgByName = Object.fromEntries(noImgSvc.value.spec.template.spec.containers.map((c: { name: string }) => [c.name, c]));
  const noImgNames = Object.keys(noImgByName);
  assertEquals(noImgNames.includes("imgproxy"), false);
  assertEquals(noImgByName.caddy.env.some((e: { name: string }) => e.name === "PRONTO_UPSTREAM_IMGPROXY"), false);
  assertEquals(envMap(noImgByName.airlock).BLOB_URL, "/blobs/mecha-objects/");
});
