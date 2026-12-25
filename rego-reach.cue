package pronto

import "strings"

#ReachName: =~"^[a-z_][a-z0-9_]{0,39}$"

// A filter is OPA's PostgreSQL predicate with input.row mapped to resource.
// Folder groups are scoped by UUID. A direct subject gets the reserved user key.
#ReachGrant: {
	filter: =~"^(true|false|resource[.][a-z_][a-z0-9_]* IS (NOT )?NULL)$"
	{
		subject: #ReachName
		_key:    "'user:' || resource.\(subject)::uuid"
	} | {
		folder: #ReachName
		group:  #ReachName
		_key:   "resource.\(folder)::uuid || ':\(group)'"
	} | {
		folder: #ReachName
		owner:  #ReachName
		_key:   "resource.\(folder)::uuid || ':' || resource.\(owner)::uuid"
	}
}

#RegoReachPolicy: {
	table:   #ReachName
	members: #ReachName
	grants:  [#ReachGrant, ...#ReachGrant]
	// Transaction-only RETURNING or non-sync service principals.
	sqlOnly: *"false" | string
	_selects: [for g in grants {
		"SELECT \(g._key) WHERE (\(g.filter))"
	}]
	_fn:    "public.pronto_\(table)_groups"
	_edges: "public.\(table)_reach"
	sql: """
		CREATE OR REPLACE FUNCTION \(_fn)(resource public.\(table)) RETURNS SETOF text
		LANGUAGE sql IMMUTABLE SET search_path=pg_catalog AS $groups$
		  SELECT DISTINCT g FROM (\(strings.Join(_selects, " UNION ALL "))) AS grants(g) WHERE g IS NOT NULL ORDER BY g
		$groups$;
		DROP POLICY IF EXISTS pronto_reach_read ON public.\(table);
		CREATE POLICY pronto_reach_read ON public.\(table) AS RESTRICTIVE FOR SELECT TO app_user USING (
		  (\(sqlOnly)) OR EXISTS (SELECT FROM \(_fn)(\(table)) AS grant_key(g)
		    WHERE g = 'user:' || public.auth_uid() OR g IN (
		      SELECT group_id FROM public.\(members) WHERE user_id=public.auth_uid())));
		CREATE OR REPLACE FUNCTION public.pronto_\(table)_edges() RETURNS trigger
		LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $edges$
		BEGIN
		  IF TG_OP='UPDATE' AND ARRAY(SELECT \(_fn)(OLD)) = ARRAY(SELECT \(_fn)(NEW)) THEN RETURN NULL; END IF;
		  DELETE FROM \(_edges) WHERE row_id=NEW.id AND group_id NOT IN (SELECT \(_fn)(NEW));
		  INSERT INTO \(_edges)(row_id,group_id) SELECT NEW.id, \(_fn)(NEW) ON CONFLICT DO NOTHING;
		  RETURN NULL;
		END $edges$;
		REVOKE ALL ON FUNCTION public.pronto_\(table)_edges() FROM PUBLIC;
		DROP TRIGGER IF EXISTS pronto_edges ON public.\(table);
		CREATE TRIGGER pronto_edges AFTER INSERT OR UPDATE ON public.\(table)
		  FOR EACH ROW EXECUTE FUNCTION public.pronto_\(table)_edges();
		DELETE FROM \(_edges) e USING public.\(table) r WHERE e.row_id=r.id AND e.group_id NOT IN (SELECT \(_fn)(r));
		INSERT INTO \(_edges)(row_id,group_id) SELECT r.id, \(_fn)(r) FROM public.\(table) r ON CONFLICT DO NOTHING;
		\((#ReachRegistration & {entity: table, source: table, audience: members, key: "id"}).sql)
		"""
}

#ReachRegistration: {
	entity:   #ReachName
	source:   #ReachName
	audience: #ReachName
	key:      #ReachName
	sql: """
		INSERT INTO mecha.reach(table_name,key_column,reach_table,members,members_group,members_user)
		VALUES ('public.\(entity)','\(key)','public.\(source)_reach','public.\(audience)','group_id','user_id')
		ON CONFLICT (table_name) DO UPDATE SET key_column=excluded.key_column,reach_table=excluded.reach_table,
		  members=excluded.members,members_group=excluded.members_group,members_user=excluded.members_user;
		"""
}

#ReachChild: {
	table:   #ReachName
	parent:  #ReachName
	on:      #ReachName
	members: #ReachName
	sql: """
		DROP POLICY IF EXISTS pronto_reach_read ON public.\(table);
		CREATE POLICY pronto_reach_read ON public.\(table) AS RESTRICTIVE FOR SELECT TO app_user
		  USING (EXISTS (SELECT FROM public.\(parent) p WHERE p.id=\(table).\(on)));
		\((#ReachRegistration & {entity: table, source: parent, audience: members, key: on}).sql)
		"""
}

// A child with descendants needs its own key for the next shape's single IN.
#ReachBranch: {
	table:   #ReachName
	parent:  #ReachName
	on:      #ReachName
	members: #ReachName
	_edges:  "public.\(table)_reach"
	_source: "public.\(parent)_reach"
	sql: """
		DROP POLICY IF EXISTS pronto_reach_read ON public.\(table);
		CREATE POLICY pronto_reach_read ON public.\(table) AS RESTRICTIVE FOR SELECT TO app_user
		  USING (EXISTS (SELECT FROM public.\(parent) p WHERE p.id=\(table).\(on)));
		CREATE OR REPLACE FUNCTION public.pronto_\(table)_edges() RETURNS trigger
		LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $edges$
		BEGIN
		  IF TG_TABLE_NAME='\(table)' THEN
		    PERFORM 1 FROM public.\(parent) WHERE id=NEW.\(on) FOR SHARE;
		    DELETE FROM \(_edges) WHERE row_id=NEW.id;
		    INSERT INTO \(_edges) SELECT NEW.id,group_id FROM \(_source) WHERE row_id=NEW.\(on);
		  ELSIF TG_OP='INSERT' THEN
		    INSERT INTO \(_edges) SELECT id,NEW.group_id FROM public.\(table) WHERE \(on)=NEW.row_id ON CONFLICT DO NOTHING;
		  ELSE
		    DELETE FROM \(_edges) e USING public.\(table) t WHERE t.id=e.row_id AND t.\(on)=OLD.row_id AND e.group_id=OLD.group_id;
		  END IF;
		  RETURN NULL;
		END $edges$;
		REVOKE ALL ON FUNCTION public.pronto_\(table)_edges() FROM PUBLIC;
		DROP TRIGGER IF EXISTS pronto_edges ON public.\(table);
		CREATE TRIGGER pronto_edges AFTER INSERT OR UPDATE OF \(on) ON public.\(table)
		  FOR EACH ROW EXECUTE FUNCTION public.pronto_\(table)_edges();
		DROP TRIGGER IF EXISTS pronto_\(table)_inherit ON \(_source);
		CREATE TRIGGER pronto_\(table)_inherit AFTER INSERT OR DELETE ON \(_source)
		  FOR EACH ROW EXECUTE FUNCTION public.pronto_\(table)_edges();
		DELETE FROM \(_edges);
		INSERT INTO \(_edges) SELECT t.id,g.group_id FROM public.\(table) t JOIN \(_source) g ON g.row_id=t.\(on);
		\((#ReachRegistration & {entity: table, source: table, audience: members, key: "id"}).sql)
		"""
}
