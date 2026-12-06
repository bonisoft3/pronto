SELECT to_regprocedure('pronto_flags.seed(text,jsonb,jsonb)') IS NOT NULL AS has_flags \gset
\if :has_flags
CREATE TEMP TABLE flag_release (id text NOT NULL) ON COMMIT DROP;
\copy flag_release FROM 'flags.release'
SELECT pronto_flags.seed(id, '{"flags":{}}', '{}') FROM flag_release;
\endif
