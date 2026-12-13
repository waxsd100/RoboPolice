const pool = require('../../clients/postgres')
const { removeMessage } = require('../../messageBatcher')

// Everything stored for the server goes with its row: settings, messages, YouTube.
exports.deleteGuild = async function (guildID) {
  return await pool.query('DELETE FROM guilds WHERE id=$1', [guildID])
}

// Deletes the stored message wherever it is: in Postgres, or still in the in-memory batch (where
// it would otherwise be written later and stay searchable after being deleted).
exports.deleteMessage = async function (messageID) {
  removeMessage(messageID)
  await pool.query(
    'DELETE FROM mention_logs WHERE message_id = $1 OR reply_message_id = $1 OR follow_up_message_ids @> ARRAY[$1::text]',
    [messageID]
  ).catch(() => {})
  return await pool.query('DELETE FROM messages WHERE id = $1', [messageID])
}

exports.deleteMessages = async function (ids) {
  if (!ids?.length) return
  for (const id of ids) removeMessage(id)
  await pool.query(
    'DELETE FROM mention_logs WHERE message_id = ANY($1::text[]) OR reply_message_id = ANY($1::text[]) OR follow_up_message_ids && $1::text[]',
    [ids]
  ).catch(() => {})
  return await pool.query('DELETE FROM messages WHERE id = ANY($1::text[])', [ids])
}
