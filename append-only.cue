package pronto

import (
	"list"
	"strings"
)

// Event time can arrive out of order. Only infer a range index for
// insertion time, and defer to explicitly declared indexes.
#appendBrin: {
	e!: _
	out: len([for f in e.fields if f.name == "created_at" if !f.retired && f.required && !f.pk
	if f.type == "timestamp" || f.type == "timestamptz"
	if ![if f.unique != _|_ {f.unique}, false][0]
	if f.default != _|_ if list.Contains(["now()", "current_timestamp", "transaction_timestamp()"], strings.ToLower(strings.TrimSpace(f.default))) {f}]) > 0 &&
		len([if e.indexes != _|_ for i in e.indexes if i.on == "created_at" {i}]) == 0
}

// A role with only a column grant has no entry in the table ACL.
// Row triggers also see cascading foreign-key actions. TRUNCATE has no rows.
#appendOnlySql: {
	tables: [..._]
	_targets: [for e in tables {
		"(\((#sqlLit & {v: "public." + e.table}).out)::regclass, \((#appendBrin & {"e": e}).out))"
	}]
	out: """
		CREATE OR REPLACE FUNCTION mecha.refuse_mutation() RETURNS trigger
		LANGUAGE plpgsql SET search_path = pg_catalog AS $deny$
		BEGIN
		  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '42501';
		END $deny$;
		DO $lock$
		DECLARE t regclass; g record; guard record; brin boolean;
		BEGIN
		  FOR t, brin IN VALUES \(strings.Join(_targets, ", ")) LOOP
		    IF (SELECT relkind FROM pg_class WHERE oid = t) <> 'r' OR EXISTS (SELECT FROM pg_inherits WHERE inhparent = t) THEN
		      RAISE EXCEPTION 'appendOnly requires a table without child tables: %', t;
		    END IF;
		    FOR g IN
		      SELECT DISTINCT a.grantee, NULL::text AS col FROM pg_class c, aclexplode(c.relacl) a
		      WHERE c.oid = t AND a.grantee <> c.relowner AND a.privilege_type IN ('UPDATE','DELETE','TRUNCATE','TRIGGER')
		      UNION
		      SELECT a.grantee, f.attname FROM pg_class c JOIN pg_attribute f ON f.attrelid = c.oid, aclexplode(f.attacl) a
		      WHERE c.oid = t AND a.grantee <> c.relowner AND a.privilege_type = 'UPDATE'
		    LOOP
		      EXECUTE format('REVOKE %s ON %s FROM %s CASCADE',
		        CASE WHEN g.col IS NULL THEN 'UPDATE, DELETE, TRUNCATE, TRIGGER' ELSE format('UPDATE (%I)', g.col) END,
		        t, CASE g.grantee WHEN 0 THEN 'PUBLIC' ELSE g.grantee::regrole::text END);
		    END LOOP;
		    -- Replacing a healthy trigger would block inserts on every release.
		    -- pg_trigger.tgtype: BEFORE (2), DELETE (8), UPDATE (16), ROW (1) or TRUNCATE (32).
		    FOR guard IN SELECT * FROM (VALUES
		      ('pronto_append_row', 27, 'UPDATE OR DELETE', 'ROW'),
		      ('pronto_append_statement', 58, 'UPDATE OR DELETE OR TRUNCATE', 'STATEMENT')
		    ) AS expected(name, bits, events, scope) LOOP
		      IF NOT EXISTS (
		        SELECT FROM pg_trigger WHERE tgrelid = t AND tgname = guard.name
		        AND tgfoid = 'mecha.refuse_mutation()'::regprocedure AND tgtype = guard.bits
		        AND tgenabled = 'A' AND tgqual IS NULL AND tgattr = ''::int2vector
		      ) THEN
		        EXECUTE format('CREATE OR REPLACE TRIGGER %I BEFORE %s ON %s FOR EACH %s EXECUTE FUNCTION mecha.refuse_mutation()', guard.name, guard.events, t, guard.scope);
		        EXECUTE format('ALTER TABLE %s ENABLE ALWAYS TRIGGER %I', t, guard.name);
		      END IF;
		    END LOOP;
		    IF NOT EXISTS (SELECT FROM pg_class c, pg_options_to_table(c.reloptions) o
		                   WHERE c.oid = t AND o.option_name = 'autovacuum_freeze_min_age') THEN
		      EXECUTE format('ALTER TABLE %s SET (autovacuum_freeze_min_age = 0)', t);
		    END IF;
		    -- Never block writers building an index over retained rows.
		    IF brin AND pg_relation_size(t) = 0 AND NOT EXISTS (
		      SELECT FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
		      WHERE i.indrelid = t AND a.attname = 'created_at' AND i.indisvalid AND i.indpred IS NULL
		    ) THEN
		      EXECUTE format('CREATE INDEX ON %s USING brin (created_at)', t);
		    END IF;
		  END LOOP;
		END $lock$;
		"""
}
