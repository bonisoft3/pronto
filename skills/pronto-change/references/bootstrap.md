# Bootstrap

Pronto is a CUE module and a source distribution, not a CLI. The agent plugin
carries installation knowledge; it is not the compiler installation.

Use Pronto **1.36.0** through CUE module **1.36.1**, and Sayt **0.51.1**.
Verify both Pronto releases and the Sayt release exist before installation; do
not substitute `main` or `latest` for a missing release.

A finish CUE module (for example `v1.36.1`) pins and locks the preceding Pronto
source distribution (`1.36.0`). Generated `.mise.toml` and `mise.lock` agree on
every tool version; keep `"github:bonisoft3/pronto" = "1.36.0"` rather than
rewriting it to the CUE module tag.

Bootstrap is the agent's to run, first, in the app's directory: everything it
installs lands there and in mise's cache. A checkout of pronto on disk does not
replace it; copy from the checkout's idioms and bootstrap from the release.

1. Download both project wrappers from the same pinned Sayt tag:

   ```sh
   curl -fsSL https://raw.githubusercontent.com/bonisoft3/sayt/v0.51.1/saytw -o saytw
   curl -fsSL https://raw.githubusercontent.com/bonisoft3/sayt/v0.51.1/saytw.ps1 -o saytw.ps1
   chmod +x saytw
   ```

   On Windows, use `curl.exe` for the downloads and `./saytw.ps1` below. Retain
   both wrappers as project files; they are committed with the first change.

2. From the target repository, run the three CUE commands. Choose the consumer
   module identity; do not reuse Pronto's identity:

   ```sh
   ./saytw --script tools.nu cue mod init example.com/my-app@v0
   ./saytw --script tools.nu cue mod get github.com/bonisoft3/pronto@v1.36.1
   ./saytw --script tools.nu cue cmd bootstrap github.com/bonisoft3/pronto/bootstrap@v1
   ```

   CUE comes from Sayt's independent `cue.toml` stub. No project Mise config or
   globally installed CUE is needed. An existing consumer module keeps its
   identity: inspect it and skip `mod init`. Bootstrap refuses existing seed
   or generated configuration files; reconcile them explicitly for adoption.

3. Bootstrap writes `pronto/config.cue`, `pronto/generate_tool.cue`,
   `.mise.toml`, `.mise.host.toml`, `.say.yaml`, `mise.lock`, and
   `mise.host.lock`. The first two are the source; `sayt generate` recreates
   `.mise.toml`, `.mise.host.toml` and `.say.yaml`. The seed config
   carries the default roster — terminal omnishell, cluster mecha, build
   bayt — and `mise.lock` is that roster's lock: every platform's artifact
   URL and checksum. With the attestation checks `.mise.toml` turns off,
   installing from it asks GitHub's API nothing.

4. Inspect and trust `.mise.toml`, then install and check the toolchain (prefix `./saytw` with `mise x --` when `nu` is not on the host `PATH`):

   ```sh
   ./saytw --script tools.nu mise trust .mise.toml
   mise x -- ./saytw setup
   mise x -- ./saytw doctor
   ```

5. Author `program.cue` first, then run `mise x -- ./saytw generate` once: the compiler emits a single cold-start preflight checklist of every owed file (`journal.html`, `ir.html`, `acceptance.md`, `DESIGN.md`, `shell/*`, `tests/*`) and every owed `data-kind` / `id` tag for `ir.html` and `acceptance.md`. Create those files and run:

   ```sh
   mise x -- ./saytw generate
   mise x -- ./saytw lint
   ```

   Every step stays locked. The checksums pin the downloaded bytes, not an
   independent upstream attestation. Retain `mise.lock` and `mise.host.lock`
   with the project. Do not disable locked mode to make generation pass.

Two fast paths come with the bootstrapped app; neither is a default or a
gate. `.mise.host.toml` and `mise.host.lock` are the host tier:
`mise x -- ./saytw integrate@host` (and `launch@host`) runs the stack as host
processes under `MISE_ENV=host` rather than containers, which is quicker and
is what pull-request CI runs. `mise x -- ./saytw launch --watch` is Pronto HMR
on the compose stack: saved screen HTML and CSS reach the running app without
a rebuild, and nothing checks them until the next `lint` and `integrate`.

To upgrade Pronto, run `./saytw --script tools.nu cue cmd generate ./pronto`
after `cue mod get`: `generate` updates `.mise.toml` and `.mise.host.toml`, and
refreshes `mise.lock` and `mise.host.lock` automatically for every roster file
that still matches Pronto's defaults. When the upgrade moves the sayt pin, the
next `./saytw generate` also rewrites `saytw` and `saytw.ps1` to that release.

When customizing a terminal, cluster, builder, or extra tool in
`pronto/config.cue` (or split seat files, which unify the same way), run
`./saytw --script tools.nu cue cmd generate ./pronto`, inspect the generated
configuration, then lock the customized configuration before step 4:

```sh
./saytw --script tools.nu mise lock
```

If custom `hostTools` were added as well, also run
`MISE_ENV=host ./saytw --script tools.nu mise lock`. `mise lock` resolves
release metadata through mise's versions host and downloads each HTTP artifact
once to record its checksum, for every platform the lock already lists. Installs
stay locked: an unlocked install would rewrite the lock and fail on
`mise.local.toml`'s `path:` pins.

Once the app has a `program.cue`, that command rewrites only `.mise.toml` and
`.mise.host.toml`; the seat's Sayt rules reach `.say.yaml` on the next
`./saytw generate`, whose writer unifies them with the program's.

Host plugins and project configuration are separate installations. Use the
host's supported plugin installer, then restart or reload when required by
that host. Generated project files do not install a plugin into a running
session. Common role briefs are portable; multi-agent execution uses each
host's native facilities.

## Stopping a launched stack

`sayt launch` and `sayt launch@host` return once the stack is ready and leave
it running. Launching again replaces the previous stack, so there is no need to
stop one between launches; stop it when you are done, because a running stack
holds its ports and its database.

- Compose: `./saytw launch --down` in the app's directory.
- Host tier: a ready `launch@host` prints the URL the door serves and the
  commands that reach its detached process-compose. Copy them; do not look for
  Caddy with `ss`:

  ```text
  launch@host: serving https://localhost:<port>/
  launch@host: processes: MISE_ENV=host mise x -- process-compose -U -u <socket> process list
  launch@host: logs: MISE_ENV=host mise x -- process-compose -U -u <socket> process logs <process> -n 100
  launch@host: stop: sayt launch@host --down
  ```

  The socket is `bayt-launch-<h>.sock` in the temporary directory (`TMPDIR`,
  else `/tmp`), where `<h>` is the first 13 hex digits of the SHA-256 of the
  app's path as the shell spells it:
  `printf '%s' "$PWD" | sha256sum | cut -c1-13`. On Windows the stack listens
  on a port instead, and the printed commands carry `-p <port>`.

  The socket exists only while the stack runs. A `launch@host` that fails stops
  the whole stack before it exits, so no command can reach it: read the logs it
  printed instead, each process's own tail under `--- <process>`; the process
  that exited first is the cause, and the ones that kept restarting after it are
  its symptoms. `failed to connect to unix: … no such file or directory` means no
  stack is running there. process-compose's `Path not found for process compose
  config home` lines are debug noise.

  `./saytw launch@host --down` stops every process of the stack and removes
  the work directory it left under the temporary directory. Do not hunt for and
  kill the processes one by one.
