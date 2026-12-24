package initdb

// The caller supplies pronto_initdb_psql with its database connection and the
// ordered replay list. The list runs from the first step an input's change
// reaches: the step itself, or for an input outside the list the first step
// sorting past it. A later step may undo what an earlier one gives, so none
// after it is skipped. Each input's digest is kept, a step's with its place in
// the list and apart from an input's that did not run, and counts only beside
// the set it was recorded with. So a step that moved is a changed one. A step
// held as applied moves those after it, which can only add steps to the run.
// The digests of the steps about to run are cleared first, so a run that stops
// halfway leaves them to the next run of this function. One that kept no
// inputs' digests (v1.62.1 and before) neither reads nor clears them:
// docs/release-targets.md says what to do after a failed run beside it.
#Functions: #"""
pronto_generated_set() (
  set -eu
  export LC_ALL=C
  mode=$1
  case "$mode" in apply|record) ;; *) echo "initdb: invalid replay mode" >&2; exit 1;; esac
  shift
  work=$(mktemp -d)
  trap 'rm -rf "$work"' EXIT
  printf '%s\n' 'pronto-initdb-bundle-v1' "$@" > "$work/manifest"
  for input in /docker-entrypoint-initdb.d/*; do
    [ -f "$input" ] || continue
    sha256sum "$input" >> "$work/manifest"
  done
  digest=$(sha256sum "$work/manifest")
  digest=${digest%% *}
  # Every input as (name, digest, place in the replay list or null)
  comma=
  for input in /docker-entrypoint-initdb.d/*; do
    [ -f "$input" ] || continue
    sum=$(sha256sum "$input")
    kind=input place=0 at=NULL
    for file in "$@"; do
      place=$((place + 1))
      if [ "$file" = "$input" ]; then kind=step$place at=$place; fi
    done
    sq_base=$(printf "%s" "${input##*/}" | sed "s/'/''/g")
    printf "%s('%s', '%s', %s::int)\n" "$comma" "$sq_base" "$kind:${sum%% *}" "$at" >> "$work/inputs"
    comma=', '
  done
  cat > "$work/apply.sql" <<'PRONTO_BUNDLE_SQL'
SET statement_timeout = 0;
DO $$
DECLARE deadline timestamptz := clock_timestamp() + interval '60 seconds';
BEGIN
  WHILE NOT pg_try_advisory_lock(hashtextextended('pronto:initdb:generated', 0)) LOOP
    IF clock_timestamp() >= deadline THEN
      RAISE EXCEPTION 'initdb: another initializer is running (waited 60 seconds)' USING ERRCODE = '55P03';
    END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
END $$;
RESET statement_timeout;
SET client_min_messages = warning;
CREATE SCHEMA IF NOT EXISTS _pronto_initdb;
CREATE TABLE IF NOT EXISTS _pronto_initdb.bundle (singleton boolean PRIMARY KEY CHECK (singleton), sha256 text NOT NULL);
CREATE TABLE IF NOT EXISTS _pronto_initdb.input (name text COLLATE "C" PRIMARY KEY, sha256 text NOT NULL, bundle text NOT NULL);
DO $$
DECLARE grantee_name text;
BEGIN
  REVOKE ALL ON SCHEMA _pronto_initdb FROM PUBLIC;
  REVOKE ALL ON TABLE _pronto_initdb.bundle, _pronto_initdb.input FROM PUBLIC;
  FOR grantee_name IN
    SELECT DISTINCT pg_get_userbyid(a.grantee)
    FROM (
      SELECT n.nspowner AS owner, n.nspacl AS acl FROM pg_namespace n WHERE n.nspname = '_pronto_initdb'
      UNION ALL
      SELECT c.relowner, c.relacl FROM pg_class c WHERE c.oid IN ('_pronto_initdb.bundle'::regclass, '_pronto_initdb.input'::regclass)
    ) o CROSS JOIN LATERAL aclexplode(o.acl) a
    WHERE a.grantee <> 0 AND a.grantee <> o.owner
  LOOP
    EXECUTE format('REVOKE ALL ON SCHEMA _pronto_initdb FROM %I', grantee_name);
    EXECUTE format('REVOKE ALL ON TABLE _pronto_initdb.bundle, _pronto_initdb.input FROM %I', grantee_name);
  END LOOP;
  IF to_regclass('mecha.rls_exempt') IS NOT NULL THEN
    INSERT INTO mecha.rls_exempt (table_name, reason)
    SELECT t, 'initialization hashes: accessible only to the migration owner, never application roles' FROM unnest(ARRAY['_pronto_initdb.bundle', '_pronto_initdb.input']) t
    ON CONFLICT (table_name) DO UPDATE SET reason = EXCLUDED.reason WHERE rls_exempt.reason IS DISTINCT FROM EXCLUDED.reason;
  END IF;
END $$;
PRONTO_BUNDLE_SQL
  # A timer interpreter the database runs changes only with its deadlines'
  # migration (emit.cue's timer check), checked under the replay lock before
  # any replayed step stamps a new signature over old deadlines.
  if [ "$mode" = "apply" ]; then
    for file in "$@"; do
      if grep -q '^COMMENT ON FUNCTION "[^"]*_timer_arm"() IS ' "$file"; then
        base=${file##*/}
        sq_base=$(printf "%s" "$base" | sed "s/'/''/g")
        grep '^COMMENT ON FUNCTION "[^"]*_timer_arm"() IS ' "$file" | while IFS= read -r line; do
          fn=${line#*\"}; fn=${fn%%\"*}; sig=${line#*\'}; sig=${sig%\'*}
          sq_fn=$(printf "%s" "$fn" | sed "s/'/''/g")
          sq_sig=$(printf "%s" "$sig" | sed "s/'/''/g")
          cat >> "$work/apply.sql" <<PRONTO_TIMER_SQL
DO \$\$
DECLARE installed text := obj_description(to_regprocedure('"$fn"()'), 'pg_proc');
BEGIN
  IF installed IS NOT NULL AND installed <> '$sq_sig' THEN
    RAISE EXCEPTION 'initdb: % changes %, a timer interpreter the database runs: migrate it and its state-entry deadlines, holding the step as applied', '$sq_base', '$sq_fn';
  END IF;
END \$\$;
PRONTO_TIMER_SQL
        done
      fi
    done
  fi
  cat >> "$work/apply.sql" <<'PRONTO_BUNDLE_SQL'
SELECT coalesce((SELECT sha256 FROM _pronto_initdb.bundle), '') AS pronto_recorded \gset
WITH input(name, sha256, place) AS (VALUES
PRONTO_BUNDLE_SQL
  cat "$work/inputs" >> "$work/apply.sql"
  cat >> "$work/apply.sql" <<'PRONTO_BUNDLE_SQL'
), recorded AS (SELECT name, sha256 FROM _pronto_initdb.input WHERE bundle = :'pronto_recorded'),
changed AS (SELECT name, i.place FROM input i FULL JOIN recorded r USING (name) WHERE i.sha256 IS DISTINCT FROM r.sha256)
-- Past every place where nothing runs
SELECT coalesce(CASE
  WHEN :'pronto_mode' <> 'apply' THEN NULL
  -- a set recorded before its inputs were: the same set changes none of them
  WHEN :'pronto_recorded' = :'pronto_digest' AND NOT EXISTS (SELECT 1 FROM _pronto_initdb.input) THEN NULL
  WHEN NOT EXISTS (SELECT 1 FROM recorded) THEN 1
  ELSE (SELECT min(i.place) FROM input i JOIN changed c ON i.place = c.place OR c.place IS NULL AND i.name COLLATE "C" > c.name COLLATE "C")
END, 2147483647) AS pronto_from \gset
WITH input(name, sha256, place) AS (VALUES
PRONTO_BUNDLE_SQL
  cat "$work/inputs" >> "$work/apply.sql"
  cat >> "$work/apply.sql" <<'PRONTO_BUNDLE_SQL'
)
INSERT INTO _pronto_initdb.input (name, sha256, bundle) SELECT name, '', :'pronto_recorded' FROM input WHERE place >= :pronto_from
ON CONFLICT (name) DO UPDATE SET sha256 = '', bundle = EXCLUDED.bundle;
PRONTO_BUNDLE_SQL
  place=0
  for file in "$@"; do
    place=$((place + 1))
    base=${file##*/}
    sq_file=$(printf "%s" "$file" | sed "s/'/''/g")
    sq_base=$(printf "%s" "$base" | sed "s/'/''/g")
    printf '%s\n' "SELECT $place >= :pronto_from AS pronto_run \gset" '\if :pronto_run' "\i '$sq_file'" 'RESET ROLE; RESET ALL; SET client_min_messages = warning;' "DO \$\$ BEGIN IF to_regclass('public._pronto_migrations') IS NOT NULL THEN INSERT INTO public._pronto_migrations (name) VALUES ('$sq_base') ON CONFLICT DO NOTHING; END IF; END \$\$;" '\endif' >> "$work/apply.sql"
  done
  cat >> "$work/apply.sql" <<'PRONTO_BUNDLE_SQL'
DO $$ BEGIN
  IF to_regclass('mecha.rls_exempt') IS NOT NULL THEN
    INSERT INTO mecha.rls_exempt (table_name, reason)
    SELECT t, 'initialization hashes: accessible only to the migration owner, never application roles' FROM unnest(ARRAY['_pronto_initdb.bundle', '_pronto_initdb.input']) t
    ON CONFLICT (table_name) DO UPDATE SET reason = EXCLUDED.reason WHERE rls_exempt.reason IS DISTINCT FROM EXCLUDED.reason;
  END IF;
END $$;
-- One statement, so that a transaction a step left open takes it along.
WITH input(name, sha256, place) AS (VALUES
PRONTO_BUNDLE_SQL
  cat "$work/inputs" >> "$work/apply.sql"
  cat >> "$work/apply.sql" <<'PRONTO_BUNDLE_SQL'
), kept AS (
  INSERT INTO _pronto_initdb.input AS o (name, sha256, bundle) SELECT name, sha256, :'pronto_digest' FROM input
  ON CONFLICT (name) DO UPDATE SET sha256 = EXCLUDED.sha256, bundle = EXCLUDED.bundle WHERE (o.sha256, o.bundle) IS DISTINCT FROM (EXCLUDED.sha256, EXCLUDED.bundle)
)
INSERT INTO _pronto_initdb.bundle (singleton, sha256) VALUES (true, :'pronto_digest')
ON CONFLICT (singleton) DO UPDATE SET sha256 = EXCLUDED.sha256 WHERE bundle.sha256 <> EXCLUDED.sha256;
PRONTO_BUNDLE_SQL
  (pronto_initdb_psql -Xq -v ON_ERROR_STOP=1 -v pronto_digest="$digest" -v pronto_mode="$mode" -f "$work/apply.sql")
  recorded=$(pronto_initdb_psql -XqAt -v ON_ERROR_STOP=1 -c 'SELECT sha256 FROM _pronto_initdb.bundle WHERE singleton')
  if [ "$recorded" != "$digest" ]; then
    echo 'initdb: initialization digest was not committed' >&2
    exit 1
  fi
)
"""#
