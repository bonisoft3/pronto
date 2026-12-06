import { encodeBase64 } from '@std/encoding/base64'

type Flag = { metadata?: { flagSetId?: string }; variants: Record<string, unknown> }
type Section = { target: string; flags?: Record<string, string> }

export function pageDefaults(flags: Record<string, Flag>, deployments: Record<string, Section>, name: string) {
  const section = deployments[name]
  if (!section || section.target !== 'pages' || !section.flags) {
    throw new Error(`no flag defaults for pages deployment ${name}`)
  }
  const values: [string, unknown][] = []
  const variants: [string, string][] = []
  for (const [key, flag] of Object.entries(flags)) {
    if (flag.metadata?.flagSetId !== 'client') continue
    const variant = section.flags[key]
    if (typeof variant !== 'string' || !Object.hasOwn(flag.variants, variant)) {
      throw new Error(`pages deployment ${name} needs a declared variant for ${key}`)
    }
    values.push([key, flag.variants[variant]])
    variants.push([key, variant])
  }
  return { values: Object.fromEntries(values), variants: Object.fromEntries(variants) }
}

export function pageFlagSql(values: Record<string, unknown>): string {
  const encoded = encodeBase64(new TextEncoder().encode(JSON.stringify(values)))
  return `CREATE SCHEMA pronto_flags;
CREATE FUNCTION pronto_flags.value(key text) RETURNS jsonb
LANGUAGE plpgsql IMMUTABLE SET search_path = pg_catalog AS $fn$
DECLARE
  defaults CONSTANT jsonb := convert_from(decode('${encoded}', 'base64'), 'UTF8')::jsonb;
BEGIN
  IF key IS NULL OR NOT defaults ? key THEN RAISE EXCEPTION 'FLAG_NOT_FOUND: %', key; END IF;
  RETURN defaults->key;
END
$fn$;
GRANT USAGE ON SCHEMA pronto_flags TO PUBLIC;`
}
