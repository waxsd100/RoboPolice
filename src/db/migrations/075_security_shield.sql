-- Per-guild slimmed Security Shield settings covering defenses not duplicated by Wick or
-- Discord built-in features:
--   1. Dangerous executable attachment deletion (.exe, .scr, .bat, etc. — Discord AutoMod cannot filter filenames)
--   2. User-installed External App spam burst containment (Wick bypass defense)
--   3. Edit-to-Ban entrapment alert (aged edits, refined by Gemini Decision AI)
--   4. Thread / Forum / Poll creation flood containment
--   5. Gemini Decision AI (gemini-decision-1) multimodal text + image content moderation
-- Strictly non-destructive: no automatic kick or ban.

CREATE TABLE IF NOT EXISTS guild_security_shield_settings (
  guild_id                      TEXT PRIMARY KEY REFERENCES guilds(id) ON DELETE CASCADE,
  dangerous_attachment_enabled  BOOLEAN NOT NULL DEFAULT true,
  external_app_guard_enabled    BOOLEAN NOT NULL DEFAULT true,
  external_app_threshold        INTEGER NOT NULL DEFAULT 3 CHECK (external_app_threshold BETWEEN 2 AND 20),
  external_app_window_sec       INTEGER NOT NULL DEFAULT 15 CHECK (external_app_window_sec BETWEEN 5 AND 300),
  edit_trap_alert_enabled       BOOLEAN NOT NULL DEFAULT true,
  edit_trap_min_age_sec         INTEGER NOT NULL DEFAULT 300 CHECK (edit_trap_min_age_sec BETWEEN 30 AND 86400),
  thread_poll_guard_enabled     BOOLEAN NOT NULL DEFAULT true,
  thread_poll_threshold         INTEGER NOT NULL DEFAULT 4 CHECK (thread_poll_threshold BETWEEN 2 AND 30),
  thread_poll_window_sec        INTEGER NOT NULL DEFAULT 30 CHECK (thread_poll_window_sec BETWEEN 5 AND 300),
  timeout_sec                   INTEGER NOT NULL DEFAULT 3600 CHECK (timeout_sec BETWEEN 60 AND 2419200),
  ai_mod_enabled                BOOLEAN NOT NULL DEFAULT true,
  ai_mod_scan_images            BOOLEAN NOT NULL DEFAULT true,
  ai_mod_action                 TEXT NOT NULL DEFAULT 'alert_only'
                                CHECK (ai_mod_action IN ('alert_only', 'delete_alert', 'delete_timeout')),
  ai_mod_threshold              INTEGER NOT NULL DEFAULT 75 CHECK (ai_mod_threshold BETWEEN 50 AND 99),
  ai_mod_daily_cap              INTEGER NOT NULL DEFAULT 500 CHECK (ai_mod_daily_cap BETWEEN 0 AND 10000),
  updated_by                    TEXT,
  updated_at                    TIMESTAMPTZ NOT NULL DEFAULT now()
);

COMMENT ON TABLE guild_security_shield_settings IS 'Per-guild non-destructive Security Shield settings (dangerous attachments, user-installed external app bursts, edit-trap alerts, thread/poll floods, and Gemini Decision AI multimodal moderation).';
COMMENT ON COLUMN guild_security_shield_settings.guild_id IS 'Discord guild ID owning these Security Shield settings.';
COMMENT ON COLUMN guild_security_shield_settings.dangerous_attachment_enabled IS 'Whether to automatically delete messages attaching dangerous executable file extensions (.exe, .scr, .bat, etc.) and alert moderators.';
COMMENT ON COLUMN guild_security_shield_settings.external_app_guard_enabled IS 'Whether to detect user-installed External App spam bursts via rawWS interaction_metadata and timeout the invoking user.';
COMMENT ON COLUMN guild_security_shield_settings.external_app_threshold IS 'External app burst message count threshold per invoking user within the sliding window (2-20).';
COMMENT ON COLUMN guild_security_shield_settings.external_app_window_sec IS 'Sliding window in seconds for external app burst detection (5-300).';
COMMENT ON COLUMN guild_security_shield_settings.edit_trap_alert_enabled IS 'Whether to alert moderators when older messages are edited to introduce entrapment / child-safety bait phrases (refined by Gemini Decision AI).';
COMMENT ON COLUMN guild_security_shield_settings.edit_trap_min_age_sec IS 'Minimum message age in seconds before an entrapment edit triggers a moderator alert (30-86400).';
COMMENT ON COLUMN guild_security_shield_settings.thread_poll_guard_enabled IS 'Whether to contain rapid Thread, Forum post, and Poll creation floods with timeout.';
COMMENT ON COLUMN guild_security_shield_settings.thread_poll_threshold IS 'Threads or polls created per user within the window to trigger flood containment (2-30).';
COMMENT ON COLUMN guild_security_shield_settings.thread_poll_window_sec IS 'Sliding window in seconds for thread/poll flood detection (5-300).';
COMMENT ON COLUMN guild_security_shield_settings.timeout_sec IS 'Timeout duration in seconds applied by shield containment actions (60-2419200).';
COMMENT ON COLUMN guild_security_shield_settings.ai_mod_enabled IS 'Whether to run Gemini Decision AI (gemini-decision-1) automatic content risk screening on non-trivial posts.';
COMMENT ON COLUMN guild_security_shield_settings.ai_mod_scan_images IS 'Whether Gemini Decision AI also inspects attached images (multimodal) alongside text.';
COMMENT ON COLUMN guild_security_shield_settings.ai_mod_action IS 'Action when Gemini Decision AI flags a high-risk post: alert_only (default), delete_alert, or delete_timeout (no kick/ban).';
COMMENT ON COLUMN guild_security_shield_settings.ai_mod_threshold IS 'Minimum violation probability percentage (50-99) required for Gemini Decision AI to trigger.';
COMMENT ON COLUMN guild_security_shield_settings.ai_mod_daily_cap IS 'Maximum Gemini Decision AI moderation checks per guild per UTC day (0 = unlimited, 0-10000).';
COMMENT ON COLUMN guild_security_shield_settings.updated_by IS 'Actor who last updated these settings (discord:<user_id> or web-console).';
COMMENT ON COLUMN guild_security_shield_settings.updated_at IS 'Timestamp when these settings were last updated.';
