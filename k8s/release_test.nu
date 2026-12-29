#!/usr/bin/env nu
# Run with: nu k8s/release_test.nu

const pronto_dir = path self ..
const k8s_dir = path self .
const fixtures_dir = path self testdata

use std/assert
use ../release-schema.nu [fresh-schema-runtime]

use release.nu [
	OPERATORS
	get-operator-cache-dir
	fetch-verified
	resolve-app
	deployment-name
	render-manifests
	read-environment
	auth-provider-environment
	auth-provider-secret
	runtime-services
	migrate-env
	rollouts
	airlock-services
	release-deployment
	read-config
	airlock-secrets
	simulator-env
	registered-clients
	roles-reconciled
	opaque-secret
	release-tree
	release-group
	cluster-address-blocks
	wall-probe
	wall-probes
	before-probes
	wall-target
	wall-job-name
	wall-key
	selects
	foreign-policies
	pod-families
	ready-nodes
	wall-verdict
	wall_probe_program
	unranged-pod-addresses
	ip-bits
	in-cidr
	release-refusals
]

def main [] {
	let cache = (mktemp -d)
	with-env {XDG_CACHE_HOME: $cache, LOCALAPPDATA: $cache} { run-tests }
	rm -r $cache
}

def run-tests [] {
	print "Running release-k8s tests...\n"

	test_operators_metadata
	test_native_runtime
	test_events_manifests
	test_migrate_env
	test_events_rollouts
	test_airlock_manifests
	test_deployment_domain
	test_two_deployments
	test_deployment_name
	test_airlock_wall
	test_wall_probes
	test_airlock_secrets
	test_release_deployment
	test_daprd_renders
	test_airlock_seal
	test_airlock_refusals
	test_release_refusals
	test_simulators_release
	test_simulators_on_k3d
	test_resolve_app_by_path
	test_resolve_app_nonexistent_fails
	test_schema_jobs
	test_auth_providers
	test_auth_provider_secrets
	test_trusted_keys
	test_release_tree
	test_read_environment
	test_render_manifests_k3d
	test_crud_database_recovery
	test_render_manifests_eks
	test_render_manifests_aks
	test_dapr_annotations
	test_pods_hand_over
	test_timeout_budget_nests
	test_external_secrets_manifests
	test_observability_manifests
	test_fetch_verified_checksum_mismatch
	test_fetch_verified_cache_hit
	test_release_k8s_dry_run_cli
	test_release_nu_k8s_platform_cli
	test_cloud_release_refused

	print "\nAll release-k8s tests passed!"
}

def test_operators_metadata [] {
	print "test operator manifest definitions are valid and pinned..."
	assert ($OPERATORS | is-not-empty)
	assert ($OPERATORS | any { |it| $it.name == "external-secrets" })

	for op in $OPERATORS {
		assert ($op.name | is-not-empty)
		assert ($op.url | str starts-with "https://")
		assert ($op.checksum | str starts-with "sha256:")
		assert (($op.checksum | str replace "sha256:" "" | str length) == 64)
	}
}

def test_resolve_app_by_path [] {
	print "test resolve-app finds sample..."
	let app = (resolve-app ($fixtures_dir | path join "sample"))
	assert equal $app.dir ($fixtures_dir | path join "sample")
	assert ($app.cue_path | path exists)

	print "test resolve-app finds minimal..."
	let minimal = (resolve-app ($fixtures_dir | path join "minimal"))
	assert ($minimal.cue_path | path exists)
}

# The k8s and gcp releases named what they deployed by release.cue, so a
# second deployment of either released over the first: the deployment's
# name, which its generated rule sets, names it now.
def test_deployment_name [] {
	print "test a release takes its deployment's name from --name or its rule, and refuses none..."
	assert equal (deployment-name "given") "given"
	assert equal (with-env {SAY_RELEASE_ARGS_NAME: "ruled"} { deployment-name }) "ruled"
	assert equal (with-env {SAY_VERIFY_ARGS_NAME: "checked"} { deployment-name --verb VERIFY }) "checked"
	let refused = (try { with-env {SAY_RELEASE_ARGS_NAME: ""} { deployment-name }; "" } catch {|e| $e.msg })
	assert ($refused | str contains "the deployment's name is not set: run release@<deployment>") $refused
}

def test_resolve_app_nonexistent_fails [] {
	print "test resolve-app fails loudly in a directory without a release spec..."
	try {
		do { cd $fixtures_dir; resolve-app }
		assert false "resolve-app should have failed"
	} catch { |err|
		assert ($err.msg | str contains $"No release.cue for ($fixtures_dir)")
	}
}

def test_auth_providers [] {
	print "test the auth service reads its deployment's providers, given the clients compose gives it..."
	let app = (resolve-app ($fixtures_dir | path join "sample"))
	let data = (mktemp -t oidc.XXXXXX.json | str trim)
	{App: {auth: {deployment: {name: live, config: /auth/config.json}, oidc: {OIDC_GOOGLE_CLIENT_ID: "client.apps.googleusercontent.com"}}}} | to json | save -f $data
	let auth = (render-manifests $app.cue_path "k3d" --data $data | from yaml | where kind == "Deployment" and metadata.name == "sample-auth" | first)
	rm $data
	let vars = ($auth.spec.template.spec.containers.0.env | reduce -f {} {|e, acc| $acc | insert $e.name ($e.value? | default "") })
	assert equal $vars.PRONTO_CONFIG /auth/config.json
	assert equal $vars.PRONTO_DEPLOYMENT live
	assert equal $vars.OIDC_GOOGLE_CLIENT_ID "client.apps.googleusercontent.com"
	assert ("OIDC_PROVIDERS" not-in $vars)
	# Given none, the auth service is deployed as before.
	assert not ((render-manifests $app.cue_path "k3d") | str contains "OIDC_")
}

# The door's own tree is the dev stack's, with no ICE servers: a gcp or k8s
# release baked from it would duel on one network and fail between two homes.
def test_release_tree [] {
	print "test a release bakes the door and the renderer over the release's tree..."
	let project = {services: {
		caddy: {build: {additional_contexts: {app-crud: "service:app-crud", app-served: "service:app-served", root: "/w"}}}
		render: {build: {additional_contexts: {app-served: "service:app-served"}}}
		crud: {build: {context: "/w"}}
		app-served: {build: {context: "/w"}}
		app-served-release: {build: {context: "/w"}}
	}}
	let released = ($project | to yaml | release-tree | from yaml)
	assert equal $released.services.caddy.build.additional_contexts {app-crud: "service:app-crud", app-served: "service:app-served-release", root: "/w"}
	assert equal $released.services.render.build.additional_contexts {app-served: "service:app-served-release"}
	assert equal $released.services.crud $project.services.crud
	let group = (release-group $project [caddy render crud] "registry.test:5000/ci/app" commit)
	assert ($group | str contains 'contexts = {"app-served":"target:app-served-release"}')
	assert ($group | str contains 'tags = ["registry.test:5000/ci/app-render:commit"]')
	let unreleased = ($project | reject services.app-served-release | to yaml)
	let refused = (try { $unreleased | release-tree; "" } catch {|e| $e.msg })
	assert ($refused | str contains "the project builds from service:app-served, and has no app-served-release to release it from")
}

def test_auth_provider_secrets [] {
	print "test provider secrets stay outside release metadata and roll auth on rotation..."
	let app = (resolve-app ($fixtures_dir | path join "sample"))
	let environment = {
		OIDC_GOOGLE_CLIENT_ID: "client", PRONTO_CONFIG: /auth/config.json
		OIDC_GOOGLE_CLIENT_SECRET: "private-provider-credential", DATABASE_URL: "unrelated"
	}
	let live = {name: live, section: {tier: production, target: k8s, identity: {providers: [google]}}}
	let split = (auth-provider-environment $environment $live)
	assert equal $split.oidc {OIDC_GOOGLE_CLIENT_ID: "client"}
	assert equal $split.providers [google]
	assert equal $split.secretValues {OIDC_GOOGLE_CLIENT_SECRET: "private-provider-credential"}
	let payload = (auth-provider-secret "sample" "sample" $split.secretValues)
	assert equal $payload.metadata {name: "sample-oidc", namespace: "sample"}
	assert ($payload.stringData? == null)
	assert equal ($payload.data.OIDC_GOOGLE_CLIENT_SECRET | decode base64 | decode utf-8) "private-provider-credential"
	assert equal (auth-provider-secret "sample" "sample" {}).data {}
	let metadata = ($split | reject secretValues providers broker)
	assert not (($metadata | to json) | str contains "private-provider-credential")
	let data = (mktemp --suffix .json)
	{App: {auth: $metadata}} | to json | save -f $data
	let yaml = (render-manifests $app.cue_path "k3d" --data $data)
	assert not ($yaml | str contains "private-provider-credential")
	let pod = ($yaml | from yaml | where kind == "Deployment" and metadata.name == "sample-auth" | first | get spec.template)
	let secret = ($pod.spec.containers.0.env | where name == "OIDC_GOOGLE_CLIENT_SECRET" | first)
	assert equal $secret.valueFrom.secretKeyRef {name: "sample-oidc", key: "OIDC_GOOGLE_CLIENT_SECRET"}
	assert ($secret.value? == null)
	assert equal ($pod.metadata.annotations | get "pronto.dev/oidc-secret-digest") $split.oidcSecretDigest
	let rotated = (auth-provider-environment ($environment | update OIDC_GOOGLE_CLIENT_SECRET "rotated-credential") $live)
	assert ($rotated.oidcSecretDigest != $split.oidcSecretDigest)
	let public_client = (auth-provider-environment ($environment | update OIDC_GOOGLE_CLIENT_SECRET "") $live)
	assert equal $public_client.oidcSecrets []
	assert equal $public_client.oidcSecretDigest ""
	# The providers are the section's, which the service reads itself: the
	# release registers their clients and hands it none of them by name.
	assert equal (registered-clients $split https://sample.example "") {OIDC_GOOGLE_CLIENT_ID: "client"}
	assert equal (auth-provider-environment $environment {name: dev, section: {tier: dev, target: compose}}).providers []
	let named = (try { auth-provider-environment ($environment | insert OIDC_PROVIDERS google) $live; "" } catch {|e| $e.msg })
	assert ($named | str contains "its providers are the deployment's identity") $named
	let moded = (try { auth-provider-environment ($environment | insert AUTH_PASSKEYS enrolled) $live; "" } catch {|e| $e.msg })
	assert ($moded | str contains "its passkeys mode is the deployment's identity") $moded
	{App: {auth: {oidc: {OIDC_GOOGLE_CLIENT_SECRET: "must-be-refused"}}}} | to json | save -f $data
	let refused = (try { render-manifests $app.cue_path "k3d" --data $data; false } catch {|err|
		assert ($err.msg | str contains "field not allowed")
		true
	})
	let recovered = (auth-provider-environment ($environment | merge {
		AUTH_ACCOUNTS_ONLY: "true"
		AUTH_ADMISSION: "true"
		AUTH_RECOVERY_DELAY_S: "86400"
		AUTH_RECOVERY_CODES: "false"
		SECURITY_NOTIFY_URL: "https://notify.example.com/events"
		SECURITY_NOTIFY_SECRET: "notify-secret-val"
		RECOVERY_CODE_SECRET: "code-secret-val"
	}) $live)
	assert equal $recovered.env {AUTH_ACCOUNTS_ONLY: "true", AUTH_ADMISSION: "true", AUTH_RECOVERY_DELAY_S: "86400", AUTH_RECOVERY_CODES: "false", SECURITY_NOTIFY_URL: "https://notify.example.com/events"}
	assert equal $recovered.secrets ["SECURITY_NOTIFY_SECRET" "RECOVERY_CODE_SECRET"]
	assert equal $recovered.secretValues.SECURITY_NOTIFY_SECRET "notify-secret-val"
	assert equal $recovered.secretValues.RECOVERY_CODE_SECRET "code-secret-val"
	assert ($recovered.oidcSecretDigest != $split.oidcSecretDigest)
	let rec_data = (mktemp --suffix .json)
	{App: {auth: ($recovered | reject secretValues providers broker)}} | to json | save -f $rec_data
	let rec_yaml = (render-manifests $app.cue_path "k3d" --data $rec_data)
	rm $rec_data
	assert not ($rec_yaml | str contains "notify-secret-val")
	assert not ($rec_yaml | str contains "code-secret-val")
	let rec_pod = ($rec_yaml | from yaml | where kind == "Deployment" and metadata.name == "sample-auth" | first | get spec.template)
	assert equal ($rec_pod.spec.containers.0.env | where name == "AUTH_RECOVERY_DELAY_S" | first | get value) "86400"
	assert equal ($rec_pod.spec.containers.0.env | where name == "SECURITY_NOTIFY_SECRET" | first | get valueFrom.secretKeyRef) {name: "sample-oidc", key: "SECURITY_NOTIFY_SECRET"}
	let rec_netpol = ($rec_yaml | from yaml | where kind == "NetworkPolicy" and metadata.name == "sample-auth-notify-netpol")
	assert equal ($rec_netpol | length) 1
	assert equal $rec_netpol.0.spec.podSelector.matchLabels {"app.kubernetes.io/name": "sample", "app.kubernetes.io/component": "auth"}
	assert equal $rec_netpol.0.spec.policyTypes ["Egress"]
	assert equal $rec_netpol.0.spec.egress.0.ports [{port: 443, protocol: "TCP"}]
	assert ("10.0.0.0/8" in $rec_netpol.0.spec.egress.0.to.0.ipBlock.except)
	assert ((render-manifests $app.cue_path "k3d" | from yaml | where kind == "NetworkPolicy" and metadata.name == "sample-auth-notify-netpol") | is-empty)
	let missing_notify_secret = (try { auth-provider-environment ($environment | merge { SECURITY_NOTIFY_URL: "https://notify.example.com/events" }) $live; false } catch {|err|
		assert ($err.msg | str contains "SECURITY_NOTIFY_SECRET")
		true
	})
	assert $missing_notify_secret
	let http_notify = (try { auth-provider-environment ($environment | merge { SECURITY_NOTIFY_URL: "http://notify.example.com/events", SECURITY_NOTIFY_SECRET: "s" }) $live; false } catch {|err|
		assert ($err.msg | str contains "https://")
		true
	})
	assert $http_notify
	let bad_port = (try { auth-provider-environment ($environment | merge { SECURITY_NOTIFY_URL: "https://notify.example.com:8443/events", SECURITY_NOTIFY_SECRET: "s" }) $live; false } catch {|err|
		assert ($err.msg | str contains "443")
		true
	})
	assert $bad_port
	let explicit_443 = (auth-provider-environment ($environment | merge { SECURITY_NOTIFY_URL: "https://notify.example.com:443/events", SECURITY_NOTIFY_SECRET: "s" }) $live)
	assert equal $explicit_443.env.SECURITY_NOTIFY_URL "https://notify.example.com:443/events"

	let missing_data_secret = (mktemp --suffix .json)
	{App: {auth: {env: {SECURITY_NOTIFY_URL: "https://notify.example.com/events"}}}} | to json | save -f $missing_data_secret
	let cue_missing_secret = (try { render-manifests $app.cue_path "k3d" --data $missing_data_secret; false } catch { true })
	rm $missing_data_secret
	assert $cue_missing_secret

	let bad_port_data = (mktemp --suffix .json)
	{App: {auth: {env: {SECURITY_NOTIFY_URL: "https://notify.example.com:8443/events"}, secrets: ["SECURITY_NOTIFY_SECRET"]}}} | to json | save -f $bad_port_data
	let cue_bad_port = (try { render-manifests $app.cue_path "k3d" --data $bad_port_data; false } catch { true })
	rm $bad_port_data
	assert $cue_bad_port

	rm $data
	assert $refused
}

def test_trusted_keys [] {
	print "test a trusted issuer's keys stay outside the manifests, and crud verifies them for its audience..."
	let app = (resolve-app ($fixtures_dir | path join "sample"))
	let plain = (render-manifests $app.cue_path "k3d" | from yaml | where kind == "Deployment" and metadata.name == "sample-crud" | first | get spec.template)
	assert equal ($plain.spec.containers.0.env | where name == "PGRST_JWT_SECRET" | first | get valueFrom.secretKeyRef) {name: "sample-auth-secrets", key: "PGRST_JWT_SECRET"}
	assert ($plain.spec.containers.0.env | where name == "PGRST_JWT_AUD" | is-empty)
	# crud tells the floor the roles the program declares, none here.
	assert equal ($plain.spec.containers.0.env | where name == "PGRST_APP_SETTINGS_TOKEN_ROLES" | first | get value) ""
	let digest = ("{\"keys\":[]}" | hash sha256)
	let data = (mktemp --suffix .json)
	{App: {trustedKeysDigest: $digest, trustedAudience: ""}} | to json | save -f $data
	let yaml = (render-manifests $app.cue_path "k3d" --data $data)
	rm $data
	let pod = ($yaml | from yaml | where kind == "Deployment" and metadata.name == "sample-crud" | first | get spec.template)
	let crud = $pod.spec.containers.0.env
	assert equal ($crud | where name == "PGRST_DB_AGGREGATES_ENABLED" | first | get value) "true"
	assert equal ($crud | where name == "PGRST_JWT_SECRET" | length) 1
	assert equal ($crud | where name == "PGRST_JWT_SECRET" | first | get valueFrom.secretKeyRef) {name: "sample-trusted-keys", key: "PGRST_JWKS"}
	assert (($crud | where name == "PGRST_JWT_AUD" | first | get value) ends-with "/crud")
	assert equal ($pod.metadata.annotations | get "pronto.dev/trusted-keys-digest") $digest
	# The key set is a Secret the release applies through stdin, never a manifest.
	assert not ($yaml | str contains "PGRST_JWKS:")
	let named = (mktemp --suffix .json)
	{App: {trustedKeysDigest: $digest, trustedAudience: "https://api.example/crud"}} | to json | save -f $named
	let aud = (render-manifests $app.cue_path "k3d" --data $named | from yaml | where kind == "Deployment" and metadata.name == "sample-crud" | first | get spec.template.spec.containers.0.env | where name == "PGRST_JWT_AUD" | first | get value)
	rm $named
	assert equal $aud "https://api.example/crud"
}

def test_schema_jobs [] {
	print "test the schema is built by the app's own database and migrate images..."
	let app = (resolve-app ($fixtures_dir | path join "sample"))
	let data = (mktemp -t migrate.XXXXXX.json | str trim)
	{App: {migrate: {env: {REQUIRED_TABLES: "schedule"}}}} | to json | save -f $data
	let yaml = (render-manifests $app.cue_path "k3d" --data $data)
	rm $data
	# The release once compiled its own migration list, which dropped *seed*
	# files and mecha's staged steps: k8s ran a schema integrate never tested.
	# On k3d a newly started migrate pod saw ECONNREFUSED after initdb succeeded.
	for name in [sample-initdb sample-migrate] {
		let job = ($yaml | from yaml | where kind == Job and metadata.name == $name | first | get spec)
		assert equal $job.backoffLimit 0
		let probe = $job.template.spec.initContainers.0
		assert ($probe.command.2 | str contains "pg_isready")
		assert equal ($probe.env | where name == PGHOST | first | get value) database
	}
	assert ($yaml | str contains "image: localhost:5001/sample-database:latest")
	assert ($yaml | str contains "docker_process_init_files /docker-entrypoint-initdb.d/*")
	# A built database without the queue's or the airlock's schema, which the
	# program's first effect needs, is refused rather than half upgraded.
	let raw = ($yaml | from yaml | where kind == Job and metadata.name == sample-initdb | first | get spec.template.spec.containers.0.command.2)
	# Kubernetes reads $(VAR) in a command and reduces $$ to $, so psql got
	# `DO $` for apply.sql's `DO $$` and the Job never completed: every $ is
	# doubled, and the container sees the script byte for byte.
	assert (not (($raw | str replace --all '$$' '') | str contains '$')) "a single $ is expanded by Kubernetes"
	let rerun = ($raw | str replace --all '$$' '$')
	assert ($rerun | str contains "DO $$") "apply.sql keeps its PL/pgSQL dollar quotes"
	assert ($rerun | str contains "for step in graphile_worker airlock; do") $rerun
	assert ($rerun | str contains "SELECT 1 FROM pg_namespace WHERE nspname = '${step}'") $rerun
	# A script the program holds as applied bytes is history: its CREATE
	# SCHEMA, run again on a built database, failed the second release.
	assert ($rerun | str contains r#'case ' 016_mecha_actors.sql ' in *" ${f##*/} "*) continue ;; esac'#) $rerun
	assert ($yaml | str contains "name: sample-migrate")
	assert ($yaml | str contains "image: localhost:5001/sample-migrate:latest")
	assert ($yaml | str contains "value: schedule")
	# An app with no ledger migrations or reconciliation (no migrate service) runs no migrate Job.
	assert not ((render-manifests (resolve-app ($fixtures_dir | path join "minimal")).cue_path "k3d") | str contains "minimal-migrate")
	assert not ($yaml | str contains "postInitApplicationSQLRefs")
	# One credential for postgres: CloudNativePG's superuser and owner secret is
	# the one auth and the Jobs read.
	assert ($yaml | str contains "superuserSecret:\n    name: sample-db-postgres")
	assert not ($yaml | str contains "sample-db-app")
	# PostgREST logs in as authenticator, never postgres: it applies a token
	# role's statement_timeout only when that role is granted to its login.
	assert ($yaml | str contains "value: postgres://authenticator:$(AUTHENTICATOR_PASSWORD)@database:5432/sample")
	let authenticator = ($yaml | from yaml | where kind == "Cluster" | first | get spec.managed.roles | where name == "authenticator" | first)
	# The schema's own token roles, which the operator would otherwise revoke;
	# a fixed list named roles an app without auth never creates.
	assert equal $authenticator.inRoles (open ((resolve-app ($fixtures_dir | path join "sample")).cue_path | path dirname | path join .pronto cluster.json) | get tokenRoles)
	assert equal $authenticator.inRoles ["anon" "app_user" "service"]
	assert equal $authenticator.inherit false
	# The schema creates the roles it joins, never the bootstrap: one way for a
	# fresh database and one that gains a declared role alike.
	assert (($yaml | from yaml | where kind == "Cluster" | first | get spec.bootstrap.initdb.postInitSQL?) == null)
	# authenticator is reconciled when the database holds it as the spec says,
	# whatever an attempt made before the schema's roles stood could not do.
	assert (roles-reconciled {byStatus: {reconciled: [electric authenticator]}, cannotReconcile: {authenticator: ["role \"reader\" does not exist"]}})
	assert not (roles-reconciled {byStatus: {reconciled: [electric], pending-reconciliation: [authenticator]}})
	assert not (roles-reconciled {byStatus: {reconciled: [electric authenticator], pending-reconciliation: [electric]}})
	assert not (roles-reconciled {})
	# Enforcing CNIs: OTLP/HTTP to Jaeger, and the instance manager's API server.
	assert ($yaml | str contains "port: 4318")
	assert ($yaml | str contains "port: 6443")
	# One Service per component under its compose name; the database's on
	# CloudNativePG's current role label, routes only from the app's namespace.
	assert equal ($yaml | from yaml | where kind == "Service" | get metadata.name | sort) ["auth" "caddy" "crud" "database" "electric" "render"]
	assert ($yaml | str contains "cnpg.io/instanceRole: primary")
	assert not ($yaml | str contains "from: All")
	# caddy's tracing exports OTLP over gRPC, Deno over HTTP.
	assert ($yaml | str contains "name: PRONTO_TRACING\n              value: \"on\"")
	# Regression: behind the Gateway the door forwarded the Gateway's address,
	# so every reader shared one /e rate limit.
	assert ($yaml | str contains "name: PRONTO_TRUSTED_PROXIES\n              value: private_ranges")
	assert ($yaml | str contains "value: http://jaeger.observability.svc.cluster.local:4317")
	assert ($yaml | str contains "value: http://jaeger.observability.svc.cluster.local:4318")
}

def test_read_environment [] {
	print "test read-environment reads each target's registry and platform..."
	# A wrong field name here once went unnoticed behind a hard-coded registry.
	let local = (read-environment "k3d")
	# A host push can succeed while the node pulls from its own loopback.
	let resources = (open --raw ($k8s_dir | path join cluster.yaml) | from yaml)
	let registry = ($resources | where kind == Registry | first)
	let cluster = ($resources | where kind == Cluster | first)
	assert equal $cluster.product $local.name
	assert equal $cluster.registry $registry.name
	assert equal $local.registry $"localhost:($registry.port)"
	let mirrors = ($cluster.k3d.v1alpha5Simple.registries.config | from yaml | get mirrors)
	assert equal ($mirrors | get $local.registry | get endpoint) [$"http://($registry.name):5000"]
	assert equal $local.storageClass "local-path"
	assert equal (read-environment "eks" | get platform) "linux/amd64"
	assert equal (read-environment "aks" | get platform) "linux/amd64"
}

def test_crud_database_recovery [] {
	print "test a database outage neither restarts CRUD nor removes its retryable response from discovery..."
	let app = (resolve-app ($fixtures_dir | path join "sample"))
	let crud = (render-manifests $app.cue_path "k3d" | from yaml | where kind == "Deployment" and metadata.name == "sample-crud" | first | get spec.template.spec.containers | where name == "crud" | first)
	assert equal $crud.livenessProbe.httpGet {path: "/live", port: 3001}
	assert equal $crud.readinessProbe.httpGet {path: "/live", port: 3001}
	assert equal $crud.startupProbe {httpGet: {path: "/ready", port: 3001}, periodSeconds: 2, failureThreshold: 150}
}

def test_render_manifests_k3d [] {
	print "test render-manifests for k3d..."
	let app = (resolve-app ($fixtures_dir | path join "sample"))
	let yaml = (render-manifests $app.cue_path "k3d")

	let caddy = ($yaml | from yaml | where kind == "Deployment" and metadata.name == "sample-caddy" | first | get spec.template.spec.containers.0.env)
	assert equal ($caddy | where name == PRONTO_SSR | first | get value) "1"
	assert ($yaml | str contains "kind: Cluster")
	# Every service runs the app's own compose image: CloudNativePG's stock
	# postgres lacked the plv8 mecha's database image installs.
	for svc in ["database" "crud" "electric" "auth" "caddy" "render"] {
		assert ($yaml | str contains $"localhost:5001/sample-($svc):latest")
	}
	assert ($yaml | str contains "postgresUID: 999")
	# On a two-CPU machine a healthy database missed its probes for the default
	# 30 seconds and was restarted under the release's own verify.
	assert equal ($yaml | from yaml | where kind == Cluster | first | get spec.livenessProbeTimeout) 120

	# CloudNativePG refuses `latest` and a bare digest ("can't detect
	# upgrades"): a release names each image by the tag and digest it pushed.
	let digest = "sha256:" + ("0" | fill -c "0" -w 64)
	let data = (mktemp -t pushed.XXXXXX.json | str trim)
	let refs = {render: {tag: commit, repository: "registry.test:5000/ci/render", digest: $digest}}
	let pushed = ($refs | insert database {tag: "18", digest: $digest})
	{App: {render: {port: 8181}, image: {pushed: $pushed, pullSecret: "ci-pull"}}} | to json | save -f $data
	let pinned = (render-manifests $app.cue_path "k3d" --data $data)
	rm $data
	# A deployment can move the renderer off the image's default port.
	let render = ($pinned | from yaml | where kind == Deployment | where metadata.name == sample-render | first | get spec.template.spec.containers | where name == render | first)
	assert equal $render.image $"registry.test:5000/ci/render:commit@($digest)"
	assert equal ($pinned | from yaml | where kind == Cluster | first | get spec.imagePullSecrets) [{name: ci-pull}]
	assert not ($yaml | str contains "imagePullSecrets")
	for probe in [$render.startupProbe $render.readinessProbe $render.livenessProbe] {
		assert equal $probe.httpGet {path: "/health", port: 8181}
	}
	assert ($pinned | str contains $"imageName: localhost:5001/sample-database:18@($digest)")
	assert ($pinned | str contains "image: localhost:5001/sample-caddy:latest")
	assert ($yaml | str contains "image: localhost:5001/sample-caddy:latest")
	assert ($yaml | str contains "image: localhost:5001/sample-auth:latest")
	assert ($yaml | str contains "name: sample-auth-secrets")
	assert ($yaml | str contains "name: sample-crud")

	# A caller supplying a non-default CUE filename must render that file, not ./release.cue.
	let alt_cue = (($app.cue_path | path dirname) | path join "alt-release.cue")
	open --raw $app.cue_path | str replace 'name: "sample"' 'name: "sample-alt"' | save -f $alt_cue
	let alt_yaml = (try { render-manifests $alt_cue "k3d" } catch {|e| rm -f $alt_cue; error make {msg: $e.msg} })
	rm -f $alt_cue
	assert ($alt_yaml | str contains "name: sample-alt-crud")
	assert ($yaml | str contains "name: sample-auth")
	assert ($yaml | str contains "name: sample-caddy")
	assert ($yaml | str contains "name: sample-electric")
	assert ($yaml | str contains "kind: Gateway")
	assert ($yaml | str contains "kind: HTTPRoute")
	assert ($yaml | str contains "name: sample-gateway")
	assert ($yaml | str contains "name: sample-route")
	assert ($yaml | str contains "gatewayClassName: eg")
	assert ($yaml | str contains "certificateRefs:")
	assert ($yaml | str contains "- name: sample-tls")
	# Envoy Gateway merges every app's Gateway onto one hostPort proxy; listeners
	# scoped to the app's hostname are what keep two apps' :443 from conflicting.
	assert ($yaml | str contains "hostname: sample.localhost")
	assert ($yaml | str contains "value: https://sample.localhost")
	assert ($yaml | str contains "kind: NetworkPolicy")
	assert ($yaml | str contains "name: sample-caddy-netpol")
	assert ($yaml | str contains "name: sample-backends-netpol")
	assert ($yaml | str contains "name: sample-database-netpol")
	# Caddy proxies SSR routes to the short name `render`; without it every rendered page is a 502.
	assert ($yaml | str contains "image: localhost:5001/sample-render:latest")
	assert ($yaml | str contains "name: sample-render")
	assert ($yaml | str contains "name: render\n")

	let minimal = (resolve-app ($fixtures_dir | path join "minimal"))
	let minimal_yaml = (render-manifests $minimal.cue_path "k3d")
	assert ($minimal_yaml | str contains "kind: Cluster")
	assert ($minimal_yaml | str contains "name: minimal-db")
	assert ($minimal_yaml | str contains "name: minimal-auth-secrets")
	assert ($minimal_yaml | str contains "name: minimal-crud")
	assert ($minimal_yaml | str contains "name: minimal-electric")
	assert ($minimal_yaml | str contains "name: minimal-auth")
	assert ($minimal_yaml | str contains "name: minimal-caddy")
	assert ($minimal_yaml | str contains "name: minimal-gateway")
	assert ($minimal_yaml | str contains "name: minimal-route")
	assert ($minimal_yaml | str contains "gatewayClassName: eg")
	assert ($minimal_yaml | str contains "image: localhost:5001/minimal-caddy:latest")
	assert ($minimal_yaml | str contains "image: localhost:5001/minimal-auth:latest")
	assert ($minimal_yaml | str contains "certificateRefs:")
	assert ($minimal_yaml | str contains "- name: minimal-tls")
	assert ($minimal_yaml | str contains "hostname: minimal.localhost")
	assert not ($minimal_yaml | str contains "minimal-render")
	# Caddy dials short Service names (crud, auth, electric); two apps sharing a
	# namespace would route one app's traffic to the other's backends.
	assert not ($yaml | str contains "namespace: default")
	assert not ($minimal_yaml | str contains "namespace: default")
	assert ($yaml | str contains "namespace: sample")
	assert ($minimal_yaml | str contains "namespace: minimal")
}

def test_render_manifests_eks [] {
	print "test render-manifests for AWS EKS..."
	let app = (resolve-app ($fixtures_dir | path join "sample"))
	let yaml = (render-manifests $app.cue_path "eks")

	assert ($yaml | str contains "kind: Cluster")
	assert ($yaml | str contains "image: 123456789012.dkr.ecr.us-east-1.amazonaws.com/sample-caddy:latest")
	assert ($yaml | str contains "image: 123456789012.dkr.ecr.us-east-1.amazonaws.com/sample-auth:latest")
	assert ($yaml | str contains "kind: Gateway")
	assert ($yaml | str contains "kind: HTTPRoute")
	assert ($yaml | str contains "gatewayClassName: amazon-vpc-lattice")
	assert not ($yaml | str contains "livenessProbeTimeout")
	assert ($yaml | str contains "- sample.eks.internal.net")

	let minimal = (resolve-app ($fixtures_dir | path join "minimal"))
	let minimal_yaml = (render-manifests $minimal.cue_path "eks")
	assert ($minimal_yaml | str contains "image: 123456789012.dkr.ecr.us-east-1.amazonaws.com/minimal-caddy:latest")
	assert ($minimal_yaml | str contains "gatewayClassName: amazon-vpc-lattice")
	assert ($minimal_yaml | str contains "- minimal.eks.internal.net")
}

def test_render_manifests_aks [] {
	print "test render-manifests for Azure AKS..."
	let app = (resolve-app ($fixtures_dir | path join "sample"))
	let yaml = (render-manifests $app.cue_path "aks")

	assert ($yaml | str contains "kind: Cluster")
	assert ($yaml | str contains "image: myacr.azurecr.io/sample-caddy:latest")
	assert ($yaml | str contains "image: myacr.azurecr.io/sample-auth:latest")
	assert ($yaml | str contains "kind: Gateway")
	assert ($yaml | str contains "kind: HTTPRoute")
	assert ($yaml | str contains "gatewayClassName: azure-alb-external")
	assert ($yaml | str contains "- sample.aks.internal.net")
}

def test_pods_hand_over [] {
	print "test a replaced pod keeps serving while the mesh learns of its successor..."
	let app = (resolve-app ($fixtures_dir | path join "sample"))
	let docs = (render-manifests $app.cue_path "k3d" | from yaml | where kind == "Deployment")
	let crud = (fresh-schema-runtime ($docs | where metadata.name == sample-crud | first | to yaml) | from yaml)
	assert equal ($crud.spec.template.spec.containers | where name == crud | first | get startupProbe.httpGet.path) "/ready"
	# render's daprd waits on render's port, and render waits on its daprd for
	# its first reads: render listens first, and only a start probe that
	# outlasts render's own wait for its door keeps liveness off it till then
	# (it crash-looped under liveness alone).
	let render = ($docs | where metadata.name == sample-render | first | get spec.template.spec.containers | where name == render | first)
	let start = ($render.env | where name == DOOR_START_MS | first | get value | into int)
	assert equal $render.startupProbe.httpGet.path "/health"
	assert (($render.startupProbe.periodSeconds * $render.startupProbe.failureThreshold * 1000) > $start)
	for c in ["crud" "electric" "auth" "caddy" "render"] {
		let d = ($docs | where metadata.name == $"sample-($c)" | first)
		assert equal ($d.spec.template.spec.containers | where name == $c | first | get lifecycle.preStop.sleep.seconds) 15 $"($c) pauses before it stops"
		assert equal ($d.spec.template.metadata.annotations | get "dapr.io/block-shutdown-duration") "20s" $"($c)'s sidecar outlasts the pause"
	}
}

def test_dapr_annotations [] {
	print "test every pod joins the dapr mesh and caddy dials through its sidecar..."
	let app = (resolve-app ($fixtures_dir | path join "sample"))
	let yaml = (render-manifests $app.cue_path "k3d")

	# Caddy's Caddyfile names upstreams by app id (dapr-app-id), the same short
	# names compose uses, so ids carry no app prefix; namespaces keep apps apart.
	for id in ["crud" "auth" "electric" "caddy" "render"] {
		assert ($yaml | str contains $"dapr.io/app-id: ($id)\n")
	}
	assert ($yaml | str contains "dapr.io/config: sample-dapr-config")
	# A door hatch is dialed like the cluster's own services.
	for up in ["CRUD" "AUTH" "ELECTRIC" "TICKER" "RCLONE_S3" "IMGPROXY" "RENDER" "PRINT_COMMERCE"] {
		assert ($yaml | str contains $"name: PRONTO_UPSTREAM_($up)\n              value: localhost:3500")
	}
	assert ($yaml | str contains "value: http://localhost:3500/v1.0/invoke/caddy/method")
	assert ($yaml | str contains "name: OTEL_DENO")
	assert ($yaml | str contains "kind: Configuration")
	assert ($yaml | str contains "endpointAddress: jaeger.observability.svc.cluster.local:4317")
	# Sidecars reach each other on daprd's internal gRPC port.
	assert ($yaml | str contains "port: 50002")
	assert ($yaml | str contains "kubernetes.io/metadata.name: dapr-system")
}


def test_timeout_budget_nests [] {
	print "test the timeouts nest, and every hop takes its bound from resilience..."
	let budget_dir = ($pronto_dir | path join "resilience")
	let resilience = (do { cd $budget_dir; cue export . -e resilience --out json } | from json)
	let budget = $resilience.timeouts
	let objects = (render-manifests (resolve-app ($fixtures_dir | path join "sample")).cue_path "k3d" | from yaml)
	let route = ($objects | where kind == "HTTPRoute" | first | get spec.rules | each {|r| [($r.matches | first | get path.value) $r.timeouts.request] } | into record)
	assert equal $route {"/": $"($budget.gateway.default)s", "/electric/": $"($budget.gateway.electric)s"}
	let resiliency = ($objects | where kind == "Resiliency" | first | get spec)
	# Regression: daprd reads its policies as it starts, so an upgrade that moved
	# only the Resiliency left every running sidecar on the old ones.
	let digests = {|app| render-manifests (resolve-app ($fixtures_dir | path join $app)).cue_path "k3d" | from yaml | where kind == "Deployment" | get spec.template.metadata.annotations? | compact | where {|a| $a."dapr.io/app-id"? in [crud auth electric caddy render] } | get "pronto.dev/resiliency-digest" | uniq }
	assert equal (do $digests sample | length) 1
	assert not equal (do $digests sample) (do $digests events)
	# Each app is named with nothing under it. Named, because daprd replays a
	# call up to three times to an app no policy names, a write too.
	# No timeout: under one, a client leaving as its answer starts panics daprd
	# (dapr/dapr#10371) and every call through that pod answers 502 until it
	# restarts. No breaker: Dapr 1.14 counts every answer outside 200-399 as a
	# failure, so one opened on clients' 401s and shapes' 409s.
	assert equal $resiliency.policies {}
	assert equal ($resiliency.targets.apps | transpose id policy | sort-by id) ([auth caddy crud electric print-commerce render] | each {|id| {id: $id, policy: {}} })
	assert equal ($objects | where kind == "BackendTrafficPolicy" | first | get spec.circuitBreaker) $resilience.gateway
	assert equal ($objects | where kind == "BackendTrafficPolicy" | first | get spec.targetRefs.0.name) "sample-route"
	# Caddy names hops; the numbers are the budget's alone.
	let caddyfile = (open ($pronto_dir | path join "assets" "Caddyfile"))
	assert not ($caddyfile | str contains "_timeout ")
	# The render, hatch and events hops are emitted per app (emit.cue), not in the asset.
	assert equal ($caddyfile | parse --regex '(?m)^\s*import bounded-(?<hop>[a-z]+)$' | get hop | uniq | sort) ($budget.door | columns | where $it not-in ["render" "hatch" "events"] | sort)
	# A budget that does not nest is refused, not deployed: caddy's bound under
	# the statement it waits on, and a gateway bound under Electric's gate plus
	# Electric, which run one after the other on the same request.
	for broken in [
		{bound: ($budget | update door.crud $budget.statement.service), names: "door.crud"}
		{bound: ($budget | update gateway.electric ($budget.door.electric + 1)), names: "gateway.electric"}
	] {
		let tmp = (mktemp --suffix .json)
		{timeouts: $broken.bound, gateway: $resilience.gateway} | to json | save -f $tmp
		let refused = (do { cd $budget_dir; cue vet -d "#Resilience" . $tmp } | complete)
		rm $tmp
		assert ($refused.exit_code != 0)
		assert ($refused.stderr | str contains $broken.names)
	}
}

def test_external_secrets_manifests [] {
	print "test external secrets manifest emitted when externalSecrets.enabled is true..."
	let data = (mktemp -t external-secrets.XXXXXX.json | str trim)
	{App: {externalSecrets: {enabled: true}}} | to json | save -f $data
	let yaml = (render-manifests (resolve-app ($fixtures_dir | path join "minimal")).cue_path "k3d" --data $data)
	rm $data

	assert ($yaml | str contains "kind: ExternalSecret")
	assert ($yaml | str contains "name: minimal-auth-secrets")
	assert ($yaml | str contains "key: minimal/PGRST_JWT_SECRET")
	assert ($yaml | str contains "key: minimal/ELECTRIC_SECRET")
	assert ($yaml | str contains "key: minimal/ELECTRIC_PASSWORD")
	assert not ($yaml | str contains "kind: Password")

	# Without a store, ESO generates each secret once in-cluster; no value is a
	# literal in the spec, which once shipped electric:electric on a BYPASSRLS role.
	let app = (resolve-app ($fixtures_dir | path join "sample"))
	let k3d_yaml = (render-manifests $app.cue_path "k3d")
	assert ($k3d_yaml | str contains "kind: Password")
	assert ($k3d_yaml | str contains "name: sample-electric-password")
	assert ($k3d_yaml | str contains "type: kubernetes.io/basic-auth")
	assert ($k3d_yaml | str contains "passwordSecret:\n          name: sample-electric-db")
	assert ($k3d_yaml | str contains "postgresql://electric:$(ELECTRIC_PASSWORD)@database")
	assert not ($k3d_yaml | str contains "electric:electric")
	assert not ($k3d_yaml | str contains "please-override")
}

def test_observability_manifests [] {
	print "test observability stack CUE definitions export correctly..."
	let obs_cue = ($k8s_dir | path join "observability" "observability.cue")
	let yaml = (cue export --expression '(#ObservabilityStack & {domainSuffix: "localhost"}).manifests' --out text $obs_cue)

	assert ($yaml | str contains "name: vmsingle")
	assert ($yaml | str contains "image: docker.io/victoriametrics/victoria-metrics:v1.106.1@sha256:54b283129634239db62798fd8d92e8d8d4372a0b114e72967eb233dbb264ff53")
	assert ($yaml | str contains "name: jaeger")
	assert ($yaml | str contains "image: docker.io/jaegertracing/all-in-one:1.64.0@sha256:7e9591218e7ddd51e568ef892e3ea190ae420ecf97c4d718910a3f57e076c216")
	assert ($yaml | str contains "name: vector")
	assert ($yaml | str contains "image: docker.io/timberio/vector:0.43.0-alpine@sha256:7bcb75f71f93d312d928182e6a07f6df14a18d030785bb3197ac01128bd287a3")
	assert ($yaml | str contains "name: telemetry-route")
	assert ($yaml | str contains "parentRefs:\n    - name: telemetry")
	assert ($yaml | str contains "hostname: telemetry.localhost")
	assert ($yaml | str contains "value: /vmui")
	assert ($yaml | str contains "value: /jaeger")
	assert ($yaml | str contains "name: observability-netpol")
}

def test_fetch_verified_checksum_mismatch [] {
	print "test fetch-verified throws loud error on sha256 mismatch..."
	deno run --no-config --allow-net=127.0.0.1 --allow-run=nu ($fixtures_dir | path join "checksum-mismatch.ts") ($k8s_dir | path join "release.nu")
}

def test_fetch_verified_cache_hit [] {
	print "test fetch-verified reuses cached verified file..."
	let cache_dir = (get-operator-cache-dir)
	mkdir $cache_dir

	let test_content = "apiVersion: v1\nkind: Namespace\nmetadata:\n  name: test-cache\n"
	let test_hash = ($test_content | hash sha256)
	let test_file = ($cache_dir | path join "test-cache-hit.yaml")
	$test_content | save -f -r $test_file

	let entry = {
		name: "test-cache-hit"
		url: "https://example.invalid/not-called"
		checksum: $"sha256:($test_hash)"
	}

	# Should succeed without hitting the network because cached hash matches
	let resolved = (fetch-verified $entry)
	assert equal $resolved $test_file
	rm -f $test_file
}

def test_release_k8s_dry_run_cli [] {
	print "test release.nu --dry-run prints manifests without cluster mutation..."
	let res = (do { nu ($k8s_dir | path join "release.nu") --dry-run --app ($fixtures_dir | path join "sample") --name sample } | complete)

	assert equal $res.exit_code 0
	assert ($res.stdout | str contains "kind: Service")
	assert ($res.stdout | str contains "kind: Deployment")
	assert ($res.stdout | str contains "kind: Gateway")
	assert ($res.stdout | str contains "kind: HTTPRoute")
	assert ($res.stdout | str contains "localhost:5001/sample-caddy:latest")
}

def test_release_nu_k8s_platform_cli [] {
	print "test release.nu --dry-run -e eks renders EKS manifests..."
	let res = (do {
		cd ($fixtures_dir | path join "sample")
		nu ($k8s_dir | path join "release.nu") --dry-run -e eks --name sample
	} | complete)

	assert equal $res.exit_code 0
	assert ($res.stdout | str contains "image: 123456789012.dkr.ecr.us-east-1.amazonaws.com/sample-caddy:latest")
	assert ($res.stdout | str contains "gatewayClassName: amazon-vpc-lattice")
}

def test_cloud_release_refused [] {
	print "test a cloud release that would deploy is refused before touching anything..."
	# The k3d path alone provisions operators, observability and TLS; an EKS
	# release once went ahead without them.
	let res = (do { nu ($k8s_dir | path join "release.nu") --app ($fixtures_dir | path join "sample") --name sample -e eks } | complete)
	assert ($res.exit_code != 0)
	assert ($res.stderr | str contains "release to eks is not implemented")
}


def test_native_runtime [] {
	print "test native CDC services persist state and never deploy compose credentials..."
	let app = (resolve-app ($fixtures_dir | path join native))
	let compose = (open ($app.dir | path join compose.yaml))
	let runtime = (runtime-services $compose)
	let native_only = (runtime-services ($compose | upsert services.conduit.scale 1) {hostOnlyServices: [conduit mesh-events redis transform]})
	assert equal ($native_only | columns | sort) [compute risingwave]
	assert equal $runtime.compute.databaseEnvironment [DATABASE_URL]
	assert equal $runtime.risingwave.databaseEnvironment []
	assert not (($runtime | to json) | str contains "dev-password")
	for target in [k3d gke] {
		let rendered = (render-manifests $app.cue_path $target)
		assert not ($rendered | str contains "dev-password")
		let deployments = ($rendered | from yaml | where kind == Deployment)
		for service in [{name: compute, database: DATABASE_URL}] {
			let variables = ($deployments | where metadata.name == $"native-($service.name)" | first | get spec.template.spec.containers.0.env)
			let password = ($variables | where name == PGPASSWORD | first)
			assert equal $password.valueFrom.secretKeyRef {name: native-db-postgres, key: password}
			assert ($password.value? == null)
			assert equal ($variables | where name == $service.database | first | get value) 'postgresql://postgres:$(PGPASSWORD)@database:5432/native?sslmode=disable'
		}
	}
	let rendered = (render-manifests $app.cue_path k3d)
	let docs = ($rendered | from yaml)
	assert not ($rendered | str contains "dev-password")
	assert not ($rendered | str contains "dev-token")
	let deployments = ($docs | where kind == "Deployment")
	for name in [compute risingwave conduit redis mesh-events transform] {
		let spec = ($deployments | where metadata.name == $"native-($name)" | first | get spec)
		assert equal $spec.replicas 1
		assert equal $spec.strategy.type "Recreate"
	}
	assert equal ($docs | where kind == "PersistentVolumeClaim" | get metadata.name | sort) [native-redis]
	let sub_cm = ($docs | where kind == "ConfigMap" and metadata.name == "native-mesh-events-subscriptions" | first)
	let retry_yaml = $sub_cm.data."retry.yaml"
	assert ($retry_yaml | str contains "kind: Subscription")
	assert ($retry_yaml | str contains "topic: native-totals-retry")
	assert ($retry_yaml | str contains "default: /native-totals/replay")
	assert ($retry_yaml | str contains "deadLetterTopic: native-totals-dead")
	assert ($retry_yaml | str contains "scopes:\n  - mechaed")
	let mesh_events = ($deployments | where metadata.name == native-mesh-events | first)
	assert (($mesh_events.spec.template.metadata.annotations."checksum/subscriptions"? | default "") | is-not-empty)
	assert equal $mesh_events.spec.template.spec.volumes.0 {name: subscriptions, configMap: {name: native-mesh-events-subscriptions}}
	assert equal $mesh_events.spec.template.spec.containers.0.volumeMounts.0 {name: subscriptions, mountPath: /mesh-events/subscriptions, readOnly: true}
	assert equal ($mesh_events.spec.template.spec.containers.0.env | where name == MESH_SUBSCRIPTIONS_DIR | first | get value) /mesh-events/subscriptions
	assert equal ($mesh_events.spec.template.spec.containers.0.env | where name == MESH_APP_ADDRESS | first | get value) transform
	assert equal ($mesh_events.spec.template.spec.containers.0.env | where name == MESH_APP_PORT | first | get value) "4195"
	let transform = ($deployments | where metadata.name == native-transform | first | get spec.template.spec.containers.0)
	assert equal ($transform.env | where name == CDC_RETRY_GROUPS | first | get value) '["native-totals"]'
	assert equal ($transform.env | where name == CDC_REPLAY_PORT | first | get value) "4195"
	assert equal $transform.ports.0.containerPort 4195
	let transform_svc = ($docs | where kind == "Service" and metadata.name == "transform" | first)
	assert equal $transform_svc.spec.ports.0.port 4195
	let rw_pod = ($deployments | where metadata.name == native-risingwave | first | get spec.template.spec)
	assert equal $rw_pod.volumes [{name: state, emptyDir: {}}]
	let rw_container = $rw_pod.containers.0
	assert equal $rw_container.volumeMounts [{name: state, mountPath: /root/.risingwave}]
	assert equal $rw_container.args ["standalone" "--config-path" "/etc/risingwave/risingwave.toml" "--meta-opts=--listen-addr 127.0.0.1:5690 --advertise-addr 127.0.0.1:5690 --backend sqlite --sql-endpoint /root/.risingwave/metadata.db --state-store hummock+fs:///root/.risingwave/state_store --data-directory hummock_001" "--compute-opts=--listen-addr 127.0.0.1:5688 --meta-address http://127.0.0.1:5690 --total-memory-bytes 1879048192 --role both --parallelism 1" "--frontend-opts=--listen-addr 0.0.0.0:4566 --meta-addr http://127.0.0.1:5690 --frontend-total-memory-bytes 268435456" "--compactor-opts=--listen-addr 127.0.0.1:6660 --meta-address http://127.0.0.1:5690 --compactor-total-memory-bytes 1073741824 --compactor-meta-cache-memory-bytes 67108864 --compaction-worker-threads-number 1"]
	assert equal ($rw_container.env | where name == JAVA_TOOL_OPTIONS | first | get value) "-Xmx512m"
	assert equal ($rw_container.env | where name == ENABLE_TELEMETRY | first | get value) "false"
	let compute_wait = ($deployments | where metadata.name == native-compute | first | get spec.template.spec.initContainers.0)
	assert equal $compute_wait.name wait-risingwave
	assert equal ($compute_wait.env | where name == PGPORT | first | get value) "4566"
	assert equal ($deployments | where metadata.name == native-auth | first | get spec.template.spec.initContainers.0.name) wait-database
	let compute_container = ($deployments | where metadata.name == native-compute | first | get spec.template.spec.containers.0)
	assert ($compute_container.volumeMounts? == null)
	let rw_netpol = ($docs | where kind == "NetworkPolicy" and metadata.name == "native-risingwave" | first | get spec.ingress.0)
	assert equal $rw_netpol.from.0.podSelector.matchLabels."app.kubernetes.io/component" "compute"
	let compute = ($deployments | where metadata.name == native-compute | first | get spec.template.spec.containers.0.env)
	assert equal ($compute | where name == SERVICE_JWT | first | get valueFrom.secretKeyRef.name) native-service-token
	assert equal ($compute | where name == RISINGWAVE_URL | first | get value) "http://risingwave:4566"
	let conduit = ($deployments | where metadata.name == native-conduit | first | get spec.template.spec.containers.0.env)
	assert equal ($conduit | where name == CONDUIT_DB_TYPE | first | get value) postgres
	assert equal ($conduit | where name == CONDUIT_DB_POSTGRES_CONNECTION_STRING | first | get value) '$(DATABASE_URL)'
	assert equal ($docs | where kind == Cluster | first | get spec.postgresql.parameters.max_replication_slots) "128"
	assert equal ($docs | where kind == Cluster | first | get spec.postgresql.parameters.max_slot_wal_keep_size) "1GB"
	let redis = ($deployments | where metadata.name == native-redis | first | get spec.template.spec.containers.0)
	assert equal $redis.args ["redis-server" "--appendonly" "yes" "--appendfsync" "always" "--aof-load-corrupt-tail-max-size" "65536" "--maxmemory" "$(REDIS_MAXMEMORY)" "--maxmemory-policy" "noeviction"]
	assert equal ($redis.env | where name == REDIS_MAXMEMORY | first | get value) "256mb"
	let refused = (try { runtime-services {services: {compute: {environment: {DUCKSTREAM_ENGINE: duckdb-snapshot}}}}; false } catch { true })
	assert $refused
	let gcp = (do { nu ($pronto_dir | path join gcp release.nu) --dry-run --app $app.dir --name native } | complete)
	assert equal $gcp.exit_code 0
	assert ($gcp.stdout | str contains "us-central1-docker.pkg.dev/test-project/pronto/native-compute:latest")
	assert ($gcp.stdout | str contains "storageClassName: standard-rwo")
	assert ($gcp.stdout | str contains "kind: PersistentVolumeClaim")
	assert ($gcp.stdout | str contains "native-mesh-events-subscriptions")
	assert ($gcp.stdout | str contains "CDC_RETRY_GROUPS")
	assert ($gcp.stdout | str contains "MESH_SUBSCRIPTIONS_DIR")
}


# Regression: the release deployed Vector and the lake writer and waited on
# neither, so a writer in CrashLoopBackOff or a Vector without the daprd that
# caddy's /e dials through still reported success.
def test_events_rollouts [] {
	print "test a release with events waits on Vector, meshed, and the lake writer..."
	let with = (rollouts ["ticker" "compute"] false true)
	assert equal $with.meshed ["crud" "electric" "auth" "caddy" "ticker" "vector"]
	assert equal $with.bare ["lake"]
	let without = (rollouts [] true false)
	assert equal $without {meshed: ["crud" "electric" "auth" "caddy" "render"], bare: []}
}

def test_events_manifests [] {
	print "test an app with events runs Vector behind caddy's sidecar and one lake writer on a volume..."
	let app = (resolve-app ($fixtures_dir | path join events))
	let rendered = (render-manifests $app.cue_path k3d)
	assert not ($rendered | str contains "dev-password")
	let docs = ($rendered | from yaml)
	let deployment = {|name| $docs | where kind == Deployment and metadata.name == $name | first }
	let vector = (do $deployment events-vector)
	assert equal $vector.spec.template.metadata.annotations."dapr.io/app-id" vector
	assert equal $vector.spec.template.metadata.annotations."dapr.io/app-port" "8686"
	let lake = (do $deployment events-lake)
	# One writer: a second would maintain the lake beside the first.
	assert equal $lake.spec.replicas 1
	assert equal $lake.spec.strategy.type Recreate
	let writer = $lake.spec.template.spec.containers.0
	let vars = ($writer.env | reduce -f {} {|e, acc| $acc | insert $e.name ($e.value? | default $e.valueFrom?) })
	# Its own login, whose password libpq reads from PGPASSWORD and no URI holds.
	assert equal $vars.PGPASSWORD {secretKeyRef: {name: events-lake-db, key: password}}
	assert equal $vars.LAKE_CATALOG 'postgresql://lake@database:5432/lake'
	let cluster = ($docs | where kind == Cluster | first | get spec)
	assert equal ($cluster.managed.roles | where name == lake | first) {name: lake, ensure: present, login: true, passwordSecret: {name: events-lake-db}}
	assert equal ($docs | where kind == ExternalSecret and metadata.name == events-lake-db | first | get spec.target.template.data.username) lake
	let migrate = ($docs | where kind == Job and metadata.name == events-migrate | first | get spec.template.spec.containers.0.env)
	assert equal ($migrate | where name == LAKE_PASSWORD | first | get valueFrom.secretKeyRef) {name: events-lake-db, key: password}
	assert equal [$vars.LAKE_DATA $vars.LAKE_MAINTAIN_EVERY $vars.LAKE_RETAIN_SNAPSHOTS] [/lake/data "300" "86400"]
	assert equal $writer.volumeMounts.0 {name: data, mountPath: /lake/data}
	assert equal $lake.spec.template.spec.volumes.0 {name: data, persistentVolumeClaim: {claimName: events-lake}}
	# Its health reads the catalog behind maintenance: readiness alone, and patient.
	assert ($writer.livenessProbe? == null)
	assert ($writer.readinessProbe.timeoutSeconds >= 30)
	assert equal ($docs | where kind == PersistentVolumeClaim | get metadata.name) [events-lake]
	let caddy = (do $deployment events-caddy | get spec.template.spec.containers.0.env)
	assert equal ($caddy | where name == PRONTO_UPSTREAM_EVENTS | first | get value) "localhost:3500"
	let resiliency = ($docs | where kind == Resiliency | first | get spec)
	assert equal $resiliency.targets.apps.vector {}
	let policy = {|name| $docs | where kind == NetworkPolicy and metadata.name == $name | first | get spec }
	let lake_policy = (do $policy events-lake)
	assert equal $lake_policy.ingress.0.from.0.podSelector.matchLabels."app.kubernetes.io/component" vector
	assert equal $lake_policy.ingress.0.ports.0.port 8700
	assert equal (do $policy events-vector | get egress | where {|r| ($r.to?.0?.podSelector?.matchLabels?."app.kubernetes.io/component"? | default "") == lake } | first | get ports.0.port) 8700
	# Regression: every pod of the app reached Vector's sidecar, past the door's
	# 64 KB bound; caddy's alone does.
	assert equal (do $policy events-vector | get ingress.0.from.0.podSelector.matchLabels."app.kubernetes.io/component") caddy

	print "test an app without events renders none of it..."
	let sample = (render-manifests (resolve-app ($fixtures_dir | path join sample)).cue_path k3d)
	for word in [vector lake PRONTO_UPSTREAM_EVENTS "events:"] {
		assert not ($sample | str contains $word)
	}
}

# Regression: the migrate Job took compose's migrate environment whole, so a
# production lake role got compose's development password, and lake_reader
# would have too. The release states the database and the lake's secret; the
# reader's password waits for a release that runs one.
def test_migrate_env [] {
	print "test the migrate Job takes none of compose's development passwords..."
	let compose = {services: {migrate: {environment: {
		DATABASE_URL: "postgres://postgres:postgres@database:5432/app"
		LAKE_PASSWORD: "dev-lake-password"
		LAKE_READER_PASSWORD: "dev-lake-reader-password"
		REQUIRED_TABLES: "schedule"
	}}}}
	assert equal (migrate-env $compose) {REQUIRED_TABLES: "schedule"}
	assert equal (migrate-env {services: {migrate: {}}}) {}
}

# The fixture's compose project, facts and configuration, released as its
# k8s deployment: an effect through an origin, one through a container
# bridge, one through an isolate bridge, one through a bridge only docker
# runs, and one through an origin the deployment's environment names.
def effects-manifests [--data: record]: nothing -> list {
	$env.PRONTO_DEPLOYMENT = "k8s"
	let app = (resolve-app ($fixtures_dir | path join effects))
	if $data == null { return (render-manifests $app.cue_path k3d | from yaml) }
	let file = (mktemp -t effects.XXXXXX.json | str trim)
	{App: $data} | to json | save -f $file
	let yaml = (render-manifests $app.cue_path k3d --data $file)
	rm $file
	$yaml | from yaml
}

# Codex on stage 4: the generated rule set the deployment's domain as the
# verb's argument, which the k8s release ignored, so it served the old host
# while verify checked the new one.
def test_deployment_domain [] {
	print "test a deployment's domain is its gateway's host..."
	$env.PRONTO_DEPLOYMENT = "hosted"
	let app = (resolve-app ($fixtures_dir | path join effects))
	let docs = (render-manifests $app.cue_path k3d | from yaml)
	assert equal ($docs | where kind == Gateway | first | get spec.listeners.0.hostname) "effects.example.test"
	print "  ok"
}

# Both k8s deployments of one app released into App.namespace, App.name's:
# the second over the first. Each runs as its own name now, its namespace and
# every resource apart from the other's.
def test_two_deployments [] {
	print "test two k8s deployments render disjoint namespaces and resources..."
	let cue_path = ($fixtures_dir | path join effects release.cue)
	let render = {|deployment, name| with-env {PRONTO_DEPLOYMENT: $deployment} { render-manifests $cue_path k3d --name $name } | from yaml }
	let production = (do $render k8s effects)
	let sandbox = (do $render hosted effects-hosted)
	let placed = {|docs| $docs | each {|d| $"($d.metadata.namespace? | default '')/($d.kind)/($d.metadata.name)" } }
	let namespaces = {|docs| $docs | where kind == Namespace | get metadata.name }
	assert equal (do $namespaces $production) [effects]
	assert equal (do $namespaces $sandbox) [effects-hosted]
	let shared = (do $placed $production | where {|p| $p in (do $placed $sandbox) })
	assert equal $shared [] $"both deployments render ($shared | str join ', ')"
	assert ($sandbox | where kind == Deployment | all {|d| $d.metadata.name starts-with "effects-hosted-" and $d.metadata.namespace == "effects-hosted" })
	assert equal ($sandbox | where kind == Gateway | first | get spec.listeners.0.hostname) "effects.example.test"
	assert equal ($production | where kind == Gateway | first | get spec.listeners.0.hostname) "effects.localhost"
	# Codex: a release.cue stating App.namespace put both in it, where each
	# answered the other's fixed Dapr app ids.
	let file = (mktemp -t effects.XXXXXX.json | str trim)
	{App: {namespace: shop}} | to json | save -f $file
	let stated = (try { with-env {PRONTO_DEPLOYMENT: hosted} { render-manifests $cue_path k3d --name effects-hosted --data $file }; "" } catch {|e| $e.msg })
	rm $file
	assert ($stated | str contains "App.namespace: conflicting values") $stated
	# Codex: told hosted by PRONTO_DEPLOYMENT and production's name, a release
	# deployed into production's namespace what hosted's section configures.
	let crossed = (try { with-env {PRONTO_DEPLOYMENT: hosted} { render-manifests $cue_path k3d --name effects }; "" } catch {|e| $e.msg })
	assert ($crossed | str contains "PRONTO_DEPLOYMENT names hosted, which runs as effects-hosted, and the release is told effects") $crossed
	print "  ok"
}

def test_airlock_manifests [] {
	print "test the airlock, its daprd and its bridges run compose's images as the released deployment..."
	let docs = (effects-manifests)
	let deployment = {|name| $docs | where kind == Deployment and metadata.name == $name | first | get spec.template }
	# The daprd is its own pod on compose's image, never the airlock's sidecar,
	# told the deployment whose section it renders its endpoints from.
	let mesh = (do $deployment effects-airlock-mesh)
	assert (($mesh.metadata.annotations? | default {} | columns | where {|a| $a starts-with "dapr.io/" }) | is-empty)
	assert equal ($mesh.spec.containers | length) 1
	assert equal $mesh.spec.containers.0.image "localhost:5001/effects-airlock-mesh:latest"
	assert ($docs | where kind == ConfigMap | is-empty)
	let mesh_vars = $mesh.spec.containers.0.env
	assert equal ($mesh_vars | where name == PRONTO_DEPLOYMENT | first | get value) k8s
	# The origin its section references is handed the daprd alone, from the
	# Secret; the airlock gets its effects' keys.
	assert equal ($mesh_vars | where name == PRINTER_ORIGIN | first | get valueFrom.secretKeyRef) {name: effects-airlock, key: PRINTER_ORIGIN}
	assert ($mesh_vars | where name == ACQUIRER_KEY | is-empty)
	# The airlock runs compose's image, told its deployment, the door's origin
	# and the ledger's owner; its secrets are references.
	let airlock = (do $deployment effects-airlock)
	assert equal $airlock.spec.containers.0.image "localhost:5001/effects-airlock:latest"
	let vars = $airlock.spec.containers.0.env
	let value = {|name| $vars | where name == $name | first | get -o value }
	# k3d is where, not what: the airlock runs the deployment it is told.
	assert equal (do $value PRONTO_DEPLOYMENT) k8s
	assert ($vars | where name == PRINTER_ORIGIN | is-empty)
	assert equal (do $value ORIGIN) "https://effects.localhost"
	assert equal (do $value MESH_URL) "http://airlock-mesh:3500"
	assert equal (do $value AIRLOCK_DIR) /airlock
	assert equal (do $value DATABASE_URL) 'postgresql://postgres:$(PGPASSWORD)@database:5432/effects?sslmode=disable'
	assert equal ($vars | where name == PGPASSWORD | first | get valueFrom.secretKeyRef) {name: effects-db-postgres, key: password}
	assert equal ($vars | where name == ACQUIRER_KEY | first | get valueFrom.secretKeyRef) {name: effects-airlock, key: ACQUIRER_KEY}
	# The seal keys are references to the same Secret, the replaced one only
	# through a rotation; the airlock is never told it is the local stack's.
	assert equal ($vars | where name == AIRLOCK_SEAL_KEY | first | get valueFrom.secretKeyRef) {name: effects-airlock, key: AIRLOCK_SEAL_KEY}
	assert equal ($vars | where name == AIRLOCK_SEAL_KEY_PREVIOUS | first | get valueFrom.secretKeyRef) {name: effects-airlock, key: AIRLOCK_SEAL_KEY_PREVIOUS, optional: true}
	assert ($vars | where name == AIRLOCK_SEAL_DEV | is-empty)
	# A release's airlock, which refuses the development key by its id
	# however the release spells it, where the byte check above sees bytes.
	assert equal (do $value AIRLOCK_RELEASE) k8s
	let jobs = ($docs | where kind == Job | get metadata.name)
	assert equal $jobs [effects-initdb]
	# A bridge on k8s runs its container's image, a container bridge and an
	# isolate alike, under the container's name; the docker-only one does not.
	for b in [{c: echo, build: echo-appliance} {c: transport, build: transport-appliance}] {
		let spec = ($docs | where kind == Deployment and metadata.name == $"effects-bridge-($b.c)" | first | get spec)
		assert equal $spec.replicas 1 $"($b.c) stays up for the call that needs it"
		assert equal $spec.template.spec.containers.0.image $"localhost:5001/effects-($b.build):latest"
		assert equal $spec.template.spec.containers.0.envFrom [{secretRef: {name: $"effects-bridge-($b.c)", optional: true}}]
		assert equal $spec.template.spec.containers.0.readinessProbe.tcpSocket.port 8080
	}
	assert equal ($docs | where kind == Service | get metadata.name | where $it in [airlock airlock-mesh echo transport pdf] | sort) [airlock airlock-mesh echo transport]
	assert ($docs | where metadata.name == effects-pdf | is-empty)
	# The ticker's wake reaches the airlock as compose's does.
	let ticker = (do $deployment effects-ticker | get spec.containers.0.env | where name == WAKE_URLS | first | get value)
	assert equal $ticker "http://airlock:9997/healthz"
	# No value compose resolved for a secret, a bridge's environment or the
	# database lands in a manifest.
	let yaml = ($docs | to yaml)
	for leaked in [sk_live_from_the_environment tt_from_the_environment dev-password dev-token ZGV2LXNlYWwta2V5] {
		assert not ($yaml | str contains $leaked) $"($leaked) is in the manifests"
	}
	# A rotated secret rolls the airlock, and the daprd where a sink references
	# one: a read's cache does not know where an endpoint leads. A bridge's
	# environment rolls its pod.
	let digest = ("a" | fill -c "a" -w 64)
	let rolled = (effects-manifests --data {airlock: {secretDigest: $digest, bridges: {echo: {envDigest: $digest}}}})
	assert equal ($rolled | where kind == Deployment and metadata.name == effects-airlock | first | get spec.template.metadata.annotations."pronto.dev/airlock-secret-digest") $digest
	assert equal ($rolled | where kind == Deployment and metadata.name == effects-airlock-mesh | first | get spec.template.metadata.annotations."pronto.dev/airlock-secret-digest") $digest
	assert equal ($rolled | where kind == Deployment and metadata.name == effects-bridge-echo | first | get spec.template.metadata.annotations."pronto.dev/env-digest") $digest
}

def test_airlock_wall [] {
	print "test compose's networks are NetworkPolicies: the airlock reaches only its database and daprd..."
	let policies = (effects-manifests | where kind == NetworkPolicy)
	let policy = {|name| $policies | where metadata.name == $name | first | get spec }
	let component = {|c| {"app.kubernetes.io/component": $c, "app.kubernetes.io/name": effects} }
	let airlock = (do $policy effects-airlock)
	assert equal $airlock.policyTypes [Ingress Egress]
	# In: the ticker's wake alone. Out: DNS, the database and the daprd; no
	# address block, so nothing past the cluster.
	assert equal $airlock.ingress [{from: [{podSelector: {matchLabels: (do $component ticker)}}], ports: [{port: 9997, protocol: TCP}]}]
	assert equal ($airlock.egress | length) 3
	# DNS goes to the cluster's resolver alone: port 53 anywhere is a way out.
	let resolver = {namespaceSelector: {matchLabels: {"kubernetes.io/metadata.name": kube-system}}, podSelector: {matchLabels: {"k8s-app": kube-dns}}}
	for p in [effects-airlock effects-airlock-mesh effects-bridge-echo effects-bridge-transport] {
		assert equal ((do $policy $p).egress.0.to) [$resolver] $"($p)'s DNS goes past the cluster's resolver"
	}
	assert equal ($airlock.egress | skip 1 | get to | flatten | each {|t| $t.podSelector.matchLabels }) [{"cnpg.io/cluster": effects-db} (do $component airlock-mesh)]
	assert not (($airlock | to json) | str contains ipBlock)
	# The daprd: the airlock in; the bridges it calls, by port, and the world
	# but the cluster's own and the cloud's metadata addresses out.
	let mesh = (do $policy effects-airlock-mesh)
	assert equal $mesh.ingress [{from: [{podSelector: {matchLabels: (do $component airlock)}}], ports: [{port: 3500, protocol: TCP}]}]
	let peers = ($mesh.egress | skip 1 | get -o to | compact | flatten | where podSelector? != null | get podSelector.matchLabels."app.kubernetes.io/component")
	assert equal $peers [echo transport]
	let world = ($mesh.egress | last | get to)
	assert equal $world.0.ipBlock.cidr 0.0.0.0/0
	for internal in [10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10 127.0.0.0/8] {
		assert ($internal in $world.0.ipBlock.except) $"the daprd reaches ($internal)"
	}
	# Each bridge: the daprd in, the world out, and nothing of the cluster.
	for c in [echo transport] {
		let bridge = (do $policy $"effects-bridge-($c)")
		assert equal $bridge.ingress [{from: [{podSelector: {matchLabels: (do $component airlock-mesh)}}], ports: [{port: 8080, protocol: TCP}]}]
		assert equal ($bridge.egress | skip 1 | get -o to | compact | flatten | where podSelector? != null) []
		assert equal ($bridge.egress | last | get to) $world
	}
	# The app's own services admit its pods by name, a bridge's never: one
	# whose plugin holds it to its policy only once it runs has the database
	# and the services in reach until then. None of the three holds a token
	# for the API.
	let docs = (effects-manifests)
	let excluded = {matchLabels: {"app.kubernetes.io/name": effects}, matchExpressions: [{key: "pronto.dev/bridge", operator: DoesNotExist}]}
	# Nor does a rule open to every source, but the door's.
	for p in [effects-database-netpol effects-backends-netpol effects-ticker] {
		let open = ($docs | where kind == NetworkPolicy and metadata.name == $p | first | get spec.ingress | where {|r| ($r.from? | default []) | is-empty })
		assert equal $open [] $"($p) admits every source"
	}
	for p in [effects-database-netpol effects-backends-netpol effects-caddy-netpol effects-ticker] {
		let named = ($docs | where kind == NetworkPolicy and metadata.name == $p | first | get spec.ingress | get -o from | compact | flatten | where podSelector? == {matchLabels: {"app.kubernetes.io/name": effects}})
		assert equal $named [] $"($p) admits a bridge by the app's name"
		assert (($docs | where kind == NetworkPolicy and metadata.name == $p | first | get spec.ingress | get -o from | compact | flatten | where podSelector? == $excluded) | is-not-empty) $"($p) admits none of the app's pods by name"
	}
	for d in [effects-bridge-echo effects-bridge-transport] {
		assert equal ($docs | where kind == Deployment and metadata.name == $d | first | get spec.template.metadata.labels."pronto.dev/bridge") "true"
	}
	# A bridge's objects carry the label too, by which a later release removes
	# those of a bridge no longer on k8s.
	assert equal ($docs | where {|d| ($d.metadata.labels?."pronto.dev/bridge"? | default "") == "true" } | each {|d| $"($d.kind)/($d.metadata.name)" } | sort) [Deployment/effects-bridge-echo Deployment/effects-bridge-transport NetworkPolicy/effects-bridge-echo NetworkPolicy/effects-bridge-transport Service/echo Service/transport]
	assert equal (opaque-secret effects-bridge-echo effects {} --labels {"pronto.dev/bridge": "true"} | get metadata.labels) {"pronto.dev/bridge": "true"}
	assert ("labels" not-in (opaque-secret effects-airlock effects {} | get metadata))
	for d in [effects-airlock effects-airlock-mesh effects-bridge-echo effects-bridge-transport] {
		assert equal ($docs | where kind == Deployment and metadata.name == $d | first | get spec.template.spec.automountServiceAccountToken) false $"($d) holds a token for the API"
	}
	# The cluster's own addresses, by family, which may be public.
	let addresses = [203.0.113.7/32 198.51.100.0/24 2001:db8::7/128]
	let read = (effects-manifests --data {airlock: {clusterAddresses: $addresses, resolvers: [169.254.20.10/32]}} | where kind == NetworkPolicy)
	# DNS also goes to the resolver the kubelets name, a node-local cache's.
	for p in [effects-airlock effects-airlock-mesh effects-bridge-echo effects-bridge-transport] {
		assert equal ($read | where metadata.name == $p | first | get spec.egress.0.to) [$resolver {ipBlock: {cidr: 169.254.20.10/32}}]
	}
	for p in [effects-airlock-mesh effects-bridge-echo effects-bridge-transport] {
		let world = ($read | where metadata.name == $p | first | get spec.egress | last | get to)
		assert equal ($world.0.ipBlock.except | last 2) [203.0.113.7/32 198.51.100.0/24] $"($p) reaches the cluster's public IPv4 addresses"
		assert equal ($world.1.ipBlock.except | last) 2001:db8::7/128 $"($p) reaches the cluster's public IPv6 addresses"
	}
}

def test_wall_probes [] {
	print "test the wall is certified by probes standing as the airlock and its daprd, with the world as the control..."
	# A pod address outside every private range and every node's pod range is
	# one the release cannot keep the daprd and bridges from.
	let pods = [
		{spec: {}, status: {podIPs: [{ip: 10.244.0.7}]}}
		{spec: {}, status: {podIPs: [{ip: 203.0.113.40} {ip: "2001:db8:1::9"}]}}
		{spec: {}, status: {podIPs: [{ip: "2001:db8:2::9"}]}}
		{spec: {hostNetwork: true}, status: {podIPs: [{ip: 198.51.100.3}]}}
	]
	let ranged = [{spec: {podCIDRs: [10.244.0.0/24 "2001:db8:1::/64"]}} {spec: {}}]
	assert equal (unranged-pod-addresses $pods $ranged) [203.0.113.40 "2001:db8:2::9"]
	# IPv4-mapped IPv6 and `%zone` suffixes parse to 128-bit IPv6 rather than failing hex conversion.
	assert equal (ip-bits "::ffff:10.0.0.1") (ip-bits "0:0:0:0:0:ffff:0a00:0001")
	assert equal (ip-bits "fe80::1%eth0") (ip-bits "fe80::1")
	assert (in-cidr "fe80::1%eth0" "fe80::/10")
	assert (in-cidr "::ffff:10.244.0.7" "::ffff:10.244.0.0/120")
	assert equal (unranged-pod-addresses [{spec: {}, status: {podIPs: [{ip: "::ffff:10.244.0.7"} {ip: "fe80::1%eth0"}]}}] [{spec: {podCIDRs: ["::ffff:10.244.0.0/120"]}}]) []
	# The cluster's addresses: each node's and the API server's, whole-host,
	# and the nodes' pod ranges.
	let nodes = [
		{status: {addresses: [{type: InternalIP, address: 10.0.0.4} {type: ExternalIP, address: 203.0.113.7} {type: Hostname, address: node-a} {type: InternalIP, address: "2001:db8::4"}]}, spec: {podCIDRs: [10.244.0.0/24 "2001:db8:1::/64"]}}
		{status: {addresses: [{type: ExternalIP, address: 203.0.113.8}]}, spec: {podCIDR: 10.244.1.0/24}}
	]
	let slices = [{endpoints: [{addresses: [198.51.100.9]} {addresses: [203.0.113.7]}]}]
	assert equal (cluster-address-blocks $nodes $slices) [10.0.0.4/32 10.244.0.0/24 10.244.1.0/24 198.51.100.9/32 "2001:db8:1::/64" "2001:db8::4/128" 203.0.113.7/32 203.0.113.8/32]
	# A probe is held by the policies of the pod it stands for, on its node,
	# under a Job, which no ReplicaSet adopts, and is never a Service's
	# endpoint.
	let probe = (wall-probe effects effects bridge-echo echo {"pronto.dev/bridge": "true"} node-a localhost:5001/effects-airlock:latest IfNotPresent [{host: 1.1.1.1, port: 443, want: true}])
	assert equal $probe.kind Job
	assert equal $probe.metadata.name effects-wall-bridge-echo
	assert equal $probe.spec.template.metadata.labels {"app.kubernetes.io/name": effects, "app.kubernetes.io/component": echo, "pronto.dev/probe": wall, "pronto.dev/bridge": "true"}
	assert equal $probe.spec.template.spec.nodeName node-a
	assert equal $probe.spec.template.spec.automountServiceAccountToken false
	assert equal $probe.spec.template.spec.containers.0.image localhost:5001/effects-airlock:latest
	assert equal $probe.spec.template.spec.containers.0.command.0 deno
	assert equal $probe.spec.template.spec.containers.0.readinessProbe.tcpSocket.port 1
	assert equal ($probe.spec.template.spec.containers.0.env.0.value | from json) [{host: 1.1.1.1, port: 443, want: true}]
	# Each role probes what it may reach and what it may not.
	let probes = (wall-probes [{container: echo, port: 8080}] pronto-wall-target)
	let wants = ($probes | each {|p| {($p.as): ($p.targets | each {|t| $"($t.host):($t.port)=($t.want)" })} } | reduce -f {} {|r, acc| $acc | merge $r })
	assert equal $wants {
		airlock: ["database:5432=true" "airlock-mesh:3500=true" "1.1.1.1:443=false" "pronto-wall-target:8080=false" "echo:8080=false"]
		airlock-mesh: ["1.1.1.1:443=true" "echo:8080=true" "database:5432=false" "pronto-wall-target:8080=false"]
		echo: ["1.1.1.1:443=true" "database:5432=false" "airlock-mesh:3500=false" "pronto-wall-target:8080=false"]
		wall-control: ["pronto-wall-target:8080=true" "airlock-mesh:3500=false" "airlock:9997=false" "echo:8080=false"]
	}
	assert equal ($probes | where as == echo | first | get labels) {"pronto.dev/bridge": "true"}
	# Each family the cluster runs has its world; each address its key.
	assert equal (pod-families [{status: {podIPs: [{ip: 10.244.0.4} {ip: "fd00:1::4"}]}}]) [IPv4 IPv6]
	assert equal (pod-families [{status: {podIPs: [{ip: 10.244.0.4}]}}]) [IPv4]
	let dual = (wall-probes [] pronto-wall-target --families [IPv4 IPv6] | where as == airlock-mesh | first | get targets | where want | get host)
	assert equal $dual [1.1.1.1 "2606:4700:4700::1111"]
	# Before the airlock's pods start, each role tries only what needs none
	# of them: the world and the listener.
	let before = (before-probes [{container: echo, port: 8080}] [IPv4] | each {|p| {($p.as): ($p.targets | each {|t| $"($t.host)=($t.want)" })} } | reduce -f {} {|r, acc| $acc | merge $r })
	assert equal $before {
		airlock: ["1.1.1.1=false" "pronto-wall-target=false"]
		airlock-mesh: ["1.1.1.1=true" "pronto-wall-target=false"]
		echo: ["1.1.1.1=true" "pronto-wall-target=false"]
		wall-control: ["pronto-wall-target=true"]
	}
	# A bridge's probe tries every other bridge.
	assert equal (wall-probes [{container: echo, port: 8080} {container: transport, port: 8080}] pronto-wall-target | where as == echo | first | get targets | where not want | get host) [database airlock-mesh pronto-wall-target transport]
	assert equal (wall-key {host: database, address: "fd00::a", port: 5432}) "database@fd00::a:5432"
	assert equal (wall-key {host: database, port: 5432}) "database:5432"
	# Each Job's name is its role's, which no container's name can take.
	assert equal ($probes | get job) [airlock airlock-mesh bridge-echo control]
	# The control stands outside the app, so none of its policies holds it.
	assert equal ($probes | where as == wall-control | first | get labels) {"app.kubernetes.io/name": pronto-wall-target-control}
	# The listener: open to all, outside the app's name, behind its Service.
	let target = (wall-target effects effects localhost:5001/effects-airlock:latest IfNotPresent)
	assert equal ($target | get kind) [Job Service]
	assert equal $target.0.spec.template.metadata.labels."app.kubernetes.io/name" effects-wall-target
	assert equal $target.0.spec.template.spec.containers.0.readinessProbe.tcpSocket.port 8080
	assert ("nodeName" not-in $target.0.spec.template.spec)
	assert equal $target.1.metadata.name pronto-wall-target
	assert equal $target.1.spec.selector {"app.kubernetes.io/name": effects-wall-target, "app.kubernetes.io/component": wall-target}
	# A Job's name stays within 63 characters whatever the container's.
	let long = (wall-job-name effects $"bridge-("x" | fill -c x -w 50)")
	assert (($long | str length) <= 63) $long
	assert ($long != (wall-job-name effects $"bridge-("y" | fill -c y -w 50)"))
	# Another policy selecting one of the airlock's pods is refused: policies
	# add up, so its allowances would open what the airlock's own close.
	let bridge = {"app.kubernetes.io/name": effects, "app.kubernetes.io/component": echo, "pronto.dev/bridge": "true"}
	let policies = [
		{metadata: {name: effects-bridge-echo}, spec: {podSelector: {matchLabels: {"app.kubernetes.io/name": effects, "app.kubernetes.io/component": echo}}}}
		{metadata: {name: allow-web}, spec: {podSelector: {}}}
		{metadata: {name: effects-backends-netpol}, spec: {podSelector: {matchExpressions: [{key: "app.kubernetes.io/component", operator: In, values: [crud auth]}]}}}
		{metadata: {name: no-bridges}, spec: {podSelector: {matchExpressions: [{key: "pronto.dev/bridge", operator: DoesNotExist}]}}}
		{metadata: {name: deployed}, spec: {podSelector: {matchLabels: {"app.kubernetes.io/component": echo}, matchExpressions: [{key: pod-template-hash, operator: Exists}]}}}
		{metadata: {name: database}, spec: {podSelector: {matchLabels: {"cnpg.io/cluster": effects-db}}}}
	]
	# A label a Deployment's pods carry with a value the release cannot know
	# may be what another policy selects them by.
	assert equal (foreign-policies $policies [$bridge] [effects-bridge-echo]) [allow-web deployed]
	# Before they start, any label an admission webhook might add may be: a
	# policy selecting by one the release does not give is refused too, the
	# release's own aside.
	let admitted = ($policies | append {metadata: {name: trusted}, spec: {podSelector: {matchLabels: {"security.example/trusted": "true"}}}})
	assert equal (foreign-policies $admitted [$bridge] [effects-bridge-echo database] --open) [allow-web deployed trusted]
	# A probe goes beside each ready pod, never a predecessor still draining.
	let ready = {type: Ready, status: "True"}
	let pods = [
		{metadata: {deletionTimestamp: "2026-11-16T00:00:00Z"}, spec: {nodeName: node-a}, status: {conditions: [$ready]}}
		{metadata: {}, spec: {nodeName: node-b}, status: {conditions: [$ready]}}
		{metadata: {}, spec: {nodeName: node-c}, status: {conditions: [{type: Ready, status: "False"}]}}
		{metadata: {}, spec: {nodeName: node-b}, status: {conditions: [$ready]}}
	]
	assert equal ($pods | ready-nodes) [node-b]
	# The verdict, from what each probe's rounds found.
	let key = {|t| $"($t.host):($t.port)" }
	let as_wanted = {|p| $p.targets | each {|t| {(do $key $t): (if $t.want { "reached" } else { "TimedOut" })} } | reduce -f {} {|r, acc| $acc | merge $r } }
	let found = {|tweak| $probes | each {|p| let last = (do $tweak $p.as (do $as_wanted $p)); $p | insert result {first: $last, last: $last, held: 3, crossed: []} } }
	let same = {|as, r| $r }
	let judge = {|tweak| (wall-verdict (do $found $tweak)).refusal }
	assert equal (do $judge $same) null
	let unenforced = (do $judge {|as, r| if $as == airlock { $r | upsert "1.1.1.1:443" reached } else { $r } })
	assert ($unenforced | str contains "airlock to 1.1.1.1:443") $unenforced
	assert ($unenforced | str contains "enforces no NetworkPolicy") $unenforced
	let meshed = (do $judge {|as, r| if $as == airlock-mesh { $r | upsert "database:5432" reached } else { $r } })
	assert ($meshed | str contains "airlock-mesh to database:5432") $meshed
	let bridged = (do $judge {|as, r| if $as == echo { $r | upsert "airlock-mesh:3500" reached } else { $r } })
	assert ($bridged | str contains "echo to airlock-mesh:3500") $bridged
	# A bridge whose own policy is missing reaches the listener only that
	# policy keeps it from.
	let unpoliced = (wall-verdict ((do $found {|as, r| if $as == echo { $r | upsert "pronto-wall-target:8080" reached } else { $r } }))).refusal
	assert ($unpoliced | str contains "echo to pronto-wall-target:8080") $unpoliced
	# Behind a firewall that lets nothing out, the forbidden fails whatever
	# the policies: no control, no certificate.
	let firewalled = (do $judge {|as, r| if $as != airlock { $r | upsert "1.1.1.1:443" ConnectionRefused } else { $r } })
	assert ($firewalled | str contains "cannot tell the wall from a network that lets nothing out") $firewalled
	let blind = (do $judge {|as, r| if $as == airlock { $r | reject "database:5432" } else { $r } })
	assert ($blind | str contains "airlock to database:5432 (no answer)") $blind
	# One agreeing round at the deadline is no finding.
	let fleeting = (wall-verdict ((do $found $same) | update 0.result.held 1)).refusal
	assert ($fleeting | str contains "did not hold three rounds running") $fleeting
	# The probe's own program: a round tries every target at once, so a
	# dozen that time out still hold three rounds well inside its budget.
	let dropped = (1..12 | each {|i| {host: $"10.255.255.($i)", port: 443, want: false} })
	let started = (date now)
	let ran = (with-env {PROBE_TARGETS: ($dropped | to json --raw)} { deno eval --no-config $wall_probe_program } | from json)
	assert equal $ran.held 3
	assert equal $ran.crossed []
	assert (((date now) - $started) < 60sec) "the probe tried its targets one after another"
	# Any round past the wall, the first or a later one, is a plugin that
	# starts a pod unprotected: refused, unless the environment's plugin is
	# known to.
	let late = ((do $found $same) | update 2.result.crossed ["database:5432"])
	let unprotected = (wall-verdict $late)
	assert ($unprotected.refusal | str contains "starts a pod unprotected") $unprotected.refusal
	assert equal (wall-verdict $late --late) {refusal: null, early: ["echo to database:5432"]}
}

# Codex on stage 2: the airlock was told the deployment named after its
# target, so one declared under another name refused to start; and a release
# with none named ran the only one on its target, whichever that was.
# Codex on stage 3: GKE, released by release@gcp through this backend, was
# held to the deployments on k8s, so a gcp deployment's name was refused.
def test_release_deployment [] {
	print "test a release runs as the deployment its environment names, on its own target, and refuses none named..."
	let config = {deployments: {dev: {tier: dev, target: compose}, live: {tier: production, target: k8s}, k3d: {tier: dev, target: k8s}, blue: {tier: production, target: gcp}, green: {tier: sandbox, target: gcp}}}
	assert equal (with-env {PRONTO_DEPLOYMENT: live} { release-deployment $config k8s }).name live
	assert equal (with-env {PRONTO_DEPLOYMENT: green} { release-deployment $config gcp }).section.tier sandbox
	# k3d runs a dev-tier deployment as it runs any other, by its name.
	assert equal (with-env {PRONTO_DEPLOYMENT: k3d} { release-deployment $config k8s }).section.tier dev
	let refused = {|target, named| try { with-env {PRONTO_DEPLOYMENT: $named} { release-deployment $config $target }; "" } catch {|e| $e.msg } }
	assert ((do $refused k8s "") | str contains "PRONTO_DEPLOYMENT is not set: name one of the deployments on k8s, live, k3d")
	assert ((do $refused gcp "") | str contains "PRONTO_DEPLOYMENT is not set: name one of the deployments on gcp, blue, green")
	assert ((do $refused k8s blue) | str contains "PRONTO_DEPLOYMENT names blue, which runs on gcp, not k8s")
	assert ((do $refused k8s dev) | str contains "PRONTO_DEPLOYMENT names dev, which runs on compose, not k8s")
	assert ((do $refused k8s nowhere) | str contains "PRONTO_DEPLOYMENT names nowhere, which config.json does not")
	let app = (resolve-app ($fixtures_dir | path join effects))
	let named = {|name| with-env {PRONTO_DEPLOYMENT: $name} { airlock-services (open ($app.dir | path join compose.yaml)) (open ($app.dir | path join .pronto cluster.json)) (release-deployment (read-config $app.dir) (if $name == gcp { "gcp" } else { "k8s" })) } }
	let k8s = (do $named k8s)
	assert equal [$k8s.deployment $k8s.target] [k8s k8s]
	# GKE runs the gcp deployment, whose daprd renders its section on gcp.
	let gcp = (do $named gcp)
	assert equal [$gcp.deployment $gcp.target] [gcp gcp]
	assert equal $gcp.bridges {}
	assert ((try { read-config ($fixtures_dir | path join sample); "" } catch {|e| $e.msg }) | str contains "generate the app")
}

# The daprd's endpoints are its deployment's section as render.ts expands it
# at the pod's start: the bridges by the names their Services take, an origin
# from the environment, and none for an effect the deployment does not reach.
def test_daprd_renders [] {
	print "test the daprd renders its deployment's endpoints from the configuration its image holds..."
	let mesh = (effects-manifests | where kind == Deployment and metadata.name == effects-airlock-mesh | first | get spec.template.spec.containers.0.command)
	assert equal ($mesh | first 2) [sh -c]
	assert ($mesh.2 | str contains "/app/airlock/render.ts /airlock/config.json /dapr/airlock/effects k8s && exec /daprd ") $mesh.2
	assert ($mesh.2 | str contains "--resources-path /dapr/airlock --resources-path /dapr/airlock/effects ")
	let render = ($pronto_dir | path join .. .. libraries mecha services airlock render.ts)
	let dir = (mktemp -d)
	let out = ($dir | path join effects)
	with-env {PRONTO_DEPLOYMENT: k8s, PRINTER_ORIGIN: "https://printer.example"} {
		^deno run --no-config --allow-read --allow-env $"--allow-write=($out)" $render ($fixtures_dir | path join effects config.json) $out k8s
	}
	let endpoints = (ls $out | get name | each {|f| open --raw $f | from json } | reduce -f {} {|e, acc| $acc | insert $e.metadata.name $e.spec.baseUrl })
	assert equal $endpoints {charge: "https://api.acquirer.example", echo: "http://echo:8080", fetch: "http://transport:8080", print: "https://printer.example"}
	# GKE, which release@gcp delegates to, runs the gcp deployment by its name
	# and renders that section on gcp.
	let gke = (with-env {PRONTO_DEPLOYMENT: gcp} { render-manifests ($fixtures_dir | path join effects release.cue) gke } | from yaml)
	let gke_mesh = ($gke | where kind == Deployment and metadata.name == effects-airlock-mesh | first | get spec.template.spec.containers.0)
	assert ($gke_mesh.command.2 | str contains "/dapr/airlock/effects gcp && exec /daprd ")
	assert equal ($gke_mesh.env | where name == PRONTO_DEPLOYMENT | first | get value) gcp
	let refused = (try { with-env {PRONTO_DEPLOYMENT: k8s} { render-manifests ($fixtures_dir | path join effects release.cue) gke }; "" } catch {|e| $e.msg })
	assert ($refused | str contains "PRONTO_DEPLOYMENT names k8s, which runs on k8s, not gcp") $refused
	let unset = (with-env {PRONTO_DEPLOYMENT: k8s} { ^deno run --no-config --allow-read --allow-env $"--allow-write=($out)" $render ($fixtures_dir | path join effects config.json) $out k8s | complete })
	assert ($unset.exit_code != 0)
	assert ($unset.stderr | str contains "PRINTER_ORIGIN") $unset.stderr
	rm -r $dir
}

def test_airlock_secrets [] {
	print "test an effect's secrets and a bridge's environment reach Secrets through stdin, never a manifest..."
	$env.PRONTO_DEPLOYMENT = "k8s"
	let app = (resolve-app ($fixtures_dir | path join effects))
	let compose = (open ($app.dir | path join compose.yaml))
	let airlock = (airlock-services $compose (open ($app.dir | path join .pronto cluster.json)) (release-deployment (read-config $app.dir) k8s))
	# Codex on stage 3: the keys were compose's airlock's, which are the dev
	# deployment's, so a key only the released deployment reaches was never
	# handed over. They are the released deployment's: its effects' keys, and
	# the references its sinks name.
	assert equal $airlock.secrets [ACQUIRER_KEY]
	assert equal $airlock.meshSecrets [PRINTER_ORIGIN]
	assert $airlock.seal
	assert equal $airlock.env {AIRLOCK_DIR: /airlock, MESH_URL: "http://airlock-mesh:3500", PORT: "9997"}
	assert equal $airlock.bridges {echo: {port: 8080, build: echo-appliance}, transport: {port: 8080, build: transport-appliance}}
	assert equal $airlock.meshEnv {}
	# The release's own environment holds an effect's secret, not compose's,
	# whose value for a stand-in's key is `simulator`.
	let sealed = {ACQUIRER_KEY: sk_live_from_the_environment, PRINTER_ORIGIN: "https://printer.example", AIRLOCK_SEAL_KEY: "cmVhbC1rZXk=", AIRLOCK_SEAL_KEY_PREVIOUS: ""}
	let secrets = (with-env $sealed { airlock-secrets ($compose | upsert services.airlock.environment.ACQUIRER_KEY simulator) $airlock })
	assert equal $secrets.values {ACQUIRER_KEY: sk_live_from_the_environment, PRINTER_ORIGIN: "https://printer.example", AIRLOCK_SEAL_KEY: "cmVhbC1rZXk="}
	for k in [ACQUIRER_KEY PRINTER_ORIGIN] {
		let unset = (try { with-env ($sealed | merge {$k: ""}) { airlock-secrets $compose $airlock }; "" } catch {|e| $e.msg })
		assert ($unset | str contains $"deployment k8s requires ($k), which this release's environment does not set") $unset
	}
	# Codex on stage 5: only references without a default reached the daprd,
	# so one the release set, `${BRIDGE_FETCH_URL:-http://transport:8080}`'s,
	# never did and its default was dialed. It is carried where set, and
	# required nowhere.
	let pointed = (with-env {BRIDGE_FETCH_URL: "http://elsewhere:9000"} { airlock-services $compose (open ($app.dir | path join .pronto cluster.json)) (release-deployment (read-config $app.dir) k8s) })
	assert equal $pointed.meshSecrets [PRINTER_ORIGIN BRIDGE_FETCH_URL]
	let carried = (with-env ($sealed | merge {BRIDGE_FETCH_URL: "http://elsewhere:9000"}) { airlock-secrets $compose $pointed })
	assert equal $carried.values.BRIDGE_FETCH_URL "http://elsewhere:9000"
	assert ($carried.digest != $secrets.digest)
	let unkeyed = (try { airlock-services $compose (open ($app.dir | path join .pronto cluster.json) | reject deploymentKeys) (release-deployment (read-config $app.dir) k8s); "" } catch {|e| $e.msg })
	assert ($unkeyed | str contains "generate the app") $unkeyed
	assert ($secrets.digest =~ '^[0-9a-f]{64}$')
	assert equal $secrets.bridges.transport.values {TRANSPORT_TOKEN: tt_from_the_environment}
	assert ($secrets.bridges.echo.digest != $secrets.bridges.transport.digest)
	let payload = (opaque-secret effects-airlock effects $secrets.values)
	assert equal $payload.metadata {name: effects-airlock, namespace: effects}
	assert ($payload.stringData? == null)
	assert equal ($payload.data.ACQUIRER_KEY | decode base64 | decode utf-8) sk_live_from_the_environment
	# The blob plane's address is all of the daprd's environment the release keeps.
	let blobs = ($compose | upsert services.airlock-mesh.environment.BLOBS_S3_URL "http://rclone-s3:3900")
	assert equal (airlock-services $blobs (open ($app.dir | path join .pronto cluster.json)) (release-deployment (read-config $app.dir) k8s)).meshEnv {BLOBS_S3_URL: "http://rclone-s3:3900"}
}

def test_airlock_seal [] {
	print "test the seal key comes from the release's environment, is required, and is never the development key..."
	$env.PRONTO_DEPLOYMENT = "k8s"
	let app = (resolve-app ($fixtures_dir | path join effects))
	let compose = (open ($app.dir | path join compose.yaml))
	let airlock = (airlock-services $compose (open ($app.dir | path join .pronto cluster.json)) (release-deployment (read-config $app.dir) k8s))
	$env.PRINTER_ORIGIN = "https://printer.example"
	let refusal = {|vars| try { with-env ({ACQUIRER_KEY: sk_live_from_the_environment, AIRLOCK_SEAL_KEY: "", AIRLOCK_SEAL_KEY_PREVIOUS: ""} | merge $vars) { airlock-secrets $compose $airlock }; "" } catch {|e| $e.msg } }
	assert ((do $refusal {}) | str contains "AIRLOCK_SEAL_KEY is required")
	# compose's value is the development key, however the release spells it.
	for dev in ["ZGV2LXNlYWwta2V5" "ZGV2LXNl\nYWwta2V5==" " ZGV2LXNlYWwta2V5\n"] {
		assert ((do $refusal {AIRLOCK_SEAL_KEY: $dev}) | str contains "development key") $dev
	}
	assert ((do $refusal {AIRLOCK_SEAL_KEY: "cmVhbC1rZXk=", AIRLOCK_SEAL_KEY_PREVIOUS: "ZGV2LXNlYWwta2V5"}) | str contains "development key")
	# A rotation holds the replaced key beside the new one, and rolls the airlock.
	let one = (with-env {ACQUIRER_KEY: a, AIRLOCK_SEAL_KEY: "cmVhbC1rZXk=", AIRLOCK_SEAL_KEY_PREVIOUS: ""} { airlock-secrets $compose $airlock })
	let rotated = (with-env {ACQUIRER_KEY: a, AIRLOCK_SEAL_KEY: "bmV3LWtleQ==", AIRLOCK_SEAL_KEY_PREVIOUS: "cmVhbC1rZXk="} { airlock-secrets $compose $airlock })
	assert equal $rotated.values {ACQUIRER_KEY: a, PRINTER_ORIGIN: "https://printer.example", AIRLOCK_SEAL_KEY: "bmV3LWtleQ==", AIRLOCK_SEAL_KEY_PREVIOUS: "cmVhbC1rZXk="}
	assert ($one.digest != $rotated.digest)
	# Without a secret field the airlock holds no seal key, and none is asked for.
	let plain = ($compose | update services.airlock.environment {|c| $c.services.airlock.environment | reject AIRLOCK_SEAL_KEY AIRLOCK_SEAL_KEY_PREVIOUS AIRLOCK_SEAL_DEV })
	let unsealed = (airlock-services $plain (open ($app.dir | path join .pronto cluster.json)) (release-deployment (read-config $app.dir) k8s))
	assert not $unsealed.seal
	assert equal (with-env {ACQUIRER_KEY: a, AIRLOCK_SEAL_KEY: ""} { airlock-secrets $plain $unsealed }).values {ACQUIRER_KEY: a, PRINTER_ORIGIN: "https://printer.example"}
}

# Once per key: a conversion reported to a placeholder destination is never
# reported again, so the release refuses what the local stack accepts.
def test_release_refusals [] {
	print "test what the program refuses to every release stops the k8s release..."
	release-refusals {server: true}
	let refused = (try { release-refusals {server: true, releaseRefusals: ["ads.buy.meta.pixel is \"0\", a placeholder"]}; "" } catch {|e| $e.msg })
	assert ($refused | str contains "ads.buy.meta.pixel is \"0\"") $refused
	print "  ok"
}

# k3d runs a dev-tier deployment's simulators: a conversion released as one
# reaches the ads simulator, never the platform, so its placeholder ids are
# accepted as launch accepts them; a deployment of any other tier, on k3d
# or elsewhere, is refused them, and reaches no stand-in.
def test_simulators_release [] {
	print "test a dev-tier deployment reaches the simulators its section names, with compose's keys..."
	let app = (resolve-app ($fixtures_dir | path join simulators))
	let compose = (do { hide-env -i META_CAPI_TOKEN; cd $app.dir; docker compose config --format json } | from json)
	let facts = (open ($app.dir | path join .pronto cluster.json))
	let named = {|name| with-env {PRONTO_DEPLOYMENT: $name} { release-deployment (read-config $app.dir) k8s } }
	let refused = (try { with-env {PRONTO_DEPLOYMENT: k8s} { render-manifests $app.cue_path k3d }; "" } catch {|e| $e.msg })
	assert ($refused | str contains "ads.buy.meta.pixel is \"0\"") $refused
	let airlock = (airlock-services $compose $facts (do $named k3d))
	assert $airlock.simulators
	# The containers compose runs at the URLs the section names, the AI
	# gateway among them, on their own compose services.
	assert equal ($airlock.bridges | items {|c, b| [$c $b.port $b.build] }) [[ads-simulator 8080 ads-simulator] [checkout-simulator 8080 checkout-simulator] [mail-simulator 8080 mail-simulator] [tsbifrost 8090 tsbifrost] [mailpit 8025 mailpit]]
	let secrets = (with-env {META_CAPI_TOKEN: ""} { airlock-secrets $compose $airlock })
	assert equal $secrets.values {META_CAPI_TOKEN: simulator}
	# The gateway compose runs as the local stack's deployment calls the
	# released one's models, its section of the configuration its image holds.
	assert equal $secrets.bridges.tsbifrost.values {GEMINI_API_KEY: the-developers-own, PRONTO_DEPLOYMENT: k3d}
	let docs = (with-env {PRONTO_DEPLOYMENT: k3d} { render-manifests $app.cue_path k3d } | from yaml)
	for d in [simulators-airlock simulators-airlock-mesh] {
		assert equal ($docs | where kind == Deployment and metadata.name == $d | first | get spec.template.spec.containers.0.env | where name == PRONTO_DEPLOYMENT | first | get value) k3d
	}
	assert equal ($docs | where {|d| $d.kind == Service and ($d.metadata.labels? | default {} | get -o "pronto.dev/bridge") == "true" } | get metadata.name | sort) [ads-simulator checkout-simulator mail-simulator mailpit tsbifrost]
	# The production deployment reaches its origins: no stand-in runs for it.
	let live = (airlock-services $compose $facts (do $named k8s))
	assert not $live.simulators
	assert equal $live.bridges {}
	print "  ok"
}

# Review of #2601: on k3d a simulator was walled as a bridge, so the checkout
# simulator's webhooks and the printers' artwork fetches never reached the
# door, the mail simulator's Mailpit was never deployed, and the checkout page
# named a host port nothing on k3d listens on.
def test_simulators_on_k3d [] {
	print "test a stand-in reaches what it names and nothing else, its own containers run beside it, and a browser reaches its page..."
	let app = (resolve-app ($fixtures_dir | path join simulators))
	let compose = (do { hide-env -i META_CAPI_TOKEN; cd $app.dir; docker compose config --format json } | from json)
	let facts = (open ($app.dir | path join .pronto cluster.json))
	let k3d = (with-env {PRONTO_DEPLOYMENT: k3d} { release-deployment (read-config $app.dir) k8s })
	let airlock = (airlock-services $compose $facts $k3d)
	assert equal $airlock.bridges.checkout-simulator {port: 8080, build: checkout-simulator, meshed: true, world: false, peers: [{container: caddy, port: 8080}], exposed: true}
	assert equal $airlock.bridges.mail-simulator.peers [{container: mailpit, port: 8025}]
	assert equal $airlock.bridges.mailpit {port: 8025, build: mailpit, meshed: false, world: false, peers: [], exposed: false}
	# The AI gateway alone goes out to the world.
	assert equal ($airlock.bridges | items {|c, b| {c: $c, w: $b.world} } | where w | get c) [tsbifrost]
	# The release states the page's address, never the local stack's.
	let secrets = (with-env {META_CAPI_TOKEN: ""} { airlock-secrets $compose $airlock })
	assert ("ORIGIN" not-in $secrets.bridges.checkout-simulator.values)
	# agy on #2601: compose resolved the effects' secrets from the host, so a
	# key exported there reached the cluster in the simulator's place.
	let resolved = (with-env {META_CAPI_TOKEN: live-key-from-the-host} { simulator-env $app.dir $airlock.secrets })
	assert equal $resolved.META_CAPI_TOKEN simulator
	let refusal = {|f| try { do $f; "" } catch {|e| $e.msg } }
	# A section naming a container compose no longer runs is refused by name.
	assert ((do $refusal { airlock-services ($compose | reject services.ads-simulator) $facts $k3d }) | str contains "deployment k3d reaches ads-simulator, which the compose project does not run")
	assert ((do $refusal { airlock-services ($compose | upsert services.database {image: x} | upsert services.mailpit {image: x, environment: {DB: "postgres://database:5432/x"}}) $facts $k3d }) | str contains "caddy, alone")

	let docs = (with-env {PRONTO_DEPLOYMENT: k3d} { render-manifests $app.cue_path k3d } | from yaml)
	let policy = {|c| $docs | where kind == NetworkPolicy and metadata.name == $"simulators-bridge-($c)" | first | get spec }
	let checkout = (do $policy checkout-simulator)
	# Out: the door alone, by its pods; no world.
	assert equal ($checkout.egress | skip 1) [{to: [{podSelector: {matchLabels: {"app.kubernetes.io/name": simulators, "app.kubernetes.io/component": caddy}}}], ports: [{port: 8080, protocol: TCP}]}]
	# In: the daprd, and a browser through the gateway.
	assert equal ($checkout.ingress | length) 2
	assert equal ($checkout.ingress | last) {from: [{namespaceSelector: {matchLabels: {"kubernetes.io/metadata.name": envoy-gateway-system}}}], ports: [{port: 8080, protocol: TCP}]}
	# Mailpit: the mail simulator in, nothing out; the daprd never calls it.
	let mailpit = (do $policy mailpit)
	assert equal $mailpit.ingress [{from: [{podSelector: {matchLabels: {"app.kubernetes.io/name": simulators, "app.kubernetes.io/component": mail-simulator}}}], ports: [{port: 8025, protocol: TCP}]}]
	assert equal ($mailpit.egress | length) 1
	let mesh = ($docs | where kind == NetworkPolicy and metadata.name == simulators-airlock-mesh | first | get spec.egress | each {|e| $e.to?.0?.podSelector?.matchLabels?."app.kubernetes.io/component"? } | compact)
	assert ("mailpit" not-in $mesh)
	assert ("checkout-simulator" in $mesh)
	# The page at its own host on the gateway, which the simulator is told.
	let listener = ($docs | where kind == Gateway | first | get spec.listeners | where name == bridge-checkout-simulator | first)
	assert equal [$listener.hostname $listener.port $listener.protocol] [checkout-simulator.simulators.localhost 80 HTTP]
	let route = ($docs | where kind == HTTPRoute and metadata.name == simulators-bridge-checkout-simulator | first | get spec)
	assert equal $route.parentRefs [{name: simulators-gateway, sectionName: bridge-checkout-simulator}]
	assert equal $route.rules.0.backendRefs [{name: checkout-simulator, port: 8080}]
	# The page is framed by the payments realm, which the gateway serves beside
	# the app, under a certificate of its own, to the door.
	let listeners = ($docs | where kind == Gateway | first | get spec.listeners)
	assert equal ($listeners | where protocol == HTTPS | each {|l| [$l.hostname $l.tls.certificateRefs.0.name] }) [[simulators.localhost simulators-tls] [payments.simulators.localhost simulators-payments-tls]]
	assert ("payments.simulators.localhost" in ($docs | where kind == HTTPRoute and metadata.name == simulators-route | first | get spec.hostnames))
	let container = ($docs | where kind == Deployment and metadata.name == simulators-bridge-checkout-simulator | first | get spec.template.spec.containers.0)
	assert equal $container.env [{name: ORIGIN, value: "http://checkout-simulator.simulators.localhost"}]

	# Substituting the target for the deployment name made a bridge
	# simulated locally but naming no k8s target settled as not deployed and
	# never reached its simulator. The runtime's own check, on the deployment
	# the Deployment states, of a bridge the dev tier runs and production's not.
	let deployment = ($docs | where kind == Deployment and metadata.name == simulators-airlock | first | get spec.template.spec.containers.0.env | where name == PRONTO_DEPLOYMENT | first | get value)
	let config = ($fixtures_dir | path join .. .. deno.json)
	let settles = {|d| ^deno eval --config $config $"import { deploymentNamed, notDeployed } from '@bonisoft3/mecha/services/airlock/config.ts'; const c = { deployments: { k3d: { effects: { ads: { bridge: 'ads', url: 'http://ads-simulator:8080' } } }, k8s: { effects: { ads: { bridge: 'ads', deployed: false } } } } }; console.log\(JSON.stringify\(notDeployed\(deploymentNamed\(c, '($d)'\), 'ads', 'failed'\)\)\)" | str trim }
	assert equal $deployment k3d
	assert equal (do $settles $deployment) "null"
	assert ((do $settles k8s) | str contains "not deployed")
	assert equal ($docs | where kind == Deployment and metadata.name == simulators-airlock | first | get spec.template.spec.containers.0.env | where name == AIRLOCK_RELEASE | first | get value) k8s

	# The wall's probes hold a simulator to what it names: no world, its own
	# container reached, the daprd's calls none of Mailpit.
	let probes = (wall-probes ($airlock.bridges | items {|c, b| $b | insert container $c }) pronto-wall-target)
	let wants = {|as| $probes | where as == $as | first | get targets | each {|t| $"($t.host)=($t.want)" } }
	assert ("1.1.1.1=false" in (do $wants mail-simulator))
	assert ("mailpit=true" in (do $wants mail-simulator))
	assert ("mailpit=false" in (do $wants checkout-simulator))
	assert ("1.1.1.1=true" in (do $wants tsbifrost))
	assert ("mailpit=false" in (do $wants airlock-mesh))
	assert ("mail-simulator=true" in (do $wants airlock-mesh))
	print "  ok"
}

def test_airlock_refusals [] {
	print "test what the k8s release cannot deploy of the airlock is refused, not omitted..."
	$env.PRONTO_DEPLOYMENT = "k8s"
	let app = (resolve-app ($fixtures_dir | path join effects))
	let compose = (open ($app.dir | path join compose.yaml))
	let facts = (open ($app.dir | path join .pronto cluster.json))
	let k8s = (release-deployment (read-config $app.dir) k8s)
	let refusal = {|f| try { do $f; "" } catch {|e| $e.msg } }
	# The AI gateway runs only among a dev-tier deployment's simulators: a gcp
	# deployment on GKE reaching it otherwise is refused here, a k8s one at
	# generate, and an app whose effects reach it elsewhere alone releases
	# without it.
	assert ("tsbifrost" not-in (runtime-services ($compose | upsert services.tsbifrost {image: x})))
	let gateway = (do $refusal { airlock-services $compose $facts ($k8s | upsert section.target gcp | upsert section.effects.charge {ai: text, tier: cheap, url: "${TSBIFROST_URL:-http://tsbifrost:8090}"}) })
	assert ($gateway | str contains "effect charge reaches the AI gateway in deployment k8s, and a GKE release") $gateway
	# A bridge's container may not take a name the release's own services hold.
	for name in [redis crud-dapr pronto-wall-target lake vector-dapr] {
		let taken = (do $refusal { airlock-services ($compose | upsert services.x-appliance {image: x}) ($facts | upsert bridges.1.container $name | upsert bridges.1.build x-appliance) $k8s })
		assert ($taken | str contains $"names container ($name)") $taken
	}
	assert ((do $refusal { airlock-services ($compose | reject services.transport-appliance) $facts $k8s }) | str contains "builds no transport-appliance")
	assert ((do $refusal { airlock-services $compose ($facts | update bridges ($facts.bridges | where name != fetch)) $k8s }) | str contains "reaches bridge fetch, which .pronto/cluster.json does not declare")
	# With the policies off the airlock has no wall.
	let file = (mktemp -t effects.XXXXXX.json | str trim)
	{App: {networkPolicy: {enabled: false}}} | to json | save -f $file
	let unwalled = (try { render-manifests $app.cue_path k3d --data $file; "" } catch {|e| $e.msg })
	rm $file
	assert ($unwalled | str contains "the airlock's wall is its NetworkPolicies") $unwalled
	# Nor an app in a namespace of the cluster's own, whose services admit
	# every pod of theirs.
	let shared = (try { effects-manifests --data {name: cnpg-system}; "" } catch {|e| $e.msg })
	assert ($shared | str contains "would share namespace cnpg-system") $shared
	# Nor one CloudNativePG's Services for the database hold.
	let cnpg = (try { effects-manifests --data {airlock: {bridges: {effects-db-rw: {port: 8080, build: echo-appliance}}}}; "" } catch {|e| $e.msg })
	assert ($cnpg | str contains "names container effects-db-rw, which the database's Service names") $cnpg
	# An app without effects renders no airlock.
	assert ((render-manifests (resolve-app ($fixtures_dir | path join sample)).cue_path k3d) | from yaml | where {|d| $d.metadata.name =~ airlock } | is-empty)
}
