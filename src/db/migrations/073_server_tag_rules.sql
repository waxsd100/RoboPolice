-- Per-guild Server Tag (User.primary_guild) watch rules.
-- Allows each Discord server to configure arbitrary server-tag monitoring rules
-- (matching by origin guild ID or displayed tag text) with per-rule actions
-- (auto-assign a chosen role after a randomized delay, or moderator alert only).

CREATE TABLE IF NOT EXISTS guild_server_tag_rules (
  id BIGSERIAL PRIMARY KEY,
  guild_id TEXT NOT NULL REFERENCES guilds (id) ON DELETE CASCADE,
  match_type TEXT NOT NULL DEFAULT 'guild_id' CHECK (match_type IN ('guild_id', 'tag_text')),
  match_value TEXT NOT NULL,
  action TEXT NOT NULL DEFAULT 'role' CHECK (action IN ('role', 'alert')),
  role_id TEXT,
  delay_min_sec INTEGER NOT NULL DEFAULT 30 CHECK (delay_min_sec >= 0 AND delay_min_sec <= 86400),
  delay_max_sec INTEGER NOT NULL DEFAULT 300 CHECK (delay_max_sec >= 0 AND delay_max_sec <= 86400),
  note TEXT,
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_by TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (delay_min_sec <= delay_max_sec),
  CHECK (action <> 'role' OR (role_id IS NOT NULL AND role_id <> '')),
  UNIQUE (guild_id, match_type, match_value)
);

COMMENT ON TABLE guild_server_tag_rules IS 'Per-guild Discord Server Tag (User.primary_guild) watch rules for automated role assignment or moderator alerts';
COMMENT ON COLUMN guild_server_tag_rules.id IS 'Auto-incrementing rule identifier';
COMMENT ON COLUMN guild_server_tag_rules.guild_id IS 'Discord guild ID where this server-tag watch rule applies';
COMMENT ON COLUMN guild_server_tag_rules.match_type IS 'How to match User.primary_guild: guild_id (origin server snowflake) or tag_text (case-insensitive tag string)';
COMMENT ON COLUMN guild_server_tag_rules.match_value IS 'Normalized match target: origin guild snowflake ID for guild_id, or lowercased tag string for tag_text';
COMMENT ON COLUMN guild_server_tag_rules.action IS 'Enforcement action when matched: role (assign role_id after random delay + alert) or alert (record restricted + alert only)';
COMMENT ON COLUMN guild_server_tag_rules.role_id IS 'Discord role ID to assign in guild_id when action = role (null for alert-only rules)';
COMMENT ON COLUMN guild_server_tag_rules.delay_min_sec IS 'Minimum random delay in seconds before assigning role_id (0-86400)';
COMMENT ON COLUMN guild_server_tag_rules.delay_max_sec IS 'Maximum random delay in seconds before assigning role_id (0-86400, >= delay_min_sec)';
COMMENT ON COLUMN guild_server_tag_rules.note IS 'Optional staff memo explaining why this server tag is watched';
COMMENT ON COLUMN guild_server_tag_rules.enabled IS 'Whether this rule is currently active';
COMMENT ON COLUMN guild_server_tag_rules.created_by IS 'Discord user ID or console identifier of who created or last updated the rule';
COMMENT ON COLUMN guild_server_tag_rules.created_at IS 'When this server-tag rule was created';
COMMENT ON COLUMN guild_server_tag_rules.updated_at IS 'When this server-tag rule was last updated';
