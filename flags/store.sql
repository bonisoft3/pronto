CREATE SCHEMA IF NOT EXISTS pronto_flags;

CREATE TABLE IF NOT EXISTS pronto_flags.definitions (
  key text PRIMARY KEY,
  definition jsonb NOT NULL,
  evaluators jsonb NOT NULL,
  deployment_default text NOT NULL,
  override_variant text,
  value_overrides jsonb NOT NULL DEFAULT '{}',
  removed_in text,
  changed_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
  CHECK (definition->'variants' ? deployment_default),
  CHECK (override_variant IS NULL OR definition->'variants' ? override_variant)
);

DO $upgrade$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid = 'pronto_flags.definitions'::regclass
      AND attname = 'value_overrides' AND NOT attisdropped) THEN
    ALTER TABLE pronto_flags.definitions ADD COLUMN value_overrides jsonb NOT NULL DEFAULT '{}';
  END IF;
END
$upgrade$;

CREATE OR REPLACE FUNCTION pronto_flags.effective(d pronto_flags.definitions) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $sql$
  SELECT d.definition || jsonb_build_object(
    'variants', (d.definition->'variants') || d.value_overrides,
    'defaultVariant', coalesce(d.override_variant, d.deployment_default))
$sql$;

CREATE TABLE IF NOT EXISTS pronto_flags.pending_events (
  id uuid PRIMARY KEY,
  event jsonb NOT NULL
);

CREATE OR REPLACE FUNCTION pronto_flags.rules(targeting jsonb, rules jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path = pg_catalog AS $sql$
  WITH RECURSIVE used(name) AS (
    SELECT ref #>> '{}' FROM jsonb_path_query(targeting, '$.**."$ref"') ref
    UNION
    SELECT ref #>> '{}' FROM used
    CROSS JOIN LATERAL jsonb_path_query(rules->used.name, '$.**."$ref"') ref
  )
  SELECT coalesce(jsonb_object_agg(name, rules->name), '{}'::jsonb) FROM used
$sql$;

CREATE TABLE IF NOT EXISTS public.pronto_client_flags (
  id text PRIMARY KEY,
  scope_id text GENERATED ALWAYS AS ('public:'::text) STORED NOT NULL,
  definition jsonb NOT NULL,
  evaluators jsonb NOT NULL
);
INSERT INTO mecha.rls_exempt VALUES
  ('pronto_flags.definitions', 'private definitions and operator overrides, read by the evaluator'),
  ('pronto_flags.pending_events', 'private delivery receipts for committed operator changes')
  ON CONFLICT DO NOTHING;
CALL public.rls_protect('public.pronto_client_flags');
DROP POLICY IF EXISTS pronto_flags_read ON public.pronto_client_flags;
CREATE POLICY pronto_flags_read ON public.pronto_client_flags FOR SELECT TO anon, app_user USING (true);

DO $acl$
DECLARE
  reader record;
BEGIN
  FOR reader IN SELECT DISTINCT a.grantee, r.rolname FROM pg_class c
    CROSS JOIN LATERAL aclexplode(c.relacl) a LEFT JOIN pg_roles r ON r.oid = a.grantee
    WHERE c.oid = 'public.pronto_client_flags'::regclass AND a.grantee <> c.relowner
  LOOP
    EXECUTE format('REVOKE ALL ON public.pronto_client_flags FROM %s',
      CASE WHEN reader.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(reader.rolname) END);
  END LOOP;
END
$acl$;
GRANT SELECT ON public.pronto_client_flags TO PUBLIC;

CREATE OR REPLACE FUNCTION pronto_flags.publish() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $publish$
BEGIN
  IF TG_OP = 'DELETE' THEN
    DELETE FROM public.pronto_client_flags WHERE id = OLD.key;
  ELSIF NEW.definition #>> '{metadata,flagSetId}' = 'client' THEN
    INSERT INTO public.pronto_client_flags AS c (id, definition, evaluators)
    VALUES (NEW.key, pronto_flags.effective(NEW), NEW.evaluators)
    ON CONFLICT (id) DO UPDATE SET definition = excluded.definition, evaluators = excluded.evaluators
    WHERE (c.definition,c.evaluators) IS DISTINCT FROM (excluded.definition,excluded.evaluators);
  ELSE
    DELETE FROM public.pronto_client_flags WHERE id = NEW.key;
  END IF;
  RETURN NULL;
END
$publish$;
CREATE OR REPLACE TRIGGER publish AFTER INSERT OR UPDATE OR DELETE ON pronto_flags.definitions
FOR EACH ROW EXECUTE FUNCTION pronto_flags.publish();

CREATE OR REPLACE FUNCTION pronto_flags.seed(
  release_id text, document jsonb, defaults jsonb
) RETURNS void LANGUAGE plpgsql AS $seed$
DECLARE
  invalid record;
BEGIN
  IF release_id IS NULL OR release_id = '' OR jsonb_typeof(document->'flags') IS DISTINCT FROM 'object'
     OR jsonb_typeof(defaults) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'flag seed needs a release, a flagd document and deployment defaults';
  END IF;
  LOCK TABLE pronto_flags.definitions IN SHARE ROW EXCLUSIVE MODE;
  SELECT d.key, d.override_variant INTO invalid
    FROM pronto_flags.definitions d JOIN jsonb_each(document->'flags') f ON f.key = d.key
    WHERE d.override_variant IS NOT NULL AND NOT ((f.value->'variants') ? d.override_variant)
    ORDER BY d.key LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'flag % still overrides removed variant %', invalid.key, invalid.override_variant;
  END IF;
  SELECT d.key, v.key AS variant INTO invalid
    FROM pronto_flags.definitions d JOIN jsonb_each(document->'flags') f ON f.key = d.key
    CROSS JOIN LATERAL jsonb_each(d.value_overrides) v
    WHERE jsonb_typeof(f.value->'variants'->v.key) IS DISTINCT FROM jsonb_typeof(v.value)
    ORDER BY d.key, v.key LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'flag % has an incompatible value override for variant %', invalid.key, invalid.variant;
  END IF;
  IF EXISTS (SELECT FROM jsonb_object_keys(defaults) k WHERE NOT ((document->'flags') ? k)) THEN
    RAISE EXCEPTION 'deployment defaults name an undeclared flag';
  END IF;
  INSERT INTO pronto_flags.definitions AS d (key, definition, evaluators, deployment_default)
    SELECT key, value, pronto_flags.rules(value->'targeting', document->'$evaluators'), defaults->>key
      FROM jsonb_each(document->'flags')
    ON CONFLICT (key) DO UPDATE SET definition = excluded.definition,
      evaluators = excluded.evaluators, deployment_default = excluded.deployment_default,
      removed_in = NULL, changed_at = transaction_timestamp()
    WHERE (d.definition, d.evaluators, d.deployment_default, d.removed_in) IS DISTINCT FROM
          (excluded.definition, excluded.evaluators, excluded.deployment_default, NULL::text);
  DELETE FROM pronto_flags.definitions WHERE NOT ((document->'flags') ? key)
    AND removed_in <> release_id;
  UPDATE pronto_flags.definitions SET removed_in = release_id
    WHERE NOT ((document->'flags') ? key) AND removed_in IS NULL;
END
$seed$;

REVOKE ALL ON FUNCTION pronto_flags.seed(text, jsonb, jsonb) FROM PUBLIC;

CREATE OR REPLACE FUNCTION pronto_flags.resolved(key text, subject text) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $value$
DECLARE
  doc jsonb;
BEGIN
  SELECT jsonb_build_object('flags', jsonb_build_object(d.key,
      pronto_flags.effective(d)),
      '$evaluators', d.evaluators) INTO doc
    FROM pronto_flags.definitions d WHERE d.key = resolved.key;
  IF NOT FOUND THEN RAISE EXCEPTION 'FLAG_NOT_FOUND: %', key; END IF;
  RETURN pronto_flags.evaluate(doc, key, subject);
END
$value$;

REVOKE ALL ON FUNCTION pronto_flags.resolved(text, text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION pronto_flags.value(key text) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $sql$
  SELECT pronto_flags.resolved(key, nullif(nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'sub', ''))->'value'
$sql$;
GRANT USAGE ON SCHEMA pronto_flags TO PUBLIC;

CREATE OR REPLACE FUNCTION pronto_flags.server_values() RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog AS $sql$
  SELECT coalesce(jsonb_object_agg(d.key, pronto_flags.resolved(d.key, NULL)->'value'), '{}'::jsonb)
  FROM pronto_flags.definitions d WHERE d.definition #>> '{metadata,flagSetId}' IS NULL
$sql$;
REVOKE ALL ON FUNCTION pronto_flags.server_values() FROM PUBLIC;
