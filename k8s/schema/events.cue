package schema

// The app's events as compose runs them (pronto's meta.events): Vector at
// the door's /e, reached through caddy's sidecar under the `events` hop's
// bound, and the one lake writer it hands batches to, whose catalog is the
// `lake` database the migrate Job creates, which it logs in to as the role
// `lake` the operator keeps, and whose files are on a volume.
#Events: {
	app:         #ReleaseSpec
	environment: #Environment
	images: {vector: string, lake: string}

	let appLabels = {"app.kubernetes.io/name": app.name}
	let component = {c: string, out: appLabels & {"app.kubernetes.io/component": c}}
	let vectorPort = 8686
	let lakePort = 8700
	let dns = {ports: [{port: 53, protocol: "UDP"}, {port: 53, protocol: "TCP"}]}
	let dapr = {
		to: [{namespaceSelector: matchLabels: "kubernetes.io/metadata.name": "dapr-system"}]
		ports: [for p in [443, 4000, 50001, 50005, 50006, 6500] {port: p, protocol: "TCP"}]
	}
	let telemetry = {
		to: [{namespaceSelector: matchLabels: "kubernetes.io/metadata.name": "observability"}]
		ports: [{port: 4317, protocol: "TCP"}, {port: 4318, protocol: "TCP"}]
	}

	objects: [if app.events != _|_ for object in [
		{
			apiVersion: "apps/v1"
			kind:       "Deployment"
			metadata: {name: "\(app.name)-vector", namespace: app.namespace, labels: (component & {c: "vector"}).out}
			spec: {
				replicas: app.replicas
				selector: matchLabels: (component & {c: "vector"}).out
				template: {
					metadata: {
						labels: (component & {c: "vector"}).out
						annotations: {
							"dapr.io/enabled":                 "true"
							"dapr.io/app-id":                  "vector"
							"dapr.io/app-port":                "\(vectorPort)"
							"dapr.io/config":                  "\(app.name)-dapr-config"
							"dapr.io/enable-metrics":          "true"
							"dapr.io/metrics-port":            "9090"
							"dapr.io/block-shutdown-duration": "20s"
						}
					}
					spec: containers: [{
						name:            "vector"
						image:           images.vector
						imagePullPolicy: environment.imagePullPolicy
						lifecycle: preStop: sleep: seconds: 15
						ports: [{name: "http", containerPort: vectorPort}]
						resources: app.resources
						readinessProbe: {tcpSocket: port: vectorPort, periodSeconds: 5}
					}]
				}
			}
		},
		{
			apiVersion: "v1"
			kind:       "PersistentVolumeClaim"
			metadata: {name: "\(app.name)-lake", namespace: app.namespace, labels: (component & {c: "lake"}).out}
			spec: {
				accessModes: ["ReadWriteOnce"]
				resources: requests: storage: app.events.storage
				if environment.storageClass != "" {storageClassName: environment.storageClass}
			}
		},
		{
			apiVersion: "apps/v1"
			kind:       "Deployment"
			metadata: {name: "\(app.name)-lake", namespace: app.namespace, labels: (component & {c: "lake"}).out}
			spec: {
				// The writer maintains the lake alone (mecha's services/lake).
				replicas: 1
				strategy: type: "Recreate"
				selector: matchLabels: (component & {c: "lake"}).out
				template: {
					metadata: labels: (component & {c: "lake"}).out
					spec: {
						volumes: [{name: "data", persistentVolumeClaim: claimName: "\(app.name)-lake"}]
						containers: [{
							name:            "lake"
							image:           images.lake
							imagePullPolicy: environment.imagePullPolicy
							ports: [{name: "http", containerPort: lakePort}]
							env: [
								// libpq reads the password here; it is in no URI.
								{name: "PGPASSWORD", valueFrom: secretKeyRef: {name: "\(app.name)-lake-db", key: "password"}},
								{name: "LAKE_CATALOG", value: "postgresql://lake@database:5432/lake"},
								{name: "LAKE_DATA", value: "/lake/data"},
								{name: "LAKE_MAINTAIN_EVERY", value: "300"},
								{name: "LAKE_RETAIN_SNAPSHOTS", value: "86400"},
							]
							volumeMounts: [{name: "data", mountPath: "/lake/data"}]
							resources: app.runtimeResources
							// /health reads the catalog, queued behind maintenance, and a
							// writer that loses its catalog exits by itself: readiness
							// alone, and patient.
							readinessProbe: {
								httpGet: {path: "/health", port: lakePort}
								periodSeconds:    30
								timeoutSeconds:   30
								failureThreshold: 3
							}
						}]
					}
				}
			}
		},
		{
			apiVersion: "v1"
			kind:       "Service"
			metadata: {name: "lake", namespace: app.namespace, labels: (component & {c: "lake"}).out}
			spec: {
				selector: (component & {c: "lake"}).out
				ports: [{name: "http", port: lakePort, targetPort: lakePort, protocol: "TCP"}]
			}
		},
		if app.networkPolicy.enabled {
			apiVersion: "networking.k8s.io/v1"
			kind:       "NetworkPolicy"
			metadata: {name: "\(app.name)-vector", namespace: app.namespace, labels: (component & {c: "vector"}).out}
			spec: {
				podSelector: matchLabels: (component & {c: "vector"}).out
				policyTypes: ["Ingress", "Egress"]
				// Caddy's sidecar reaches Vector's; the scrape reaches its metrics.
				ingress: [
					{
						from: [{podSelector: matchLabels: (component & {c: "caddy"}).out}]
						ports: [{port: 50002, protocol: "TCP"}, {port: 3500, protocol: "TCP"}]
					},
					{
						from: [{namespaceSelector: matchLabels: "kubernetes.io/metadata.name": "observability"}]
						ports: [{port: 9090, protocol: "TCP"}]
					},
				]
				egress: [
					dns,
					{to: [{podSelector: matchLabels: (component & {c: "lake"}).out}], ports: [{port: lakePort, protocol: "TCP"}]},
					dapr,
					telemetry,
				]
			}
		},
		if app.networkPolicy.enabled {
			apiVersion: "networking.k8s.io/v1"
			kind:       "NetworkPolicy"
			metadata: {name: "\(app.name)-lake", namespace: app.namespace, labels: (component & {c: "lake"}).out}
			spec: {
				podSelector: matchLabels: (component & {c: "lake"}).out
				policyTypes: ["Ingress", "Egress"]
				ingress: [{
					from: [{podSelector: matchLabels: (component & {c: "vector"}).out}]
					ports: [{port: lakePort, protocol: "TCP"}]
				}]
				egress: [
					dns,
					{to: [{podSelector: matchLabels: "cnpg.io/cluster": "\(app.name)-db"}], ports: [{port: 5432, protocol: "TCP"}]},
				]
			}
		},
	] {object}]
}
