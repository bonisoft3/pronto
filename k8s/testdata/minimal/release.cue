package fixture

import (
	"github.com/bonisoft3/pronto/k8s/schema"
	"github.com/bonisoft3/pronto/k8s/envs"
)

App: schema.#ReleaseSpec & {
	name: "minimal"
	render: enabled: false
}

k3dManifests: (schema.#BuildManifests & {release: App, env: envs.K3d}).manifests
eksManifests: (schema.#BuildManifests & {release: App, env: envs.EKS}).manifests
aksManifests: (schema.#BuildManifests & {release: App, env: envs.AKS}).manifests
