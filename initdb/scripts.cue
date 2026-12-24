package initdb

// The caller supplies pronto_initdb_psql with its database connection and the
// ordered replay list. All initialization inputs participate in invalidation.
// Steps run beside live sessions on a retained database. Each step is one
// transaction, so a lock timeout never leaves its DROP without its CREATE
// (a trigger, a policy) for writers to slip past; a lock timeout or deadlock
// reruns the whole re-runnable bundle. A changed bundle clears the recorded
// digest first, so a partial replay never passes for the set an earlier digest
// names, as on a rollback to that release. pgroll's DDL event trigger would
// read every schema per replayed statement and record it as an inferred
// migration; restated steps are no migration.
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
  cat > "$work/apply.sql" <<'PRONTO_BUNDLE_SQL'
SET statement_timeout = 0;
DO $$
DECLARE deadline timestamptz := clock_timestamp() + interval '60 seconds';
BEGIN
  WHILE NOT pg_try_advisory_lock(hashtextextended('pronto:initdb:generated', 0)) LOOP
    IF clock_timestamp() >= deadline THEN
      RAISE EXCEPTION 'initdb: another initializer is running (waited 60 seconds)' USING ERRCODE = '55006';
    END IF;
    PERFORM pg_sleep(0.1);
  END LOOP;
END $$;
RESET statement_timeout;
SET client_min_messages = warning;
SET lock_timeout = '5s';
SET pgroll.no_inferred_migrations = 'TRUE';
CREATE SCHEMA IF NOT EXISTS _pronto_initdb;
CREATE TABLE IF NOT EXISTS _pronto_initdb.bundle (singleton boolean PRIMARY KEY CHECK (singleton), sha256 text NOT NULL);
DO $$
DECLARE grantee_name text;
BEGIN
  REVOKE ALL ON SCHEMA _pronto_initdb FROM PUBLIC;
  REVOKE ALL ON TABLE _pronto_initdb.bundle FROM PUBLIC;
  FOR grantee_name IN
    SELECT DISTINCT pg_get_userbyid(a.grantee)
    FROM (
      SELECT n.nspowner AS owner, n.nspacl AS acl FROM pg_namespace n WHERE n.nspname = '_pronto_initdb'
      UNION ALL
      SELECT c.relowner, c.relacl FROM pg_class c WHERE c.oid = '_pronto_initdb.bundle'::regclass
    ) o CROSS JOIN LATERAL aclexplode(o.acl) a
    WHERE a.grantee <> 0 AND a.grantee <> o.owner
  LOOP
    EXECUTE format('REVOKE ALL ON SCHEMA _pronto_initdb FROM %I', grantee_name);
    EXECUTE format('REVOKE ALL ON TABLE _pronto_initdb.bundle FROM %I', grantee_name);
  END LOOP;
  IF to_regclass('mecha.rls_exempt') IS NOT NULL THEN
    INSERT INTO mecha.rls_exempt (table_name, reason)
    VALUES ('_pronto_initdb.bundle', 'initialization hashes: accessible only to the migration owner, never application roles')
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
SELECT :'pronto_mode' = 'apply' AND NOT EXISTS (SELECT 1 FROM _pronto_initdb.bundle WHERE sha256 = :'pronto_digest') AS pronto_apply \gset
\if :pronto_apply
DELETE FROM _pronto_initdb.bundle;
PRONTO_BUNDLE_SQL
  for file in "$@"; do
    base=${file##*/}
    sq_file=$(printf "%s" "$file" | sed "s/'/''/g")
    sq_base=$(printf "%s" "$base" | sed "s/'/''/g")
    printf '%s\n' 'BEGIN;' "\i '$sq_file'" "RESET ROLE; RESET ALL; SET client_min_messages = warning; SET lock_timeout = '5s'; SET pgroll.no_inferred_migrations = 'TRUE';" "DO \$\$ BEGIN IF to_regclass('public._pronto_migrations') IS NOT NULL THEN INSERT INTO public._pronto_migrations (name) VALUES ('$sq_base') ON CONFLICT DO NOTHING; END IF; END \$\$;" 'COMMIT;' >> "$work/apply.sql"
  done
  cat >> "$work/apply.sql" <<'PRONTO_BUNDLE_SQL'
\endif
DO $$ BEGIN
  IF to_regclass('mecha.rls_exempt') IS NOT NULL THEN
    INSERT INTO mecha.rls_exempt (table_name, reason)
    VALUES ('_pronto_initdb.bundle', 'initialization hashes: accessible only to the migration owner, never application roles')
    ON CONFLICT (table_name) DO UPDATE SET reason = EXCLUDED.reason WHERE rls_exempt.reason IS DISTINCT FROM EXCLUDED.reason;
  END IF;
END $$;
INSERT INTO _pronto_initdb.bundle (singleton, sha256) VALUES (true, :'pronto_digest')
ON CONFLICT (singleton) DO UPDATE SET sha256 = EXCLUDED.sha256 WHERE bundle.sha256 <> EXCLUDED.sha256;
PRONTO_BUNDLE_SQL
  attempt=1
  until pronto_initdb_psql -Xq -v ON_ERROR_STOP=1 -v VERBOSITY=verbose -v pronto_digest="$digest" -v pronto_mode="$mode" -f "$work/apply.sql" 2> "$work/stderr"; do
    cat "$work/stderr" >&2
    grep -Eq 'ERROR:  (55P03|40P01): ' "$work/stderr" || exit 1
    if [ "$attempt" -ge 5 ]; then
      echo "initdb: lock contention persisted through $attempt attempts" >&2
      exit 1
    fi
    sleep $((1 << (attempt - 1)))
    attempt=$((attempt + 1))
  done
  cat "$work/stderr" >&2
  recorded=$(pronto_initdb_psql -XqAt -v ON_ERROR_STOP=1 -c 'SELECT sha256 FROM _pronto_initdb.bundle WHERE singleton')
  if [ "$recorded" != "$digest" ]; then
    echo 'initdb: initialization digest was not committed' >&2
    exit 1
  fi
)
"""#
