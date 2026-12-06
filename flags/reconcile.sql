\ir flags.schema
\getenv deployment PRONTO_DEPLOYMENT
CREATE TEMP TABLE flag_input (line_number bigint GENERATED ALWAYS AS IDENTITY, line text) ON COMMIT DROP;
\copy flag_input(line) FROM 'flags.config' WITH (FORMAT csv, QUOTE E'\x01', DELIMITER E'\x02')
CREATE TEMP TABLE flag_defaults ON COMMIT DROP AS
  SELECT (string_agg(line, E'\n' ORDER BY line_number)::jsonb)->'deployments'->:'deployment'->'flags' AS defaults
  FROM flag_input;
TRUNCATE flag_input;
\copy flag_input(line) FROM 'flags.document' WITH (FORMAT csv, QUOTE E'\x01', DELIMITER E'\x02')
CREATE TEMP TABLE flag_document ON COMMIT DROP AS
  SELECT string_agg(line, E'\n' ORDER BY line_number)::jsonb AS document FROM flag_input;
TRUNCATE flag_input;
\copy flag_input(line) FROM 'flags.release'
SELECT pronto_flags.seed(line, document, defaults) FROM flag_input, flag_document, flag_defaults;
