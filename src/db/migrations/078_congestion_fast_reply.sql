-- Per-server toggle for dropping Flex inference and heavy thinking on AI congestion (HTTP 429/503/524)
-- so mention replies fall back immediately to standard tier + minimal/low thinking instead of waiting through retries.
ALTER TABLE guilds ADD COLUMN IF NOT EXISTS congestion_fast_reply BOOLEAN NOT NULL DEFAULT true;

COMMENT ON COLUMN guilds.congestion_fast_reply IS 'AI混雑（429/503等）で再試行待ちが発生したとき、Flex推論と深い思考を解除して通常ティア・最小思考で即答するかどうか';
