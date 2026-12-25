export function table(name: string) {
  if (typeof name !== 'string' || !/^[a-z_][a-z0-9_]{0,62}$/.test(name)) throw new Error('expected a public table name')
  return name
}

export async function observe(db: { exec(sql: string): Promise<unknown> }, names: string[]) {
  if (!Array.isArray(names) || !names.length || new Set(names).size !== names.length) throw new Error('observe requires distinct tables')
  await db.exec(`CREATE SCHEMA pronto_recording;
    CREATE TABLE pronto_recording.events (seq bigint GENERATED ALWAYS AS IDENTITY, xid bigint, change jsonb);
    CREATE FUNCTION pronto_recording.capture() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
    BEGIN
      INSERT INTO pronto_recording.events(xid, change) VALUES (txid_current(),
        jsonb_build_object('table',TG_TABLE_NAME,'op',TG_OP,'before',CASE WHEN TG_OP <> 'INSERT' THEN to_jsonb(OLD)::text END,
          'after',CASE WHEN TG_OP <> 'DELETE' THEN to_jsonb(NEW)::text END));
      RETURN NULL;
    END $$;`)
  for (const name of names) await db.exec(`CREATE TRIGGER "!pronto_recording" AFTER INSERT OR UPDATE OR DELETE ON public."${table(name)}"
    FOR EACH ROW EXECUTE FUNCTION pronto_recording.capture()`)
}
