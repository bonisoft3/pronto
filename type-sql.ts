// The PostgREST domain-representation functions are intentionally adjacent to
// their domains. PostgreSQL itself does not apply casts to domains; PostgREST
// discovers these casts and invokes the registered functions at its boundary.
//
// A type whose column is "checked" (types.cue) has no domain: its predicate,
// portable_<type>_valid, is what emit.cue's column CHECK calls.

export type DecimalProfile = Readonly<{ precision: number; scale: number }>;

const decimalName = ({ precision, scale }: DecimalProfile) => `portable_decimal_${precision}_${scale}`;

function validateProfiles(profiles: readonly DecimalProfile[]): DecimalProfile[] {
  const seen = new Set<string>();
  const valid: DecimalProfile[] = [];
  for (const { precision, scale } of profiles) {
    if (!Number.isInteger(precision) || !Number.isInteger(scale) || precision < 1 || precision > 38 || scale < 0 || scale > precision) {
      throw new Error(`decimal profile must have 1 <= precision <= 38 and 0 <= scale <= precision; got (${precision}, ${scale})`);
    }
    const key = `${precision}:${scale}`;
    if (seen.has(key)) continue;
    seen.add(key);
    valid.push({ precision, scale });
  }
  return valid.sort((a, b) => a.precision - b.precision || a.scale - b.scale);
}

// Bare, though it is the one statement here that cannot be restated: Postgres
// has no CREATE DOMAIN IF NOT EXISTS, dropping one is not an option (DROP
// DOMAIN ... CASCADE takes every column that carries it), and the only
// idempotent spelling puts the CREATE inside a DO block that swallows
// duplicate_object.
//
// That spelling was measured and rejected. A statement inside a DO block is
// invisible to squawk — a rename, a dropped column and a dropped table hidden
// in one produce no findings at all, where the same three bare produce eight.
// Buying re-appliability with a blind spot is the wrong trade for the file that
// defines every type the schema uses: a domain whose CHECK drifts is exactly
// what the checks are for. Applying this twice fails, loudly and inside the
// migration's transaction, until a migration ledger makes running it twice
// something nobody asks for.
const domain = (name: string, base: string, check: string) => `CREATE DOMAIN public.${name} AS ${base} CHECK (VALUE IS NULL OR COALESCE((${check}), false));`;

const representation = (name: string, jsonIn: string, textIn: string, jsonOut: string) => `
CREATE OR REPLACE FUNCTION public.${name}_from_json(value json)
RETURNS public.${name}
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN ${jsonIn};

CREATE OR REPLACE FUNCTION public.${name}_from_text(value text)
RETURNS public.${name}
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN ${textIn};

CREATE OR REPLACE FUNCTION public.${name}_to_json(value public.${name})
RETURNS json
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN ${jsonOut};

CREATE CAST (json AS public.${name}) WITH FUNCTION public.${name}_from_json(json) AS IMPLICIT;
CREATE CAST (text AS public.${name}) WITH FUNCTION public.${name}_from_text(text) AS IMPLICIT;
CREATE CAST (public.${name} AS json) WITH FUNCTION public.${name}_to_json(public.${name}) AS IMPLICIT;`;

/**
 * Base type DDL. `generateTypeSQL` appends the only parameterized
 * types: decimal domains whose precision and scale are declared by fields.
 */
export const TYPE_SQL = String.raw`-- portable type domains and column predicates for PostgreSQL 18 and PostgREST 12.2.3
--
-- Regenerated whole whenever a type changes: no pronto database is deployed,
-- so a dev or CI volume is rebuilt from it. A deployed database would take a
-- changed type as a migration of its own (plugins/pronto/docs/
-- schema-change-admission.md, "Retyping a column from a domain to its base
-- type").
SET search_path = public, pg_catalog;

CREATE OR REPLACE FUNCTION public.portable_json_scalar_text(value json, expected text)
RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
AS $$
BEGIN
  IF json_typeof(value) <> expected THEN
    RAISE EXCEPTION 'expected JSON %, got %', expected, json_typeof(value) USING ERRCODE = '22023';
  END IF;
  RETURN value #>> '{}';
END;
$$;

CREATE OR REPLACE FUNCTION public.portable_canonical_integer(value text, lo bigint, hi bigint)
RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN value ~ '^(0|-?[1-9][0-9]*)$' AND value::numeric >= lo AND value::numeric <= hi;

CREATE OR REPLACE FUNCTION public.portable_reject(message text)
RETURNS text
LANGUAGE plpgsql VOLATILE PARALLEL SAFE
AS $$
BEGIN
  RAISE EXCEPTION '%', message USING ERRCODE = '22023';
END;
$$;

CREATE OR REPLACE FUNCTION public.portable_double_valid(value double precision)
RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN value <> 'Infinity'::double precision
  AND value <> '-Infinity'::double precision
  AND value <> 'NaN'::double precision;

CREATE OR REPLACE FUNCTION public.portable_base64(value text)
RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN value ~ '^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$';

CREATE OR REPLACE FUNCTION public.portable_timezone_valid(value text)
RETURNS boolean
LANGUAGE sql STABLE STRICT PARALLEL SAFE
RETURN (value = 'UTC' OR value LIKE '%/%')
  AND EXISTS (SELECT 1 FROM pg_timezone_names WHERE name = value);

CREATE OR REPLACE FUNCTION public.portable_date_valid(value date)
RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN value >= date '0001-01-01' AND value < date '10000-01-01';

CREATE OR REPLACE FUNCTION public.portable_duration_valid(value interval)
RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN extract(month FROM value) = 0
  AND extract(year FROM value) = 0
  AND extract(day FROM value) = 0
  AND value >= interval '0 seconds'
  AND extract(epoch FROM value) <= 315576000000::numeric;

CREATE OR REPLACE FUNCTION public.portable_decimal_valid(value numeric, digits integer, fraction_digits integer)
RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN value = trunc(value, fraction_digits)
  AND abs(value) < power(10::numeric, digits - fraction_digits);

CREATE OR REPLACE FUNCTION public.portable_json_number_valid(value json)
RETURNS boolean
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
AS $$
DECLARE binary64 double precision;
DECLARE source numeric;
BEGIN
  IF json_typeof(value) <> 'number' THEN RETURN false; END IF;
  BEGIN
    source := (value #>> '{}')::numeric;
    binary64 := source::double precision;
  EXCEPTION WHEN numeric_value_out_of_range OR invalid_text_representation THEN
    RETURN false;
  END;
  RETURN public.portable_double_valid(binary64) AND source = binary64::text::numeric;
END;
$$;

CREATE OR REPLACE FUNCTION public.portable_json_valid(value json)
RETURNS boolean
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
AS $$
DECLARE item json;
BEGIN
  CASE json_typeof(value)
    WHEN 'number' THEN RETURN public.portable_json_number_valid(value);
    WHEN 'array' THEN
      FOR item IN SELECT json_array_elements(value) LOOP
        IF public.portable_json_valid(item) IS NOT TRUE THEN RETURN false; END IF;
      END LOOP;
    WHEN 'object' THEN
      IF EXISTS (SELECT entry.key FROM json_each($1) AS entry GROUP BY entry.key HAVING count(*) > 1) THEN RETURN false; END IF;
      FOR item IN SELECT entry.value FROM json_each($1) AS entry LOOP
        IF public.portable_json_valid(item) IS NOT TRUE THEN RETURN false; END IF;
      END LOOP;
    WHEN 'string' THEN
      BEGIN
        PERFORM value #>> '{}';
      EXCEPTION WHEN character_not_in_repertoire OR invalid_text_representation THEN
        RETURN false;
      END;
      RETURN true;
    WHEN 'boolean', 'null' THEN RETURN true;
    ELSE RETURN false;
  END CASE;
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.portable_shape_valid(value json, shape jsonb)
RETURNS boolean
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
AS $$
-- A value against the shape its column's constraint states, as derive-cel
-- read it (cel-emit.ts shapeTree): the kind at each level, a record's fields
-- (none stated: open), a list's items and cap, a string's length or set, an
-- integer's range. The same walk hybrid-runtime.js makes over a step's values.
DECLARE
  kind text := shape->>'kind';
  item json;
  key text;
  n numeric;
BEGIN
  CASE kind
    WHEN 'boolean' THEN RETURN json_typeof(value) = 'boolean';
    WHEN 'string' THEN
      IF json_typeof(value) <> 'string' THEN RETURN false; END IF;
      IF shape ? 'enumValues' THEN RETURN (shape->'enumValues') ? (value #>> '{}'); END IF;
      RETURN char_length(value #>> '{}') <= (shape->>'sizeMax')::int;
    WHEN 'integer' THEN
      IF json_typeof(value) <> 'number' THEN RETURN false; END IF;
      n := (value #>> '{}')::numeric;
      IF n <> trunc(n) THEN RETURN false; END IF;
      IF shape ? 'intMin' AND n < (shape->>'intMin')::numeric THEN RETURN false; END IF;
      IF shape ? 'intMax' AND n > (shape->>'intMax')::numeric THEN RETURN false; END IF;
      RETURN true;
    WHEN 'array' THEN
      IF json_typeof(value) <> 'array' THEN RETURN false; END IF;
      IF json_array_length(value) > (shape->>'maxItems')::int THEN RETURN false; END IF;
      FOR item IN SELECT json_array_elements(value) LOOP
        IF public.portable_shape_valid(item, shape->'items') IS NOT TRUE THEN RETURN false; END IF;
      END LOOP;
      RETURN true;
    WHEN 'object' THEN
      IF json_typeof(value) <> 'object' THEN RETURN false; END IF;
      IF NOT (shape ? 'fields') THEN RETURN true; END IF;
      FOR key IN SELECT json_object_keys(value) LOOP
        IF NOT ((shape->'fields') ? key) THEN RETURN false; END IF;
      END LOOP;
      FOR key IN SELECT jsonb_object_keys(shape->'fields') LOOP
        IF value->key IS NULL THEN RETURN false; END IF;
        IF public.portable_shape_valid(value->key, shape->'fields'->key) IS NOT TRUE THEN RETURN false; END IF;
      END LOOP;
      RETURN true;
    ELSE RETURN false;
  END CASE;
END;
$$;

CREATE OR REPLACE FUNCTION public.portable_geojson_position_valid(value json)
RETURNS boolean
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
AS $$
DECLARE longitude double precision;
DECLARE latitude double precision;
BEGIN
  IF json_typeof(value) IS DISTINCT FROM 'array' OR json_array_length(value) NOT IN (2, 3) THEN RETURN false; END IF;
  IF public.portable_json_number_valid(value -> 0) IS NOT TRUE OR public.portable_json_number_valid(value -> 1) IS NOT TRUE THEN RETURN false; END IF;
  IF json_array_length(value) = 3 AND public.portable_json_number_valid(value -> 2) IS NOT TRUE THEN RETURN false; END IF;
  longitude := (value ->> 0)::double precision;
  latitude := (value ->> 1)::double precision;
  RETURN longitude BETWEEN -180 AND 180 AND latitude BETWEEN -90 AND 90;
END;
$$;

CREATE OR REPLACE FUNCTION public.portable_geojson_positions_valid(value json, minimum integer)
RETURNS boolean
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
AS $$
DECLARE item json;
BEGIN
  IF json_typeof(value) IS DISTINCT FROM 'array' OR json_array_length(value) < minimum THEN RETURN false; END IF;
  FOR item IN SELECT json_array_elements(value) LOOP
    IF public.portable_geojson_position_valid(item) IS NOT TRUE THEN RETURN false; END IF;
  END LOOP;
  RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION public.portable_geojson_ring_valid(value json)
RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN COALESCE(public.portable_geojson_positions_valid(value, 4)
  AND ((value -> 0 ->> 0)::numeric = (value -> (json_array_length(value) - 1) ->> 0)::numeric)
  AND ((value -> 0 ->> 1)::numeric = (value -> (json_array_length(value) - 1) ->> 1)::numeric), false);

CREATE OR REPLACE FUNCTION public.portable_geojson_geometry_valid(value json)
RETURNS boolean
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
AS $$
DECLARE kind text;
DECLARE coordinates json;
DECLARE item json;
BEGIN
  IF json_typeof(value) IS DISTINCT FROM 'object' OR json_object_field(value, 'crs') IS NOT NULL THEN RETURN false; END IF;
  kind := value ->> 'type';
  CASE kind
    WHEN 'Point' THEN RETURN public.portable_geojson_position_valid(value -> 'coordinates');
    WHEN 'MultiPoint' THEN RETURN public.portable_geojson_positions_valid(value -> 'coordinates', 0);
    WHEN 'LineString' THEN RETURN public.portable_geojson_positions_valid(value -> 'coordinates', 2);
    WHEN 'MultiLineString' THEN
      coordinates := value -> 'coordinates';
      IF json_typeof(coordinates) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
      FOR item IN SELECT json_array_elements(coordinates) LOOP
        IF public.portable_geojson_positions_valid(item, 2) IS NOT TRUE THEN RETURN false; END IF;
      END LOOP;
      RETURN true;
    WHEN 'Polygon' THEN
      coordinates := value -> 'coordinates';
      IF json_typeof(coordinates) IS DISTINCT FROM 'array' OR json_array_length(coordinates) = 0 THEN RETURN false; END IF;
      FOR item IN SELECT json_array_elements(coordinates) LOOP
        IF public.portable_geojson_ring_valid(item) IS NOT TRUE THEN RETURN false; END IF;
      END LOOP;
      RETURN true;
    WHEN 'MultiPolygon' THEN
      coordinates := value -> 'coordinates';
      IF json_typeof(coordinates) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
      FOR item IN SELECT json_array_elements(coordinates) LOOP
        IF json_typeof(item) IS DISTINCT FROM 'array' OR json_array_length(item) = 0 THEN RETURN false; END IF;
        IF EXISTS (SELECT 1 FROM json_array_elements(item) AS ring WHERE public.portable_geojson_ring_valid(ring) IS NOT TRUE) THEN RETURN false; END IF;
      END LOOP;
      RETURN true;
    WHEN 'GeometryCollection' THEN
      coordinates := value -> 'geometries';
      IF json_typeof(coordinates) IS DISTINCT FROM 'array' THEN RETURN false; END IF;
      FOR item IN SELECT json_array_elements(coordinates) LOOP
        IF public.portable_geojson_geometry_valid(item) IS NOT TRUE THEN RETURN false; END IF;
      END LOOP;
      RETURN true;
    ELSE RETURN false;
  END CASE;
END;
$$;

CREATE OR REPLACE FUNCTION public.portable_geojson_object_valid(value json)
RETURNS boolean
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
AS $$
DECLARE item json;
DECLARE properties json;
BEGIN
  IF json_typeof(value) IS DISTINCT FROM 'object' THEN RETURN false; END IF;
  CASE value ->> 'type'
    WHEN 'Feature' THEN
      properties := value -> 'properties';
      RETURN json_object_field(value, 'geometry') IS NOT NULL
        AND json_object_field(value, 'properties') IS NOT NULL
        AND json_typeof(properties) IN ('object', 'null')
        AND (json_typeof(value -> 'geometry') = 'null' OR public.portable_geojson_geometry_valid(value -> 'geometry') IS TRUE);
    WHEN 'FeatureCollection' THEN
      IF json_object_field(value, 'features') IS NULL OR json_typeof(value -> 'features') IS DISTINCT FROM 'array' THEN RETURN false; END IF;
      FOR item IN SELECT json_array_elements(value -> 'features') LOOP
        IF public.portable_geojson_object_valid(item) IS NOT TRUE OR item ->> 'type' IS DISTINCT FROM 'Feature' THEN RETURN false; END IF;
      END LOOP;
      RETURN true;
    ELSE RETURN public.portable_geojson_geometry_valid(value);
  END CASE;
END;
$$;

CREATE OR REPLACE FUNCTION public.portable_geojson_valid(value json)
RETURNS boolean
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN public.portable_json_valid(value) AND public.portable_geojson_object_valid(value);

${domain("portable_int64", "bigint", "true")}
${domain("portable_bytes", "bytea", "true")}
${domain("portable_timestamp", "timestamptz", "VALUE >= timestamptz '0001-01-01 00:00:00+00' AND VALUE < timestamptz '10000-01-01 00:00:00+00'")}
${domain("portable_time", "time(6)", "VALUE < time '24:00:00'")}
${domain("portable_duration", "interval", "public.portable_duration_valid(VALUE)")}

${representation("portable_int64", "CASE WHEN public.portable_canonical_integer(public.portable_json_scalar_text(value, 'string'), -9223372036854775808, 9223372036854775807) THEN public.portable_json_scalar_text(value, 'string')::bigint ELSE public.portable_reject('portable_int64 must be a canonical JSON string')::bigint END::public.portable_int64", "CASE WHEN public.portable_canonical_integer(value, -9223372036854775808, 9223372036854775807) THEN value::bigint ELSE public.portable_reject('portable_int64 must be canonical')::bigint END::public.portable_int64", "to_json(value::text)")}
${representation("portable_bytes", "CASE WHEN public.portable_base64(public.portable_json_scalar_text(value, 'string')) THEN decode(public.portable_json_scalar_text(value, 'string'), 'base64') ELSE public.portable_reject('portable_bytes must be strict base64')::bytea END::public.portable_bytes", "CASE WHEN public.portable_base64(value) THEN decode(value, 'base64') ELSE public.portable_reject('portable_bytes must be strict base64')::bytea END::public.portable_bytes", "to_json(replace(encode(value::bytea, 'base64'), E'\\n', ''))")}
${representation("portable_timestamp", "CASE WHEN public.portable_json_scalar_text(value, 'string') ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\\.[0-9]{6}Z$' THEN public.portable_json_scalar_text(value, 'string')::timestamptz ELSE public.portable_reject('portable_timestamp must be UTC with exactly six fractional digits')::timestamptz END::public.portable_timestamp", "CASE WHEN value ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]\\.[0-9]{6}Z$' THEN value::timestamptz ELSE public.portable_reject('portable_timestamp must be UTC with exactly six fractional digits')::timestamptz END::public.portable_timestamp", `to_json(to_char(value::timestamptz AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))`)}
${representation("portable_time", "CASE WHEN public.portable_json_scalar_text(value, 'string') ~ '^[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{6}$' AND public.portable_json_scalar_text(value, 'string') < '24:00:00.000000' THEN public.portable_json_scalar_text(value, 'string')::time ELSE public.portable_reject('portable_time must be HH:mm:ss.ffffff before 24:00')::time END::public.portable_time", "CASE WHEN value ~ '^[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{6}$' AND value < '24:00:00.000000' THEN value::time ELSE public.portable_reject('portable_time must be HH:mm:ss.ffffff before 24:00')::time END::public.portable_time", "to_json(to_char(value::time, 'HH24:MI:SS.US'))")}
${representation("portable_duration", "CASE WHEN public.portable_json_scalar_text(value, 'string') ~ '^PT(0|[1-9][0-9]*)(\\.[0-9]{0,5}[1-9])?S$' THEN (substring(public.portable_json_scalar_text(value, 'string') FROM 3 FOR char_length(public.portable_json_scalar_text(value, 'string')) - 3) || ' seconds')::interval ELSE public.portable_reject('portable_duration must be canonical total seconds at microsecond precision')::interval END::public.portable_duration", "CASE WHEN value ~ '^PT(0|[1-9][0-9]*)(\\.[0-9]{0,5}[1-9])?S$' THEN (substring(value FROM 3 FOR char_length(value) - 3) || ' seconds')::interval ELSE public.portable_reject('portable_duration must be canonical total seconds at microsecond precision')::interval END::public.portable_duration", "to_json('PT' || trim_scale(extract(epoch FROM value::interval))::text || 'S')")}
`;

function decimalRepresentation(profile: DecimalProfile): string {
  const name = decimalName(profile);
  const { precision, scale } = profile;
  const pattern = scale === 0
    ? "^(0|-?[1-9][0-9]*)$"
    : `^(0|-?[1-9][0-9]*|-?(0|[1-9][0-9]*)\\.[0-9]{0,${scale - 1}}[1-9])$`;
  const parse = `CASE WHEN value ~ '${pattern}' THEN value::numeric ELSE public.portable_reject('portable decimal must be canonical')::numeric END`;
  return `
${domain(name, "numeric", `public.portable_decimal_valid(VALUE, ${precision}, ${scale})`)}
${representation(name,
  `${parse.replaceAll("value", "public.portable_json_scalar_text(value, 'string')")}::public.${name}`,
  `${parse}::public.${name}`,
  `to_json(trim_scale(value::numeric)::text)`)}
`;
}

export const CARRIER_SQL = TYPE_SQL;

export function generateTypeSQL(decimalProfiles: readonly DecimalProfile[] = []): string {
  const decimal = validateProfiles(decimalProfiles).map(decimalRepresentation).join("\n");
  return `${TYPE_SQL}${decimal}\n`;
}

export const generateCarrierSQL = generateTypeSQL;

// PostgREST v16.4 wraps domain-represented columns (portable_decimal_*, portable_int64)
// in their IMPLICIT (domain AS json) cast before calling aggregates such as SUM(col::json).
// Emitted into 805_type_aggregates.sql so live directories retain their applied 004_types.sql bytes.
export const TYPE_AGGREGATES_SQL = String.raw`SET search_path = public, pg_catalog;

CREATE OR REPLACE FUNCTION public.portable_json_numeric(value json)
RETURNS numeric
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE
AS $$
DECLARE raw text;
BEGIN
  IF json_typeof(value) <> 'string' THEN
    RAISE EXCEPTION 'expected canonical numeric JSON string, got %', json_typeof(value) USING ERRCODE = '22023';
  END IF;
  raw := value #>> '{}';
  IF raw !~ '^-?(0|[1-9][0-9]*)(\.[0-9]+)?$' THEN
    RAISE EXCEPTION 'expected canonical numeric JSON string' USING ERRCODE = '22023';
  END IF;
  RETURN raw::numeric;
END;
$$;

CREATE OR REPLACE FUNCTION public.portable_json_numeric_final(state numeric)
RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN trim_scale(state)::text;

CREATE OR REPLACE FUNCTION public.portable_json_sum_sfunc(state numeric, value json)
RETURNS numeric
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
AS $$
BEGIN
  IF value IS NULL THEN RETURN state; END IF;
  RETURN COALESCE(state, 0::numeric) + public.portable_json_numeric(value);
END;
$$;

CREATE OR REPLACE FUNCTION public.portable_json_sum_combine(a numeric, b numeric)
RETURNS numeric
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN CASE WHEN a IS NULL THEN b WHEN b IS NULL THEN a ELSE a + b END;

CREATE OR REPLACE FUNCTION public.portable_json_avg_sfunc(state numeric[], value json)
RETURNS numeric[]
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
AS $$
DECLARE n numeric;
BEGIN
  IF value IS NULL THEN RETURN state; END IF;
  n := public.portable_json_numeric(value);
  IF state IS NULL THEN RETURN ARRAY[n, 1::numeric]; END IF;
  RETURN ARRAY[state[1] + n, state[2] + 1];
END;
$$;

CREATE OR REPLACE FUNCTION public.portable_json_avg_combine(a numeric[], b numeric[])
RETURNS numeric[]
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN CASE WHEN a IS NULL THEN b WHEN b IS NULL THEN a ELSE ARRAY[a[1] + b[1], a[2] + b[2]] END;

CREATE OR REPLACE FUNCTION public.portable_json_avg_final(state numeric[])
RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN trim_scale(state[1] / state[2])::text;

CREATE OR REPLACE FUNCTION public.portable_json_min_sfunc(state numeric, value json)
RETURNS numeric
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
AS $$
DECLARE n numeric;
BEGIN
  IF value IS NULL THEN RETURN state; END IF;
  n := public.portable_json_numeric(value);
  RETURN CASE WHEN state IS NULL OR n < state THEN n ELSE state END;
END;
$$;

CREATE OR REPLACE FUNCTION public.portable_json_min_combine(a numeric, b numeric)
RETURNS numeric
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN CASE WHEN a IS NULL THEN b WHEN b IS NULL THEN a WHEN a < b THEN a ELSE b END;

CREATE OR REPLACE FUNCTION public.portable_json_max_sfunc(state numeric, value json)
RETURNS numeric
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
AS $$
DECLARE n numeric;
BEGIN
  IF value IS NULL THEN RETURN state; END IF;
  n := public.portable_json_numeric(value);
  RETURN CASE WHEN state IS NULL OR n > state THEN n ELSE state END;
END;
$$;

CREATE OR REPLACE FUNCTION public.portable_json_max_combine(a numeric, b numeric)
RETURNS numeric
LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN CASE WHEN a IS NULL THEN b WHEN b IS NULL THEN a WHEN a > b THEN a ELSE b END;

CREATE OR REPLACE AGGREGATE public.sum(json) (
  SFUNC = public.portable_json_sum_sfunc,
  STYPE = numeric,
  FINALFUNC = public.portable_json_numeric_final,
  COMBINEFUNC = public.portable_json_sum_combine,
  PARALLEL = SAFE
);

CREATE OR REPLACE AGGREGATE public.avg(json) (
  SFUNC = public.portable_json_avg_sfunc,
  STYPE = numeric[],
  FINALFUNC = public.portable_json_avg_final,
  COMBINEFUNC = public.portable_json_avg_combine,
  PARALLEL = SAFE
);

CREATE OR REPLACE AGGREGATE public.min(json) (
  SFUNC = public.portable_json_min_sfunc,
  STYPE = numeric,
  FINALFUNC = public.portable_json_numeric_final,
  COMBINEFUNC = public.portable_json_min_combine,
  PARALLEL = SAFE
);

CREATE OR REPLACE AGGREGATE public.max(json) (
  SFUNC = public.portable_json_max_sfunc,
  STYPE = numeric,
  FINALFUNC = public.portable_json_numeric_final,
  COMBINEFUNC = public.portable_json_max_combine,
  PARALLEL = SAFE
);
`;

export function generateTypeAggregatesSQL(): string {
  return TYPE_AGGREGATES_SQL;
}

