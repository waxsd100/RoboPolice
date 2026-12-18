-- Accelerates message & snapshot keyword search (/purgeword and Web Console) for both
-- short CJK terms (e.g. 2-character Japanese words like "ロリ", which pg_trgm cannot index
-- for `%...%` patterns) and longer words/URLs, using pure standard PostgreSQL with zero
-- external extensions required:
--   1. Restores `messages_guild_ts (guild_id, ts DESC)` (dropped in migration 050) for
--      fast guild-scoped newest-first listing and common-term top-N scans.
--   2. Adds `alt_message_snapshots_event_ts (event_ts DESC, id DESC)` for cross-guild browsing.
--   3. Defines a pure-SQL IMMUTABLE 2-gram extractor `robopolice_bigrams(text)` and GIN
--      indexes on `messages` and `alt_message_snapshots` so any >=2-char ILIKE/exact search
--      uses a Bitmap Index Scan instead of sequentially scanning the inline-halfvec heap.

CREATE INDEX IF NOT EXISTS messages_guild_ts
  ON messages (guild_id, ts DESC);

CREATE INDEX IF NOT EXISTS alt_message_snapshots_event_ts
  ON alt_message_snapshots (event_ts DESC, id DESC);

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

CREATE INDEX IF NOT EXISTS messages_content_bigrams
  ON messages USING gin (robopolice_bigrams(content));

CREATE INDEX IF NOT EXISTS alt_message_snapshots_content_bigrams
  ON alt_message_snapshots USING gin (robopolice_bigrams(content));

-- Populate expression-index statistics immediately so the planner can distinguish rare
-- bigrams (GIN Bitmap Index Scan) from ubiquitous ones (guild_ts top-N Index Scan).
ANALYZE messages;
ANALYZE alt_message_snapshots;
