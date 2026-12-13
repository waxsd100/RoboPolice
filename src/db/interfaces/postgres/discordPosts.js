// The streamer's Discord messages (migrations/016_discord_knowledge.sql, 052_consolidate_tables.sql):
// the messages, and how far each channel's history has been read. Their knowledge tables are
// discordKnowledge.js.
const pool = require('../../clients/postgres')

// Stores messages not stored yet: [{ id, guildID, channelID, channelName, authorID,
// content, createdAt }]. Resolves to the ones that were new.
async function savePosts (posts) {
  const read = require('./read')
  const ensuredGuilds = new Set()
  const added = []
  for (const p of posts) {
    if (!ensuredGuilds.has(p.guildID)) {
      await read.ensureGuild(p.guildID)
      ensuredGuilds.add(p.guildID)
    }
    // The channel's name is kept once, as last seen.
    await pool.query(
      `INSERT INTO discord_channels (id, guild_id, name) VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET name = $3
       WHERE discord_channels.guild_id = EXCLUDED.guild_id AND discord_channels.name IS DISTINCT FROM $3`,
      [p.channelID, p.guildID, p.channelName])
    const result = await pool.query(
      `INSERT INTO discord_posts (id, channel_id, author_id, content, created_at) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (id) DO UPDATE SET content = $4
       WHERE discord_posts.content IS DISTINCT FROM $4`,
      [p.id, p.channelID, p.authorID, p.content, p.createdAt])
    if (result.rowCount) added.push(p)
  }
  return added
}

// Deletes a message. Resolves to the deleted row, or null if it was not stored.
async function deletePost (id) {
  const rows = await pool.query(
    `DELETE FROM discord_posts p USING discord_channels c WHERE p.id = $1 AND c.id = p.channel_id
     RETURNING c.guild_id, p.author_id, p.created_at`, [id])
  return rows.rows[0] || null
}

// Deletes multiple messages. Resolves to the deleted rows.
async function deletePosts (ids) {
  if (!ids?.length) return []
  const rows = await pool.query(
    `DELETE FROM discord_posts p USING discord_channels c WHERE p.id = ANY($1::text[]) AND c.id = p.channel_id
     RETURNING c.guild_id, p.author_id, p.created_at`, [ids])
  return rows.rows
}

// The account's messages in the server made in `month` (YYYY-MM, in Japan time), oldest first. A
// range on created_at, so the index on the account and created_at is used.
async function postsOfMonth (guildID, authorID, month) {
  const rows = await pool.query(
    `SELECT p.id, p.channel_id, COALESCE(c.name, p.channel_id) AS channel_name, p.author_id, p.content, p.created_at
     FROM discord_posts p JOIN discord_channels c ON c.id = p.channel_id
     WHERE c.guild_id = $1 AND p.author_id = $2
       AND p.created_at >= (($3 || '-01')::timestamp AT TIME ZONE 'Asia/Tokyo')
       AND p.created_at < ((($3 || '-01')::timestamp + interval '1 month') AT TIME ZONE 'Asia/Tokyo')
     ORDER BY p.created_at`,
    [guildID, authorID, month])
  return rows.rows
}

// { before_id, done } of the channel, or null when it was never read.
async function backfillState (channelID) {
  const rows = await pool.query(
    'SELECT post_before_id AS before_id, post_done AS done FROM discord_channels WHERE id = $1 AND post_backfill_at IS NOT NULL',
    [channelID])
  return rows.rows[0] || null
}

async function saveBackfill (guildID, channelID, beforeID, done) {
  await require('./read').ensureGuild(guildID)
  await pool.query(
    `INSERT INTO discord_channels (id, guild_id, post_before_id, post_done, post_backfill_at)
     SELECT $1, $2, $3, $4, now()
     WHERE EXISTS (SELECT 1 FROM guilds WHERE id = $2)
     ON CONFLICT (id) DO UPDATE SET post_before_id = $3, post_done = $4, post_backfill_at = now()
     WHERE discord_channels.guild_id = EXCLUDED.guild_id`,
    [channelID, guildID, beforeID, done])
}

// Recent messages of `authorIDs` in `guildIDs` (newest first):
// [{ id, guild_id, channel_id, channel_name, author_id, content, created_at }].
async function recentPosts (guildIDs, authorIDs, limit = 200) {
  if (!guildIDs?.length || !authorIDs?.length) return []
  const rows = await pool.query(
    `SELECT p.id, c.guild_id, p.channel_id, COALESCE(c.name, p.channel_id) AS channel_name, p.author_id, p.content, p.created_at
     FROM discord_posts p JOIN discord_channels c ON c.id = p.channel_id
     WHERE c.guild_id = ANY($1::text[]) AND p.author_id = ANY($2::text[])
     ORDER BY p.created_at DESC LIMIT $3`,
    [guildIDs, authorIDs, limit])
  return rows.rows
}

// Recent 2-turn conversation pairs where one of `authorIDs` replied to another member in
// `guildIDs`. Prefers explicit Discord replies (messages.reply_to) and falls back to the
// immediately preceding non-streamer message in the same channel within 90 seconds when no reply
// link exists.
// [{ id, guild_id, channel_id, channel_name, author_id, partner_id, partner_content, reply_content, explicit, created_at }]
async function recentReplyPairs (guildIDs, authorIDs, limit = 120) {
  if (!guildIDs?.length || !authorIDs?.length) return []
  const { fromStoredContent } = require('./create')
  const rows = await pool.query(
    `WITH recent AS (
       SELECT p.id, c.guild_id, p.channel_id, COALESCE(c.name, p.channel_id) AS channel_name,
              p.author_id, p.content AS reply_content, p.created_at
       FROM discord_posts p
       JOIN discord_channels c ON c.id = p.channel_id
       WHERE c.guild_id = ANY($1::text[]) AND p.author_id = ANY($2::text[])
       ORDER BY p.created_at DESC
       LIMIT $3
     )
     SELECT r.id, r.guild_id, r.channel_id, r.channel_name, r.author_id, r.reply_content, r.created_at,
            COALESCE(parent.author_id, adj.author_id) AS partner_id,
            COALESCE(parent.content, adj.content) AS partner_content,
            (parent.id IS NOT NULL) AS explicit
     FROM recent r
     LEFT JOIN messages self ON self.id = r.id AND self.reply_to IS NOT NULL
     LEFT JOIN messages parent
       ON parent.id = self.reply_to
      AND parent.guild_id = r.guild_id
      AND parent.channel_id = r.channel_id
      AND parent.author_id <> r.author_id
      AND parent.content IS NOT NULL AND parent.content <> 'None'
     LEFT JOIN LATERAL (
       SELECT prev.id, prev.author_id, prev.content
       FROM messages prev
       WHERE self.reply_to IS NULL
         AND prev.channel_id = r.channel_id
         AND prev.guild_id = r.guild_id
         AND prev.ts < r.created_at
         AND prev.ts >= r.created_at - INTERVAL '90 seconds'
       ORDER BY prev.ts DESC
       LIMIT 1
     ) adj
       ON adj.author_id <> r.author_id
      AND adj.content IS NOT NULL AND adj.content <> 'None'
     WHERE COALESCE(parent.content, adj.content) IS NOT NULL
     ORDER BY (parent.id IS NOT NULL) DESC, r.created_at DESC
     LIMIT $4`,
    [guildIDs, authorIDs, Math.max(limit * 3, 240), limit])
  return rows.rows.map(r => ({
    id: r.id,
    guild_id: r.guild_id,
    channel_id: r.channel_id,
    channel_name: r.channel_name,
    author_id: r.author_id,
    partner_id: r.partner_id,
    partner_content: fromStoredContent(r.partner_content),
    reply_content: r.reply_content,
    explicit: Boolean(r.explicit),
    created_at: r.created_at
  }))
}

module.exports = { savePosts, deletePost, deletePosts, postsOfMonth, recentPosts, recentReplyPairs, backfillState, saveBackfill }
