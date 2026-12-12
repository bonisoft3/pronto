@extern(embed)
package fixture

import "bonisoft.org/plugins/pronto"

_filter: _ @embed(file="authorization/drive.json")
_shared: [string]: string
_shared: {for action in ["read", "edit"] {(action): "(\(_filter.owner)) OR EXISTS (SELECT FROM grant_row, member WHERE \(_filter[action]))"}}
migration: (pronto.#RegoResourcePolicy & {
	table: "document"
	predicates: {
		anon: select: "false"
		app_user: {select: _shared.read, insert: _filter.owner, update: _shared.edit, delete: _filter.owner}
	}
}).sql
