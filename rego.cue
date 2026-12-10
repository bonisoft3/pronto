package pronto

import "strings"

// The actor relation is one trusted request binding. The caller supplies a
// correlated EXISTS when its policy also reads a grant or membership relation.
#RegoRowPolicy: {
	table:      =~"^[a-z_][a-z0-9_]*$"
	role:       "anon" | "app_user"
	action:     "select" | "insert" | "update" | "delete"
	predicate:  string
	_name:      "pronto_rego_\(role)_\(action)"
	_condition: [if predicate == "true" || predicate == "false" {predicate}, "EXISTS (SELECT FROM (SELECT public.auth_uid() AS id) AS pronto_actor WHERE \(predicate))"][0]
	_clauses: [
		if action != "insert" {"USING (\(_condition))"},
		if action == "insert" || action == "update" {"WITH CHECK (\(_condition))"},
	]
	_drop: "DROP POLICY IF EXISTS \(_name) ON public.\(table);"
	sql: "\(_drop)\nCREATE POLICY \(_name) ON public.\(table) AS RESTRICTIVE FOR \(strings.ToUpper(action)) TO \(role) \(strings.Join(_clauses, " "));"
}

// One app authority replaces the conventional Drive grants. Restrictive policies
// and service grants survive the handoff. A second permissive grant would OR in.
#RegoResourcePolicy: {
	let T = table
	table: =~"^[a-z_][a-z0-9_]*$"
	predicates: {
		anon: select: string
		app_user: {select: string, insert: string, update: string, delete: string}
	}
	// The grant supplies the permissive half of RLS even if initdb replays a
	// narrower Drive grant. The per-action ceilings survive a broader replay.
	_grants: [for who in ["anon", "app_user"] {
		"DROP POLICY IF EXISTS pronto_rego_\(who) ON public.\(T);\nCREATE POLICY pronto_rego_\(who) ON public.\(T) FOR ALL TO \(who) USING (true) WITH CHECK (true);"
	}]
	_legacy: [for suffix in ["anon_select", "app_user_select", "app_user_insert", "app_user_update", "app_user_delete", "app_user_write", "app_user_all", if T == "app_user" {"self_select"}] {
		"DROP POLICY IF EXISTS \(T)_\(suffix) ON public.\(T);"
	}]
	_changes: [for who in ["anon", "app_user"] for act in ["select", "insert", "update", "delete"] {
		(#RegoRowPolicy & {table: T, role: who, action: act, predicate: [if who == "anon" && act != "select" {"false"}, predicates[who][act]][0]}).sql
	}]
	sql: strings.Join(_legacy, "\n") + "\n" + strings.Join(_changes, "\n") + "\n" + strings.Join(_grants, "\n") + """

		DO $authority$
		BEGIN
		  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.\(T)'::regclass)
		    OR EXISTS (
		      SELECT FROM pg_policy p, unnest(p.polroles) AS r(id)
		      WHERE p.polrelid = 'public.\(T)'::regclass AND p.polpermissive
		        AND CASE WHEN r.id = 0 THEN true ELSE pg_has_role('app_user', r.id, 'USAGE') OR pg_has_role('anon', r.id, 'USAGE') END
		        AND p.polname NOT IN ('pronto_rego_anon', 'pronto_rego_app_user')
		    ) THEN RAISE EXCEPTION 'conflicting access authority on \(T)'; END IF;
		END $authority$;
		"""
}

#RegoRevision: {
	module: =~"^[a-zA-Z0-9_][a-zA-Z0-9_-]*[.]rego$"
	filters: [string]: {
		rule:  =~"^[a-zA-Z0-9_]+(/[a-zA-Z0-9_]+)+$"
		input: {...}
		mappings: [string]: [string]: string
	}
}

#RegoBindings: [string]: [string]: string
