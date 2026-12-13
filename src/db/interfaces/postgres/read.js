const pool = require('../../clients/postgres')
const createGuild = require('./create').createGuild
const { getChannelMessages } = require('../../messageBatcher')
const { ALL_EVENTS } = require('../../../bot/utils/constants')

// A server's settings in the shape GuildSettings takes: event_logs maps every event to its log
// channel ('' for none).
const GUILD_SETTINGS = `SELECT g.id, g.owner_id, g.log_bots,
  COALESCE((SELECT json_object_agg(e.event, e.channel_id) FROM guild_event_logs e WHERE e.guild_id = g.id), '{}') AS logged_events,
  COALESCE((SELECT array_agg(c.id ORDER BY c.id) FROM discord_channels c WHERE c.guild_id = g.id AND c.ignored), '{}') AS ignored_channels
  FROM guilds g`

function toSettings ({ logged_events: logged, ...row }) {
  return { ...row, event_logs: { ...Object.fromEntries(ALL_EVENTS.map(e => [e, ''])), ...logged } }
}

async function getAllGuilds () {
  const doc = await pool.query(GUILD_SETTINGS)
  return doc.rows.map(toSettings)
}

async function getGuild (guildID) {
  const doc = await pool.query(`${GUILD_SETTINGS} WHERE g.id = $1`, [guildID])
  if (doc.rows.length === 0) {
    const discordGuild = global.bot?.guilds?.get?.(guildID)
    if (discordGuild) {
      await createGuild(discordGuild)
      const created = await pool.query(`${GUILD_SETTINGS} WHERE g.id = $1`, [guildID])
      return created.rows[0] ? toSettings(created.rows[0]) : undefined
    }
    return undefined
  }
  return toSettings(doc.rows[0])
}

// A stored message, with its image URLs in order (attachment_urls), or null.
async function getMessageById (messageID) {
  const message = await pool.query('SELECT * FROM messages WHERE id = $1', [messageID])
  if (message.rows.length === 0) return null
  const row = message.rows[0]
  return { ...row, attachment_urls: row.attachment_urls || [] }
}

// A channel's stored messages, newest first: the ones still in the in-memory batch, then Postgres.
// Only text is returned.
async function getChannelHistory (channelID, limit) {
  const pending = getChannelMessages(channelID)
  const stored = await pool.query(
    'SELECT id, author_id, content, ts FROM messages WHERE channel_id = $1 ORDER BY ts DESC LIMIT $2',
    [channelID, Math.max(limit - pending.length, 0)])
  return [...pending, ...stored.rows].slice(0, limit)
}

// Lightweight FK existence check: only creates the guild row if missing, avoiding the full
// GUILD_SETTINGS correlated subqueries when the caller does not need event_logs/ignored_channels.
async function ensureGuild (guildID) {
  if (!guildID) return
  const { rowCount } = await pool.query('SELECT 1 FROM guilds WHERE id = $1', [guildID])
  if (rowCount > 0) return
  const discordGuild = global.bot?.guilds?.get?.(guildID)
  if (discordGuild) await createGuild(discordGuild)
}

exports.getMessageById = getMessageById
exports.getChannelHistory = getChannelHistory
exports.getAllGuilds = getAllGuilds
exports.getGuild = getGuild
exports.ensureGuild = ensureGuild
