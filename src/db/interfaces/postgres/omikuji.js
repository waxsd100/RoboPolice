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

async function listDraws (guildID, { limit = 200 } = {}) {
  const safeLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 200)))
  const { rows } = await pool.query(
    `SELECT
       o.guild_id,
       o.user_id,
       o.result,
       o.message_url,
       o.drawn_at,
       p.username,
       p.global_name,
       p.nick,
       p.avatar_url
     FROM omikuji_draws o
     LEFT JOIN member_activity_profiles p
       ON p.guild_id = o.guild_id AND p.user_id = o.user_id
     WHERE o.guild_id = $1
     ORDER BY o.drawn_at DESC, o.user_id ASC
     LIMIT $2`,
    [String(guildID), safeLimit]
  )
  return rows
}

async function deleteDraw (guildID, userID) {
  const { rows } = await pool.query(
    `DELETE FROM omikuji_draws
     WHERE guild_id = $1 AND user_id = $2
     RETURNING guild_id, user_id, result, message_url, drawn_at`,
    [String(guildID), String(userID)]
  )
  return rows[0] || null
}

async function deleteGuildDraws (guildID) {
  const res = await pool.query(
    'DELETE FROM omikuji_draws WHERE guild_id = $1',
    [String(guildID)]
  )
  return res.rowCount || 0
}

module.exports = { getDraw, saveDraw, listDraws, deleteDraw, deleteGuildDraws }
