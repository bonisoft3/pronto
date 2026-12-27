// A check the build seat runs beside the stack. Its rule runs the check's bkid
// runner, whose inner stack is the closure of the target that carries it under
// a project of its own, so a check never touches the stack a person launched.
// Only a browser check brings the browser base, and a `$` in a command reaches
// the container's shell rather than compose's interpolation.
package emit

import (
	"list"
	pronto "github.com/bonisoft3/pronto"
)

_besideBuild: (pronto.#DefaultBuild & {code: _code, loop: _loop, cluster: _cluster, terminal: _terminal}).out & {
	checks: plain: {priority: 2, srcs: ["tests/plain.ts"], cmds: ["deno run tests/plain.ts $HOME"], note: "plain"}
	checks: painted: {browser: true, srcs: ["tests/painted.ts", "fixtures/**"], cmds: ["deno run tests/painted.ts ."], note: "painted"}
	checks: isolated: {application: false, browser: true, srcs: ["tests/isolated.ts"], cmds: ["deno run tests/isolated.ts"], note: "isolated"}
}
_besideTargets: _besideBuild.project.targets
_besideRules: (pronto.#emit & {
	code:     _code
	cluster:  _cluster
	terminal: _terminal
	loop:     _loop
	build:    _besideBuild
}).files[".say.json"].data.say.integrate.rulemap

besideRule: _besideRules["pronto-integrate-2"].cmds[0].do & =~"plain'.*--target \\$targets$"
besideRunner: _besideTargets["ci-plain"] & {#closure: "check-plain", #check: "plain"}
besidePriority: _besideRules["pronto-integrate-2"].priority & 2
besideWaits:    _besideTargets["check-plain"].compose.depends_on["\(_code.meta.name)-launch"].condition & "service_healthy"
besideDoor:     _besideTargets["check-plain"].compose.environment.APP_URL & "https://caddy:8443"
besideIsolatedDeps: _besideTargets["check-isolated"].deps & [":browser", ":launch:outs"]
besideIsolatedBrowser: _besideTargets["check-isolated"].dockerfile.from.ref & ":browser"
besideIsolatedNoHostRuntime: (_besideTargets["check-isolated"].entrypoint.after.launch == _|_) & true
besideIsolatedNoHostPeers: (_besideTargets["check-isolated"].entrypoint.env.APP_URL == _|_) & true
besideIsolatedNoComposeRuntime: (_besideTargets["check-isolated"].compose.depends_on["\(_code.meta.name)-launch"] == _|_) & true
besideIsolatedNoComposePeers: (_besideTargets["check-isolated"].compose.environment.APP_URL == _|_) & true
besideDatabaseNeedsApplication: ((pronto.#DefaultBuild & {code: _code, loop: _loop, cluster: _cluster, terminal: _terminal, checks: invalid: {application: false, database: true, srcs: ["tests/invalid.ts"], cmds: ["deno run tests/invalid.ts"], note: "invalid"}}).out == _|_) & true
// One shell on both paths, so a command finds the platform the same way
// beside a launched stack and in its image.
besideEscaped: _besideTargets["check-plain"].compose.command & ["mise", "x", "--", "nu", "-c", "deno run tests/plain.ts $$HOME"]
besideHostShell: _besideTargets["check-plain"].entrypoint.shell & "nu"
besidePlainBase: _besideTargets["check-plain"].dockerfile.from.ref & ":setup"
besideBrowser:   _besideTargets["check-painted"].dockerfile.from.ref & ":browser"
// A check's tests read the cluster they grade (.pronto/cluster.json): golaberto's
// acceptance imported visual-ready.ts, which reads it, and died in the image.
besideSources: _besideTargets["check-painted"].srcs.globs & [".pronto/cluster.json", "tests/painted.ts", "fixtures/**"]
besidePlainSources: _besideTargets["check-plain"].srcs.globs & [".pronto/cluster.json", "tests/plain.ts"]
besideNoBrowser: ((pronto.#DefaultBuild & {code: _code, loop: _loop, cluster: _cluster, terminal: _terminal}).out.project.targets.browser == _|_) & true
// The tests import omnishell from /omnishell, its runtime image, whichever
// repository the app is built in; the browser base installs the toolchain as
// setup does, so it carries the runtime's tree in the monorepo too.
for check in ["check-plain", "check-painted"] {
	besideImportRoot: (check): _besideTargets[check].dockerfile.copy & [{from: name: "plugins_omnishell-runtime-image", srcs: ["/"], dst: "/omnishell"}]
}
besideBrowserToolchain: list.Contains(_besideTargets.browser.dockerfile.epilogue, "COPY --from=workspaceroot-pronto-sources_srcs /monorep[o] /monorepo/") & true

// A check reaches the database only when it asks to: the URL carries the
// superuser's credentials.
besideNoDatabase: (_besideTargets["check-plain"].compose.environment.DATABASE_URL == _|_) & true

_generationOnlyTest: _besideBuild & {
    project: targets: test: {
        deps: [":generate"]
        dockerfile: from: ref: ":generate"
    }
}
besideGenerationTestBase: _generationOnlyTest.project.targets.test.dockerfile.from.ref & ":generate"
besideGenerationTestDeps: _generationOnlyTest.project.targets.test.deps & [":generate"]

_batteryCode: _code & {surface: screens: board: files: handlers: ["shell/handlers/submit.js"]}
_batteryLoop: (pronto.#DefaultLoop & {
	code: _batteryCode
	terminal: (pronto.#DefaultTerminal & {code: _batteryCode}).out
	cluster: _cluster
}).out
