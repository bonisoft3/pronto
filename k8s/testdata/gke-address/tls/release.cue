package fixture

import "github.com/bonisoft3/pronto/k8s/schema"

// A GKE release with no compose project or generated facts: verify finds its
// address from release.cue alone.
App: schema.#ReleaseSpec & {name: *"shop" | string}
GKE: schema.#GKE & {context: "test-cluster", environment: {registry: "us-central1-docker.pkg.dev/test-project/pronto", domainSuffix: "example.test"}}
