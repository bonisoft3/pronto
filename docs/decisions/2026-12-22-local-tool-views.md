# Local tool dependencies by target

Status — proposed. See [[../monorepo|current checkout bindings]].

A CLI build edit currently invalidates a screen suite because both use
the compiler view. Keep the full view for generation. Give each runtime
a public Bayt `:srcs` view and compose those views in CUE. A screen suite
would consume Omnishell, a SQL suite the Mecha test runtime, and a CLI
build the CLI toolchain. Each includes the runner it executes. A standalone
Rust tool would include its manifest, lock, sources and build scripts.

Bind these views to named targets in the checkout configuration.
Matching a shared file such as `mise.local.toml` cannot distinguish the
consumers. Keep the full view for any target whose transitive imports,
dynamic reads, configuration and fixtures are still unknown. Before
switching a target, compare cached and forced runs after edits to each
input class and to unrelated runtimes. Require identical results and
verify that only the unrelated edits preserve the stamp.
