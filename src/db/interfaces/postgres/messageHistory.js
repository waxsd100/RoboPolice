// Past messages read back from a channel's history (historyBackfill.js) and how far back each
// channel has been read (migrations/023_message_backfill.sql, 052_consolidate_tables.sql).
const format = require('pg-format')
const pool = require('../../clients/postgres')

// { before_id, read_count, done, reached_start, limit_start, limit_max } for the channel, or null
// when it was never read.
async function backfillState (channelID) {
  const rows = await pool.query(
    `SELECT msg_before_id AS before_id, msg_read_count AS read_count, msg_done AS done,
            msg_reached_start AS reached_start, msg_limit_start AS limit_start, msg_limit_max AS limit_max
     FROM discord_channels
     WHERE id = $1 AND msg_backfill_at IS NOT NULL`,
    [channelID])
  return rows.rows[0] || null
}

// beforeID: the oldest message read; readCount: how many were read so far; done: stopped, at the
// start of the channel (reachedStart) or at the limits read with (limitStart, a Date or null;
// limitMax, a number or null).
async function saveBackfill (guildID, channelID, { beforeID = null, done = false, readCount = 0, reachedStart = false, limitStart = null, limitMax = null } = {}) {
  await require('./read').ensureGuild(guildID)
  await pool.query(
    `INSERT INTO discord_channels (
       id, guild_id, msg_before_id, msg_done, msg_read_count, msg_reached_start, msg_limit_start, msg_limit_max, msg_backfill_at
     )
     SELECT $1, $2, $3, $4, $5, $6, $7, $8, now()
     WHERE EXISTS (SELECT 1 FROM guilds WHERE id = $2)
     ON CONFLICT (id) DO UPDATE SET
       msg_before_id = $3,
       msg_done = $4,
       msg_read_count = $5,
       msg_reached_start = $6,
       msg_limit_start = $7,
       msg_limit_max = $8,
       msg_backfill_at = now()
     WHERE discord_channels.guild_id = EXCLUDED.guild_id`,
    [channelID, guildID, beforeID, done, readCount, reachedStart, limitStart, limitMax])
}

// Stores messages read from history: [{ id, authorID, content, imageUrls, ts, channelID, guildID, replyTo }]
// (content in the stored form, create.toStoredContent). A message already stored (received live,
// perhaps edited since) is left as it is. Resolves to how many were new.
async function saveHistory (rows) {
  if (rows.length === 0) return 0
  const inserted = await pool.query(format(
    `INSERT INTO messages (id, author_id, content, attachment_urls, ts, channel_id, guild_id, reply_to)
     SELECT v.id, v.author_id, v.content,
            CASE WHEN v.attachment_urls IS NULL THEN NULL ELSE ARRAY(SELECT jsonb_array_elements_text(v.attachment_urls::jsonb)) END,
            v.ts::timestamptz, v.channel_id, v.guild_id, v.reply_to
     FROM (VALUES %L) v(id, author_id, content, attachment_urls, ts, channel_id, guild_id, reply_to)
     WHERE EXISTS (SELECT 1 FROM guilds g WHERE g.id = v.guild_id)
     ON CONFLICT DO NOTHING RETURNING id`,
    rows.map(r => [
      r.id,
      r.authorID,
      r.content,
      r.imageUrls?.length ? JSON.stringify(r.imageUrls) : null,
      r.ts,
      r.channelID,
      r.guildID,
      r.replyTo || null
    ])))
  return inserted.rows.length
}

module.exports = { backfillState, saveBackfill, saveHistory }
