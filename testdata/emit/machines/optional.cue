// shell.yaml's optional-column list, pinned: each local table names its
// `required: false` columns with their types, in declaration order, and a
// local table with none and a server table with some are both left out.
package emit

import (
	"encoding/json"

	pronto "github.com/bonisoft3/pronto"
)

optional: (pronto.#shellConfig & {code: _code, migrations: []}).out.optional

// Compared as JSON so an extra table or column is a conflict, not a widening.
pinned: json.Marshal(optional) & json.Marshal({game: [
	{name: "result", type: "text"},
	{name: "opening", type: "text"},
	{name: "rung", type: "int"},
]})
