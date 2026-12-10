@extern(embed)

package pronto

import (
	"regexp"
	"strings"
)

_driveRoles:    _ @embed(file="drive/roles.json")
_driveCompiled: _ @embed(file="drive/authorization/drive.json")

// Bind each symbolic column once. A table or column named like another input
// must never be substituted a second time. Keep the existing migration text
// stable by dropping redundant outer parentheses and plain role-literal escapes.
#drivePredicate: {
	entry: string
	facts: [string]: string
	_raw:    _driveCompiled[entry]
	_expr:   [if regexp.Match(#"^\(([^()]|\([^()]*\))*\)$"#, _raw) {strings.TrimSuffix(strings.TrimPrefix(_raw, "("), ")")}, _raw][0]
	_tokens: regexp.FindAll(#"facts\.[a-z_]+( = TRUE)?|E?'([^']|'')*'|[a-zA-Z_]+|."#, _expr, -1)
	sql: strings.Join([for t in _tokens {
		[if strings.HasPrefix(t, "facts.") {facts[strings.TrimSuffix(strings.TrimPrefix(t, "facts."), " = TRUE")]},
			if t == "E'owner'" || t == "E'writer'" {strings.TrimPrefix(t, "E")}, t][0]
	}], "")
}
