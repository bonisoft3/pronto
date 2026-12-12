package authorization

import "bonisoft.org/plugins/pronto"

revisions: [string]: pronto.#RegoRevision

revisions: drive: {
	module: "drive.rego"
	filters: {for name, spec in {owner: {path: "owner", roles: []}, read: {path: "shared", roles: ["reader", "writer"]}, edit: {path: "shared", roles: ["writer"]}} {
		(name): {rule: "drive/allow", input: spec, mappings: {actor: {"$self": "pronto_actor"}}}
	}}
}
