package schema

import (
	"encoding/json"
	"encoding/yaml"
	"list"
	"strconv"
	"strings"

	"github.com/bonisoft3/pronto/initdb"
	"github.com/bonisoft3/pronto/resilience"
)

// #Release is an app on GCP: Cloud SQL for its database, and caddy, crud, auth
// and electric (plus optional render, airlock, and tsbifrost) as containers of
// one Cloud Run service, sharing localhost the way mecha's bundled unit does
// (docs/deployment.md#the-bundled-unit), beside the Cloud SQL Auth Proxy. One
// instance at most, since electric is one; none while nobody plays.
#Release: {
	let R = self

	// The app's compose project name, which names its database, secrets and images.
	name: =~"^[a-z]([-a-z0-9]{0,28}[a-z0-9])?$"
	// The Cloud Run service readers reach; the app's name unless it is known by
	// another.
	service: *name | =~"^[a-z]([-a-z0-9]{0,47}[a-z0-9])?$"
	// The deployment released (docs/release-targets.md#deployments), filled
	// by the release from its name: its service, database, jobs, secrets and
	// account are named for it. The one running as the app is served as
	// `service` at `domain`; another, by its own name at its run.app address
	// alone. Its run account, `<deployment>-run`, is 6 to 30 characters, and
	// it holds no `--`, which parts it from its previews'.
	deployment: *name | =~"^[a-z][-a-z0-9]{0,24}[a-z0-9]$" & !~"--"
	project: =~"^[a-z][a-z0-9-]{4,28}[a-z0-9]$"
	region:  *"us-central1" | =~"^[a-z]+-[a-z]+[0-9]$"
	// The Artifact Registry repository, in the region.
	repository: *"pronto" | =~"^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$"
	// The address readers reach, mapped onto the service; absent, its run.app
	// one, which the release fills from the project's number.
	domain:  *"" | =~"^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$"
	runHost: *"" | =~"^[a-z0-9-]+\\.[a-z0-9-]+\\.run\\.app$"
	// Other names mapped onto the service, each sent on to the domain by the
	// door (www, say): a passkey's relying party is the domain alone.
	aliases: *[] | [...=~"^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$"]
	sqlTier: *"db-f1-micro" | string
	// Which Cloud SQL instance holds the database: raising it starts the app on
	// a new, empty one, the way an initdb set no pgroll migration carries forward
	// reaches production. The earlier instance is left as it was, a backup and
	// the way back, until its owner deletes it.
	sqlGeneration: *1 | int & >=1
	// A pull request's own copy of the app, beside the released one: its own
	// service, Cloud SQL instance, jobs and secrets, each named for the app and
	// the preview, at the service's run.app address with no domain or alias
	// mapped. The release sets it (`sayt release@gcp --preview=pr-32`), and
	// `--delete` removes all of it when the pull request closes.
	// No `--`, which parts another deployment's name from its preview's, nor
	// a tag of the release's own.
	preview: *"" | =~"^[a-z0-9]([-a-z0-9]{0,14}[a-z0-9])?$" & !~"--" & !="release" & !="candidate"
	// The project previews run in, apart from the release's: everything a
	// preview makes, its images and its account are there, so whoever deploys
	// previews holds no role in the released app's project. Absent, previews
	// run beside the release.
	previewProject: *"" | =~"^[a-z][a-z0-9-]{4,28}[a-z0-9]$"

	// Identity-Aware Proxy in front of the service: only the people the project's
	// owner admits (roles/iap.httpsResourceAccessor on it) reach the app, for an
	// app that acts for its owner alone. A preview has none, so the gate's
	// drivers reach it; it holds nothing of the release's.
	iap: *false | bool
	// The instance's CPU unthrottled between requests, for work that runs while
	// nobody is asking (a sidecar's long task).
	alwaysOn: *false | bool

	// Electric's share of the instance. Its memory holds every shape it keeps
	// (its storage is the instance's /tmp, which Cloud Run keeps in memory), so
	// an app whose screens keep many shapes live, one per parent row for a
	// folder under a shared parent, asks for more: without it a page's first
	// load ran the container out of memory and restarted the instance. Its
	// pool is how many snapshots it builds at once.
	electric: {
		memory: *"1Gi" | =~"^[1-9][0-9]*(Mi|Gi)$"
		cpu:    *1000 | int & >=250 & <=4000
		pool:   *#Pools.electric | int & >=2 & <=40
	}

	// Filled by the release from what it pushed: a revision resolves a tag once,
	// so every image is named by digest (mecha's docs/deployment.md, what bites).
	image: {
		tag: *"latest" | string
		pushed: [string]: {tag: string, digest: =~"^sha256:[0-9a-f]{64}$"}
	}

	// Present where the app's compose project runs the cluster's migrate step: the
	// environment compose gives it beside its DATABASE_URL, filled by the release,
	// and what its image runs (mecha's migrate entrypoint), which the schema job
	// runs after initdb.
	migrate?: {
		env: [string]: string
		command: *["/migrate.sh", "/pgroll", "00_initdb"] | [...string]
	}

	// Present where the app's compose project builds the SSR render sidecar.
	render: {
		enabled: *false | bool
	}

	// Present where the app's compose project declares external effects (airlock)
	// and optional tiered AI routing through tsbifrost (proxying to Gemini / Imagen
	// on GCP via GEMINI_API_KEY in Secret Manager).
	airlock: {
		enabled:   *false | bool
		// The deployment it runs as (k8s/release.nu release-deployment).
		deployment?: =~"^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$"
		tsbifrost: *false | bool
		// Provider API keys (e.g. GEMINI_API_KEY) mounted into tsbifrost/airlock
		// from Secret Manager, keyed by environment variable name.
		secrets: *{} | {[=~"^[A-Z][A-Z0-9_]*$"]: string}
		// An effect reads a secret field: the airlock holds the key the screen
		// seals it to (mecha's services/airlock/seal.ts), which the release
		// keeps in names.secrets.AIRLOCK_SEAL_KEY from its environment.
		seal: *false | bool
	}

	blobs: {
		enabled: *false | bool
		// Explicit GCS bucket names served via rclone `combine` (never bare `gcs:`).
		// The first entry also backs `mecha-objects` so default `/blobs/mecha-objects/*`
		// paths work unchanged; additional entries are mounted under their own names.
		buckets: *[] | [...=~"^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$"] & list.UniqueItems()
		imgproxy: *true | bool
	}

	// The roles the app's schema grants PostgREST's login, as generate wrote them
	// (.pronto/cluster.json, the k8s release's source too): what the job grants
	// Cloud SQL's postgres SET on, since which of them exist is the program's.
	// Filled by the release.
	database: tokenRoles: [...string]
	// Those the program declares for another issuer's tokens, which crud tells
	// the floor at every request; filled by the release, empty where none.
	database: declaredRoles: *[] | [...string]
	// The initdb scripts the program holds as applied bytes
	// (state.rawMigrations), which a built database never runs again; filled
	// by the release.
	database: applied: *[] | [...=~"^[0-9A-Za-z_.-]+$"]
	// Additional PostgreSQL databases on the same Cloud SQL instance, each given
	// its own `<id>-<db>-dsn` Secret Manager secret.
	database: extra: *[] | [...=~"^[a-z][a-z0-9_]{0,62}$"]

	// Present where the app's compose project runs mecha's ticker: the
	// environment compose gives it beside CRUD_URL, SERVICE_JWT and PORT, filled
	// by the release. The ticker runs as one more container of the service, and
	// Cloud Scheduler is its clock (mecha's services/ticker, the cloud clock).
	ticker?: env: [string]: string

	// Containers of the app's own beside the cluster's: each names a service of
	// the app's compose project, built and pushed as the cluster's images are,
	// and reached by the door at PRONTO_UPSTREAM_<NAME> (a plugin's collector,
	// say). One that exports Prometheus metrics is scraped into Google Cloud
	// Managed Service for Prometheus by its sidecar, where the app's PromQL rules
	// and dashboards read them.
	sidecars: [=~"^[a-z][a-z0-9-]*$"]: {
		port!: int & >1024 & <65536
		// Its share of the instance's CPU, in millicpu: Cloud Run gives a
		// container with none a whole one, against a cap of 8 for them all.
		cpu: *250 | int & >=80 & <=8000
		// Its memory, as Cloud Run spells it; absent, Cloud Run's default.
		memory: *"" | =~"^[1-9][0-9]*(Mi|Gi)$"
		// The environment compose gives the service, filled by the release, as
		// the ticker's is; release.cue may add to it, and a key it sets is the
		// release's in place of compose's (a broker's production address, say,
		// where compose names a developer's machine). In the instance, a peer
		// compose names (http://crud:3000, another sidecar) is the loopback
		// port that container holds there (_loopback), a key naming one of the
		// cluster's secrets (SERVICE_JWT, say) is that secret, never compose's
		// development value, and ORIGIN is where readers are.
		env: [=~"^[A-Z_][A-Z0-9_]*$"]: string
		// Secret Manager secret names mounted as environment variables.
		secrets:    *{} | {[=~"^[A-Z_][A-Z0-9_]*$"]: string}
		dependsOn:  *[] | [...string]
		extraPorts: *[] | [...(int & >1024 & <65536)]
		healthPath?: =~"^/"
		healthPort?: int & >1024 & <65536
		metrics?: {
			port!:    int & >1024 & <65536
			path:     *"/metrics" | =~"^/"
			interval: *"30s" | =~"^[1-9][0-9]*s$"
		}
		// Present, the sidecar runs as a Cloud Run service of its own
		// (<service>-<name>), not a container of the cluster's instance, which
		// holds at most 10. The door dials it at its run.app address, and it
		// reaches the cluster through the door: compose's http://crud:3000 is
		// the door's /crud. It scales on its own requests, so one that serves
		// none (a worker polling the gateway) keeps minScale instances.
		apart?: {
			minScale: *0 | int & >=0
		}
	}
	// The sidecars in the cluster's instance, and those running apart.
	_inside: {for n, c in R.sidecars if c.apart == _|_ {(n): c}}
	_apart:  {for n, c in R.sidecars if c.apart != _|_ {(n): c}}
	// The project's number, from the service's run.app address: a service's own
	// address is <name>-<number>.<region>.run.app.
	_number: strings.TrimSuffix(strings.TrimPrefix(R.runHost, "\(R._service)-"), ".\(R.region).run.app")
	// Where the door reaches each sidecar apart: its own run.app address.
	_apartHost: {for n, _ in R._apart {(n): "\(R.names.sidecarServices[n])-\(R._number).\(R.region).run.app"}}
	// Each peer compose names, as host:port, and where it is in the instance:
	// the cluster's containers, and each sidecar at its own port.
	_loopback: {
		"crud:3000":      "127.0.0.1:\(#Ports.crud)"
		"auth:9999":      "127.0.0.1:\(#Ports.auth)"
		"electric:3000":  "127.0.0.1:\(#Ports.electric)"
		"ticker:9998":    "127.0.0.1:\(#Ports.ticker)"
		"render:8090":    "127.0.0.1:\(#Ports.render)"
		"tsbifrost:8090": "127.0.0.1:\(#Ports.tsbifrost)"
		"airlock:9997":   "127.0.0.1:\(#Ports.airlock)"
		"database:5432":  "127.0.0.1:\(#Ports.database)"
		if R.blobs.enabled {
			"rclone-s3:3900": "127.0.0.1:\(#Ports.rclone)"
		}
		if R.blobs.enabled && R.blobs.imgproxy {
			"imgproxy:8081": "127.0.0.1:\(#Ports.imgproxy)"
		}
		for n, c in R._inside {"\(n):\(c.port)": "127.0.0.1:\(c.port)"}
		for n, c in R._inside for p in c.extraPorts {"\(n):\(p)": "127.0.0.1:\(p)"}
	}
	// What a sidecar apart reaches its peers by, as compose names them: the
	// gateway through the door, and another sidecar apart at its own address.
	// Nothing else of the cluster's is reachable from outside its instance.
	_remote: {
		"http://crud:3000": "https://\(R.runHost)/crud"
		for n, c in R._apart {"http://\(n):\(c.port)": "https://\(R._apartHost[n])"}
	}
	_sidecarPorts: [for _, c in R._inside for p in list.Concat([[c.port], c.extraPorts, [if c.metrics != _|_ {c.metrics.port}], [if c.healthPort != _|_ if c.healthPort != c.port && !list.Contains(c.extraPorts, c.healthPort) {c.healthPort}]]) {p}]
	// A port the cluster's containers hold, or one two sidecars share, would
	// leave one of them unable to listen in the shared instance.
	_sidecarClashes: list.Concat([
		[for _, p in #Ports if list.Contains(R._sidecarPorts, p) {"\(p), which the cluster holds"}],
		[if len(R._sidecarPorts) != len({for p in R._sidecarPorts {"\(p)": true}}) {"one port twice"}],
	])
	// A preview's metrics stay in its instance: its release may not enable
	// Monitoring nor grant its account a role there.
	_scraped:      [for n, c in R._inside if c.metrics != _|_ if R.preview == "" {n}]
	_scrapedApart: [for n, c in R._apart if c.metrics != _|_ if R.preview == "" {n}]

	auth: {
		// Each provider's client compose gives the auth service, filled by the
		// release; overrides here win, as a deployment's environment does in
		// compose.
		oidc: *{} | {[=~"^OIDC_[A-Z0-9_]+$" & !="OIDC_PROVIDERS"]: string}
		// The deployment whose section turns the providers on, which the
		// service reads from the configuration its image holds (the compose
		// project's PRONTO_CONFIG, mecha's services/auth/deployment.ts), and
		// those providers; filled by the release.
		deployment?: {name: =~"^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$", config: string}
		providers: *[] | [...=~"^[a-z][a-z0-9]*$"]
		// What the program must not hold (a provider's client secret), by the
		// Secret Manager secret that holds it.
		oidcSecrets: *{} | {[=~"^OIDC_[A-Z0-9_]+$"]: string}
		// The auth service's own settings compose gives it (mecha's AUTH_* and
		// SECURITY_NOTIFY_URL), filled by the release.
		env: *{} | {[=~"^(AUTH_[A-Z0-9_]+|SECURITY_NOTIFY_URL)$"]: string}
		// Auth recovery secrets stored in Secret Manager, keyed by environment variable name.
		secrets: *{} | {[=~"^(SECURITY_NOTIFY_SECRET|RECOVERY_CODE_SECRET)$"]: string}
	}

	// Where this release's resources are: a preview's project when it has one.
	_project:  [if R.preview != "" && R.previewProject != "" {R.previewProject}, R.project][0]
	_registry: "\(R.region)-docker.pkg.dev/\(R._project)/\(R.repository)"
	// What a deployment's resources are named for, and a preview's: the
	// deployment, and the preview, apart by `--` for another deployment than
	// the app's own, so `app`'s preview staging-pr-32 is never app-staging's
	// pr-32.
	_own:     R.deployment == R.name
	_sep:     [if _own {"-"}, "--"][0]
	_id:      [if R.preview != "" {"\(R.deployment)\(_sep)\(R.preview)"}, R.deployment][0]
	_named:   [if _own {R.service}, R.deployment][0]
	_service: [if R.preview != "" {"\(_named)\(_sep)\(R.preview)"}, _named][0]
	_domain:  [if R.domain != "" && R.preview == "" && _own {R.domain}, ""][0]
	_aliases: [if R.preview != "" || !_own {[]}, R.aliases][0]
	_iap:     R.iap && R.preview == ""
	// Where readers are, which the door and a passkey's relying party are told
	// (ORIGIN and WEBAUTHN_* in compose).
	_host:   [if _domain != "" {_domain}, R.runHost][0]
	_origin: [if _host != "" {"https://\(_host)"}, ""][0]
	_rpId:   _host

	names: {
		// What every name below starts with, for a resource of an app's own
		// that is the deployment's and preview's alone, such as a secret.
		id:         R._id
		instance:   "\(R._id)-db" + [if R.sqlGeneration > 1 {"-\(R.sqlGeneration)"}, ""][0]
		connection: "\(R._project):\(R.region):\(instance)"
		database:             R.name
		extraDatabases:         R.database.extra
		extraDatabaseSecrets:   {for db in R.database.extra {(db): "\(R._id)-\(db)-dsn"}}
		extraDatabasePasswords: {for db in R.database.extra {(db): "\(R._id)-\(db)-password"}}
		// Previews share one, made once by the project's owner with only what
		// a revision needs (docs/release-targets.md#previews), so the release
		// that makes a preview needs no say over the project's IAM.
		serviceAccount: [if R.preview != "" {"\(R.name)-preview"}, "\(R.deployment)-run"][0] + "@\(R._project).iam.gserviceaccount.com"
		job:            "\(R._id)-initdb"
		migrateJob:     "\(R._id)-migrate"
		// The Cloud Scheduler job that pokes the ticker.
		clock: "\(R._id)-clock"
		// What the Managed Prometheus sidecar scrapes, as a secret it mounts.
		scrapeConfig: "\(R._id)-gmp-config"
		// Each sidecar apart's service, and what its own collector scrapes.
		sidecarServices:      {for n, _ in R._apart {(n): "\(R._service)-\(n)"}}
		sidecarScrapeConfigs: {for n in R._scrapedApart {(n): "\(R._id)-\(n)-gmp-config"}}
		// Generated once by the release, never a literal in what it renders;
		// the URLs are composed from the passwords, since Cloud Run expands no
		// $(VAR) inside a value.
		secrets: {
			POSTGRES_PASSWORD: "\(R._id)-postgres-password"
			ELECTRIC_PASSWORD: "\(R._id)-electric-password"
			// mecha's authenticator role, which PostgREST logs in as and switches
			// from into anon, app_user or service; initdb sets its password.
			AUTHENTICATOR_PASSWORD: "\(R._id)-authenticator-password"
			PGRST_JWT_SECRET:       "\(R._id)-pgrst-jwt-secret"
			ELECTRIC_SECRET:        "\(R._id)-electric-secret"
			CRUD_DB_URI:            "\(R._id)-crud-db-uri"
			AUTH_DATABASE_URL:      "\(R._id)-auth-database-url"
			ELECTRIC_DB_URL:        "\(R._id)-electric-database-url"
			// pgroll's runner, over the socket Cloud Run mounts for a job.
			MIGRATE_DATABASE_URL: "\(R._id)-migrate-database-url"
			// The service role's token, signed with PGRST_JWT_SECRET: the ticker
			// writes with it, and its clock's poke carries it.
			SERVICE_JWT: "\(R._id)-service-jwt"
			// The airlock's seal key, where an effect reads a secret field.
			AIRLOCK_SEAL_KEY: "\(R._id)-airlock-seal-key"
		}
	}
}

// Ports inside the shared instance: compose's own, except electric (whose 3000
// is crud's) and render (8091, so tsbifrost keeps 8090).
#Ports: {
	caddy:       8080
	crud:        3000
	crudAdmin:   3001
	auth:        9999
	electric:    3002
	render:      8091
	ticker:      9998
	tsbifrost:   8090
	airlock:     9997
	rclone:      3900
	imgproxy:    8081
	database:    5432
	proxyHealth: 9090
}

// The smallest tier admits about 25 connections, fewer than the pools'
// defaults together; the instance is raised to 50 and the pools capped.
#Pools:    {crud: 5, electric: 5}
#SqlFlags: "cloudsql.logical_decoding=on,max_connections=50"

// A preview's database is the smallest tier and its tests open every shape at once: electric
// fell behind the replication stream there for over a minute, Postgres's default
// wal_sender_timeout cut it, and its live requests hung until the tests failed (seen five times
// on Bonk Chess's preview, never on its release). A preview's database waits five minutes.
// Only a preview's: a release's database would restart for the flag.
#PreviewSqlFlags: #SqlFlags + ",wal_sender_timeout=300000"

// Google Cloud Managed Service for Prometheus's collector for Cloud Run, pinned.
#Gmp: "us-docker.pkg.dev/cloud-ops-agents-artifacts/cloud-run-gmp-sidecar/cloud-run-gmp-sidecar:1.9.4@sha256:8f8ac35f4bc82aa9547b1458343acb79b2594b35b56fb4c13dbe62c1f5a64679"

// The Cloud SQL Auth Proxy, pinned.
#Proxy: "gcr.io/cloud-sql-connectors/cloud-sql-proxy:2.18.2@sha256:fc224915ef435afeb5b2a9421260a0d31986d5c8b7c7f5783c7f5d5885700cd2"

#Build: {
	let B = self
	release: #Release
	let R = release
	let P = #Ports
	let imageOf = {
		svc: string
		out: [
			if R.image.pushed[svc] != _|_ {"\(R._registry)/\(R.name)-\(svc)@\(R.image.pushed[svc].digest)"},
			"\(R._registry)/\(R.name)-\(svc):\(R.image.tag)",
		][0]
	}
	let secretOf = {
		env:    string
		secret: string
		out:    {name: env, valueFrom: secretKeyRef: {name: secret, key: "latest"}}
	}
	let sq = R.names.secrets
	let bounds = resilience.resilience.timeouts
	let meshPort = [if R.airlock.tsbifrost {P.tsbifrost}, 3500][0]
	let _blobAliases = list.SortStrings([for b, _ in {
		if len(R.blobs.buckets) > 0 {"mecha-objects": true}
		for b in R.blobs.buckets {(b): true}
	} {b}])
	let _blobBucketsRegex = strings.Join([for b in _blobAliases {strings.Replace(b, ".", "\\.", -1)}], "|")
	let _blobUpstreams = strings.Join(list.Concat([
		[if len(R.blobs.buckets) > 0 {"mecha-objects=gcs:\(R.blobs.buckets[0])"}],
		[for b in R.blobs.buckets if b != "mecha-objects" {"\(b)=gcs:\(b)"}],
	]), " ")

	service: {
		apiVersion: "serving.knative.dev/v1"
		kind:       "Service"
		metadata: {
			name: R._service
			labels: "cloud.googleapis.com/location": R.region
			annotations: {
				"run.googleapis.com/ingress": "all"
				if R._iap {
					"run.googleapis.com/iap-enabled":  "true"
					"run.googleapis.com/launch-stage": "BETA"
				}
			}
		}
		spec: template: {
			metadata: annotations: {
				"autoscaling.knative.dev/minScale": "0"
				// electric is one instance (mecha's docs/deployment.md#clouds-as-built).
				"autoscaling.knative.dev/maxScale":         "1"
				"run.googleapis.com/execution-environment": "gen2"
				"run.googleapis.com/startup-cpu-boost":     "true"
				// A preview keeps its CPU between requests too: electric reads the replication
				// stream in the background, and throttled there it fell behind (#PreviewSqlFlags).
				if R.alwaysOn || R.preview != "" {"run.googleapis.com/cpu-throttling": "false"}
				"run.googleapis.com/container-dependencies": json.Marshal({
					caddy: list.Concat([["crud", "auth", "electric"], [if R.ticker != _|_ {"ticker"}], [if R.render.enabled {"render"}], [if R.blobs.enabled {"rclone-s3"}], [if R.blobs.enabled && R.blobs.imgproxy {"imgproxy"}]])
					if R.ticker != _|_ {ticker: ["crud"]}
					if R.blobs.enabled && R.blobs.imgproxy {"imgproxy": ["rclone-s3"]}
					if len(R._scraped) > 0 {"gmp-collector": R._scraped}
					crud:     ["cloud-sql-proxy"]
					auth:     ["cloud-sql-proxy"]
					electric: ["cloud-sql-proxy"]
					if R.render.enabled {
						render: ["crud", "auth", "electric"]
					}
					if R.airlock.enabled {
						airlock: list.Concat([["cloud-sql-proxy"], [if R.airlock.tsbifrost {"tsbifrost"}], [if R.blobs.enabled {"rclone-s3"}]])
					}
					for n, c in R._inside if len(c.dependsOn) > 0 {(n): c.dependsOn}
				})
			}
			spec: {
				serviceAccountName: R.names.serviceAccount
				// electric's live requests hold for its long-poll.
				timeoutSeconds: 300
				// A page load asks for every hatch file at once while electric's
				// live requests hold theirs, and this one instance is all there is.
				containerConcurrency: 1000
				if len(R._scraped) > 0 {
					volumes: [{name: "gmp-config", secret: {secretName: R.names.scrapeConfig, items: [{key: "latest", path: "config.yaml"}]}}]
				}
				containers: list.Concat([[{
					name:  "caddy"
					image: (imageOf & {svc: "caddy"}).out
					ports: [{name: "http1", containerPort: P.caddy}]
					env: list.Concat([[
							if R._origin != "" {{name: "ORIGIN", value: R._origin}},
							if len(R._aliases) > 0 {{name: "PRONTO_ALIASES", value: strings.Join(R._aliases, " ")}},
							{name: "PRONTO_UPSTREAM_CRUD", value: "127.0.0.1:\(P.crud)"},
							{name: "PRONTO_UPSTREAM_AUTH", value: "127.0.0.1:\(P.auth)"},
							{name: "PRONTO_UPSTREAM_ELECTRIC", value: "127.0.0.1:\(P.electric)"},
							if R.render.enabled {{name: "PRONTO_SSR", value: "1"}},
							if R.render.enabled {{name: "PRONTO_UPSTREAM_RENDER", value: "127.0.0.1:\(P.render)"}},
							if R.ticker != _|_ {{name: "PRONTO_UPSTREAM_TICKER", value: "127.0.0.1:\(P.ticker)"}},
							if R.blobs.enabled {{name: "PRONTO_UPSTREAM_RCLONE_S3", value: "127.0.0.1:\(P.rclone)"}},
							if R.blobs.enabled && len(R.blobs.buckets) > 0 {{name: "PRONTO_BLOB_BUCKETS", value: _blobBucketsRegex}},
							if R.blobs.enabled && R.blobs.imgproxy {{name: "PRONTO_UPSTREAM_IMGPROXY", value: "127.0.0.1:\(P.imgproxy)"}},
							(secretOf & {env: "ELECTRIC_SECRET", secret: sq.ELECTRIC_SECRET}).out,
						], [for n, c in R._inside {name: "PRONTO_UPSTREAM_\(strings.ToUpper(strings.Replace(n, "-", "_", -1)))", value: "127.0.0.1:\(c.port)"}],
						// One apart is dialed over TLS: the app's route to it sets the
						// Host its address answers to (docs/release-targets.md#gcp).
						[for n, _ in R._apart {name: "PRONTO_UPSTREAM_\(strings.ToUpper(strings.Replace(n, "-", "_", -1)))", value: "https://\(R._apartHost[n])"}]])
					startupProbe: {httpGet: {path: "/health", port: P.caddy}, periodSeconds: 2, failureThreshold: 60}
				}, {
					name:  "crud"
					image: (imageOf & {svc: "crud"}).out
					env: [
						(secretOf & {env: "PGRST_DB_URI", secret: sq.CRUD_DB_URI}).out,
						(secretOf & {env: "PGRST_JWT_SECRET", secret: sq.PGRST_JWT_SECRET}).out,
						{name: "PGRST_DB_SCHEMA", value: "public"},
						{name: "PGRST_DB_ANON_ROLE", value: "anon"},
						{name: "PGRST_DB_AGGREGATES_ENABLED", value: "true"},
						{name: "PGRST_DB_PRE_REQUEST", value: "public.app_pre_request"},
						{name: "PGRST_APP_SETTINGS_TOKEN_ROLES", value: strings.Join(R.database.declaredRoles, ",")},
						// Cloud Run probes the instance's address, not loopback.
						{name: "PGRST_SERVER_HOST", value: "*"},
						{name: "PGRST_DB_POOL", value: "\(#Pools.crud)"},
						{name: "PGRST_SERVER_PORT", value: "\(P.crud)"},
						{name: "PGRST_ADMIN_SERVER_PORT", value: "\(P.crudAdmin)"},
					]
					startupProbe: {httpGet: {path: "/ready", port: P.crudAdmin}, periodSeconds: 2, failureThreshold: 60}
				}, {
					name:  "auth"
					image: (imageOf & {svc: "auth"}).out
					env: list.Concat([[
							(secretOf & {env: "DATABASE_URL", secret: sq.AUTH_DATABASE_URL}).out,
							(secretOf & {env: "PGRST_JWT_SECRET", secret: sq.PGRST_JWT_SECRET}).out,
							if R._rpId != "" {{name: "WEBAUTHN_RP_ID", value: R._rpId}},
							if R._origin != "" {{name: "WEBAUTHN_ORIGIN", value: R._origin}},
						],
						// The service refuses to start without its statement bound: compose's
						// where it gives one, else resilience's client statement, in ms.
						[if R.auth.env.AUTH_STATEMENT_TIMEOUT_MS == _|_ {{name: "AUTH_STATEMENT_TIMEOUT_MS", value: "\(bounds.statement.client*1000)"}}],
						[if R.blobs.enabled && len(R.blobs.buckets) > 0 {{name: "PRONTO_BLOB_BUCKETS", value: _blobBucketsRegex}}],
						[if R.auth.deployment != _|_ for e in [{name: "PRONTO_CONFIG", value: R.auth.deployment.config}, {name: "PRONTO_DEPLOYMENT", value: R.auth.deployment.name}] {e}],
						[for k, v in R.auth.env {name: k, value: v}], [for k, v in R.auth.oidc {name: k, value: v}], [for k, v in R.auth.oidcSecrets {(secretOf & {env: k, secret: v}).out}], [for k, v in R.auth.secrets {(secretOf & {env: k, secret: v}).out}]])
					startupProbe: {tcpSocket: port: P.auth, periodSeconds: 2, failureThreshold: 60}
				}, {
					name:  "electric"
					image: (imageOf & {svc: "electric"}).out
					env: [
						(secretOf & {env: "DATABASE_URL", secret: sq.ELECTRIC_DB_URL}).out,
						(secretOf & {env: "ELECTRIC_SECRET", secret: sq.ELECTRIC_SECRET}).out,
						{name: "ELECTRIC_PORT", value: "\(P.electric)"},
						{name: "ELECTRIC_MANUAL_TABLE_PUBLISHING", value: "true"},
						{name: "ELECTRIC_DB_POOL_SIZE", value: "\(R.electric.pool)"},
						// The instance's own: electric's shape metadata is SQLite,
						// which a bucket mounted over FUSE cannot lock. A new
						// instance rebuilds its shapes from Postgres.
						{name: "ELECTRIC_STORAGE_DIR", value: "/tmp/electric"},
					]
					resources: limits: {cpu: "\(R.electric.cpu)m", memory: R.electric.memory}
					startupProbe: {httpGet: {path: "/v1/health", port: P.electric}, periodSeconds: 2, failureThreshold: 90}
				}], [
					if R.render.enabled {{
						name:  "render"
						image: (imageOf & {svc: "render"}).out
						env: [
							{name: "DOOR", value: "http://127.0.0.1:\(P.caddy)"},
							{name: "DOOR_TIMEOUT_MS", value: "\(bounds.renderDoor*1000)"},
							{name: "DOOR_START_MS", value: "\(bounds.renderStart*1000)"},
							{name: "ENTRY", value: "/render/entry.html"},
							if R._origin != "" {{name: "ORIGIN", value: R._origin}},
							{name: "PORT", value: "\(P.render)"},
						]
						startupProbe: {httpGet: {path: "/health", port: P.render}, periodSeconds: 2, failureThreshold: bounds.renderStart}
					}},
					if R.airlock.enabled && R.airlock.tsbifrost {{
						name:  "tsbifrost"
						image: (imageOf & {svc: "tsbifrost"}).out
						env: list.Concat([[
							{name: "TSBIFROST_PORT", value: "\(P.tsbifrost)"},
							// Its models are the deployment's section of the
							// config.json its image holds.
							{name: "PRONTO_CONFIG", value: "/airlock/config.json"},
							{name: "PRONTO_DEPLOYMENT", value: R.airlock.deployment},
						], [for k, v in R.airlock.secrets {(secretOf & {env: k, secret: v}).out}]])
						startupProbe: {httpGet: {path: "/healthz", port: P.tsbifrost}, periodSeconds: 2, failureThreshold: 60}
					}},
					if R.airlock.enabled {{
						name:  "airlock"
						image: (imageOf & {svc: "airlock"}).out
						args: [
							"run",
							"--frozen",
							"--unstable-worker-options",
							"--allow-net=127.0.0.1:\(P.database),127.0.0.1:\(meshPort)\([if R.blobs.enabled {",127.0.0.1:\(P.rclone)"}, ""][0]),0.0.0.0:\(P.airlock)",
							"--allow-read",
							"--allow-env",
							"--allow-sys",
							"main.ts",
						]
						env: list.Concat([[
							(secretOf & {env: "DATABASE_URL", secret: sq.AUTH_DATABASE_URL}).out,
							{name: "MESH_URL", value: "http://127.0.0.1:\(meshPort)"},
							{name: "AIRLOCK_DIR", value: "/airlock"},
							// The deployment whose sinks settle an effect not deployed:
							// an effect whose sink here is the gateway is called, one
							// whose sink is a bridge is not deployed.
							{name: "PRONTO_DEPLOYMENT", value: R.airlock.deployment},
							// A release, which takes no development seal key (seal.ts sealLocal).
							{name: "AIRLOCK_RELEASE", value: "gcp"},
							if R._origin != "" {{name: "ORIGIN", value: R._origin}},
							if R.blobs.enabled {{name: "BLOBS_S3_URL", value: "http://127.0.0.1:\(P.rclone)"}},
							if R.blobs.enabled {{name: "BLOB_URL", value: [if R.blobs.imgproxy {"/img/insecure/plain/s3://mecha-objects/"}, "/blobs/mecha-objects/"][0]}},
							if R.airlock.seal {(secretOf & {env: "AIRLOCK_SEAL_KEY", secret: sq.AIRLOCK_SEAL_KEY}).out},
						], [for k, v in R.airlock.secrets {(secretOf & {env: k, secret: v}).out}]])
						startupProbe: {tcpSocket: port: P.airlock, periodSeconds: 2, failureThreshold: 60}
					}},
					if R.blobs.enabled {{
						name:    "rclone-s3"
						image:   (imageOf & {svc: "rclone-s3"}).out
						command: ["rclone"]
						args:    ["serve", "s3", "--addr=0.0.0.0:\(P.rclone)", "--vfs-cache-mode=off", "blobs:"]
						env: [
							{name: "RCLONE_CONFIG_GCS_TYPE", value: "google cloud storage"},
							{name: "RCLONE_CONFIG_GCS_BUCKET_POLICY_ONLY", value: "true"},
							{name: "RCLONE_CONFIG_BLOBS_TYPE", value: "combine"},
							{name: "RCLONE_CONFIG_BLOBS_UPSTREAMS", value: _blobUpstreams},
						]
						startupProbe: {tcpSocket: port: P.rclone, periodSeconds: 2, failureThreshold: 60}
						resources: limits: cpu: "250m"
					}},
					if R.blobs.enabled && R.blobs.imgproxy {{
						name:  "imgproxy"
						image: (imageOf & {svc: "imgproxy"}).out
						env: [
							{name: "IMGPROXY_BIND", value: ":\(P.imgproxy)"},
							{name: "IMGPROXY_USE_S3", value: "true"},
							{name: "IMGPROXY_S3_ENDPOINT", value: "http://127.0.0.1:\(P.rclone)"},
							{name: "AWS_ACCESS_KEY_ID", value: "GK000000000000000000000000"},
							{name: "AWS_SECRET_ACCESS_KEY", value: "0000000000000000000000000000000000000000000000000000000000000000"},
							{name: "AWS_REGION", value: "rclone"},
							{name: "IMGPROXY_MAX_SRC_RESOLUTION", value: "50"},
							{name: "IMGPROXY_SET_CANONICAL_HEADER", value: "false"},
							{name: "IMGPROXY_CACHE_CONTROL_PASSTHROUGH", value: "true"},
						]
						startupProbe: {httpGet: {path: "/health", port: P.imgproxy}, periodSeconds: 2, failureThreshold: 60}
						resources: limits: cpu: "250m"
					}},
				], [if R.ticker != _|_ {
					name:  "ticker"
					image: (imageOf & {svc: "ticker"}).out
					env: list.Concat([[
						{name: "CRUD_URL", value: "http://127.0.0.1:\(P.crud)"},
						{name: "PORT", value: "\(P.ticker)"},
						(secretOf & {env: "SERVICE_JWT", secret: sq.SERVICE_JWT}).out,
					], [for k, v in R.ticker.env {
						name:  k
						value: [if k == "WAKE_URLS" {strings.Replace(v, "airlock:9997", R._loopback["airlock:9997"], -1)}, v][0]
					}]])
					startupProbe: {tcpSocket: port: P.ticker, periodSeconds: 2, failureThreshold: 60}
					resources: limits: cpu: "250m"
				}, {
					name:         "cloud-sql-proxy"
					image:        #Proxy
					args:         ["--port=\(P.database)", "--health-check", "--http-port=\(P.proxyHealth)", "--http-address=0.0.0.0", R.names.connection]
					startupProbe: {httpGet: {path: "/startup", port: P.proxyHealth}, periodSeconds: 2, failureThreshold: 60}
					resources: limits: cpu: "500m"
				}], [for n, c in R._inside {
					(sidecarOf & {"n": n, "c": c}).out
					resources: limits: {
						cpu: "\(c.cpu)m"
						if c.memory != "" {memory: c.memory}
					}
				}], [if len(R._scraped) > 0 {gmpCollector}]])
			}
		}
	}

	// A sidecar's container, in the cluster's instance or its own service.
	let sidecarOf = {
		n: string
		c: _
		let plainEnv = [for k, v in c.env if c.secrets[k] == _|_ {[
			if sq[k] != _|_ {(secretOf & {env: k, secret: sq[k]}).out},
			if k == "ORIGIN" && R._origin != "" {{name: k, value: R._origin}},
			if R._origin != "" && strings.Contains(v, "$ORIGIN") {{name: k, value: strings.Replace(v, "$ORIGIN", R._origin, -1)}},
			{name: k, value: v},
		][0]}]
		let secretEnv = [for k, v in c.secrets {(secretOf & {env: k, secret: v}).out}]
		let allEnv = list.Concat([plainEnv, secretEnv])
		out: {
			name:  n
			image: (imageOf & {svc: n}).out
			if len(allEnv) > 0 {
				env: allEnv
			}
			startupProbe: [
				if c.healthPath != _|_ {{httpGet: {path: c.healthPath, port: [if c.healthPort != _|_ {c.healthPort}, c.port][0]}, periodSeconds: 2, failureThreshold: 60}},
				{tcpSocket: port: c.port, periodSeconds: 2, failureThreshold: 60},
			][0]
		}
	}
	let gmpCollector = {
		name:  "gmp-collector"
		image: #Gmp
		resources: limits: cpu: "250m"
		volumeMounts: [{name: "gmp-config", mountPath: "/etc/rungmp"}]
	}

	// Each sidecar apart, a service of its own: its container takes the
	// service's requests at its port, beside Managed Prometheus's collector
	// where it exports metrics. Public as the door is, which dials it.
	sidecarServices: {for n, c in R._apart {
		(n): {
			let scraped = list.Contains(R._scrapedApart, n)
			apiVersion: "serving.knative.dev/v1"
			kind:       "Service"
			metadata: {
				name: R.names.sidecarServices[n]
				labels: "cloud.googleapis.com/location":   R.region
				annotations: "run.googleapis.com/ingress": "all"
			}
			spec: template: {
				metadata: annotations: {
					"autoscaling.knative.dev/minScale":         "\(c.apart.minScale)"
					"autoscaling.knative.dev/maxScale":         "1"
					"run.googleapis.com/execution-environment": "gen2"
					// One kept at rest works between requests: its CPU is not
					// throttled outside them.
					if c.apart.minScale > 0 {"run.googleapis.com/cpu-throttling": "false"}
					if scraped {"run.googleapis.com/container-dependencies": json.Marshal({"gmp-collector": [n]})}
				}
				spec: {
					serviceAccountName: R.names.serviceAccount
					if scraped {
						volumes: [{name: "gmp-config", secret: {secretName: R.names.sidecarScrapeConfigs[n], items: [{key: "latest", path: "config.yaml"}]}}]
					}
					containers: list.Concat([[{
						(sidecarOf & {"n": n, "c": c}).out
						ports: [{name: "http1", containerPort: c.port}]
						if c.memory != "" {resources: limits: memory: c.memory}
					}], [if scraped {gmpCollector}]])
				}
			}
		}
	}}

	// The schema, as compose's database builds it on a fresh volume: the app's
	// database image runs its initdb directory once against Cloud SQL, over the
	// socket Cloud Run mounts, and a database comment marks it done (as the k8s
	// release's initdb Job does). Its re-runnable steps run when the initialization
	// set changes; the roles' grant runs every release.
	//
	// Where the app has pgroll migrations, the same job then carries the schema
	// forward with the cluster's pgroll runner, as compose's migrate step does
	// (mecha's docs/schema.md, carrying a live database forward), after initdb
	// and before the service rolls, as the k8s release's migrate Job: its image
	// is the release's `schema`, migrate's with the database's initdb directory,
	// so one job starts once, not twice.
	let initdbEnv = list.Concat([[
		{name: "PGHOST", value: "/cloudsql/\(R.names.connection)"},
		{name: "PGUSER", value: "postgres"},
		{name: "PGDATABASE", value: R.names.database},
		{name: "POSTGRES_USER", value: "postgres"},
		{name: "POSTGRES_DB", value: R.names.database},
		(secretOf & {env: "PGPASSWORD", secret: sq.POSTGRES_PASSWORD}).out,
		(secretOf & {env: "ELECTRIC_PASSWORD", secret: sq.ELECTRIC_PASSWORD}).out,
		(secretOf & {env: "AUTHENTICATOR_PASSWORD", secret: sq.AUTHENTICATOR_PASSWORD}).out,
	], [for db in R.database.extra {(secretOf & {env: "EXTRA_DB_PASSWORD_\(strings.ToUpper(db))", secret: R.names.extraDatabasePasswords[db]}).out}]])
	let initdbNames = [for e in initdbEnv {e.name}]
	let extraDbSql = [if len(R.database.extra) > 0 {
		strings.Join(list.Concat([[
			"""
				psql -v ON_ERROR_STOP=1 -XqAc "REVOKE CONNECT ON DATABASE \\"$POSTGRES_DB\\" FROM PUBLIC; GRANT CONNECT ON DATABASE \\"$POSTGRES_DB\\" TO authenticator, electric, postgres;"
				""",
		], [for db in R.database.extra {
			let pwVar = "EXTRA_DB_PASSWORD_\(strings.ToUpper(db))"
			"""
				psql -v ON_ERROR_STOP=1 -Xq --set=db="\(db)" --set=pw="${\(pwVar)}" <<'__EXTRA_DB__'
				SELECT format($$DO $role$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = %L AND rolsuper) THEN RAISE EXCEPTION 'extra database role %% must not be superuser', %L; END IF; IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = %L) THEN EXECUTE %L; ELSE EXECUTE %L; END IF; END $role$;$$, :'db', :'db', :'db', format('CREATE ROLE %I WITH LOGIN NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION PASSWORD %L', :'db', :'pw'), format('ALTER ROLE %I WITH LOGIN NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION PASSWORD %L', :'db', :'pw'))
				\\gexec
				SELECT format('GRANT %I TO postgres', :'db') \\gexec
				SELECT format('REVOKE CONNECT, TEMPORARY ON DATABASE %I FROM PUBLIC', :'db') \\gexec
				SELECT format('GRANT ALL PRIVILEGES ON DATABASE %I TO %I', :'db', :'db') \\gexec
				__EXTRA_DB__
				psql -v ON_ERROR_STOP=1 -Xq --dbname "\(db)" --set=db="\(db)" <<'__EXTRA_OWN__'
				SELECT format('REVOKE ALL ON SCHEMA public FROM PUBLIC; GRANT ALL ON SCHEMA public TO %I; ALTER SCHEMA public OWNER TO %I;', :'db', :'db') \\gexec
				SELECT format('ALTER TABLE public.%I OWNER TO %I', c.relname, :'db') FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND pg_get_userbyid(c.relowner) = 'postgres' AND c.relkind IN ('r', 'p') \\gexec
				SELECT format('ALTER SEQUENCE public.%I OWNER TO %I', c.relname, :'db') FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND pg_get_userbyid(c.relowner) = 'postgres' AND c.relkind = 'S' AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.deptype IN ('a', 'i')) \\gexec
				SELECT format('ALTER VIEW public.%I OWNER TO %I', c.relname, :'db') FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND pg_get_userbyid(c.relowner) = 'postgres' AND c.relkind = 'v' \\gexec
				SELECT format('ALTER MATERIALIZED VIEW public.%I OWNER TO %I', c.relname, :'db') FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND pg_get_userbyid(c.relowner) = 'postgres' AND c.relkind = 'm' \\gexec
				SELECT format('ALTER ROUTINE %s OWNER TO %I', p.oid::regprocedure, :'db') FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND pg_get_userbyid(p.proowner) = 'postgres' \\gexec
				__EXTRA_OWN__
				"""
		}]]), "\n")
	}, ""][0]
	job: {
		apiVersion: "run.googleapis.com/v1"
		kind:       "Job"
		metadata: {
			name: R.names.job
			labels: "cloud.googleapis.com/location": R.region
		}
		spec: template: {
			metadata: annotations: "run.googleapis.com/cloudsql-instances": R.names.connection
			spec: {
				taskCount: 1
				template: spec: {
					serviceAccountName: R.names.serviceAccount
					maxRetries:         0
					timeoutSeconds:     600
					containers: [{
						name:  "initdb"
						image: [if R.migrate != _|_ {(imageOf & {svc: "schema"}).out}, (imageOf & {svc: "database"}).out][0]
						command: ["bash", "-c", """
							set -euo pipefail
							pronto_initdb_psql() { psql "$@"; }
							\(initdb.#Functions)
							# Validation migrations and machine writers run as this owner
							# under forced RLS; switched roles still meet every policy.
							psql -v ON_ERROR_STOP=1 -XqAc "ALTER ROLE postgres BYPASSRLS"
							# Replay selection matches the k8s release; applied bytes stay history.
							replayed=()
							for f in /docker-entrypoint-initdb.d/000_extensions.sql /docker-entrypoint-initdb.d/005_create_tables.sql /docker-entrypoint-initdb.d/006_policies.sql /docker-entrypoint-initdb.d/007_txid.sql /docker-entrypoint-initdb.d/008_publication.sql /docker-entrypoint-initdb.d/[0-7][0-9][0-9]_functions.sql /docker-entrypoint-initdb.d/[0-7][0-9][0-9]_machines.sql /docker-entrypoint-initdb.d/[0-7][0-9][0-9]_validations.sql /docker-entrypoint-initdb.d/[0-7][0-9][0-9]_mecha_actors.sql /docker-entrypoint-initdb.d/800_schedule.sql /docker-entrypoint-initdb.d/801_schedule_seed.sql /docker-entrypoint-initdb.d/802_signals.sql /docker-entrypoint-initdb.d/807_fold_evidence.sql; do
							  case ' \(strings.Join([for a in R.database.applied if a =~ "^[0-9]{3}_[a-z_]+\\.sql$" {a}], " ")) ' in *" ${f##*/} "*) continue ;; esac
							  if [ -f "$f" ]; then replayed+=("$f"); fi
							done
							marker=$(psql -XtAc "SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = current_database()")
							if [ "$marker" = "pronto initdb" ]; then echo "initdb: already built"
							  pronto_generated_set apply "${replayed[@]}"
							else
							  source /usr/local/bin/docker-entrypoint.sh
							  docker_process_sql() { psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --no-password --no-psqlrc --dbname "$POSTGRES_DB" "$@"; }
							  docker_process_init_files /docker-entrypoint-initdb.d/*
							  pronto_generated_set record "${replayed[@]}"
							  psql -XqAc "COMMENT ON DATABASE \\"$POSTGRES_DB\\" IS 'pronto initdb'"
							fi
							# Cloud SQL's postgres is no superuser: crud and auth connect as it
							# and switch into these, which it created but holds no SET on.
							psql -v ON_ERROR_STOP=1 -XqAc \(strconv.Quote("GRANT " + strings.Join([for r in R.database.tokenRoles {"\"\(r)\""}], ", ") + " TO postgres WITH INHERIT FALSE, SET TRUE"))
							""" + [if extraDbSql != "" {"\n" + extraDbSql}, ""][0] + [if R.migrate != _|_ {"\n# Then the pgroll migrations the schema initdb built lacks.\nexec \(strings.Join([for a in R.migrate.command {strconv.Quote(a)}], " "))\n"}, ""][0]]
						env: list.Concat([initdbEnv, [if R.migrate != _|_ for e in list.Concat([
							[(secretOf & {env: "DATABASE_URL", secret: sq.MIGRATE_DATABASE_URL}).out],
							[for k, v in R.migrate.env {name: k, value: v}],
						]) if !list.Contains(initdbNames, e.name) {e}]])
					}]
				}
			}
		}
	}

	// A provider configured against a developer's machine sends every reader to their own
	// machine, which refuses the release. One the program offers and this deployment leaves
	// off is drawn nowhere: the terminal draws what the auth service names (GET /auth/oidc).
	let atDeveloper = [for p in R.auth.providers for k in ["ISSUER", "INTERNAL"]
	let key = "OIDC_\(strings.ToUpper(p))_\(k)"
	if R.auth.oidc[key] != _|_
	if R.auth.oidc[key] =~ "//(localhost|127\\.0\\.0\\.1|\\[::1\\]|host\\.docker\\.internal)([:/]|$)" {"\(key) is \(R.auth.oidc[key])"}]

	// What the Managed Prometheus sidecar scrapes: each sidecar's metrics, on
	// the instance's loopback.
	scrapeConfig: yaml.Marshal({
		apiVersion: "monitoring.googleapis.com/v1beta"
		kind:       "RunMonitoring"
		metadata: name:  R._id
		spec: endpoints: [for n in R._scraped let m = R.sidecars[n].metrics {port: m.port, path: m.path, interval: m.interval}]
	})
	// What each sidecar apart's own collector scrapes: its metrics, on its
	// instance's loopback.
	sidecarScrapeConfigs: {for n in R._scrapedApart let m = R.sidecars[n].metrics {
		(R.names.sidecarScrapeConfigs[n]): yaml.Marshal({
			apiVersion: "monitoring.googleapis.com/v1beta"
			kind:       "RunMonitoring"
			metadata: name:  "\(R._id)-\(n)"
			spec: endpoints: [{port: m.port, path: m.path, interval: m.interval}]
		})
	}}

	// What the release needs besides the two documents, as JSON.
	plan: {
		project:    R._project
		region:     R.region
		repository: R.repository
		registry:   R._registry
		service:    R._service
		if R.preview != "" {preview: R.preview}
		// The tags its images take in the app's repositories, which another
		// deployment's release, running at once, never moves.
		let own = [if R._own {""}, "\(R.deployment)--"][0]
		tag:          own + [if R.preview != "" {R.preview}, "release"][0]
		candidateTag: own + "candidate"
		names:    R.names
		sqlTier:  R.sqlTier
		sqlFlags: [if R.preview != "" {#PreviewSqlFlags}, #SqlFlags][0]
		if R._domain != "" {domain: R._domain}
		aliases: R._aliases
		if len(atDeveloper) > 0 {providers: error("a provider at a developer's address: \(strings.Join(atDeveloper, ", ")); give GCP.auth.oidc the provider's production issuer")}

		// An alias sends readers on to the domain, so it needs one.
		if len(R._aliases) > 0 {aliasTarget: R.domain & !=""}
		hasRpId:     R._rpId != ""
		airlockSeal: R.airlock.seal
		blobBuckets: R.blobs.buckets
		blobImgproxy: R.blobs.imgproxy
		iap:         R._iap
		if R.blobs.enabled && len(R.blobs.buckets) == 0 {
			blobsBuckets: error("GCP.blobs.buckets must list at least one GCS bucket when blobs are enabled")
		}
		serviceYaml: yaml.Marshal(B.service)
		jobYaml:     yaml.Marshal(B.job)
		// The ticker's clock, once a minute, the floor (mecha's services/ticker,
		// the cloud clock): the service's own run.app address, which a domain
		// mapping still provisioning cannot stall.
		if R.ticker != _|_ && R.runHost != "" {
			clock: {
				name:     R.names.clock
				schedule: "* * * * *"
				uri:      "https://\(R.runHost)/poke?caller=cloud-scheduler"
			}
		}
		if R.auth.env.SECURITY_NOTIFY_URL != _|_ {
			if R.auth.env.SECURITY_NOTIFY_URL != "" && R.auth.secrets.SECURITY_NOTIFY_SECRET == _|_ {
				authNotifySecret: error("GCP.auth.secrets.SECURITY_NOTIFY_SECRET is required when SECURITY_NOTIFY_URL is configured")
			}
			if R.auth.env.SECURITY_NOTIFY_URL != "" && !strings.HasPrefix(R.auth.env.SECURITY_NOTIFY_URL, "https://") {
				authNotifyHttps: error("SECURITY_NOTIFY_URL must use https://")
			}
		}
		let extraDbSecrets = [for _, s in R.names.extraDatabaseSecrets {s}]
		oidcSecretKeys: list.Concat([[for _, v in R.auth.oidcSecrets {v}], [for _, v in R.auth.secrets {v}], [for _, v in R.airlock.secrets {v}]])
		sidecarSecretKeys: list.SortStrings([for s, _ in {
			for _, c in R.sidecars for _, v in c.secrets if !list.Contains(extraDbSecrets, v) {(v): true}
		} {s}])
		// The compose services built and run beside the cluster's.
		sidecars: [for n, _ in R.sidecars {n}]
		// Where each peer compose names is in the instance, which the release
		// rewrites a sidecar's compose environment by.
		loopback: R._loopback
		// The same, for each sidecar: the instance's loopback for one inside
		// it, and the door and the other services' addresses for one apart.
		peers: {
			for n, _ in R._inside {(n): R._loopback}
			for n, _ in R._apart {(n): R._remote}
		}
		// Each sidecar apart's service, applied after the cluster's.
		sidecarServicesYaml:  {for n, s in B.sidecarServices {(n): yaml.Marshal(s)}}
		sidecarScrapeConfigs: B.sidecarScrapeConfigs
		if len(R._sidecarClashes) > 0 {sidecarPorts: error("GCP.sidecars listen on \(strings.Join(R._sidecarClashes, ", "))")}
		if len(B.service.spec.template.spec.containers) > 10 {containers: error("the service has \(len(B.service.spec.template.spec.containers)) containers, over Cloud Run's 10 a revision: run some of GCP.sidecars apart (apart: {})")}
		if B._millicpu > 8000 {cpu: error("the service's containers ask for \(B._millicpu) millicpu, over Cloud Run's 8000: lower GCP.sidecars' cpu")}
		scrapeConfig: [if len(R._scraped) > 0 {B.scrapeConfig}, ""][0]
	}
	// A container with no limit is given a whole CPU.
	_millicpu: list.Sum([for c in B.service.spec.template.spec.containers {
		[if c.resources.limits.cpu != _|_ {strconv.Atoi(strings.TrimSuffix(c.resources.limits.cpu, "m"))}, 1000][0]
	}])
	_noLiteralSecret: true & !strings.Contains(json.Marshal(B.service), "postgres://")
}
