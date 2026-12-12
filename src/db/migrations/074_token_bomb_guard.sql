-- Per-guild Token Bombing Raid (Discord authentication token flooding) defense settings.
-- Allows each Discord server to configure real-time token detection, deletion, punishment,
-- burst/raid escalation (including Discord Incident Actions invite pause), attachment
-- scanning, and Discord native AutoMod synchronization.

CREATE TABLE IF NOT EXISTS guild_token_bomb_settings (
  guild_id TEXT PRIMARY KEY REFERENCES guilds (id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT true,
  action TEXT NOT NULL DEFAULT 'delete_timeout' CHECK (action IN ('delete_only', 'delete_timeout', 'delete_role', 'delete_kick', 'delete_ban')),
  role_id TEXT,
  timeout_sec INTEGER NOT NULL DEFAULT 86400 CHECK (timeout_sec >= 60 AND timeout_sec <= 2419200),
  ban_delete_sec INTEGER NOT NULL DEFAULT 3600 CHECK (ban_delete_sec >= 0 AND ban_delete_sec <= 604800),
  burst_threshold INTEGER NOT NULL DEFAULT 3 CHECK (burst_threshold >= 2 AND burst_threshold <= 50),
  burst_window_sec INTEGER NOT NULL DEFAULT 60 CHECK (burst_window_sec >= 10 AND burst_window_sec <= 3600),
  burst_action TEXT NOT NULL DEFAULT 'timeout' CHECK (burst_action IN ('none', 'timeout', 'kick', 'ban')),
  pause_invites_on_burst BOOLEAN NOT NULL DEFAULT true,
  scan_attachments BOOLEAN NOT NULL DEFAULT true,
  notify_user_dm BOOLEAN NOT NULL DEFAULT true,
  exempt_moderators BOOLEAN NOT NULL DEFAULT true,
  automod_rule_id TEXT,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (action <> 'delete_role' OR (role_id IS NOT NULL AND role_id <> ''))
);

COMMENT ON TABLE guild_token_bomb_settings IS 'Per-guild settings for Token Bombing Raid defense (real-time Discord token deletion, punishment, burst escalation, and AutoMod sync)';
COMMENT ON COLUMN guild_token_bomb_settings.guild_id IS 'Discord guild ID to which these token-bomb defense settings apply';
COMMENT ON COLUMN guild_token_bomb_settings.enabled IS 'Whether real-time token bombing detection and auto-deletion are enabled in this guild';
COMMENT ON COLUMN guild_token_bomb_settings.action IS 'Action taken on a detected token message: delete_only, delete_timeout, delete_role, delete_kick, or delete_ban';
COMMENT ON COLUMN guild_token_bomb_settings.role_id IS 'Discord role ID assigned when action = delete_role (null otherwise)';
COMMENT ON COLUMN guild_token_bomb_settings.timeout_sec IS 'Duration in seconds for Discord communication timeout when timing out offenders (60-2419200)';
COMMENT ON COLUMN guild_token_bomb_settings.ban_delete_sec IS 'Message history deletion window in seconds when banning offenders (0-604800)';
COMMENT ON COLUMN guild_token_bomb_settings.burst_threshold IS 'Number of token detections within burst_window_sec that triggers raid-burst escalation (2-50)';
COMMENT ON COLUMN guild_token_bomb_settings.burst_window_sec IS 'Sliding time window in seconds for detecting coordinated token-bombing bursts (10-3600)';
COMMENT ON COLUMN guild_token_bomb_settings.burst_action IS 'Escalated member punishment applied when a raid burst is active: none, timeout, kick, or ban';
COMMENT ON COLUMN guild_token_bomb_settings.pause_invites_on_burst IS 'Whether to pause guild invites and DMs via Discord Incident Actions API during an active burst';
COMMENT ON COLUMN guild_token_bomb_settings.scan_attachments IS 'Whether to inspect small text-based Discord CDN attachments for hidden tokens';
COMMENT ON COLUMN guild_token_bomb_settings.notify_user_dm IS 'Whether to send a non-burst safety DM warning a member whose message was deleted for leaking a token';
COMMENT ON COLUMN guild_token_bomb_settings.exempt_moderators IS 'Whether server moderators/owners are exempt from punitive actions (tokens are still deleted and redacted)';
COMMENT ON COLUMN guild_token_bomb_settings.automod_rule_id IS 'Discord AutoMod rule ID managed by RoboPolice for pre-send token blocking in this guild';
COMMENT ON COLUMN guild_token_bomb_settings.updated_by IS 'Discord user ID or console identifier of who last updated these settings';
COMMENT ON COLUMN guild_token_bomb_settings.updated_at IS 'When these token-bomb defense settings were last updated';
