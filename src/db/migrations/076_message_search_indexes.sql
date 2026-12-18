-- Defines the pure-SQL IMMUTABLE 2-gram extractor `robopolice_bigrams(text)` used by
-- message & snapshot keyword search (/purgeword and Web Console) for both short CJK
-- terms (e.g. 2-character Japanese words like "ロリ") and longer words/URLs, with zero
-- external extensions required.
--
-- NOTE: The actual GIN and B-tree indexes on `messages` and `alt_message_snapshots` are
-- intentionally NOT created synchronously inside this startup migration transaction.
-- `messages` can hold millions of rows (`MESSAGE_HISTORY_DAYS=0`), so a blocking
-- `CREATE INDEX` here delays `webServer.start()` / Discord boot and causes HTTP 502s.
-- Instead, `src/db/searchIndexes.js` builds them asynchronously via
-- `CREATE INDEX CONCURRENTLY` after the HTTP server and bot workers have started.

-- Extracts all case-folded 2-character overlapping substrings in two O(n) C regex passes
-- (even-offset pairs || odd-offset pairs). Returns an empty array for <2 characters.
-- Uses only pg_catalog functions so pg_dump restores (with empty search_path) work safely.
CREATE OR REPLACE FUNCTION robopolice_bigrams(txt text)
RETURNS text[]
LANGUAGE sql
IMMUTABLE
STRICT
PARALLEL SAFE
AS $$
  SELECT CASE
    WHEN char_length(s) < 2 THEN ARRAY[]::text[]
    WHEN char_length(s) = 2 THEN ARRAY[s]
    ELSE
      string_to_array(rtrim(regexp_replace(left(s, (char_length(s) / 2) * 2), '(..)', E'\\1\x01', 'g'), E'\x01'), E'\x01')
      ||
      string_to_array(rtrim(regexp_replace(left(substr(s, 2), ((char_length(s) - 1) / 2) * 2), '(..)', E'\\1\x01', 'g'), E'\x01'), E'\x01')
  END
  FROM (SELECT replace(lower(txt), E'\x01', '') AS s) AS t
$$;
