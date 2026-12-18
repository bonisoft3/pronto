# GCP releases use the native Kubernetes stack when GKE is declared;
# otherwise they run Cloud Run beside Cloud SQL.

use ../k8s/release.nu [resolve-app deployment-name named-as registered-clients migrate-env read-config release-deployment]
use ../release-schema.nu [fresh-schema-runtime]
use verify.nu [start-drivers go-drivers finish-drivers drivers-log cancel-drivers plan-of declares-gke]
use build.nu [builder stamp gc exists build-account push-images]
use ../k8s/release.nu
alias release-gke = release

# Cloud Run has no durable filesystem for the native pipeline services.
const runtime = ["database" "crud" "electric" "auth" "caddy"]
# compose's clock is not one of them: Cloud Scheduler is the ticker's clock here.
const unbuilt = ["risingwave" "redis" "mesh-events" "conduit" "transform" "compute"]

def render [cue_path: string, data?: string]: nothing -> record {
	let inputs = [$cue_path] | append (if ($data | is-not-empty) { [$data] } else { [] })
	let res = (do { ^cue export --expression gcpRelease.plan --out json ...$inputs } | complete)
	if $res.exit_code != 0 { error make {msg: $"($cue_path): ($res.stderr)"} }
	$res.stdout | from json
}

# The plan rendered over what the release knows so far (data), such as the
# service's address.
def plan-with [cue_path: string, data: record]: nothing -> record {
	let f = (mktemp -t gcp.XXXXXX.json | str trim)
	$data | to json | save -f $f
	let plan = (render $cue_path $f)
	rm $f
	$plan
}

# The service role's token, HS256 under the gateway's secret, as mecha's
# cluster signs its own (the stack's issuer, role service, the nil subject)
# but with no expiry:
# the release restates it from the secret, so it changes only with it.
def service-jwt [secret: string]: nothing -> string {
	$secret | ^deno eval --no-config 'const enc = new TextEncoder();
const b = bytes => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const h = b(enc.encode(JSON.stringify({alg: "HS256", typ: "JWT"})));
const p = b(enc.encode(JSON.stringify({iss: "mecha:stack", role: "service", sub: "00000000-0000-0000-0000-000000000000"})));
const k = await crypto.subtle.importKey("raw", await new Response(Deno.stdin.readable).arrayBuffer(), {name: "HMAC", hash: "SHA-256"}, false, ["sign"]);
const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(h + "." + p)));
await Deno.stdout.write(enc.encode(h + "." + p + "." + b(sig)));'
}

def random-secret []: nothing -> string {
	^deno eval --no-config 'const bytes = crypto.getRandomValues(new Uint8Array(36)); await Deno.stdout.write(new TextEncoder().encode(btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_")));'
}

# A secret's latest value, made from `value` (or a random one) when it has none,
# and given a new version only when `value` differs from it.
def ensure-secret [name: string, project: string, value?: string]: nothing -> string {
	if not (exists secrets describe $name --project $project) {
		let v = ($value | default (random-secret))
		$v | gc secrets create $name --project $project --replication-policy automatic --data-file=- | ignore
		return $v
	}
	let current = (gc secrets versions access latest --secret $name --project $project)
	if ($value | is-not-empty) and $value != $current {
		$value | gc secrets versions add $name --project $project --data-file=- | ignore
		return $value
	}
	$current
}

# Whether any sidecar's metrics are scraped, in the cluster's instance or apart.
def scraped [plan: record]: nothing -> bool {
	($plan.scrapeConfig | is-not-empty) or ($plan.sidecarScrapeConfigs? | default {} | is-not-empty)
}

# This script, so a change to how a project is set up sets it up again.
const SELF = path self

def setup-marker [plan: record]: nothing -> string {
	$plan.names.job | str replace -r '-initdb$' '-setup'
}

# The project as a release leaves it, set up once for what it depends on: the
# plan's project, names, region, repository and database settings, and this
# script. A release since which none changed reads one secret and goes on; the
# setup is some thirty gcloud calls, most of two minutes for each of a
# release's preview and its project, which changed nothing. PRONTO_SETUP=always
# sets it up anyway, after a change made by hand.
def ensure-infrastructure [plan: record] {
	let marker = (setup-marker $plan)
	let key = ([
		($plan | select -o project region repository preview names sqlTier sqlFlags | to json --raw)
		(scraped $plan | into string)
		(open --raw $SELF)
	] | str join (char nl) | hash sha256 | str substring 0..23)
	if ($env.PRONTO_SETUP? | default "") != "always" {
		let last = (^gcloud --quiet secrets versions access latest --secret $marker --project $plan.project | complete)
		if $last.exit_code == 0 and ($last.stdout | str trim) == $key {
			print $"gcp: (stamp) ($plan.service)'s project is as the last release set it up"
			return
		}
	}
	set-up-project $plan
	ensure-secret $marker $plan.project $key | ignore
}

# Combine tier and flag changes so reconciling one instance needs only one restart.
def sql-drift [live: record, plan: record]: nothing -> list<string> {
	let flags = ($live | get settings.databaseFlags? | default [] | each {|f| $"($f.name)=($f.value)" } | sort | str join ",")
	[
		(if $live.settings.tier != $plan.sqlTier { [--tier $plan.sqlTier] } else { [] })
		(if $flags != ($plan.sqlFlags | split row "," | sort | str join ",") { [--database-flags $plan.sqlFlags] } else { [] })
	] | flatten
}

# Cloud SQL instance creation through the Admin REST API: older gcloud SDKs
# reject POSTGRES_18 in client-side flag parsing even though Cloud SQL serves it.
def create-sql-instance [name: string, project: string, plan: record, root_password: string] {
	let api = $"https://sqladmin.googleapis.com/v1/projects/($project)/instances"
	let auth = [Authorization $"Bearer (gc auth print-access-token | str trim)"]
	let flags = ($plan.sqlFlags | split row "," | each {|pair|
		let kv = ($pair | split row "=")
		{name: $kv.0, value: $kv.1}
	})
	let res = (http post --full --allow-errors --headers $auth --content-type application/json $api {
		name: $name
		region: $plan.region
		databaseVersion: "POSTGRES_18"
		rootPassword: $root_password
		settings: {
			tier: $plan.sqlTier
			edition: "ENTERPRISE"
			dataDiskSizeGb: "10"
			dataDiskType: "PD_HDD"
			databaseFlags: $flags
		}
	})
	if $res.status >= 300 {
		error make {msg: $"Cloud SQL create ($name) answered ($res.status): ($res.body | to json)"}
	}
	gc sql operations wait $res.body.name --project $project --timeout unlimited | ignore
}

def set-up-project [plan: record] {
	let p = $plan.project
	let n = $plan.names
	# A preview's release may not enable APIs: the project's first release did.
	if ($plan.preview? | is-empty) {
		gc services enable run.googleapis.com artifactregistry.googleapis.com sqladmin.googleapis.com secretmanager.googleapis.com iam.googleapis.com cloudbuild.googleapis.com cloudscheduler.googleapis.com --project $p | ignore
		# Where a sidecar's metrics are scraped to: Managed Service for Prometheus.
		if (scraped $plan) { gc services enable monitoring.googleapis.com --project $p | ignore }
	}
	if not (exists artifacts repositories describe $plan.repository --location $plan.region --project $p) {
		# Nor make the repository its images go to, in a project of previews.
		if ($plan.preview? | is-not-empty) {
			error make {msg: $"the Artifact Registry repository ($plan.repository) in ($p) is missing: the project's owner makes it once \(pronto's docs/release-targets.md#previews\)"}
		}
		gc artifacts repositories create $plan.repository --repository-format docker --location $plan.region --project $p --description "pronto images" | ignore
	}
	# Cloud Build's account pushes the images and writes the build's log; a
	# preview's project grants it that once, by its owner, as the repository.
	if ($plan.preview? | is-empty) {
		let builds = (build-account $p)
		gc artifacts repositories add-iam-policy-binding $plan.repository --location $plan.region --project $p --member $"serviceAccount:($builds)" --role roles/artifactregistry.writer | ignore
		gc projects add-iam-policy-binding $p --member $"serviceAccount:($builds)" --role roles/logging.logWriter --condition None --quiet | ignore
	}
	let sa = ($n.serviceAccount | split row "@" | first)
	if ($plan.preview? | is-not-empty) {
		# A preview's release runs from a pull request: it may not grant roles in
		# the project, so the previews' account is the owner's to make, once.
		if not (exists iam service-accounts describe $n.serviceAccount --project $p) {
			error make {msg: $"($n.serviceAccount) is missing: the project's owner makes it once \(pronto's docs/release-targets.md#previews\)"}
		}
	} else {
		if not (exists iam service-accounts describe $n.serviceAccount --project $p) {
			gc iam service-accounts create $sa --project $p --display-name $"($plan.service) on Cloud Run" | ignore
		}
		let roles = ["roles/cloudsql.client"] | append (if (scraped $plan) { ["roles/monitoring.metricWriter"] } else { [] })
		for role in $roles {
			gc projects add-iam-policy-binding $p --member $"serviceAccount:($n.serviceAccount)" --role $role --condition None --quiet | ignore
		}
		for bucket in ($plan.blobBuckets? | default []) {
			gc storage buckets add-iam-policy-binding $"gs://($bucket)" --member $"serviceAccount:($n.serviceAccount)" --role roles/storage.objectUser --quiet | ignore
		}
	}

	let pg = (ensure-secret $n.secrets.POSTGRES_PASSWORD $p)
	let electric = (ensure-secret $n.secrets.ELECTRIC_PASSWORD $p)
	let authenticator = (ensure-secret $n.secrets.AUTHENTICATOR_PASSWORD $p)
	let jwt_secret = (ensure-secret $n.secrets.PGRST_JWT_SECRET $p)
	ensure-secret $n.secrets.SERVICE_JWT $p (service-jwt $jwt_secret) | ignore
	ensure-secret $n.secrets.ELECTRIC_SECRET $p | ignore
	# Through the Auth Proxy on localhost, which carries TLS itself.
	let at = $"@127.0.0.1:5432/($n.database)"
	# PostgREST logs in as the authenticator role, as compose's crud does.
	ensure-secret $n.secrets.CRUD_DB_URI $p $"postgres://authenticator:($authenticator)($at)?sslmode=disable" | ignore
	ensure-secret $n.secrets.AUTH_DATABASE_URL $p $"postgres://postgres:($pg)($at)?sslmode=disable" | ignore
	ensure-secret $n.secrets.ELECTRIC_DB_URL $p $"postgresql://electric:($electric)($at)?sslmode=disable" | ignore
	# A job has no proxy beside it: pgroll's runner reaches the database over the socket.
	ensure-secret $n.secrets.MIGRATE_DATABASE_URL $p $"postgres://postgres:($pg)@/($n.database)?host=/cloudsql/($n.connection)&sslmode=disable" | ignore

	if not (exists sql instances describe $n.instance --project $p) {
		print $"gcp: (stamp) creating Cloud SQL ($n.instance) \(several minutes\)"
		create-sql-instance $n.instance $p $plan $pg
	}
	let live = (gc sql instances describe $n.instance --project $p --format json | from json)
	let patch = (sql-drift $live $plan)
	if ($patch | is-not-empty) {
		print $"gcp: (stamp) updating ($n.instance): ($patch | str join ' ') \(it restarts\)"
		gc sql instances patch $n.instance --project $p ...$patch --quiet | ignore
	}
	# The password the URLs carry is the user's, whichever came first.
	gc sql users set-password postgres --instance $n.instance --project $p --password $pg | ignore
	if not (exists sql databases describe $n.database --instance $n.instance --project $p) {
		gc sql databases create $n.database --instance $n.instance --project $p | ignore
	}
	for db in ($n.extraDatabases? | default []) {
		if not (exists sql databases describe $db --instance $n.instance --project $p) {
			gc sql databases create $db --instance $n.instance --project $p | ignore
		}
		let db_pw = (ensure-secret ($n.extraDatabasePasswords | get $db) $p)
		ensure-secret ($n.extraDatabaseSecrets | get $db) $p $"postgres://($db):($db_pw)@127.0.0.1:5432/($db)?sslmode=disable" | ignore
	}
}

# Bind secretAccessor on each secret this service or job mounts rather than project-wide.
def bind-secrets [secrets: list<string>, sa: string, project: string] {
	let member = $"serviceAccount:($sa)"
	$secrets | uniq | par-each {|s|
		gc secrets add-iam-policy-binding $s --project $project --member $member --role roles/secretmanager.secretAccessor --quiet | ignore
	} | ignore
}

# What copies a tested preview's images into the release's registry: Google's
# crane, which logs in as the build's account through the worker's metadata.
const copier = "gcr.io/go-containerregistry/gcrane:v0.22.1@sha256:67b9993e083198db3d30ae6d2bb685cc67a45494a3c485ef2fa9994715bee9ff"

# The release's images, copied by digest from the preview its tests ran
# against, so what was tested is, byte for byte, what releases. Cloud Build in
# the release's project copies them, and its account reads the previews'
# repository: a grant its owner makes once (docs/release-targets.md#previews).
# The copy starts while the tests run, as `candidate`; `finish-copy` tags the
# release's only after they passed.
def start-copy [plan: record, name: string, services: list<string>, from: record]: nothing -> record {
	let p = $plan.project
	let refs = ($services | each {|svc|
		let src = ($from.pushed | get -o $svc)
		if $src == null { error make {msg: $"the preview has no ($svc) image to release"} }
		{svc: $svc, src: $"($from.registry)/($name)-($svc)@($src.digest)", digest: $src.digest, repo: $"($plan.registry)/($name)-($svc)"}
	})
	let work = (mktemp -d -t gcp-copy.XXXXXX | str trim)
	{
		steps: ($refs | each {|r| {name: $copier, args: ["cp" $r.src $"($r.repo):($plan.candidateTag)"]} })
		options: {logging: "CLOUD_LOGGING_ONLY"}
		timeout: "1200s"
	} | to yaml | save -f $"($work)/cloudbuild.yaml"
	print $"gcp: (stamp) copying the tested ($services | str join ', ') from the preview"
	let build = (gc builds submit --no-source --config $"($work)/cloudbuild.yaml" --project $p --async --format "value(id)" | str trim)
	rm -rf $work
	{build: $build, project: $p, registry: $from.registry, refs: $refs, tag: $plan.tag}
}

# The copy to its end, and each image tagged the release's once its digest is
# the tested one.
def finish-copy [copy: record]: nothing -> record {
	let p = $copy.project
	mut status = "QUEUED"
	while $status in ["QUEUED" "PENDING" "WORKING"] {
		$status = (gc builds describe $copy.build --project $p --format "value(status)" | str trim)
		if $status in ["QUEUED" "PENDING" "WORKING"] { sleep 3sec }
	}
	if $status != "SUCCESS" {
		let builds = (build-account $p)
		let log = (do { ^gcloud --quiet logging read $"resource.type=\"build\" AND resource.labels.build_id=\"($copy.build)\"" --project $p --order desc --limit 20 --format "value(textPayload)" } | complete | get stdout | lines | reverse | str join (char nl))
		error make {msg: $"the preview's images were not copied \(($status); its repository may not let ($builds) read it: gcloud artifacts repositories add-iam-policy-binding ($copy.registry | split row '/' | last) --project ($copy.registry | split row '/' | get 1) --location ($copy.registry | split row '-docker' | first) --member serviceAccount:($builds) --role roles/artifactregistry.reader\):\n($log)"}
	}
	$copy.refs | par-each --keep-order {|r|
		gc artifacts docker tags add $"($r.repo)@($r.digest)" $"($r.repo):($copy.tag)" | ignore
		let digest = (gc artifacts docker images describe $"($r.repo):($copy.tag)" --format "value(image_summary.digest)" | str trim)
		if $digest != $r.digest { error make {msg: $"($r.repo):($copy.tag) is ($digest), not the tested ($r.digest)"} }
		{svc: $r.svc, ref: {tag: $copy.tag, digest: $digest}}
	} | reduce -f {} {|it, acc| $acc | insert $it.svc $it.ref }
}

# The domain onto the service, through Cloud Run's domain-mapping API: gcloud
# reaches it only from its beta component, which a release cannot assume. The
# records it prints go to the domain's DNS; Google wants the domain verified
# first (Search Console), which no release can do for its owner.
def map-domain [domain: string, service: string, project: string, region: string] {
	let api = $"https://($region)-run.googleapis.com/apis/domains.cloudrun.com/v1/namespaces/($project)/domainmappings"
	let auth = [Authorization $"Bearer (gc auth print-access-token | str trim)"]
	let got = (http get --full --allow-errors --headers $auth $"($api)/($domain)")
	let mapping = if $got.status == 404 {
		let made = (http post --full --allow-errors --headers $auth --content-type application/json $api {
			apiVersion: "domains.cloudrun.com/v1", kind: "DomainMapping"
			metadata: {name: $domain, namespace: $project}
			spec: {routeName: $service}
		})
		if $made.status >= 300 {
			print $"gcp: (stamp) ($domain) is not mapped: ($made.body.error?.message? | default ($made.body | to json))"
			print $"gcp: (stamp) verify it first: gcloud domains verify ($domain)"
			return
		}
		$made.body
	} else if $got.status >= 300 {
		error make {msg: $"($api)/($domain) answered ($got.status): ($got.body | to json)"}
	} else { $got.body }
	let ready = ($mapping.status?.conditions? | default [] | where type == "Ready" | get 0?)
	if ($ready.status? | default "") != "True" {
		print $"gcp: (stamp) ($domain) is mapped but not ready: ($ready.message? | default 'Google is still provisioning it')"
		print $"gcp: (stamp) an unverified domain is verified once by its owner: gcloud domains verify ($domain)"
	}
	let records = ($mapping.status?.resourceRecords? | default [])
	if ($records | is-not-empty) {
		print $"gcp: (stamp) ($domain)'s DNS records:"
		print ($records | select -o type name rrdata | table)
	}
}

# A job applied and run to its end; its logs are where a failure says why.
def run-job [file: string, name: string, what: string, project: string, region: string] {
	gc run jobs replace $file --region $region --project $project | ignore
	print $"gcp: (stamp) ($what) \(($name)\)"
	let run = (^gcloud --quiet run jobs execute $name --region $region --project $project --wait | complete)
	if $run.exit_code != 0 {
		error make {msg: $"($name) failed: ($run.stderr | str trim)\nlogs: gcloud logging read 'resource.labels.job_name=($name)' --project ($project) --limit 40"}
	}
}

# The ticker's clock: one Cloud Scheduler job POSTing to the door's /poke each
# minute, made or brought to the plan's. It carries the service token, as the
# compose clock does: the service answers anyone, so Cloud Run has no OIDC
# token to check (mecha's services/ticker, the cloud clock), and the ticker
# compares the bearer itself. No retry: the next minute recomputes the same.
def ensure-clock [clock: record, token: string, project: string, region: string] {
	let common = [--location $region --project $project --schedule $clock.schedule --time-zone Etc/UTC --uri $clock.uri --http-method POST --max-retry-attempts 0 --attempt-deadline 60s]
	let header = $"Authorization=Bearer ($token)"
	if (exists scheduler jobs describe $clock.name --location $region --project $project) {
		gc scheduler jobs update http $clock.name ...$common --update-headers $header | ignore
	} else {
		gc scheduler jobs create http $clock.name ...$common --headers $header | ignore
	}
	# A job made just after the API is enabled can sit past its first slot
	# until something runs it; running it once also pokes the new revision.
	gc scheduler jobs run $clock.name --location $region --project $project | ignore
	print $"gcp: (stamp) the ticker's clock \(($clock.name)\) pokes ($clock.uri) each minute"
}

# A preview stopped: what runs against its database (its service, jobs and
# clock), so the database is no one's.
def stop-preview [plan: record] {
	let p = $plan.project
	let r = $plan.region
	let n = $plan.names
	if (exists run services describe $plan.service --region $r --project $p) { gc run services delete $plan.service --region $r --project $p | ignore }
	for svc in ($n.sidecarServices? | default {} | values) {
		if (exists run services describe $svc --region $r --project $p) { gc run services delete $svc --region $r --project $p | ignore }
	}
	for job in [$n.job $n.migrateJob] {
		if (exists run jobs describe $job --region $r --project $p) { gc run jobs delete $job --region $r --project $p | ignore }
	}
	if (exists scheduler jobs describe $n.clock --location $r --project $p) { gc scheduler jobs delete $n.clock --location $r --project $p | ignore }
}

# A preview to deploy afresh on its instance as it stands: stopped, and its
# database dropped and made again empty, for the deploy to build the schema in.
# Dropping it drops the replication slot its electric left there. Making it
# again is here, not left to setup, which a release skips when nothing it sets
# changed: the schema job would find no database at all.
def empty-preview [plan: record] {
	stop-preview $plan
	let n = $plan.names
	# Cloud SQL answers a database on a missing instance with a 403, not a
	# 404: an app's first preview has no instance yet.
	if not (exists sql instances describe $n.instance --project $plan.project) { return }
	for db in ([$n.database] | append ($n.extraDatabases? | default [])) {
		if (exists sql databases describe $db --instance $n.instance --project $plan.project) {
			print $"gcp: (stamp) emptying the preview ($plan.preview): dropping database ($db) on ($n.instance)"
			gc sql databases delete $db --instance $n.instance --project $plan.project | ignore
			gc sql databases create $db --instance $n.instance --project $plan.project | ignore
		}
	}
}

# A preview removed: its service, jobs, instance and secrets. Its images stay
# for the repository's cleanup policy; nothing the release made is touched.
def delete-preview [plan: record] {
	let p = $plan.project
	let n = $plan.names
	stop-preview $plan
	if (exists sql instances describe $n.instance --project $p) { gc sql instances delete $n.instance --project $p | ignore }
	for secret in (($n.secrets | values) | append ($n.extraDatabaseSecrets? | default {} | values) | append ($n.extraDatabasePasswords? | default {} | values) | append (setup-marker $plan)) {
		if (exists secrets describe $secret --project $p) { gc secrets delete $secret --project $p | ignore }
	}
	print $"gcp: (stamp) preview ($plan.preview) removed"
}

# The Cloud Run services a plan deploys and the prefix its instance, jobs and
# secrets are named by, in its project.
def claims [plan: record]: nothing -> list<string> {
	[$plan.service ($plan.names.job | str replace -r '-initdb$' '')] | append ($plan.names.sidecarServices? | default {} | values) | each {|n| $"($plan.project)/($n)" }
}

# What of `theirs`, another deployment's plan, `mine` would take.
export def collisions [mine: record, theirs: record]: nothing -> list<string> {
	let held = (claims $theirs)
	claims $mine | where {|c| $c in $held } | uniq
}

# Refuses a release or preview whose service or resources another gcp
# deployment of the app holds: app's preview rc is a deployment named
# app-rc's, and a deployment named as release.cue's service is that service.
# Another deployment's previews are parted from it by `--` (GCP.deployment).
def refuse-shared [cue_path: string, plan: record, deployment: string] {
	let facts_path = ($cue_path | path dirname | path join .pronto cluster.json)
	if not ($facts_path | path exists) { error make {msg: $"($facts_path) is missing: generate the app before releasing it"} }
	let on = (read-config ($cue_path | path dirname) | get deployments | items {|n, d| {n: $n, t: $d.target} } | where t == gcp | get n)
	let others = (open $facts_path | get -o deploymentNames | default {} | items {|n, v| {n: $n, v: $v} } | where {|d| $d.n in $on and $d.v != $deployment } | get v)
	for other in $others {
		let shared = (collisions $plan (plan-of $cue_path "" $other))
		if ($shared | is-not-empty) {
			error make {msg: $"deployment ($deployment)(if ($plan.preview? | is-empty) { '' } else { $"'s preview ($plan.preview)" }) would take ($shared | str join ', '), which deployment ($other) holds: name them apart"}
		}
	}
}

# What a release or a preview deploys, from the plan release.cue renders for
# it, ending once its address answers; the images it ran, by digest. A
# release given a tested preview's (`from`) runs those, copied, not rebuilt.
def deploy [app_info: record, preview: string, dry_run: bool, snapshot: bool, from?: record]: nothing -> record {
	# The roles the app's schema grants PostgREST's login, as generate wrote them.
	let facts_path = ($app_info.cue_path | path dirname | path join .pronto cluster.json)
	if not ($facts_path | path exists) { error make {msg: $"($facts_path) is missing: generate the app before releasing it"} }
	let facts = (open $facts_path)
	if not $facts.server { error make {msg: $"($facts_path): this app has no server tier to release to GCP"} }
	let inputs_path = ($app_info.cue_path | path dirname | path join .pronto check-inputs.json)
	if not ($inputs_path | path exists) { error make {msg: $"($inputs_path) is missing: generate the app before releasing it"} }
	let applied = (open $inputs_path | get -o rawMigrations | default [] | each {|r| $r.name })
	let base = {GCP: ({deployment: $app_info.deployment, database: {tokenRoles: $facts.tokenRoles, declaredRoles: ($facts.declaredRoles? | default []), applied: $applied}} | merge (if ($preview | is-empty) { {} } else { {preview: $preview} }))}
	let plan0 = (plan-of $app_info.cue_path $preview $app_info.deployment)
	refuse-shared $app_info.cue_path $plan0 $app_info.deployment
	let services = (do { cd $app_info.dir; ^docker compose --profile "*" config --services } | lines)
	let refused = ($services | where {|s| $s in $unbuilt })
	if ($refused | is-not-empty) {
		error make {msg: $"Cloud Run does not run ($refused | str join ', '); declare GKE in release.cue for the native Kubernetes stack"}
	}
	if $dry_run {
		print $plan0.jobYaml; print "---"; print $plan0.serviceYaml
		for y in ($plan0.sidecarServicesYaml | values) { print "---"; print $y }
		return {}
	}

	let gcp_meta = (^cue export --expression '{name: GCP.name, oidc: GCP.auth.oidc, authSecrets: [for k, _ in GCP.auth.secrets {k}], sidecars: {for n, c in GCP.sidecars {(n): [for k, _ in c.env {k}]}}}' --out json $app_info.cue_path | from json)
	let name = ($gcp_meta.name | str trim)
	# The cluster's migrate step runs where the app has ledger migrations, permissions to reconcile or engines, as in compose.
	let has_migrate = ("migrate" in $services)
	let has_render = ("render" in $services)
	let has_airlock = ("airlock" in $services)
	let has_bifrost = ("tsbifrost" in $services)
	let has_blobs = ("rclone-s3" in $services)
	let has_imgproxy = ("imgproxy" in $services)
	if $has_blobs and ($plan0.blobBuckets? | default [] | is-empty) {
		error make {msg: "GCP.blobs.buckets must list at least one GCS bucket when blobs are enabled"}
	}
	# The ticker, where the app declares a schedule or a machine's timer.
	let has_ticker = ("ticker" in $services)
	# The app's own containers beside them (GCP.sidecars), each one of its compose services.
	let missing = ($plan0.sidecars | where {|s| $s not-in $services })
	if ($missing | is-not-empty) {
		error make {msg: $"GCP.sidecars names ($missing | str join ', '), which the app's compose project does not define"}
	}
	let images = ($runtime | append (if $has_migrate { ["migrate" "schema"] } else { [] }) | append (if $has_ticker { ["ticker"] } else { [] }) | append (if $has_render { ["render"] } else { [] }) | append (if $has_airlock { ["airlock"] } else { [] }) | append (if $has_bifrost { ["tsbifrost"] } else { [] }) | append (if $has_blobs { ["rclone-s3"] } else { [] }) | append (if ($has_imgproxy and ($plan0.blobImgproxy? | default true)) { ["imgproxy"] } else { [] }) | append $plan0.sidecars | uniq)
	let pushed = if $snapshot { {} } else {
		print $"gcp: (stamp) setting up ($plan0.service)'s project"
		ensure-infrastructure $plan0
		if $from == null { push-images $app_info.dir $plan0 $name $images } else {
			# The copy the gate started while it tested, when it copied these images.
			let started = ($from.copy? | default null)
			let copy = if $started != null and (($started.refs | get svc | sort) == ($images | sort)) { $started } else { start-copy $plan0 $name $images $from }
			finish-copy $copy
		}
	}

	# The deployment released, whose section the airlock and auth read.
	let deployment = (release-deployment (read-config $app_info.dir) gcp)
	# Each provider's client compose gives the auth service, under what
	# release.cue sets. Read with no seal key in the environment, so the
	# airlock's shows the local stack's default, the development key the
	# release refuses.
	let compose = (do { hide-env -i AIRLOCK_SEAL_KEY AIRLOCK_SEAL_KEY_PREVIOUS; cd $app_info.dir; ^docker compose --profile "*" config --format json } | from json)
	# Cloud Run's airlock has no daprd: its mesh address is the AI gateway, so
	# an effect the deployment reaches anywhere else would reach that.
	if $has_airlock {
		let elsewhere = ($deployment.section.effects? | default {} | items {|n, s| {n: $n, s: $s} } | where {|e| $e.s != null and ("deployed" not-in $e.s) and ("ai" not-in $e.s) } | get n)
		if ($elsewhere | is-not-empty) {
			error make {msg: $"release@gcp runs AI effects alone: deployment ($deployment.name) also reaches ($elsewhere | str join ', ')"}
		}
	}
	let auth_env = $compose.services.auth.environment
	let config_at = ($auth_env.PRONTO_CONFIG? | default "")
	if $config_at == "" { error make {msg: "the compose project's auth service reads no deployment's configuration, PRONTO_CONFIG: generate the app before releasing it"} }
	if ($auth_env.OIDC_PROVIDERS? | default "" | is-not-empty) {
		error make {msg: "the compose project's auth service sets OIDC_PROVIDERS, and its providers are the deployment's identity: generate the app before releasing it"}
	}
	let providers = ($deployment.section.identity?.providers? | default [])
	let fixed_map = $gcp_meta.oidc
	for e in ($fixed_map | transpose k v) {
		if $e.v == "origin" {
			error make {msg: $"GCP.auth.oidc cannot fix ($e.k) to 'origin'; declare it in program.cue so release@gcp can register a client_id"}
		}
	}
	let fixed = ($fixed_map | columns)
	let settings = ($auth_env | transpose key value | where {|e| ($e.key starts-with "OIDC_") and ($e.key not-in $fixed) and not ($e.key ends-with "_CLIENT_SECRET") }
		| reduce -f {} {|it, acc| $acc | insert $it.key $it.value })
	let auth_own = ($auth_env | transpose key value | where {|e| ($e.key starts-with "AUTH_") or ($e.key == "SECURITY_NOTIFY_URL" and ($e.value | into string | is-not-empty)) } | reduce -f {} {|it, acc| $acc | insert $it.key ($it.value | into string) })
	for key in ["SECURITY_NOTIFY_SECRET" "RECOVERY_CODE_SECRET"] {
		if (($auth_env | get -o $key | default "" | into string) | is-not-empty) and ($key not-in $gcp_meta.authSecrets) {
			error make {msg: $"compose sets auth's ($key) but GCP.auth.secrets.($key) is not bound to a Secret Manager secret"}
		}
	}
	let number = if $snapshot { "000000000000" } else { (gc projects describe $plan0.project --format "value(projectNumber)" | str trim) }
	let data_file = (mktemp -t gcp.XXXXXX.json | str trim)
	let migrate = if $has_migrate { {migrate: {env: (migrate-env $compose $deployment.name)}} } else { {} }
	let render_cfg = if $has_render { {render: {enabled: true}} } else { {} }
	# compose's airlock holds the seal key where an effect reads a secret field.
	let has_seal = $has_airlock and ("AIRLOCK_SEAL_KEY" in ($compose.services.airlock.environment? | default {}))
	let airlock_cfg = if $has_airlock { {airlock: {enabled: true, deployment: $deployment.name, tsbifrost: $has_bifrost, seal: $has_seal}} } else { {} }
	let blobs_cfg = if $has_blobs { {blobs: ({enabled: true} | merge (if $has_imgproxy { {} } else { {imgproxy: false} }))} } else { {} }
	let ticker = if $has_ticker { {ticker: {env: ($compose.services.ticker.environment? | default {} | reject -o CRUD_URL SERVICE_JWT PORT)}} } else { {} }
	# Each sidecar's compose environment, its peers where it finds them: at their
	# loopback ports in the cluster's instance, through the door and at the
	# others' addresses for one apart, which the service's address names. A key
	# release.cue sets is the release's, over compose's, as auth.oidc's are.
	let run_host = $"($plan0.service)-($number).($plan0.region).run.app"
	# Registered for where readers are, as the plan's ORIGIN is: its domain, or its address.
	let oidc = if $snapshot { $settings } else {
		let registered = (registered-clients {oidc: ($settings | merge $fixed_map), providers: $providers, broker: ($deployment.section.identity?.broker? | default "")} $"https://($plan0.domain? | default $run_host)" $app_info.dir)
		$fixed | reduce -f $registered {|k, acc| $acc | reject -o $k }
	}
	let peers = (plan-with $app_info.cue_path ({GCP: {runHost: $run_host}} | merge deep $base)).peers
	let own = $gcp_meta.sidecars
	let sidecars = ($plan0.sidecars | reduce -f {} {|n, acc|
		let set = ($own | get -o $n | default [])
		let compose_env = ($compose.services | get $n | get environment? | default {} | transpose key value | where {|e| $e.key not-in $set }
			| reduce -f {} {|e, all| $all | insert $e.key ($peers | get $n | transpose peer at | reduce -f ($e.value | into string) {|l, v| $v | str replace -a $l.peer $l.at }) })
		$acc | insert $n {env: $compose_env}
	})
	let sidecar_env = if ($sidecars | is-empty) { {} } else { {sidecars: $sidecars} }
	{GCP: ({image: {pushed: $pushed}, auth: {oidc: $oidc, env: $auth_own, deployment: {name: $deployment.name, config: $config_at}, providers: $providers}, runHost: $run_host} | merge $migrate | merge $ticker | merge $sidecar_env | merge $render_cfg | merge $airlock_cfg | merge $blobs_cfg | merge ($base.GCP? | default {}))} | to json | save -f $data_file
	let plan = (render $app_info.cue_path $data_file)
	rm $data_file
	mkdir dist/gcp
	$plan.jobYaml | save -f dist/gcp/job.yaml
	$plan.serviceYaml | save -f dist/gcp/service.yaml
	for s in ($plan.sidecarServicesYaml | transpose name yaml) { $s.yaml | save -f $"dist/gcp/sidecar-($s.name).yaml" }
	if $snapshot { print $"gcp: (stamp) rendered dist/gcp/job.yaml and dist/gcp/service.yaml; nothing applied"; return {} }

	let p = $plan.project
	let r = $plan.region
	for key in ($plan.oidcSecretKeys | append ($plan.sidecarSecretKeys? | default []) | uniq) {
		if not (exists secrets describe $key --project $p) {
			error make {msg: $"secret ($key) is missing: create it with `gcloud secrets create ($key) --project ($p) --data-file=-`"}
		}
	}
	# The seal key, as an effect's other secrets: made out of band, never here.
	# A release environment that carries it (staging's, decrypted from SOPS)
	# keeps it in Secret Manager, a new value a new version; one that does not
	# needs it there already, as production's is. Never the repository's
	# development key. A rotation maps the replaced one for five minutes as
	# GCP.airlock.secrets.AIRLOCK_SEAL_KEY_PREVIOUS (mecha's
	# services/airlock/README.md#rotating-the-seal-key).
	if $plan.airlockSeal {
		let key = ($env.AIRLOCK_SEAL_KEY? | default "" | str trim)
		let name = $plan.names.secrets.AIRLOCK_SEAL_KEY
		# Compared as the bytes it decodes to, in either base64 alphabet, padded
		# or not, wrapped or not, before anything is deployed; the airlock
		# refuses it by its id at start, however its PKCS#8 is spelled.
		let bare = {|k|
			let s = ($k | str replace -a -r '[\s=]' '' | str replace -a '-' '+' | str replace -a '_' '/')
			if ($s | is-empty) { "" } else { $s + ('' | fill -c '=' -w ((4 - ($s | str length) mod 4) mod 4)) | decode base64 | encode hex }
		}
		if (do $bare $key) == (do $bare $compose.services.airlock.environment.AIRLOCK_SEAL_KEY) or (do $bare ($env.AIRLOCK_SEAL_KEY_PREVIOUS? | default "")) == (do $bare $compose.services.airlock.environment.AIRLOCK_SEAL_KEY) {
			error make {msg: "AIRLOCK_SEAL_KEY is the repository's development key, which only the local stack seals to: give this deployment a key of its own"}
		}
		if ($key | is-not-empty) {
			ensure-secret $name $p $key | ignore
		} else if not (exists secrets describe $name --project $p) {
			error make {msg: $"AIRLOCK_SEAL_KEY is required: an effect reads a secret field, which is sealed to it. Set it in this release's environment, or create secret ($name) with `gcloud secrets create ($name) --project ($p) --data-file=-`; mecha's services/airlock/seal-key.ts prints one"}
		}
	}
	# What the Managed Prometheus sidecar scrapes, which it reads as a mounted secret.
	if ($plan.scrapeConfig | is-not-empty) { ensure-secret $plan.names.scrapeConfig $p $plan.scrapeConfig | ignore }
	for c in ($plan.sidecarScrapeConfigs | transpose secret config) { ensure-secret $c.secret $p $c.config | ignore }
	if ($plan.preview? | is-empty) {
		let base_secrets = ($plan.names.secrets | reject -o AIRLOCK_SEAL_KEY | values)
		let mounted = (
			$base_secrets
			| append (if $plan.airlockSeal { [$plan.names.secrets.AIRLOCK_SEAL_KEY] } else { [] })
			| append ($plan.names.extraDatabaseSecrets? | default {} | values)
			| append ($plan.names.extraDatabasePasswords? | default {} | values)
			| append $plan.oidcSecretKeys
			| append ($plan.sidecarSecretKeys? | default [])
			| append (if ($plan.scrapeConfig | is-not-empty) { [$plan.names.scrapeConfig] } else { [] })
			| append ($plan.sidecarScrapeConfigs | columns)
		)
		bind-secrets $mounted $plan.names.serviceAccount $p
	}
	run-job dist/gcp/job.yaml $plan.names.job (if $has_migrate { "building the schema and carrying it forward" } else { "building the schema" }) $p $r
	# The migrate job an earlier release ran apart, which this one's job does.
	if (exists run jobs describe $plan.names.migrateJob --region $r --project $p) { gc run jobs delete $plan.names.migrateJob --region $r --project $p | ignore }
	print $"gcp: (stamp) deploying ($plan.service)"
	fresh-schema-runtime $plan.serviceYaml | save -f dist/gcp/service.yaml
	gc run services replace dist/gcp/service.yaml --region $r --project $p | ignore
	if ($plan.iap? | default false) {
		# Behind Identity-Aware Proxy only IAP's own agent invokes the service, and
		# only the people the owner admits reach it: nobody else at all.
		gc services enable iap.googleapis.com --project $p | ignore
		# IAP's service agent, made once a project (gcloud has it only in beta).
		let token = (gc auth print-access-token | str trim)
		^curl --silent --fail --show-error --output /dev/null -X POST -H $"Authorization: Bearer ($token)" $"https://serviceusage.googleapis.com/v1beta1/projects/($number)/services/iap.googleapis.com:generateServiceIdentity"
		gc run services add-iam-policy-binding $plan.service --region $r --project $p --member $"serviceAccount:service-($number)@gcp-sa-iap.iam.gserviceaccount.com" --role roles/run.invoker | ignore
		let policy = (gc run services get-iam-policy $plan.service --region $r --project $p --format json | from json)
		if ($policy.bindings? | default [] | any {|b| $b.role == "roles/run.invoker" and "allUsers" in $b.members }) {
			gc run services remove-iam-policy-binding $plan.service --region $r --project $p --member allUsers --role roles/run.invoker --condition None | ignore
		}
	} else {
		gc run services add-iam-policy-binding $plan.service --region $r --project $p --member allUsers --role roles/run.invoker | ignore
	}
	# Each sidecar apart, once the door it reaches the gateway through is up;
	# public as the door is, which dials it. They and the ticker's clock are
	# each other's strangers, so they are made together.
	let sidecars = ($plan.sidecarServicesYaml | columns | each {|s| {sidecar: $s} })
	let clock = if ($plan.clock? | is-not-empty) { [{clock: $plan.clock}] } else { [] }
	$sidecars | append $clock | par-each {|t|
		if ($t.clock? | is-not-empty) {
			ensure-clock $t.clock (gc secrets versions access latest --secret $plan.names.secrets.SERVICE_JWT --project $p) $p $r
		} else {
			let svc = ($plan.names.sidecarServices | get $t.sidecar)
			print $"gcp: (stamp) ($t.sidecar) apart \(($svc)\)"
			gc run services replace $"dist/gcp/sidecar-($t.sidecar).yaml" --region $r --project $p | ignore
			gc run services add-iam-policy-binding $svc --region $r --project $p --member allUsers --role roles/run.invoker | ignore
		}
	} | ignore

	let address = $"https://($plan.service)-($number).($r).run.app"
	for d in ([$plan.domain?] | compact | append $plan.aliases) { map-domain $d $plan.service $p $r }
	# Live means the address answers, not that gcloud returned, which waits for
	# the revision to be ready: half a minute at most, not curl's backoff,
	# whose eighth retry comes four minutes in.
	let health = (^curl --silent --output /dev/null --write-out "%{http_code}" --connect-timeout 5 --retry 10 --retry-delay 3 --retry-max-time 30 --retry-all-errors $"($address)/health")
	# Behind IAP the address answers with its sign-in, a redirect, to a stranger such as this.
	let ok = if ($plan.iap? | default false) { ["200", "302"] } else { ["200"] }
	if $health not-in $ok { error make {msg: $"($address)/health answered ($health)"} }
	print $"gcp: (stamp) ($plan.service) is live at ($address)"
	$pushed
}

# The release's copy of a tested preview's images, started before its tests
# end, where the release's repository is there already; null where it is not,
# for the release to copy them once it made it.
def start-early-copy [cue_path: string, deployment: string, from: record]: nothing -> any {
	let plan = (plan-of $cue_path "" $deployment)
	if not (exists artifacts repositories describe $plan.repository --location $plan.region --project $plan.project) { return null }
	let name = (^cue export --expression GCP.name --out text $cue_path | str trim)
	start-copy $plan $name ($from.pushed | columns) $from
}

export def main [
	--snapshot      # Build and render only, change nothing in the project
	--dry-run       # Print what would be applied and exit
	--app: string   # Application name or path
	--name: string  # The deployment's name, which names its service, database and secrets
	--preview: string # A pull request's own copy beside the release, such as pr-32
	--delete        # Remove the preview, when its pull request closes
	--no-gate       # Release without testing a preview of it first
] {
	$env.GCP_T0 = (date now)
	let app_info = (resolve-app $app | insert deployment (deployment-name $name))
	# sayt hands a release's own flags over as SAY_RELEASE_ARGS_<FLAG>, and only
	# so where the rule has more than one command: each is read from there too,
	# as a dry run that missed it would release.
	let given = {|flag| ($env | get -o $"SAY_RELEASE_ARGS_($flag)" | default "") not-in ["" "false"] }
	let preview = ($preview | default ($env.SAY_RELEASE_ARGS_PREVIEW? | default ""))
	let delete = ($delete or (do $given DELETE))
	let dry_run = ($dry_run or (do $given DRY_RUN))
	let snapshot = ($snapshot or (do $given SNAPSHOT))
	let no_gate = ($no_gate or (do $given NO_GATE))
	if (declares-gke $app_info.cue_path) {
		if $delete or ($preview | is-not-empty) {
			error make {msg: "GKE releases do not support Cloud Run preview lifecycle flags"}
		}
		release-gke --app $app_info.dir --name $app_info.deployment --cluster-env gke --snapshot=$snapshot --dry-run=$dry_run
		return
	}
	# The deployment PRONTO_DEPLOYMENT names runs as the name the release is
	# told, checked before any preview is stopped, emptied or deleted.
	let facts_path = ($app_info.dir | path join .pronto cluster.json)
	if not ($facts_path | path exists) { error make {msg: $"($facts_path) is missing: generate the app before releasing it"} }
	named-as (open $facts_path) (release-deployment (read-config $app_info.dir) gcp).name $app_info.deployment
	if $delete {
		if ($preview | is-empty) { error make {msg: "--delete removes a preview: name it with --preview; a release is never deleted here"} }
		let doomed = (plan-of $app_info.cue_path $preview $app_info.deployment)
		refuse-shared $app_info.cue_path $doomed $app_info.deployment
		delete-preview $doomed
		return
	}
	# A release goes behind its integration tests, run against a preview of
	# what it deploys (verify.nu), rather than a stack on the machine releasing:
	# the preview, then the tests, then the release of the very images tested,
	# and the preview stopped whatever happened. A preview, a dry run or a
	# snapshot deploys as asked.
	if ($preview | is-not-empty) or $dry_run or $snapshot or $no_gate {
		deploy $app_info $preview $dry_run $snapshot | ignore
		return
	}
	# The gate's preview is `rc`, whose Cloud SQL instance outlives it: making
	# one is most of ten minutes. Each release starts it on an empty database,
	# so one release at a time; `--preview rc --delete` removes it all.
	let rc = "rc"
	let rc_plan = (plan-of $app_info.cue_path $rc $app_info.deployment)
	print $"gcp: (stamp) testing a preview \(($rc)\) before the release"
	#
	# The tests' own images build in Cloud Build while the preview deploys, and
	# run once it is up; while they run, the release's project copies the
	# preview's images, which it tags the release's only once they passed.
	refuse-shared $app_info.cue_path $rc_plan $app_info.deployment
	let outcome = (try {
		empty-preview $rc_plan
		let drivers = (start-drivers $app_info.dir $rc_plan)
		let failed = (try {
			let tested = (deploy $app_info $rc false false)
			go-drivers $drivers
			let from = {registry: $rc_plan.registry, pushed: $tested}
			let copy = (start-early-copy $app_info.cue_path $app_info.deployment $from)
			finish-drivers $drivers
			try { deploy $app_info "" false false ($from | merge {copy: $copy}) | ignore } catch {|e|
				drivers-log $drivers
				error make {msg: $e.msg}
			}
			null
		} catch {|e| $e.msg })
		if $failed != null {
			cancel-drivers $drivers
			error make {msg: $failed}
		}
		{drivers: $drivers}
	} catch {|e| {msg: $e.msg} })
	stop-preview $rc_plan
	if "msg" in $outcome { error make {msg: $outcome.msg} }
	# The tests' log, read once the release is live rather than before it.
	print $"gcp: (stamp) ($app_info.deployment) is released; what the tests printed:"
	drivers-log $outcome.drivers
}
