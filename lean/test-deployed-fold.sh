#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../../.."
app=${1:?expected app directory}
fold=${2:?expected counted fold}
peer=${3:?expected peer seed SQL}
name=$(basename "$app")
work=$(mktemp -d)
project="pronto-fold-$(basename "$work" | tr '[:upper:].' '[:lower:]-')"
export CADDY_TLS_HOST_PORT=0
# The checkout's own omnishell and mecha, as every monorepo job builds them;
# unset, the app's compose falls back to the pinned published images.
export MONOREPO_COMPOSE_MODE=service
compose=(docker compose -p "$project" -f "$app/compose.yaml")
cleanup() {
  if [[ -n ${server_pid:-} ]]; then kill "$server_pid" 2>/dev/null || true; fi
  "${compose[@]}" down -v --remove-orphans
  rm -rf "$work"
}
trap cleanup EXIT
mecha=libraries/mecha
battery="$mecha/packages/machine-test"
deno run --no-config --node-modules-dir=none --import-map "$battery/deno.json" --lock "$battery/deno.lock" --frozen -A \
  "$battery/check-sql.ts" "$PWD/$app" "$PWD/plugins/pronto" "$PWD/plugins/omnishell" "$work/report.json"
deno run -A plugins/omnishell/interpreter/vendor/bundle-mecha-client.ts "$mecha"
deno run --allow-read plugins/pronto/lean/fold-observer.ts "$app/.pronto/shell/index.json" "$fold" >"$work/fixture.sql"
cat "$peer" >>"$work/fixture.sql"
deno run -A --config plugins/pronto/bundle/deno.json plugins/pronto/bundle/deno.ts "$app" \
  --omnishell plugins/omnishell --mecha "$mecha" --out "$work/deno" --derived "$work/fixture.sql"
HOST=127.0.0.1 PORT=0 deno run -A "$work/deno/server.js" >"$work/server.log" 2>&1 &
server_pid=$!
"${compose[@]}" up -d --build --wait "$name-caddy" "$name-auth" "$name-conduit" "$name-transform" "$name-electric"
"${compose[@]}" exec -T "$name-database" sh -ec 'psql -U postgres -d "$POSTGRES_DB" -v ON_ERROR_STOP=1' <"$work/fixture.sql"
"${compose[@]}" cp "$name-caddy:/data/caddy/pki/authorities/local/root.crt" "$work/root.crt"
export DENO_CERT="$work/root.crt"
deno_url=$(sed -n 's/^serve: \(http:\/\/127\.0\.0\.1:[0-9]*\)$/\1/p' "$work/server.log")
if [[ -z "$deno_url" ]]; then cat "$work/server.log" >&2; exit 1; fi
address=$("${compose[@]}" port "$name-caddy" 8443)
docker_url="https://localhost:${address##*:}"
if [[ ${4:-} == --hunt || ${4:-} == --snapshot ]]; then
  python3 -B plugins/pronto/cli/lean/hunt_favorite.py "$deno_url" "$docker_url" \
    "$("${compose[@]}" ps -q "$name-database")" "$("${compose[@]}" ps -q "$name-transform")" "$work" "$4"
  exit 0
fi
replay=(deno run -A plugins/pronto/lean/deployed-fold.ts "$app" "$work/report.json" "$fold")
"${replay[@]}" --record-plan "$work/plan.json"
replay+=(--replay-plan "$work/plan.json")
"${replay[@]}" "$deno_url" "$docker_url"

container=$("${compose[@]}" ps -q "$name-transform")
if [[ -n ${PRONTO_FAVORITE_TRACE:-} ]]; then
  deno run -A plugins/pronto/lean/favorite-recovery.ts "$PRONTO_FAVORITE_TRACE" "$docker_url" "$container"
fi
docker inspect "$container" --format '{{json .Config.Cmd}}' |
  jq -e --arg file "/pipelines/$name-$fold.yaml" --arg service "$name-transform" \
  'if index($file) == null then error("stream absent before mutation") else {services:{($service):{command:map(select(. != $file))}}} end' >"$work/disconnected.json"
"${compose[@]}" -f "$work/disconnected.json" up -d --no-build --no-deps "$name-transform"
if "${replay[@]}" "$docker_url" >"$work/mutation.log" 2>&1; then
  echo "Replay passed with $fold disconnected" >&2
  exit 1
fi
if ! grep -F "AssertionError: $fold failed to settle" "$work/mutation.log"; then cat "$work/mutation.log" >&2; exit 1; fi
