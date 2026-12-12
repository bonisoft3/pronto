// The auth plane follows the data plane: a server entity's reader holds a
// guest session the cluster's auth service mints, so a program that declares
// no capabilities.auth still runs one, and its shell.json draws no sign-in
// chrome. A program of browser durabilities alone runs neither.
package emit

import pronto "bonisoft.org/plugins/pronto"

#serverAuthCase: {
	app:        _
	_terminal:  (pronto.#DefaultTerminal & {code: app}).out
	_cluster:   (pronto.#DefaultCluster & {code: app, statics: _terminal.surface.statics}).out
	_loop:      (pronto.#DefaultLoop & {code: app, terminal: _terminal, cluster: _cluster}).out
	_build:     (pronto.#DefaultBuild & {code: app, loop: _loop, cluster: _cluster, terminal: _terminal}).out
	_shell:     (pronto.#emit & {code: app, cluster: _cluster, terminal: _terminal, loop: _loop, build: _build}).files[".pronto/shell/index.json"].data
	auth:       _cluster.capabilities.auth
	server:     _cluster.capabilities.server
	authTarget: _cluster.surface.targets.auth != _|_
	shell: {server: _shell.server, chrome: _shell.auth != _|_}
}

serverAuth: {
	// optional.cue's board: a server Profile beside local tables, no access.
	plain: #serverAuthCase & {app: _code}
	// The guestbook shape: a public entity and no capabilities.auth.
	accessed: #serverAuthCase & {app: _code & {state: entities: Profile: access: {scope: "public"}}}
	local: #serverAuthCase & {app: pronto.#App & {
		state: {entities: Game: _code.state.entities.Game, pipelines: {}}
		capabilities: _code.capabilities
		surface: {
			screens: board: {
				title:  "Board"
				route:  "/"
				markup: "<main></main>"
				reads: [_code.surface.screens.board.reads[0]]
				forms: []
				states: []
			}
			handlers: {}
			design:   _code.surface.design
			flows: {}
		}
		meta: _code.meta
	}}
}
