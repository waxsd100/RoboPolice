-- Per-guild comprehensive Anti-Raid & Security Shield settings.
-- Covers:
--   1. Deleted-message log image redaction (prevents secondary server suspension)
--   2. Compromised-account cross-channel spam burst containment
--   3. Dangerous executable / malware attachment blocking
--   4. User-installed external app (Wick-bypass) spam containment targeting invoking user
--   5. Message-edit entrapment ("Edit-to-Ban") moderator alerts
--   6. Mass-join raid detection with Discord Incident Actions invite/DM auto-pause
--   7. Webhook abuse / hijacking spam containment
--   8. Thread / Forum / Poll flood containment
--   9. Graduated Trust Role auto-promotion (enables locking media/links/external apps on @everyone)
-- All containment actions are strictly reversible (delete / timeout / role / pause invites; no auto kick/ban).

CREATE TABLE IF NOT EXISTS guild_security_shield_settings (
  guild_id TEXT PRIMARY KEY REFERENCES guilds (id) ON DELETE CASCADE,
  redact_delete_log_images BOOLEAN NOT NULL DEFAULT true,
  cross_channel_spam_enabled BOOLEAN NOT NULL DEFAULT true,
  cross_channel_threshold INTEGER NOT NULL DEFAULT 3 CHECK (cross_channel_threshold >= 2 AND cross_channel_threshold <= 20),
  cross_channel_window_sec INTEGER NOT NULL DEFAULT 15 CHECK (cross_channel_window_sec >= 5 AND cross_channel_window_sec <= 300),
  cross_channel_action TEXT NOT NULL DEFAULT 'delete_timeout' CHECK (cross_channel_action IN ('delete_only', 'delete_timeout', 'delete_role')),
  dangerous_attachment_enabled BOOLEAN NOT NULL DEFAULT true,
  external_app_guard_enabled BOOLEAN NOT NULL DEFAULT true,
  external_app_threshold INTEGER NOT NULL DEFAULT 3 CHECK (external_app_threshold >= 2 AND external_app_threshold <= 20),
  external_app_window_sec INTEGER NOT NULL DEFAULT 15 CHECK (external_app_window_sec >= 5 AND external_app_window_sec <= 300),
  edit_trap_alert_enabled BOOLEAN NOT NULL DEFAULT true,
  edit_trap_min_age_sec INTEGER NOT NULL DEFAULT 300 CHECK (edit_trap_min_age_sec >= 30 AND edit_trap_min_age_sec <= 86400),
  join_raid_enabled BOOLEAN NOT NULL DEFAULT true,
  join_raid_threshold INTEGER NOT NULL DEFAULT 10 CHECK (join_raid_threshold >= 3 AND join_raid_threshold <= 200),
  join_raid_window_sec INTEGER NOT NULL DEFAULT 30 CHECK (join_raid_window_sec >= 5 AND join_raid_window_sec <= 600),
  join_raid_pause_invites BOOLEAN NOT NULL DEFAULT true,
  webhook_guard_enabled BOOLEAN NOT NULL DEFAULT true,
  webhook_burst_threshold INTEGER NOT NULL DEFAULT 5 CHECK (webhook_burst_threshold >= 3 AND webhook_burst_threshold <= 50),
  webhook_burst_window_sec INTEGER NOT NULL DEFAULT 10 CHECK (webhook_burst_window_sec >= 3 AND webhook_burst_window_sec <= 120),
  webhook_auto_delete BOOLEAN NOT NULL DEFAULT false,
  thread_poll_guard_enabled BOOLEAN NOT NULL DEFAULT true,
  thread_poll_threshold INTEGER NOT NULL DEFAULT 4 CHECK (thread_poll_threshold >= 2 AND thread_poll_threshold <= 30),
  thread_poll_window_sec INTEGER NOT NULL DEFAULT 30 CHECK (thread_poll_window_sec >= 5 AND thread_poll_window_sec <= 300),
  punish_role_id TEXT,
  timeout_sec INTEGER NOT NULL DEFAULT 3600 CHECK (timeout_sec >= 60 AND timeout_sec <= 2419200),
  trust_role_enabled BOOLEAN NOT NULL DEFAULT false,
  trust_role_id TEXT,
  trust_min_member_days INTEGER NOT NULL DEFAULT 3 CHECK (trust_min_member_days >= 0 AND trust_min_member_days <= 365),
  trust_min_account_days INTEGER NOT NULL DEFAULT 7 CHECK (trust_min_account_days >= 0 AND trust_min_account_days <= 3650),
  trust_min_messages INTEGER NOT NULL DEFAULT 10 CHECK (trust_min_messages >= 1 AND trust_min_messages <= 10000),
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (cross_channel_action <> 'delete_role' OR (punish_role_id IS NOT NULL AND punish_role_id <> '')),
  CHECK (NOT trust_role_enabled OR (trust_role_id IS NOT NULL AND trust_role_id <> ''))
);

COMMENT ON TABLE guild_security_shield_settings IS 'Per-guild settings for comprehensive anti-raid and server safety defenses (non-destructive: no auto kick/ban)';
COMMENT ON COLUMN guild_security_shield_settings.guild_id IS 'Discord guild ID to which these security shield settings apply';
COMMENT ON COLUMN guild_security_shield_settings.redact_delete_log_images IS 'When true, messageDelete audit logs record attachment filenames only instead of re-embedding deleted image previews';
COMMENT ON COLUMN guild_security_shield_settings.cross_channel_spam_enabled IS 'Whether compromised-account cross-channel spam burst detection is enabled';
COMMENT ON COLUMN guild_security_shield_settings.cross_channel_threshold IS 'Number of distinct channels posted to within cross_channel_window_sec to trigger cross-channel spam containment (2-20)';
COMMENT ON COLUMN guild_security_shield_settings.cross_channel_window_sec IS 'Sliding time window in seconds for cross-channel spam detection (5-300)';
COMMENT ON COLUMN guild_security_shield_settings.cross_channel_action IS 'Containment action for cross-channel spam: delete_only, delete_timeout, or delete_role';
COMMENT ON COLUMN guild_security_shield_settings.dangerous_attachment_enabled IS 'Whether executable/malware file attachments (.exe, .scr, .bat, .msi, etc.) are automatically deleted and reported';
COMMENT ON COLUMN guild_security_shield_settings.external_app_guard_enabled IS 'Whether user-installed external app spam burst detection (targeting the invoking human user) is enabled';
COMMENT ON COLUMN guild_security_shield_settings.external_app_threshold IS 'Messages from an un-installed external app within external_app_window_sec to trigger containment (2-20)';
COMMENT ON COLUMN guild_security_shield_settings.external_app_window_sec IS 'Sliding time window in seconds for external app burst detection (5-300)';
COMMENT ON COLUMN guild_security_shield_settings.edit_trap_alert_enabled IS 'Whether delayed message edits introducing entrapment/child-safety bait phrases trigger a moderator alert';
COMMENT ON COLUMN guild_security_shield_settings.edit_trap_min_age_sec IS 'Minimum original message age in seconds before a risky edit triggers an edit-trap alert (30-86400)';
COMMENT ON COLUMN guild_security_shield_settings.join_raid_enabled IS 'Whether mass-join raid burst detection is enabled';
COMMENT ON COLUMN guild_security_shield_settings.join_raid_threshold IS 'Member joins within join_raid_window_sec to trigger a join-raid alert and optional invite pause (3-200)';
COMMENT ON COLUMN guild_security_shield_settings.join_raid_window_sec IS 'Sliding time window in seconds for join-raid detection (5-600)';
COMMENT ON COLUMN guild_security_shield_settings.join_raid_pause_invites IS 'Whether to pause guild invites and DMs for 1 hour via Discord Incident Actions during a join raid';
COMMENT ON COLUMN guild_security_shield_settings.webhook_guard_enabled IS 'Whether non-RoboPolice webhook spam burst detection is enabled';
COMMENT ON COLUMN guild_security_shield_settings.webhook_burst_threshold IS 'Messages from a single webhook within webhook_burst_window_sec to trigger webhook abuse handling (3-50)';
COMMENT ON COLUMN guild_security_shield_settings.webhook_burst_window_sec IS 'Sliding time window in seconds for webhook burst detection (3-120)';
COMMENT ON COLUMN guild_security_shield_settings.webhook_auto_delete IS 'Whether to automatically delete an abusing webhook via Discord API (default false: delete messages + alert only)';
COMMENT ON COLUMN guild_security_shield_settings.thread_poll_guard_enabled IS 'Whether rapid thread/forum/poll creation flood detection is enabled';
COMMENT ON COLUMN guild_security_shield_settings.thread_poll_threshold IS 'Threads or polls created by one member within thread_poll_window_sec to trigger flood containment (2-30)';
COMMENT ON COLUMN guild_security_shield_settings.thread_poll_window_sec IS 'Sliding time window in seconds for thread/poll flood detection (5-300)';
COMMENT ON COLUMN guild_security_shield_settings.punish_role_id IS 'Optional Discord role ID assigned when cross_channel_action = delete_role';
COMMENT ON COLUMN guild_security_shield_settings.timeout_sec IS 'Timeout duration in seconds for shield containment actions (60-2419200)';
COMMENT ON COLUMN guild_security_shield_settings.trust_role_enabled IS 'Whether automatic Trust Role promotion for established non-offending members is enabled';
COMMENT ON COLUMN guild_security_shield_settings.trust_role_id IS 'Discord role ID automatically granted once a member meets trust criteria';
COMMENT ON COLUMN guild_security_shield_settings.trust_min_member_days IS 'Minimum days a member must have been in the guild before receiving trust_role_id (0-365)';
COMMENT ON COLUMN guild_security_shield_settings.trust_min_account_days IS 'Minimum Discord account age in days before receiving trust_role_id (0-3650)';
COMMENT ON COLUMN guild_security_shield_settings.trust_min_messages IS 'Minimum normal messages posted in the guild before receiving trust_role_id (1-10000)';
COMMENT ON COLUMN guild_security_shield_settings.updated_by IS 'Discord user ID or console identifier of who last updated these settings';
COMMENT ON COLUMN guild_security_shield_settings.updated_at IS 'When these security shield settings were last updated';
