@extern(embed)

package bootstrap

import (
	"encoding/yaml"
	"encoding/toml"
	"tool/file"

	"github.com/bonisoft3/pronto/distribution"
)

#Generate: {
	let G = self
	_after:  *[] | [...]
	project: distribution.#Project
	// Once a program exists write.ts owns .say.yaml: it unifies these rules
	// with the program's and the layout's sources. Written here too, the file
	// would hold the installed layout's rules until write.ts ran, and a write
	// failing in between left an app in the monorepo running them — which
	// declare the installed pronto in program_pronto.cue, a declaration every
	// later write keeps.
	program: file.Glob & {$after: G._after, glob: "program.cue"}
	if len(G.program.files) == 0 {
		say: file.Create & {$after: G.program, filename: ".say.yaml", contents: yaml.Marshal(G.project.say)}
	}
	_mise:     toml.Marshal(G.project.mise)
	_miseHost: (#Roster & {project: G.project}).out
	mise:      file.Create & {$after: G._after, filename: ".mise.toml", contents: _mise}
	miseHost:  file.Create & {$after: G._after, filename: ".mise.host.toml", contents: _miseHost}
	// Distributed lockfiles cover #Host: refresh each whenever the generated
	// config matches it so Pronto upgrades keep mise.lock and mise.host.lock
	// in step out of the box without relocking.
	if _mise == toml.Marshal(#Host.mise) {
		lock: file.Create & {$after: G._after, filename: "mise.lock", contents: _lock}
	}
	if _miseHost == (#Roster & {project: #Host}).out {
		hostLock: file.Create & {$after: G._after, filename: "mise.host.lock", contents: _hostLock}
	}
}

// The host roster's text: what generate writes as .mise.host.toml, and what
// apps/platform_pins.nu holds every host app's copy to.
#Roster: {
	let R = self
	project: distribution.#Project
	out:     toml.Marshal(R.project.miseHost)
}

_lock:     _ @embed(file="mise.lock", type=text)
_hostLock: _ @embed(file="mise.host.lock", type=text)
