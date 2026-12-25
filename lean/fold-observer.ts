import { observe, table } from "../bundle/recording-observer.ts";

const [shell, name] = Deno.args;
const fold = JSON.parse(await Deno.readTextFile(shell)).pipelines.find((p: { name: string }) => p.name === name);
const sink = table(fold.to);
const key = table(fold.key);
await observe({ exec: async (sql) => console.log(sql + ";") }, [sink]);
// This fixture exposes only the public sink's writes, in row-lock order.
console.log(`CREATE VIEW public.fold_commits AS SELECT seq, xid::text AS xid,
  lower(change->>'op') AS op, (change->>'after')::jsonb->>'${key}' AS pk
  FROM pronto_recording.events WHERE change->>'table' = '${sink}';
GRANT SELECT ON public.fold_commits TO app_user;
NOTIFY pgrst, 'reload schema';`);
