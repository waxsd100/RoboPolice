-- Clean up unreferenced views and redundant/unused indexes, add missing lookup indexes
-- on mention_logs, and expose guilds.icon_url directly on v_guilds:
--   1. Drop 10 views with no runtime callers (9 human-inspection-only views plus
--      v_mention_ai_messages, superseded by mention_ai_calls.messages JSONB).
--   2. Drop 3 redundant/unused indexes (messages_guild is covered by the leading guild_id
--      column of messages_guild_author_ts; member_activity_profiles_guild_joined and
--      mention_logs_unfinished are never used by any query).
--   3. Index mention_logs(message_id) and mention_logs(reply_message_id) so messageDelete
--      and isReplyMessage no longer seq-scan mention_logs.
--   4. Append g.icon_url to v_guilds so Web Console queries no longer self-join guilds.

-- 1. Drop unreferenced views
DROP VIEW IF EXISTS v_alt_alerts;
DROP VIEW IF EXISTS v_discord_channels;
DROP VIEW IF EXISTS v_discord_posts;
DROP VIEW IF EXISTS v_gemini_batches;
DROP VIEW IF EXISTS v_guild_ai_models;
DROP VIEW IF EXISTS v_knowledge_sections;
DROP VIEW IF EXISTS v_mention_ai_messages;
DROP VIEW IF EXISTS v_steam_games;
DROP VIEW IF EXISTS v_twitch_videos;
DROP VIEW IF EXISTS v_youtube_live_events;

-- 2. Drop redundant / unused indexes
DROP INDEX IF EXISTS messages_guild;
DROP INDEX IF EXISTS member_activity_profiles_guild_joined;
DROP INDEX IF EXISTS mention_logs_unfinished;

-- 3. Add missing indexes for message deletion & reply-parent lookups on mention_logs
CREATE INDEX IF NOT EXISTS mention_logs_message_id
  ON mention_logs (message_id)
  WHERE message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS mention_logs_reply_message_id
  ON mention_logs (reply_message_id)
  WHERE reply_message_id IS NOT NULL;

-- 4. Expose icon_url directly on v_guilds (appended to preserve existing column order)
CREATE OR REPLACE VIEW v_guilds AS
SELECT
  g.id,
  g.name,
  g.owner_id,
  g.member_count,
  g.joined_at,
  g.log_bots,
  g.youtube_live_events,
  g.alt_detection,
  g.streamer_persona,
  g.debug_footer,
  m.model::text AS reply_model,
  m.thinking::text AS reply_thinking,
  m.tier::text AS reply_tier,
  g.reply_length::text AS reply_length,
  g.embed_messages,
  g.embed_emojis,
  g.safety_filter,
  g.uncensored_r18,
  g.token_unlimited,
  g.token_limit_5h,
  g.token_limit_week,
  g.token_flex_at,
  (SELECT count(*)::int FROM guild_event_logs e WHERE e.guild_id = g.id) AS event_log_count,
  (SELECT count(*)::int FROM discord_channels c WHERE c.guild_id = g.id AND c.ignored) AS ignored_channel_count,
  (SELECT count(*)::int FROM guild_emojis em WHERE em.guild_id = g.id) AS emoji_count,
  (g.lore_style IS NOT NULL) AS has_lore_style,
  g.details_updated_at,
  g.icon_url
FROM guilds g
LEFT JOIN guild_ai_models m ON m.guild_id = g.id AND m.task = 'reply';

COMMENT ON COLUMN v_guilds.icon_url IS 'DiscordサーバーアイコンのURL';
