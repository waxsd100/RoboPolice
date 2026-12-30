// Stores each member's omikuji draw per server (migrations/079_omikuji_draws.sql).
const pool = require('../../clients/postgres')

async function getDraw (guildID, userID) {
  const { rows } = await pool.query(
    'SELECT guild_id, user_id, result, message_url, drawn_at FROM omikuji_draws WHERE guild_id = $1 AND user_id = $2',
    [guildID, userID]
  )
  return rows[0] || null
}

async function saveDraw ({ guildID, userID, result, messageUrl }) {
  await require('./read').ensureGuild(guildID)
  const res = await pool.query(
    `INSERT INTO omikuji_draws (guild_id, user_id, result, message_url)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (guild_id, user_id) DO NOTHING
     RETURNING guild_id, user_id, result, message_url, drawn_at`,
    [guildID, userID, result, messageUrl]
  )
  if (res.rows[0]) {
    return { saved: true, draw: res.rows[0] }
  }
  return { saved: false, draw: await getDraw(guildID, userID) }
}

module.exports = { getDraw, saveDraw }
