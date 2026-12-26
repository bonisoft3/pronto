# Kubernetes releases

Start with [[docs/index]] for the runtime and deployment contracts.

## Local cluster

`release@k8s` uses ctlptl to provision the single-server k3d cluster and registry in [cluster.yaml](./cluster.yaml). The Kubernetes context is `k3d-pronto`. K3s runs its network policy controller and local-path provisioner. Traefik and ServiceLB are disabled so Envoy Gateway can own ports 80 and 443 on the server labeled `ingress-ready=true`.

Docker pushes to `localhost:5001`. The K3s registry mirror maps that address to the registry on the cluster network. This keeps the image reference identical in the build and pod spec, including when Kubernetes pulls by digest. A Skaffold profile deploying these manifests must push to that registry because the pods use `imagePullPolicy: Always`.

To migrate a local release, replace `kindManifests` and `envs.Kind` with `k3dManifests` and `envs.K3d` in `release.cue`. Replace the Kind tool pin with `github:k3d-io/k3d` at `v5.8.3`. Free ports 80, 443 and 5001 before creating the cluster. Data in an existing Kind cluster stays there.

## Environments

Environments project a single application `#ReleaseSpec` into platform-specific configurations:

| Dimension | k3d (`envs.K3d`) | AWS EKS (`envs.EKS`) | Azure AKS (`envs.AKS`) |
| :--- | :--- | :--- | :--- |
| **Registry URI** | `localhost:5001/<repo>:<tag>` | `<account>.dkr.ecr.<region>.amazonaws.com/<repo>:<tag>` | `<registry>.azurecr.io/<repo>:<tag>` |
| **Gateway Class** | `eg` (Envoy Gateway) | `amazon-vpc-lattice` | `azure-alb-external` |
| **Build Platform** | the builder's own | `linux/amd64` | `linux/amd64` |
| **Storage Class** | `local-path` (`rancher.io/local-path`) | `gp3` (EBS CSI) | `managed-csi` (Azure Disk CSI) |
| **Image Pull Policy** | `Always` | `Always` | `Always` |
| **Domain Suffix** | `localhost` (`<app>.localhost` resolves to loopback) | `eks.internal.net` | `aks.internal.net` |

The app names its [[../docs/release-targets#Deployments|deployments]]. Each name selects a target, tier and configuration. Snapcards uses this dev-tier deployment to reach its simulators on Kubernetes.

```cue
meta: deployments: k3d: {target: "k8s", tier: "dev", domain: "snapcards.localhost", name: "snapcards"}
```

Run `release@k3d` and `verify@k3d` for that deployment. Apps with a deployment named `k8s` use `release@k8s` and `verify@k8s`. Both use the local k3d cluster by default. See [[../gcp/docs/index]] for GKE.

---

## Zero-Vendoring Operator Architecture

To maintain repo hygiene without committing megabytes of upstream CRDs and operator YAMLs, operator manifests are fetched dynamically from immutable upstream releases with **mandatory SHA256 checksum verification** (matching the Dockerfile `ADD --checksum=sha256:...` pattern).

Manifests are cached in `~/.cache/sayt/k8s/operators` and applied via `kubectl apply --server-side --force-conflicts`:

| Component | Upstream Version | Checksum (SHA256) | Role |
| :--- | :--- | :--- | :--- |
| **Gateway API CRDs** | `v1.2.1` | `97598bf6...` | Standardized Kubernetes Gateway API interfaces |
| **Envoy Gateway** | `v1.2.4` | `5554f170...` | Next-generation API Gateway with OpenTelemetry tracing |
| **CloudNativePG (CNPG)** | `v1.25.0` | `54032561...` | Declarative cloud-native PostgreSQL clusters |
| **External Secrets (ESO)** | `v0.10.5` (Helm chart) | `5cf78ad9...` | Syncs SOPS / external stores into native Kubernetes Secrets |
| **Dapr** | `v1.14.4` (Helm chart) | `97f64b80...` | Distributed application runtime with native Kubernetes secret store |

---

## Observability Architecture (Option B)

Observability is implemented with zero architectural dispersion and an idle footprint under **20 MB RAM**:

- **Metrics**: VictoriaMetrics Single (`docker.io/victoriametrics/victoria-metrics:v1.106.1`, ~8 MB RAM) scrapes `/ready` and `/metrics` endpoints. Built-in web UI served at `/vmui`.
- **Distributed Tracing**: Jaeger All-in-One (`docker.io/jaegertracing/all-in-one:1.64.0`, ~9 MB RAM) receives traces over OTLP (`:4317` gRPC / `:4318` HTTP) and Zipkin (`:9411`). Built-in web UI served at `/jaeger`.
- **Logs & Agent**: Vector (`docker.io/timberio/vector:0.43.0-alpine`, ~3 MB RAM) collects internal metrics and pipeline logs.
- **Gateway Integration**: Envoy Gateway routes `/vmui` and `/jaeger` via `HTTPRoute` in the `observability` namespace.
- **Zero-Trust NetworkPolicies**: Network isolation restricts pod traffic to only explicitly declared ingress and egress routes.

---

## Images and Schema

Every service runs the image the app's own compose project builds (database, migrate, crud, electric, auth, caddy, render), baked reproducibly (`SOURCE_DATE_EPOCH=0`, no provenance) so an unchanged source pushes the same digest and rolls nothing, and referenced by the tag and digest pushed. The database is mecha's database image; CloudNativePG reads its tag as the Postgres major.

An app that declares effects also runs compose's airlock, its daprd and the bridges named for k8s, with compose's networks as NetworkPolicies ([effects on k8s](../docs/release-targets.md#effects-on-k8s)).

The schema is built as compose builds it, by two Jobs on the app's images: `<app>-initdb` runs the database image's `/docker-entrypoint-initdb.d` once, on a fresh database (a database comment marks it built), and `<app>-migrate`, where the app has pgroll migrations, carries the schema forward on every release. The services are applied after both, so none starts on a missing schema.

---

## Timeouts and Load Shedding

Every hop has a bound, and on each path a hop's bound exceeds the one it wraps, so the innermost fails first and every caller still has time to answer. The bounds are one CUE value, `resilience` in `plugins/pronto/resilience`, whose `#Resilience` states each nesting as a constraint: a set that does not nest does not evaluate, so neither the schema, the Caddyfile nor these manifests can be emitted from it. It holds the numbers; what reads them:

| Hop | Bounds | Where |
|---|---|---|
| Gateway, by path prefix | the whole response | HTTPRoute `timeouts.request` |
| Caddy → each upstream | response headers, and a connect; Electric's stream also between reads | `import bounded-<hop>` |
| Render → its door | each read | `DOOR_TIMEOUT_MS` |
| Render → its door, as it starts | its first reads, made again until answered; the start probe outlasts it | `DOOR_START_MS` |
| Postgres, per token role | each statement, lock and idle transaction | the schema's `ALTER ROLE … SET` |

Defaults were measured before they were replaced: Envoy cuts every route at 15s, under Electric's 20s live hold, so every idle live poll 504'd; a 504 cancels nothing, and the query behind it ran on; and PostgREST logged in as `postgres` applied no token role's settings, since it applies only those of roles granted to its login, so it now logs in as `authenticator`.

Load is shed at the gateway, by Envoy's concurrency limits on caddy's pool: past them it answers 503 at once instead of queueing, and an Electric live read holds its slot for its hold. The sidecars bound nothing: under a Dapr timeout, a client that leaves as its answer starts panics daprd ([dapr#10371](https://github.com/dapr/dapr/issues/10371), in every release), which fails every call through that pod until it restarts. Dapr has no breaker either: 1.14 counts any answer outside 200–399 as a failure, so clients' 401s, shapes' 409s and missing rows' 404s would open a target's circuit for every caller. The `Resiliency` still names crud, caddy, render, auth, Electric, Vector and each door hatch, with an empty policy, because daprd retries a call to an app no policy names; so no write to them is replayed. One that timed out may still commit, which only an idempotency key settles. A value more than one emitter reads lives in a package like this one, named for what it guarantees, never in one emitter's file.

---

## Secrets Management Architecture

- **Authoring**: Flat key/value pairs encrypted with [SOPS](https://github.com/getsops/sops) to the recipients its `.sops.yaml` names, in Git (`apps/<app>/secrets.enc.yaml`). Local runs read the same file through `sops exec-env`; a release of a deployment naming it as its `secrets` decrypts it into the release's own environment, whence the keys the deployment requires reach the Secret `<app>-airlock`. It holds sandbox keys, so no production deployment names it: production keys live in the cloud's own secret service ([keys](../docs/release-targets.md#keys)).
- **Operator Bridge**: External Secrets Operator (ESO) bridges encrypted or external secrets into native Kubernetes `v1/Secret` objects. Without a `ClusterSecretStore`, ESO `Password` generators make each secret once in-cluster; no secret is a literal in a spec.
- **Database roles**: CloudNativePG sets `postgres`'s, `electric`'s and `authenticator`'s passwords from basic-auth secrets (`<app>-db-postgres`, `<app>-electric-db`, `<app>-authenticator-db`); the schema never sets a password. Compose sets both from `ELECTRIC_PASSWORD` and `AUTHENTICATOR_PASSWORD`, through mecha's initdb step.
- **Runtime Access**: Workloads and Dapr sidecars consume native Kubernetes secrets (`type: secretstores.kubernetes`).

---

## Unified CLI Workflow: `sayt release@k8s`
 
The entire lifecycle—cluster reconciliation, verified operator bootstrapping, container building, local registry push, TLS secret provisioning, and manifest deployment—is automated via the Sayt `release@k8s` verb dispatched through the application's rulemap:

```bash
# 1. Full release to k3d of the deployment named k8s, or of any other by its
#    name (targeted via -d or from inside the app directory)
sayt -d /path/to/app release@k8s
sayt -d /path/to/app release@k3d

# 2. Dry-run (render evaluated CUE manifests for inspection without side effects)
sayt -d /path/to/app release@k8s --dry-run

# 3. Render for cloud environments (AWS EKS, Azure AKS); deploying there is not
#    implemented yet: only k3d provisions operators, observability and TLS.
sayt -d /path/to/app release@k8s --cluster-env eks --dry-run
sayt -d /path/to/app release@k8s --cluster-env aks --dry-run

# 4. Skip operator reconciliation on repeated dev iterations
sayt -d /path/to/app release@k8s --skip-operators true
```

### Direct Script Usage

If invoking the Nushell release engine directly:

```bash
PRONTO_DEPLOYMENT=k8s nu k8s/release.nu --app /path/to/app --name <the deployment's name>
```

### HTTPS Verification

Each app's Gateway listens on its own hostname, with a certificate from the app's pinned mkcert:

```bash
curl -sI https://my-app.localhost/
# Traces and metrics:
open http://telemetry.localhost/jaeger/
```

### Teardown

```bash
# Delete k3d cluster and local registry
ctlptl delete -f plugins/pronto/k8s/cluster.yaml
```


Native pipeline and GKE release contracts start at [[docs/index]].
