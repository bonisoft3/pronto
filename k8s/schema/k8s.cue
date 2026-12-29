package schema

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"encoding/yaml"
	"list"
	"strings"

	"github.com/bonisoft3/pronto/initdb"
	"github.com/bonisoft3/pronto/resilience"
	"github.com/bonisoft3/pronto/terminals:omnishell"
)

// The app's own host on its gateway, and the address a browser reaches it
// at: https where the gateway terminates TLS for it, else its HTTP listener.
#GatewayAddress: {
	release: #ReleaseSpec
	env:     #Environment
	host: [
		if release.gateway.host != _|_ {release.gateway.host},
		"\(release.name).\(env.domainSuffix)",
	][0]
	url: "\([if release.gateway.tls.enabled {"https"}, "http"][0])://\(host)"
}

// #Verbatim is a script string kept byte for byte through Kubernetes' command
// and args expansion, which reads $(VAR) and reduces $$ to $: every $ doubles,
// so $$(X) comes back as the literal $(X) and PL/pgSQL's DO $$ as itself.
#Verbatim: {
	in:  string
	out: strings.Replace(in, "$", "$$", -1)
}

// #BuildManifests maps a ReleaseSpec and Environment into standard Kubernetes manifests.
#BuildManifests: {
	release: #ReleaseSpec
	env:     #Environment

	let targetEnv = env
	let appLabels = {
		"app.kubernetes.io/name":       release.name
		"app.kubernetes.io/instance":   release.name
		"app.kubernetes.io/managed-by": "cue"
	}
	let gatewayHostname = (#GatewayAddress & {"release": release, "env": targetEnv}).host
	// The app's host and each realm subdomain's under it, all answered by
	// caddy's door, which tells a realm's documents by their Host.
	let appHosts = list.Concat([[{realm: "", host: gatewayHostname}], [for r in release.realms {realm: r, host: "\(r).\(gatewayHostname)"}]])

	let namespaceObj = [
		if release.namespace != "default" {
			apiVersion: "v1"
			kind:       "Namespace"
			metadata: name: release.namespace
		},
	]

	// Every service runs the image the app's own compose project builds, pushed
	// to the environment's registry: what integrate tested is what releases.
	#appImage: {
		svc: string
		let ref = [
			if release.image.pushed[svc] != _|_ {":\(release.image.pushed[svc].tag)@\(release.image.pushed[svc].digest)"},
			":\(release.image.tag)",
		][0]
		out: [
			if release.image.pushed[svc].repository != _|_ {"\(release.image.pushed[svc].repository)\(ref)"}
			if targetEnv.registry != "" {"\(targetEnv.registry)/\(release.name)-\(svc)\(ref)"}
			"\(release.name)-\(svc)\(ref)"
		][0]
	}

	// Every pod joins the mesh: caddy reaches its upstreams through its sidecar
	// (PRONTO_UPSTREAM_*), and each hop's sidecar reports a span to Jaeger.
	#daprSidecar: {
		id:   string
		port: string
		out: {
			"dapr.io/enabled":        "true"
			"dapr.io/app-id":         id
			"dapr.io/app-port":       port
			"dapr.io/config":         "\(release.name)-dapr-config"
			"dapr.io/enable-metrics": "true"
			"dapr.io/metrics-port":   "9090"
			// A pod being replaced is still the one other sidecars resolve for a
			// few seconds after its successor is ready: its sidecar keeps
			// answering through each app container's 15s preStop pause, inside
			// the default 30s grace, rather than leaving those calls to fail.
			"dapr.io/block-shutdown-duration": "20s"
			// daprd reads its Resiliency only as it starts.
			"pronto.dev/resiliency-digest": hex.Encode(sha256.Sum256(json.Marshal(daprResiliencySpec)))
		}
	}

	// Where a service sends its spans: Deno exports OTLP over HTTP (4318),
	// caddy's `tracing` over gRPC (4317); both read the same variables.
	#otelExport: {
		service: string
		port:    *4318 | 4317
		env: [
			{name: "OTEL_SERVICE_NAME", value: service},
			{name: "OTEL_EXPORTER_OTLP_ENDPOINT", value: "http://jaeger.observability.svc.cluster.local:\(port)"},
		]
	}

	// Deno's built-in OpenTelemetry spans Deno.serve and fetch, and carries the
	// request's traceparent onto the fetches made while serving it.
	#denoTelemetry: {
		service: string
		env: list.Concat([[{name: "OTEL_DENO", value: "true"}], (#otelExport & {"service": service}).env])
	}

	let originValue = [
		if release.env["ORIGIN"] != _|_ {release.env["ORIGIN"]},
		"https://\(gatewayHostname)",
	][0]

	let authRpId = [
		if release.auth.rpId != _|_ {release.auth.rpId},
		if release.gateway.host != _|_ {release.gateway.host},
		if targetEnv.domainSuffix != "" {"\(release.name).\(targetEnv.domainSuffix)"},
		"localhost",
	][0]

	let authOrigin = [
		if release.auth.origin != _|_ {release.auth.origin},
		originValue,
	][0]

	let prontoClusterObj = [
		if release.type == "pronto" {
			apiVersion: "postgresql.cnpg.io/v1"
			kind:       "Cluster"
			metadata: {
				name:      "\(release.name)-db"
				namespace: release.namespace
				labels:    appLabels & {"app.kubernetes.io/component": "database"}
			}
			spec: {
				instances: 1
				if targetEnv.databaseLivenessTimeout != _|_ {livenessProbeTimeout: targetEnv.databaseLivenessTimeout}
				if release.image.pullSecret != "" {imagePullSecrets: [{name: release.image.pullSecret}]}
				postgresql: parameters: {
					wal_level:              "logical"
					max_replication_slots:  "128"
					max_wal_senders:        "128"
					max_slot_wal_keep_size: "1GB"
					max_connections:        "200"
					fsync:                  "on"
					synchronous_commit:     "on"
					full_page_writes:       "on"
				}
				imageName: (#appImage & {svc: "database"}).out
				// mecha's database image derives from the official postgres image,
				// whose postgres user is 999, not CloudNativePG's 26.
				postgresUID: 999
				postgresGID: 999
				// One credential for postgres, the role that owns the schema
				// and the one auth and the schema Jobs connect as.
				enableSuperuserAccess: true
				superuserSecret: name: "\(release.name)-db-postgres"
				managed: roles: [{
					name:        "electric"
					ensure:      "present"
					login:       true
					replication: true
					bypassrls:   true
					passwordSecret: name: "\(release.name)-electric-db"
				}, {
					// PostgREST's login. The operator revokes any membership this
					// list leaves out, so it names every role a token can: the
					// schema's, which the schema alone creates, 001_roles.sql on a
					// fresh database and its `roles` reconcile on every release;
					// the release then has the operator reconcile authenticator
					// against them (release.nu).
					name:    "authenticator"
					ensure:  "present"
					login:   true
					inherit: false
					inRoles: release.database.tokenRoles
					passwordSecret: name: "\(release.name)-authenticator-db"
				}, if release.events != _|_ {
					// The lake writer's, which the migrate Job's `databases`
					// reconcile gives the lake database.
					name:   "lake"
					ensure: "present"
					login:  true
					passwordSecret: name: "\(release.name)-lake-db"
				}]
				bootstrap: initdb: {
					database:       release.name
					owner:          "postgres"
					localeProvider: "icu"
					icuLocale:      "und"
					secret: name:   "\(release.name)-db-postgres"
				}
				storage: {
					size: release.database.storage
					if targetEnv.storageClass != "" {
						storageClass: targetEnv.storageClass
					}
				}
			}
		},
	]

	// The schema, built as compose builds it, by the app's own images: initdb
	// runs the database image's initdb directory once, on a fresh database, and
	// migrate applies pending pgroll migrations and reconciles permissions on
	// every release. The image's docker_process_sql pins the local socket,
	// so the Job restates it against
	// the cluster's database Service; every step otherwise runs as the image's
	// entrypoint runs it. A database comment marks initdb done.
	let schemaEnv = [
		{name: "PGHOST", value: "database"},
		{name: "PGPORT", value: "5432"},
		{name: "POSTGRES_USER", value: "postgres"},
		{name: "POSTGRES_DB", value: release.name},
		{name: "PGDATABASE", value: release.name},
		{name: "PGUSER", value: "postgres"},
		{
			name: "PGPASSWORD"
			valueFrom: secretKeyRef: {name: "\(release.name)-db-postgres", key: "password"}
		},
	]

	// A Ready service can still reject a new pod until its network policy converges.
	// Retry the connection only, never a partially applied migration.
	let waitSQL = {
		host: string
		port: string
		user: string
		db:   string
		out: {
			name:            "wait-\(host)"
			image:           (#appImage & {svc: "database"}).out
			imagePullPolicy: targetEnv.imagePullPolicy
			env: [
				{name: "PGHOST", value: host},
				{name: "PGPORT", value: port},
				{name: "PGUSER", value: user},
				{name: "PGDATABASE", value: db},
			]
			command: ["bash", "-ec", """
				until pg_isready -t 2; do
				  if (( SECONDS >= 120 )); then exit 1; fi
				  sleep 1
				done
				"""]
		}
	}
	let waitDatabase = (waitSQL & {host: "database", port: "5432", user: "postgres", db: release.name}).out
	let schemaJob = {
		component: string
		svc:       string
		env: [...]
		command?: [...string]
		out: {
			apiVersion: "batch/v1"
			kind:       "Job"
			metadata: {
				name: "\(release.name)-\(component)"
				if len(name) > 63 {error("Job name \(name) exceeds 63 characters: shorten the release name")}
				namespace: release.namespace
				labels:    appLabels & {"app.kubernetes.io/component": component}
			}
			spec: {
				backoffLimit: 0
				template: {
					metadata: labels: appLabels & {"app.kubernetes.io/component": component}
					spec: {
						restartPolicy:  "Never"
						initContainers: [waitDatabase]
						containers: [{
							name:            component
							image:           (#appImage & {"svc": svc}).out
							imagePullPolicy: targetEnv.imagePullPolicy
							if command != _|_ {"command": command}
							"env": env
						}]
					}
				}
			}
		}
	}
	let schemaJobObj = [
		if release.type == "pronto" {
			(schemaJob & {
				component: "initdb"
				svc:       "database"
				// The roles' passwords the image's initdb step sets, from the
				// secrets the operator sets them from too.
				env: list.Concat([schemaEnv, [for role in ["electric", "authenticator"] {
					name: "\(strings.ToUpper(role))_PASSWORD"
					valueFrom: secretKeyRef: {name: "\(release.name)-\(role)-db", key: "password"}
				}]])
				command: ["bash", "-c", (#Verbatim & {in: """
					set -euo pipefail
					pronto_initdb_psql() { psql "$@"; }
					\(initdb.#Functions)
					# Applied bytes stay history; machine suffixes follow program placement.
					# Each statement commits alone, so validations follow the machines: a
					# legacy validation trigger drops only once the guard replacing it stands.
					replayed=()
					for f in /docker-entrypoint-initdb.d/000_extensions.sql /docker-entrypoint-initdb.d/005_create_tables.sql /docker-entrypoint-initdb.d/006_policies.sql /docker-entrypoint-initdb.d/007_txid.sql /docker-entrypoint-initdb.d/008_publication.sql /docker-entrypoint-initdb.d/[0-7][0-9][0-9]_functions.sql /docker-entrypoint-initdb.d/[0-7][0-9][0-9]_machines.sql /docker-entrypoint-initdb.d/[0-7][0-9][0-9]_validations.sql /docker-entrypoint-initdb.d/[0-7][0-9][0-9]_mecha_actors.sql /docker-entrypoint-initdb.d/800_schedule.sql /docker-entrypoint-initdb.d/801_schedule_seed.sql /docker-entrypoint-initdb.d/802_signals.sql /docker-entrypoint-initdb.d/807_fold_evidence.sql; do
					  case ' \(strings.Join([for a in release.database.applied if a =~ "^[0-9]{3}_[a-z_]+\\.sql$" {a}], " ")) ' in *" ${f##*/} "*) continue ;; esac
					  if [ -f "$f" ]; then replayed+=("$f"); fi
					done
					marker=$(psql -XtAc "SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = current_database()")
					if [ "$marker" = "pronto initdb" ]; then
					  echo "initdb: already built"
					  # The queue and the ledger are built with the database, which
					  # predates a program's first schedule or effect where they are
					  # missing, and the release's later steps would fail on them.
					  shopt -s nullglob
					  for step in graphile_worker airlock; do
					    for f in /docker-entrypoint-initdb.d/[0-7][0-9][0-9]_${step}.sql; do
					      if [ -z "$(psql -XtAc "SELECT 1 FROM pg_namespace WHERE nspname = '${step}'")" ]; then
					        echo "initdb: the database was built before the program declared what needs ${step}, which only a fresh database builds: delete the ${POSTGRES_DB}-db cluster to rebuild it" >&2
					        exit 1
					      fi
					    done
					  done
					  pronto_generated_set apply "${replayed[@]}"
					  exit 0
					fi
					source /usr/local/bin/docker-entrypoint.sh
					docker_process_sql() { psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --no-password --no-psqlrc --dbname "$POSTGRES_DB" "$@"; }
					docker_process_init_files /docker-entrypoint-initdb.d/*
					pronto_generated_set record "${replayed[@]}"
					psql -XqAc "COMMENT ON DATABASE \\"$POSTGRES_DB\\" IS 'pronto initdb'"
					"""}).out]
			}).out
		},
		if release.type == "pronto" && release.migrate != _|_ {
			(schemaJob & {
				component: "migrate"
				svc:       "migrate"
				env: list.Concat([schemaEnv, [
					{name: "DATABASE_URL", value: "postgres://postgres:$(PGPASSWORD)@database:5432/\(release.name)?sslmode=disable"},
					for k, v in release.migrate.env {name: k, value: v},
					if release.events != _|_ {{name: "LAKE_PASSWORD", valueFrom: secretKeyRef: {name: "\(release.name)-lake-db", key: "password"}}},
				]])
			}).out
		},
	]

	let prontoDatabaseServiceObj = [
		if release.type == "pronto" {
			apiVersion: "v1"
			kind:       "Service"
			metadata: {
				name:      "database"
				namespace: release.namespace
				labels:    appLabels & {"app.kubernetes.io/component": "database"}
			}
			spec: {
				type: "ClusterIP"
				selector: {
					"cnpg.io/cluster":      "\(release.name)-db"
					"cnpg.io/instanceRole": "primary"
				}
				ports: [{
					name:       "postgres"
					port:       5432
					targetPort: 5432
					protocol:   "TCP"
				}]
			}
		},

	]

	// The app's secrets come from the cluster's store when it has one, and are
	// otherwise generated once in-cluster by ESO; none is ever a literal.
	// Generated values carry no symbols: electric's lands inside a URL.
	let appSecrets = [
		{key: "PGRST_JWT_SECRET", length: 48, target: "\(release.name)-auth-secrets"},
		{key: "ELECTRIC_SECRET", length: 32, target: "\(release.name)-auth-secrets"},
		{key: "ELECTRIC_PASSWORD", length: 32, target: "\(release.name)-electric-db", role: "electric"},
		{key: "AUTHENTICATOR_PASSWORD", length: 32, target: "\(release.name)-authenticator-db", role: "authenticator"},
		{key: "POSTGRES_PASSWORD", length: 32, target: "\(release.name)-db-postgres", role: "postgres"},
		// The lake writer's login (meta.events), which owns the lake database alone.
		if release.events != _|_ {{key: "LAKE_PASSWORD", length: 32, target: "\(release.name)-lake-db", role: "lake"}},
	]

	let prontoSecretGeneratorObj = [
		if release.type == "pronto" && !release.externalSecrets.enabled
		for sec in appSecrets {
			apiVersion: "generators.external-secrets.io/v1alpha1"
			kind:       "Password"
			metadata: {
				name:      "\(release.name)-\(strings.ToLower(strings.Replace(sec.key, "_", "-", -1)))"
				namespace: release.namespace
				labels:    appLabels
			}
			spec: {
				length:      sec.length
				digits:      8
				symbols:     0
				noUpper:     false
				allowRepeat: true
			}
		},
	]

	// One secret's entries: a store lookup, or its generator's password renamed to its key.
	let secretSource = {
		sec: _
		data: [if release.externalSecrets.enabled {
			{secretKey: sec.key, remoteRef: key: "\(release.name)/\(sec.key)"}
		}]
		dataFrom: [if !release.externalSecrets.enabled {
			{
				sourceRef: generatorRef: {
					apiVersion: "generators.external-secrets.io/v1alpha1"
					kind:       "Password"
					name:       "\(release.name)-\(strings.ToLower(strings.Replace(sec.key, "_", "-", -1)))"
				}
				rewrite: [{regexp: {source: "password", target: sec.key}}]
			}
		}]
	}

	let storeRef = {
		if release.externalSecrets.enabled {
			secretStoreRef: {
				name: release.externalSecrets.secretStoreRef
				kind: "ClusterSecretStore"
			}
		}
	}

	let prontoExternalSecretObj = [
		if release.type == "pronto" {
			apiVersion: "external-secrets.io/v1beta1"
			kind:       "ExternalSecret"
			metadata: {
				name:      "\(release.name)-auth-secrets"
				namespace: release.namespace
				labels:    appLabels
			}
			spec: storeRef & {
				// A generated secret never rotates under running pods.
				refreshInterval: [if release.externalSecrets.enabled {"1h"}, "0"][0]
				target: {
					name:           "\(release.name)-auth-secrets"
					creationPolicy: "Owner"
				}
				let auth = [for sec in appSecrets if sec.target == "\(release.name)-auth-secrets" {secretSource & {"sec": sec}}]
				data: list.FlattenN([for src in auth {src.data}], 1)
				dataFrom: list.FlattenN([for src in auth {src.dataFrom}], 1)
			}
		},
		// A database role's credential, as CloudNativePG reads it: electric's
		// and authenticator's (managed.roles) and postgres's (superuser and
		// owner), so the schema declares the roles and never their passwords.
		for sec in appSecrets if sec.role != _|_ if release.type == "pronto" {
			apiVersion: "external-secrets.io/v1beta1"
			kind:       "ExternalSecret"
			metadata: {
				name:      sec.target
				namespace: release.namespace
				labels:    appLabels
			}
			spec: storeRef & {
				refreshInterval: [if release.externalSecrets.enabled {"1h"}, "0"][0]
				target: {
					name:           sec.target
					creationPolicy: "Owner"
					template: {
						type: "kubernetes.io/basic-auth"
						data: {
							username: sec.role
							password: "{{ .\(sec.key) }}"
						}
					}
				}
				let src = secretSource & {"sec": sec}
				data:     src.data
				dataFrom: src.dataFrom
			}
		},
	]

	let bounds = resilience.resilience.timeouts

	// Naming an app turns off daprd's built-in retries to it, so a write is not
	// replayed. Nothing else: a timeout here lets a client that leaves panic
	// daprd (dapr/dapr#10371), so callers bound these calls; and a circuit
	// breaker counts any answer outside 200-399 as a failure in Dapr 1.14, so a
	// client's 401s, a shape's 409s or a missing row's 404s would open a
	// target's circuit for everyone.
	let daprResiliencySpec = {
		policies: {}
		targets: apps: {
			for id in ["crud", "caddy", "render", "auth", "electric"] {(id): {}}
			if release.events != _|_ {vector: {}}
			for id in release.doors {(id): {}}
		}
	}
	let daprResiliencyObj = [if release.type == "pronto" {
		apiVersion: "dapr.io/v1alpha1"
		kind:       "Resiliency"
		metadata: {
			name:      "\(release.name)-resiliency"
			namespace: release.namespace
			labels:    appLabels
		}
		spec: daprResiliencySpec
	}]

	let daprConfigObj = [{
		apiVersion: "dapr.io/v1alpha1"
		kind:       "Configuration"
		metadata: {
			name:      "\(release.name)-dapr-config"
			namespace: release.namespace
			labels:    appLabels
		}
		spec: {
			tracing: {
				samplingRate: "1"
				otel: {
					endpointAddress: "jaeger.observability.svc.cluster.local:4317"
					isSecure:        false
					protocol:        "grpc"
				}
			}
			metric: enabled: true
		}
	}]

	let prontoCrudDeploymentObj = [
		if release.type == "pronto" {
			apiVersion: "apps/v1"
			kind:       "Deployment"
			metadata: {
				name:      "\(release.name)-crud"
				namespace: release.namespace
				labels:    appLabels & {"app.kubernetes.io/component": "crud"}
			}
			spec: {
				replicas: release.replicas
				selector: matchLabels: {
					"app.kubernetes.io/name":      release.name
					"app.kubernetes.io/component": "crud"
				}
				template: {
					metadata: {
						labels: appLabels & {"app.kubernetes.io/component": "crud"}
						annotations: (#daprSidecar & {id: "crud", port: "3000"}).out
						if release.trustedKeysDigest != "" {
							annotations: "pronto.dev/trusted-keys-digest": release.trustedKeysDigest
						}
					}
					spec: containers: [{
						name:            "crud"
						image:           (#appImage & {svc: "crud"}).out
						imagePullPolicy: targetEnv.imagePullPolicy
						lifecycle: preStop: sleep: seconds: 15
						ports: [
							{name: "http", containerPort: 3000},
							{name: "admin", containerPort: 3001},
						]
						env: [
							{
								name: "AUTHENTICATOR_PASSWORD"
								valueFrom: secretKeyRef: {
									name: "\(release.name)-authenticator-db"
									key:  "password"
								}
							},
							{
								name:  "PGRST_DB_URI"
								value: "postgres://authenticator:$(AUTHENTICATOR_PASSWORD)@database:5432/\(release.name)"
							},
							{name: "PGRST_DB_SCHEMA", value: "public"},
							{name: "PGRST_DB_ANON_ROLE", value: "anon"},
							{name: "PGRST_DB_AGGREGATES_ENABLED", value: "true"},
							{name: "PGRST_DB_PRE_REQUEST", value: "public.app_pre_request"},
							{name: "PGRST_APP_SETTINGS_TOKEN_ROLES", value: strings.Join(release.database.declaredRoles, ",")},
							// With a trusted issuer, the key set the release composed from
							// this secret and the issuer's public keys, and crud's audience.
							if release.trustedKeysDigest == "" {
								name: "PGRST_JWT_SECRET"
								valueFrom: secretKeyRef: {
									name: "\(release.name)-auth-secrets"
									key:  "PGRST_JWT_SECRET"
								}
							},
							if release.trustedKeysDigest != "" {
								name: "PGRST_JWT_SECRET"
								valueFrom: secretKeyRef: {
									name: "\(release.name)-trusted-keys"
									key:  "PGRST_JWKS"
								}
							},
							if release.trustedKeysDigest != "" {
								name:  "PGRST_JWT_AUD"
								value: [if release.trustedAudience != "" {release.trustedAudience}, "\(originValue)/crud"][0]
							},
							{name: "PGRST_SERVER_HOST", value: "*"},
							{name: "PGRST_SERVER_PORT", value: "3000"},
							{name: "PGRST_ADMIN_SERVER_PORT", value: "3001"},
						]
						resources: release.resources
						// Keep CRUD discoverable during database recovery so requests receive its retryable 503.
						// A new process must first load the schema before it can serve a release.
						startupProbe: {httpGet: {path: "/ready", port: 3001}, periodSeconds: 2, failureThreshold: 150}
						livenessProbe: {
							httpGet: {
								path: "/live"
								port: 3001
							}
							initialDelaySeconds: 5
							periodSeconds:       10
						}
						readinessProbe: {
							httpGet: {
								path: "/live"
								port: 3001
							}
							initialDelaySeconds: 5
							periodSeconds:       5
						}
					}]
				}
			}
		},
	]

	let prontoCrudServiceObj = [
		if release.type == "pronto" {
			apiVersion: "v1"
			kind:       "Service"
			metadata: {
				name:      "crud"
				namespace: release.namespace
				labels:    appLabels & {"app.kubernetes.io/component": "crud"}
			}
			spec: {
				type: "ClusterIP"
				selector: {
					"app.kubernetes.io/name":      release.name
					"app.kubernetes.io/component": "crud"
				}
				ports: [{
					name:       "http"
					port:       3000
					targetPort: 3000
					protocol:   "TCP"
				}]
			}
		},

	]

	let prontoElectricDeploymentObj = [
		if release.type == "pronto" {
			apiVersion: "apps/v1"
			kind:       "Deployment"
			metadata: {
				name:      "\(release.name)-electric"
				namespace: release.namespace
				labels:    appLabels & {"app.kubernetes.io/component": "electric"}
			}
			spec: {
				replicas: release.replicas
				selector: matchLabels: {
					"app.kubernetes.io/name":      release.name
					"app.kubernetes.io/component": "electric"
				}
				template: {
					metadata: {
						labels: appLabels & {"app.kubernetes.io/component": "electric"}
						annotations: (#daprSidecar & {id: "electric", port: "3000"}).out
					}
					spec: containers: [{
						name:            "electric"
						image:           (#appImage & {svc: "electric"}).out
						imagePullPolicy: targetEnv.imagePullPolicy
						lifecycle: preStop: sleep: seconds: 15
						ports: [{name: "http", containerPort: 3000}]
						env: [
							{name: "ELECTRIC_PORT", value: "3000"},
							{
								name: "ELECTRIC_PASSWORD"
								valueFrom: secretKeyRef: {
									name: "\(release.name)-electric-db"
									key:  "password"
								}
							},
							{
								name:  "DATABASE_URL"
								value: "postgresql://electric:$(ELECTRIC_PASSWORD)@database:5432/\(release.name)?sslmode=disable"
							},
							{
								name: "ELECTRIC_SECRET"
								valueFrom: secretKeyRef: {
									name: "\(release.name)-auth-secrets"
									key:  "ELECTRIC_SECRET"
								}
							},
							{name: "ELECTRIC_MANUAL_TABLE_PUBLISHING", value: "true"},
						]
						resources: release.resources
						livenessProbe: {
							httpGet: {
								path: "/v1/health"
								port: 3000
							}
							initialDelaySeconds: 5
							periodSeconds:       10
						}
						readinessProbe: {
							httpGet: {
								path: "/v1/health"
								port: 3000
							}
							initialDelaySeconds: 5
							periodSeconds:       5
						}
					}]
				}
			}
		},
	]

	let prontoElectricServiceObj = [
		if release.type == "pronto" {
			apiVersion: "v1"
			kind:       "Service"
			metadata: {
				name:      "electric"
				namespace: release.namespace
				labels:    appLabels & {"app.kubernetes.io/component": "electric"}
			}
			spec: {
				type: "ClusterIP"
				selector: {
					"app.kubernetes.io/name":      release.name
					"app.kubernetes.io/component": "electric"
				}
				ports: [{
					name:       "http"
					port:       3000
					targetPort: 3000
					protocol:   "TCP"
				}]
			}
		},

	]

	let prontoAuthDeploymentObj = [
		if release.type == "pronto" {
			apiVersion: "apps/v1"
			kind:       "Deployment"
			metadata: {
				name:      "\(release.name)-auth"
				namespace: release.namespace
				labels:    appLabels & {"app.kubernetes.io/component": "auth"}
			}
			spec: {
				replicas: release.replicas
				selector: matchLabels: {
					"app.kubernetes.io/name":      release.name
					"app.kubernetes.io/component": "auth"
				}
				template: {
					metadata: {
						labels: appLabels & {"app.kubernetes.io/component": "auth"}
						annotations: (#daprSidecar & {id: "auth", port: "9999"}).out
						if release.auth.oidcSecretDigest != "" {
							annotations: "pronto.dev/oidc-secret-digest": release.auth.oidcSecretDigest
						}
					}
					spec: initContainers: [waitDatabase]
					spec: containers: [{
						name:            "auth"
						image:           (#appImage & {svc: "auth"}).out
						imagePullPolicy: targetEnv.imagePullPolicy
						lifecycle: preStop: sleep: seconds: 15
						ports: [{name: "http", containerPort: 9999}]
						env: [
							for e in (#denoTelemetry & {service: "auth"}).env {e},
							{
								name: "PG_PASSWORD"
								valueFrom: secretKeyRef: {
									name: "\(release.name)-db-postgres"
									key:  "password"
								}
							},
							{
								name:  "DATABASE_URL"
								value: "postgres://postgres:$(PG_PASSWORD)@database:5432/\(release.name)"
							},
							{name: "AUTH_STATEMENT_TIMEOUT_MS", value: "\(bounds.statement.client*1000)"},
							{
								name: "PGRST_JWT_SECRET"
								valueFrom: secretKeyRef: {
									name: "\(release.name)-auth-secrets"
									key:  "PGRST_JWT_SECRET"
								}
							},
							{name: "WEBAUTHN_RP_ID", value: authRpId},
							{name: "WEBAUTHN_ORIGIN", value: authOrigin},
							// The providers on: the deployment's section's
							// (mecha's services/auth/deployment.ts).
							if release.auth.deployment != _|_ {{name: "PRONTO_CONFIG", value: release.auth.deployment.config}},
							if release.auth.deployment != _|_ {{name: "PRONTO_DEPLOYMENT", value: release.auth.deployment.name}},
							for k, v in release.auth.env {{name: k, value: v}},
							for k, v in release.auth.oidc {{name: k, value: v}},
								for k in release.auth.secrets {{
									name: k
									valueFrom: secretKeyRef: {
										name: "\(release.name)-oidc"
										key: k
									}
								}},
								for k in release.auth.oidcSecrets {{
									name: k
									valueFrom: secretKeyRef: {
										name: "\(release.name)-oidc"
										key: k
									}
								}},
						]
						resources: release.resources
						livenessProbe: {
							tcpSocket: port: 9999
							initialDelaySeconds: 5
							periodSeconds:       10
						}
						readinessProbe: {
							tcpSocket: port: 9999
							initialDelaySeconds: 5
							periodSeconds:       5
						}
					}]
				}
			}
		},
	]

	let prontoAuthServiceObj = [
		if release.type == "pronto" {
			apiVersion: "v1"
			kind:       "Service"
			metadata: {
				name:      "auth"
				namespace: release.namespace
				labels:    appLabels & {"app.kubernetes.io/component": "auth"}
			}
			spec: {
				type: "ClusterIP"
				selector: {
					"app.kubernetes.io/name":      release.name
					"app.kubernetes.io/component": "auth"
				}
				ports: [{
					name:       "http"
					port:       9999
					targetPort: 9999
					protocol:   "TCP"
				}]
			}
		},

	]

	let prontoCaddyDeploymentObj = [
		if release.type == "pronto" {
			apiVersion: "apps/v1"
			kind:       "Deployment"
			metadata: {
				name:      "\(release.name)-caddy"
				namespace: release.namespace
				labels:    appLabels & {"app.kubernetes.io/component": "caddy"}
			}
			spec: {
				replicas: release.replicas
				selector: matchLabels: {
					"app.kubernetes.io/name":      release.name
					"app.kubernetes.io/component": "caddy"
				}
				template: {
					metadata: {
						labels: appLabels & {"app.kubernetes.io/component": "caddy"}
						annotations: (#daprSidecar & {id: "caddy", port: "8080"}).out
					}
					spec: containers: [{
						name:            "caddy"
						image:           (#appImage & {svc: "caddy"}).out
						imagePullPolicy: targetEnv.imagePullPolicy
						lifecycle: preStop: sleep: seconds: 15
						ports: [{name: "http", containerPort: 8080}]
						env: [
							if release.env["ORIGIN"] == _|_ {
								name:  "ORIGIN"
								value: originValue
							},
							if release.render.enabled {{name: "PRONTO_SSR", value: "1"}},
							for up in list.Concat([["CRUD", "AUTH", "ELECTRIC", "TICKER", "RCLONE_S3", "IMGPROXY", "RENDER"], [for id in release.doors {strings.ToUpper(strings.Replace(id, "-", "_", -1))}], [if release.events != _|_ {"EVENTS"}]]) {name: "PRONTO_UPSTREAM_\(up)", value: "localhost:3500"},
							{name: "PRONTO_TRACING", value: "on"},
							// The Gateway, in the cluster's private addresses, is the
							// proxy whose X-Forwarded-For names the reader.
							{name: "PRONTO_TRUSTED_PROXIES", value: "private_ranges"},
							for e in (#otelExport & {service: "caddy", port: 4317}).env {e},
							{
								name: "ELECTRIC_SECRET"
								valueFrom: secretKeyRef: {
									name: "\(release.name)-auth-secrets"
									key:  "ELECTRIC_SECRET"
								}
							},
							for k, v in release.env {
								name:  k
								value: v
							},
						]
						resources: release.resources
						livenessProbe: {
							httpGet: {
								path: "/health"
								port: 8080
							}
							initialDelaySeconds: 5
							periodSeconds:       10
						}
						readinessProbe: {
							httpGet: {
								path: "/health"
								port: 8080
							}
							initialDelaySeconds: 5
							periodSeconds:       5
						}
					}]
				}
			}
		},
	]

	let prontoCaddyServiceObj = [
		if release.type == "pronto" {
			apiVersion: "v1"
			kind:       "Service"
			metadata: {
				name:      "caddy"
				namespace: release.namespace
				labels:    appLabels & {"app.kubernetes.io/component": "caddy"}
			}
			spec: {
				type: "ClusterIP"
				selector: {
					"app.kubernetes.io/name":      release.name
					"app.kubernetes.io/component": "caddy"
				}
				ports: [{
					name:       "http"
					port:       8080
					targetPort: 8080
					protocol:   "TCP"
				}]
			}
		},

	]

	let renderHealth = {path: omnishell.#RenderHealth.path, port: release.render.port}
	let prontoRenderDeploymentObj = [
		if release.type == "pronto" && release.render.enabled {
			apiVersion: "apps/v1"
			kind:       "Deployment"
			metadata: {
				name:      "\(release.name)-render"
				namespace: release.namespace
				labels:    appLabels & {"app.kubernetes.io/component": "render"}
			}
			spec: {
				replicas: release.replicas
				selector: matchLabels: {
					"app.kubernetes.io/name":      release.name
					"app.kubernetes.io/component": "render"
				}
				template: {
					metadata: {
						labels:      appLabels & {"app.kubernetes.io/component": "render"}
						annotations: (#daprSidecar & {id: "render", port: "\(release.render.port)"}).out
					}
					spec: containers: [{
						name:            "render"
						image:           (#appImage & {svc: "render"}).out
						imagePullPolicy: targetEnv.imagePullPolicy
						lifecycle: preStop: sleep: seconds: 15
						ports: [{name: "http", containerPort: release.render.port}]
						env: [
							{name: "DOOR", value: "http://localhost:3500/v1.0/invoke/caddy/method"},
							{name: "DOOR_TIMEOUT_MS", value: "\(bounds.renderDoor*1000)"},
							{name: "DOOR_START_MS", value: "\(bounds.renderStart*1000)"},
							{name: "ENTRY", value: "/render/entry.html"},
							{name: "ORIGIN", value: originValue},
							{name: "PORT", value: "\(release.render.port)"},
							for e in (#denoTelemetry & {service: "render"}).env {e},
						]
						resources: release.resources
						// /health answers 503 until the renderer has read the app
						// and synced, which waits on the door: the start probe
						// outlasts the renderer's own bound on that wait, so a door
						// that never answers ends the renderer with its reason.
						startupProbe: {
							httpGet: renderHealth
							periodSeconds:    2
							failureThreshold: bounds.renderStart
						}
						livenessProbe: {
							httpGet: renderHealth
							periodSeconds: 10
						}
						readinessProbe: {
							httpGet: renderHealth
							periodSeconds: 5
						}
					}]
				}
			}
		},
	]

	let prontoRenderServiceObj = [
		if release.type == "pronto" && release.render.enabled {
			apiVersion: "v1"
			kind:       "Service"
			metadata: {
				name:      "render"
				namespace: release.namespace
				labels:    appLabels & {"app.kubernetes.io/component": "render"}
			}
			spec: {
				type: "ClusterIP"
				selector: {
					"app.kubernetes.io/name":      release.name
					"app.kubernetes.io/component": "render"
				}
				ports: [{name: "http", port: release.render.port, targetPort: release.render.port, protocol: "TCP"}]
			}
		},

	]

	let gatewayObj = [
		if release.gateway.enabled {
			apiVersion: "gateway.networking.k8s.io/v1"
			kind:       "Gateway"
			metadata: {
				name:      "\(release.name)-gateway"
				namespace: release.namespace
				labels:    appLabels
			}
			spec: {
				gatewayClassName: targetEnv.gatewayClassName
				listeners: [
					for h in appHosts {
						name:     [if h.realm == "" {"http"}, "realm-\(h.realm)-http"][0]
						protocol: "HTTP"
						port:     80
						hostname: h.host
						allowedRoutes: namespaces: from: "Same"
					},
					if release.gateway.tls.enabled for h in appHosts {
						{
							name:     [if h.realm == "" {"https"}, "realm-\(h.realm)-https"][0]
							protocol: "HTTPS"
							port:     443
							hostname: h.host
							// A certificate per host: a browser sends a request for
							// any name its connection's certificate covers down that
							// connection (HTTP/2 coalescing), and a listener answers
							// only its own host, so the realm's frame was a 404.
							tls: {
								mode: "Terminate"
								certificateRefs: [{
									name: [
										if h.realm != "" {"\(release.name)-\(h.realm)-tls"},
										if release.gateway.tls.secretName != _|_ {release.gateway.tls.secretName},
										"\(release.name)-tls",
									][0]
								}]
							}
							allowedRoutes: namespaces: from: "Same"
						}
					},
					// An exposed bridge's own host (a simulator's hosted page),
					// plain HTTP as the local stack serves it.
					if release.airlock != _|_ for c, b in release.airlock.bridges if b.exposed {
						name:     "bridge-\(c)"
						protocol: "HTTP"
						port:     80
						hostname: "\(c).\(gatewayHostname)"
						allowedRoutes: namespaces: from: "Same"
					},
				]
			}
		},
	]

	let httpRouteObj = [
		if release.gateway.enabled {
			apiVersion: "gateway.networking.k8s.io/v1"
			kind:       "HTTPRoute"
			metadata: {
				name:      "\(release.name)-route"
				namespace: release.namespace
				labels:    appLabels
			}
			spec: {
				parentRefs: [{
					name: "\(release.name)-gateway"
				}]
				hostnames: [for h in appHosts {h.host}]
				// Envoy's own default is 15s, under Electric's 20s live hold.
				rules: [for prefix, s in {"/": bounds.gateway.default, "/electric/": bounds.gateway.electric} {
					matches: [{path: {type: "PathPrefix", value: prefix}}]
					timeouts: request: "\(s)s"
					backendRefs: [{name: "caddy", port: 8080}]
				}]
			}
		},
	]

	// The gateway's breaker is Envoy's concurrency limits on caddy's pool.
	let backendTrafficPolicyObj = [
		if release.gateway.enabled {
			apiVersion: "gateway.envoyproxy.io/v1alpha1"
			kind:       "BackendTrafficPolicy"
			metadata: {
				name:      "\(release.name)-backend"
				namespace: release.namespace
				labels:    appLabels
			}
			spec: {
				targetRefs: [{group: "gateway.networking.k8s.io", kind: "HTTPRoute", name: "\(release.name)-route"}]
				timeout: tcp: connectTimeout: "\(bounds.dial)s"
				circuitBreaker: resilience.resilience.gateway
			}
		},
	]

	let caddyNetworkPolicyObj = [
		if release.networkPolicy.enabled {
			apiVersion: "networking.k8s.io/v1"
			kind:       "NetworkPolicy"
			metadata: {
				name:      "\(release.name)-caddy-netpol"
				namespace: release.namespace
				labels:    appLabels & {"app.kubernetes.io/component": "caddy"}
			}
			spec: {
				podSelector: matchLabels: {
					"app.kubernetes.io/name":      release.name
					"app.kubernetes.io/component": "caddy"
				}
				policyTypes: ["Ingress", "Egress"]
				ingress: [
					{
						ports: [{port: 8080, protocol: "TCP"}]
					},
					{
						from: [{
							namespaceSelector: matchLabels: {
								"kubernetes.io/metadata.name": "observability"
							}
						}]
						ports: [{port: 9090, protocol: "TCP"}]
					},
					{
						from: [{
							podSelector: {
								matchLabels: "app.kubernetes.io/name": release.name
								matchExpressions: [#notBridge]
							}
						}]
						ports: [
							{port: 50002, protocol: "TCP"},
							{port: 3500, protocol: "TCP"},
						]
					},
				]
				egress: [
					{
						ports: [
							{port: 53, protocol: "UDP"},
							{port: 53, protocol: "TCP"},
						]
					},
					{
						to: [{
							podSelector: matchLabels: {
								"app.kubernetes.io/name": release.name
							}
						}]
						ports: [
							{port: 3000, protocol: "TCP"},
							{port: 9999, protocol: "TCP"},
							if release.render.enabled {{port: release.render.port, protocol: "TCP"}},
							{port: 50002, protocol: "TCP"},
							{port: 3500, protocol: "TCP"},
						]
					},
					{
						to: [{
							namespaceSelector: matchLabels: {
								"kubernetes.io/metadata.name": "observability"
							}
						}]
						ports: [
							{port: 4317, protocol: "TCP"},
							{port: 4318, protocol: "TCP"},
							{port: 9411, protocol: "TCP"},
						]
					},
					{
						to: [{
							namespaceSelector: matchLabels: {
								"kubernetes.io/metadata.name": "dapr-system"
							}
						}]
						ports: [
							{port: 4000, protocol: "TCP"},
							{port: 50001, protocol: "TCP"},
							{port: 50005, protocol: "TCP"},
							{port: 50006, protocol: "TCP"},
							{port: 6500, protocol: "TCP"},
						]
					},
				]
			}
		},
	]

	let backendsNetworkPolicyObj = [
		if release.networkPolicy.enabled {
			apiVersion: "networking.k8s.io/v1"
			kind:       "NetworkPolicy"
			metadata: {
				name:      "\(release.name)-backends-netpol"
				namespace: release.namespace
				labels:    appLabels
			}
			spec: {
				podSelector: matchExpressions: [{
					key:      "app.kubernetes.io/component"
					operator: "In"
					values: [
						"crud",
						"auth",
						"electric",
						if release.render.enabled {"render"},
					]
				}]
				policyTypes: ["Ingress", "Egress"]
				ingress: [
					{
						from: [{
							podSelector: matchLabels: {
								"app.kubernetes.io/name":      release.name
								"app.kubernetes.io/component": "caddy"
							}
						}]
						ports: [
							{port: 3000, protocol: "TCP"},
							{port: 9999, protocol: "TCP"},
							if release.render.enabled {{port: release.render.port, protocol: "TCP"}},
						]
					},
					// PostgREST's admin port, for the kubelet's probes, which come
					// from the pod's node and need no rule; any pod but a bridge.
					{
						from: [{
							namespaceSelector: {}
							podSelector: matchExpressions: [#notBridge]
						}]
						ports: [{port: 3001, protocol: "TCP"}]
					},
					{
						from: [{
							namespaceSelector: matchLabels: {
								"kubernetes.io/metadata.name": "observability"
							}
						}]
						ports: [{port: 9090, protocol: "TCP"}]
					},
					{
						from: [{
							podSelector: {
								matchLabels: "app.kubernetes.io/name": release.name
								matchExpressions: [#notBridge]
							}
						}]
						ports: [
							{port: 50002, protocol: "TCP"},
							{port: 3500, protocol: "TCP"},
							{port: 3000, protocol: "TCP"},
						]
					},
				]
				egress: [
					{
						ports: [
							{port: 53, protocol: "UDP"},
							{port: 53, protocol: "TCP"},
						]
					},
					{
						to: [{
							podSelector: matchLabels: {
								"cnpg.io/cluster": "\(release.name)-db"
							}
						}]
						ports: [{port: 5432, protocol: "TCP"}]
					},
					if release.render.enabled {
						{
							to: [{
								podSelector: matchLabels: {
									"app.kubernetes.io/name":      release.name
									"app.kubernetes.io/component": "caddy"
								}
							}]
							ports: [{port: 8080, protocol: "TCP"}]
						}
					},
					{
						to: [{
							podSelector: matchLabels: {
								"app.kubernetes.io/name": release.name
							}
						}]
						ports: [
							{port: 50002, protocol: "TCP"},
							{port: 3500, protocol: "TCP"},
						]
					},
					{
						to: [{
							namespaceSelector: matchLabels: {
								"kubernetes.io/metadata.name": "observability"
							}
						}]
						ports: [
							{port: 4317, protocol: "TCP"},
							{port: 4318, protocol: "TCP"},
							{port: 9411, protocol: "TCP"},
						]
					},
					{
						to: [{
							namespaceSelector: matchLabels: {
								"kubernetes.io/metadata.name": "dapr-system"
							}
						}]
						ports: [
							{port: 4000, protocol: "TCP"},
							{port: 50001, protocol: "TCP"},
							{port: 50005, protocol: "TCP"},
							{port: 50006, protocol: "TCP"},
							{port: 6500, protocol: "TCP"},
						]
					},
				]
			}
		},
	]

	let authNotifyRefused = [
		if release.type == "pronto" if release.auth.env.SECURITY_NOTIFY_URL != _|_ if release.auth.env.SECURITY_NOTIFY_URL != "" if !list.Contains(release.auth.secrets, "SECURITY_NOTIFY_SECRET") {
			"SECURITY_NOTIFY_SECRET is required when SECURITY_NOTIFY_URL is configured"
		},
		if release.type == "pronto" if release.auth.env.SECURITY_NOTIFY_URL != _|_ if release.auth.env.SECURITY_NOTIFY_URL != "" if !strings.HasPrefix(release.auth.env.SECURITY_NOTIFY_URL, "https://") {
			"SECURITY_NOTIFY_URL must use https://"
		},
		if release.type == "pronto" if release.auth.env.SECURITY_NOTIFY_URL != _|_ if release.auth.env.SECURITY_NOTIFY_URL != "" if release.auth.env.SECURITY_NOTIFY_URL =~ "^https://(\\[[^\\]]+\\]|[^/:]+):([0-9]+)(/|$)" if !(release.auth.env.SECURITY_NOTIFY_URL =~ "^https://(\\[[^\\]]+\\]|[^/:]+):443(/|$)") {
			"SECURITY_NOTIFY_URL must use standard HTTPS port 443 for Kubernetes NetworkPolicy egress"
		},
	]

	let authNotifyNetworkPolicyObj = [
		if release.type == "pronto" && release.networkPolicy.enabled && release.auth.env.SECURITY_NOTIFY_URL != _|_ {
			if release.auth.env.SECURITY_NOTIFY_URL != "" {
				apiVersion: "networking.k8s.io/v1"
				kind:       "NetworkPolicy"
				metadata: {
					name:      "\(release.name)-auth-notify-netpol"
					namespace: release.namespace
					labels:    appLabels & {"app.kubernetes.io/component": "auth"}
				}
				spec: {
					podSelector: matchLabels: {
						"app.kubernetes.io/name":      release.name
						"app.kubernetes.io/component": "auth"
					}
					policyTypes: ["Egress"]
					egress: [{
						to: [
							{ipBlock: {
								cidr: "0.0.0.0/0"
								except: ["0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", "172.16.0.0/12", "192.168.0.0/16"]
							}},
							{ipBlock: {
								cidr: "::/0"
								except: ["::1/128", "fc00::/7", "fe80::/10"]
							}},
						]
						ports: [{port: 443, protocol: "TCP"}]
					}]
				}
			}
		},
	]

	let databaseNetworkPolicyObj = [
		if release.networkPolicy.enabled {
			apiVersion: "networking.k8s.io/v1"
			kind:       "NetworkPolicy"
			metadata: {
				name:      "\(release.name)-database-netpol"
				namespace: release.namespace
				labels:    appLabels & {"app.kubernetes.io/component": "database"}
			}
			spec: {
				podSelector: matchLabels: {
					"cnpg.io/cluster": "\(release.name)-db"
				}
				policyTypes: ["Ingress", "Egress"]
				ingress: [
					{
						from: [{
							podSelector: {
								matchLabels: "app.kubernetes.io/name": release.name
								matchExpressions: [#notBridge]
							}
						}]
						ports: [{port: 5432, protocol: "TCP"}]
					},
					{
						from: [{
							podSelector: matchLabels: {
								"cnpg.io/cluster": "\(release.name)-db"
							}
						}]
						ports: [
							{port: 5432, protocol: "TCP"},
							{port: 8000, protocol: "TCP"},
						]
					},
					{
						from: [{
							namespaceSelector: matchLabels: {
								"kubernetes.io/metadata.name": "observability"
							}
						}]
						ports: [{port: 9187, protocol: "TCP"}]
					},
					{
						from: [{
							namespaceSelector: matchLabels: {
								"kubernetes.io/metadata.name": "cnpg-system"
							}
						}]
						ports: [
							{port: 5432, protocol: "TCP"},
							{port: 8000, protocol: "TCP"},
						]
					},
				]
				egress: [
					{
						ports: [
							{port: 53, protocol: "UDP"},
							{port: 53, protocol: "TCP"},
						]
					},
					// CloudNativePG's instance manager runs in the postgres pod and
					// watches its Cluster and secrets through the API server.
					{
						ports: [
							{port: 443, protocol: "TCP"},
							{port: 6443, protocol: "TCP"},
						]
					},
					{
						to: [{
							podSelector: matchLabels: {
								"cnpg.io/cluster": "\(release.name)-db"
							}
						}]
						ports: [
							{port: 5432, protocol: "TCP"},
							{port: 8000, protocol: "TCP"},
						]
					},
				]
			}
		},
	]

	let runtimeObjects = (#Runtime & {
		waitRisingwave: (waitSQL & {host: "risingwave", port: "4566", user: "root", db: "dev"}).out
		app:            release
		environment:    targetEnv
		images:         {for name, _ in release.runtime {(name): (#appImage & {svc: name}).out}}
	}).objects

	let airlockObjects = (#Airlock & {
		app:         release
		environment: targetEnv
		origin:      originValue
		hostname:    gatewayHostname
		images: {
			if release.airlock != _|_ {
				for svc in ["airlock", "airlock-mesh"] {(svc): (#appImage & {"svc": svc}).out}
				for _, b in release.airlock.bridges {(b.build): (#appImage & {svc: b.build}).out}
			}
		}
	}).objects

	let eventsObjects = (#Events & {
		app:         release
		environment: targetEnv
		images: {for svc in ["vector", "lake"] {(svc): (#appImage & {"svc": svc}).out}}
	}).objects

	// objects collects all generated Kubernetes API definitions in standard order
	objects: [
		for list in [
			[for r in authNotifyRefused {error(r)}],
			namespaceObj,
			prontoSecretGeneratorObj,
			prontoExternalSecretObj,
			daprConfigObj,
			daprResiliencyObj,
			prontoClusterObj,
			schemaJobObj,
			prontoDatabaseServiceObj,
			prontoCrudDeploymentObj,
			prontoCrudServiceObj,
			prontoElectricDeploymentObj,
			prontoElectricServiceObj,
			prontoAuthDeploymentObj,
			prontoAuthServiceObj,
			prontoCaddyDeploymentObj,
			prontoCaddyServiceObj,
			prontoRenderDeploymentObj,
			prontoRenderServiceObj,
			runtimeObjects,
			airlockObjects,
			eventsObjects,
			gatewayObj,
			httpRouteObj,
			backendTrafficPolicyObj,
			caddyNetworkPolicyObj,
			backendsNetworkPolicyObj,
			authNotifyNetworkPolicyObj,
			databaseNetworkPolicyObj,
		]
		for item in list {item},
	]

	// manifests encodes the objects as a multi-document YAML stream
	manifests: yaml.MarshalStream(objects)
}
