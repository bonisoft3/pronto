package envs

import "github.com/bonisoft3/pronto/k8s/schema"

K3d: schema.#Environment & {
	name:             "k3d"
	registry:         "localhost:5001"
	gatewayClassName: "eg"
	storageClass:     "local-path"
	imagePullPolicy: "Always"
	// Browsers and curl resolve every *.localhost name to loopback.
	domainSuffix:    "localhost"
	// The local CNI may apply policy after a pod starts. Only dev tolerates this.
	policiesLate: true
	// The node shares its machine with every service of the app as they start.
	databaseLivenessTimeout: 120
	// Envoy Gateway's proxies, for gatewayClassName eg.
	gatewayNamespace: "envoy-gateway-system"
}
