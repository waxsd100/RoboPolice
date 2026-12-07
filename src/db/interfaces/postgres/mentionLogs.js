// Stores each mention request and the bot's response in PostgreSQL
// (migrations/045_mention_logs.sql, 072_consolidate_redundant_tables.sql).
const pool = require('../../clients/postgres')
const { toRows } = require('../../../bot/utils/aiTranscript')

// A mention's log is made when it arrives (startMentionLog, status received) and brought up to
// date as it is handled (updateMentionLog): its status, timeline events (events JSONB), follow-up
// message IDs, thread parent_id, and each AI call (with its messages JSONB) in mention_ai_calls.
const STATUSES = ['received', 'generating', 'waiting', 'done', 'failed']

async function findParentID (runner, guildID, repliedToMessageID) {
  if (!repliedToMessageID) return null
  const res = await runner.query(
    `SELECT id FROM mention_logs
     WHERE guild_id = $1 AND (
       reply_message_id = $2 OR message_id = $2 OR follow_up_message_ids @> ARRAY[$2::text]
     )
     ORDER BY id DESC LIMIT 1`,
    [guildID, repliedToMessageID]
  )
  return res.rows[0]?.id ?? null
}

async function startMentionLog ({ guildID, channelID, messageID, userID, userName = null, request = '', repliedToMessageID = null }) {
  const parentID = await findParentID(pool, guildID, repliedToMessageID)
  const res = await pool.query(
    `INSERT INTO mention_logs (
       guild_id, channel_id, message_id, user_id, user_name, request, status, parent_id, events, updated_at
     )
     VALUES (
       $1, $2, $3, $4, $5, $6, 'received', $7,
       jsonb_build_array(jsonb_build_object('at', now(), 'event', 'status', 'detail', 'received')),
       now()
     )
     RETURNING id`,
    [guildID, channelID, messageID, userID, userName, request ?? '', parentID]
  )
  return res.rows[0].id
}

// The columns updateMentionLog sets, by the name it is given them under. Only those given (not
// undefined) are changed.
const COLUMNS = {
  status: 'status',
  kind: 'kind',
  request: 'request',
  prompt: 'prompt',
  response: 'response',
  replyMessageID: 'reply_message_id',
  model: 'model',
  promptTokens: 'prompt_tokens',
  cachedTokens: 'cached_tokens',
  outputTokens: 'output_tokens',
  thinkingTokens: 'thinking_tokens',
  geminiCalls: 'gemini_calls',
  context: 'context'
}

// fields: the columns above, and
//   fallbacks: every fallback so far, in order (a list, or one text joined with "; "): those not
//     yet recorded are added
//   blockReason: why Google refused, recorded once
//   followUpMessageIDs: the further messages of the answer, in order
//   aiTranscript: the AI calls so far (aiTranscript.forLog): those not yet saved are added
async function updateMentionLog (id, fields = {}) {
  if (fields.status !== undefined && !STATUSES.includes(fields.status)) throw new Error(`Unknown mention status: ${fields.status}`)
  return inTransaction(async client => {
    const sets = []
    const values = [id]
    for (const [key, column] of Object.entries(COLUMNS)) {
      if (fields[key] === undefined) continue
      values.push(fields[key])
      sets.push(`${column} = $${values.length}`)
    }

    const fallbacks = typeof fields.fallbacks === 'string'
      ? fields.fallbacks.split('; ').filter(Boolean)
      : (Array.isArray(fields.fallbacks) ? fields.fallbacks.filter(Boolean) : [])
    const followUpIDs = Array.isArray(fields.followUpMessageIDs)
      ? fields.followUpMessageIDs.filter(Boolean)
      : []

    const needsExisting = Boolean(fallbacks.length || fields.blockReason || followUpIDs.length)
    let existing = null
    if (needsExisting) {
      existing = (await client.query(
        'SELECT events, block_reason, follow_up_message_ids FROM mention_logs WHERE id = $1 FOR UPDATE',
        [id]
      )).rows[0] || { events: [], block_reason: null, follow_up_message_ids: null }
    }

    const nowIso = new Date().toISOString()
    const appendedEvents = []
    if (fields.status !== undefined) {
      appendedEvents.push({ at: nowIso, event: 'status', detail: String(fields.status) })
      if (fields.status === 'done' || fields.status === 'failed') {
        sets.push('finished_at = now()')
      }
    }

    if (fallbacks.length) {
      const existingEvents = Array.isArray(existing.events) ? existing.events : []
      const existingFallbacks = existingEvents.filter(e => e?.event === 'fallback').map(e => e.detail)
      const freshFallbacks = fallbacks.slice(existingFallbacks.length)
      for (const detail of freshFallbacks) {
        appendedEvents.push({ at: nowIso, event: 'fallback', detail: String(detail) })
      }
      const allFallbacks = [...existingFallbacks, ...freshFallbacks]
      if (allFallbacks.length) {
        values.push(allFallbacks.join('; '))
        sets.push(`fallbacks = $${values.length}`)
      }
    }

    if (fields.blockReason && existing.block_reason !== fields.blockReason) {
      const reason = String(fields.blockReason)
      appendedEvents.push({ at: nowIso, event: 'refused', detail: reason })
      values.push(reason)
      sets.push(`block_reason = $${values.length}`)
    }

    if (followUpIDs.length) {
      const merged = [...(existing.follow_up_message_ids || [])]
      for (const mid of followUpIDs) {
        if (!merged.includes(mid)) merged.push(mid)
      }
      values.push(merged)
      sets.push(`follow_up_message_ids = $${values.length}::text[]`)
    }

    if (appendedEvents.length) {
      values.push(JSON.stringify(appendedEvents))
      sets.push(`events = events || $${values.length}::jsonb`)
    }

    if (sets.length) {
      sets.push('updated_at = now()')
      await client.query(`UPDATE mention_logs SET ${sets.join(', ')} WHERE id = $1`, values)
    }

    if (fields.aiTranscript) await saveTranscript(client, id, toRows(fields.aiTranscript))
  })
}

// A mention logged all at once, as it ended (for a mention not followed along the way).
async function saveMentionLog ({ guildID, channelID, messageID, userID, userName = null, request, repliedToMessageID = null, kind, response, ...rest }) {
  const id = await startMentionLog({ guildID, channelID, messageID, userID, userName, request, repliedToMessageID })
  await updateMentionLog(id, { ...rest, status: kind === 'error' ? 'failed' : 'done', kind, response: response ?? null })
  return id
}

async function inTransaction (work) {
  const client = await pool.getPostgresClient()
  try {
    await client.query('BEGIN')
    const result = await work(client)
    await client.query('COMMIT')
    return result
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {})
    throw e
  } finally {
    client.release()
  }
}

// A mention's conversation: every mention of its thread, from the first, in order.
async function getThread (mentionLogID) {
  const res = await pool.query(
    `SELECT v.* FROM v_mention_threads v
     WHERE v.thread_id = (SELECT thread_id FROM v_mention_threads WHERE mention_log_id = $1)
     ORDER BY v.depth, v.created_at, v.mention_log_id`,
    [mentionLogID]
  )
  return res.rows
}

// The AI calls of a mention (aiTranscript.toRows): each set of system instructions once (kept
// across mentions) and each call with its messages JSONB array. Calls already saved (written while
// the mention was handled) are not saved again: a call's place (seq) does not change.
async function saveTranscript (client, mentionLogID, rows) {
  if (!rows) return
  const saved = Number((await client.query('SELECT count(*) AS n FROM mention_ai_calls WHERE mention_log_id = $1', [mentionLogID])).rows[0].n)
  const calls = rows.calls.filter(call => call.seq >= saved)
  if (!calls.length) return
  const used = new Set(calls.map(call => call.systemHash))
  for (const { hash, text } of rows.systems.filter(system => used.has(system.hash))) {
    await client.query('INSERT INTO mention_ai_systems (hash, text) VALUES ($1, $2) ON CONFLICT (hash) DO NOTHING', [hash, text])
  }
  for (const call of calls) {
    const serializedMessages = (call.messages || []).map(m => ({
      seq: m.seq,
      direction: m.direction,
      turn: m.turn ?? null,
      role: m.role ?? null,
      kind: m.kind,
      name: m.name ?? null,
      content: m.content ?? null
    }))
    await client.query(
      `INSERT INTO mention_ai_calls (
         mention_log_id, seq, called_at, model, purpose, attempts, system_hash, cached_content, tools,
         safety_settings, generation_config, finish_reason, block_reason, safety_ratings, usage, error, messages
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::jsonb)`,
      [
        mentionLogID, call.seq, call.calledAt, call.model, call.purpose, call.attempts || 1, call.systemHash, call.cachedContent, call.tools,
        json(call.safetySettings), json(call.generationConfig), call.finishReason, call.blockReason, json(call.safetyRatings), json(call.usage), call.error,
        JSON.stringify(serializedMessages)
      ]
    )
  }
}

const json = value => value === null || value === undefined ? null : JSON.stringify(value)

// The AI calls of a mention, in order, each with its messages (for tests and tools).
async function getAiCalls (mentionLogID) {
  const calls = (await pool.query('SELECT * FROM v_mention_ai_calls WHERE mention_log_id = $1 ORDER BY seq', [mentionLogID])).rows
  const messages = (await pool.query('SELECT * FROM v_mention_ai_messages WHERE mention_log_id = $1 ORDER BY call_seq, seq', [mentionLogID])).rows
  return calls.map(call => ({ ...call, messages: messages.filter(m => m.call_id === call.call_id) }))
}

async function getMentionLogs (guildID, { limit = 50, userID = null } = {}) {
  const params = [guildID]
  let where = 'guild_id = $1'
  if (userID) {
    params.push(userID)
    where += ` AND user_id = $${params.length}`
  }
  params.push(limit)
  const res = await pool.query(
    `SELECT id, guild_id, channel_id, message_id, reply_message_id, follow_up_message_ids, parent_id,
            status, user_id, user_name, kind, request, prompt, response,
            model, prompt_tokens, cached_tokens, output_tokens, thinking_tokens, gemini_calls,
            block_reason, fallbacks, context, created_at, updated_at, finished_at
     FROM v_mention_logs
     WHERE ${where}
     ORDER BY created_at DESC, id DESC
     LIMIT $${params.length}`,
    params
  )
  return res.rows
}

// What happened while a mention was handled, in order (for tests and tools).
async function getEvents (mentionLogID) {
  const res = await pool.query(
    `SELECT e->>'event' AS event, e->>'detail' AS detail, (e->>'at')::timestamptz AS at
     FROM mention_logs l
     CROSS JOIN LATERAL jsonb_array_elements(l.events) WITH ORDINALITY AS t(e, ord)
     WHERE l.id = $1
     ORDER BY ord`,
    [mentionLogID]
  )
  return res.rows
}

// Who asked the bot to make what is at `path` under /channels/<guild>/: a forum post's thread ID,
// or "channelID/messageID" for a message it wrote into a channel (kind 'message').
async function findPostCreator (guildID, path, kind = 'forum') {
  if (!guildID || !path) return null
  try {
    const { rows } = await pool.query(
      `SELECT user_id FROM mention_logs
       WHERE guild_id = $1 AND kind = $3 AND strpos(response, '/channels/' || $1 || '/' || $2) > 0
       ORDER BY id ASC LIMIT 1`,
      [guildID, path, kind]
    )
    return rows[0]?.user_id || null
  } catch (e) {
    global.logger?.warn?.('Failed to look up forum post creator', e)
    return null
  }
}

// Whether `messageID` is one of the bot's mention/AI replies (the initial reply or a split follow-up).
async function isReplyMessage (guildID, messageID) {
  if (!guildID || !messageID) return false
  try {
    const { rows } = await pool.query(
      `SELECT 1 FROM mention_logs l
       WHERE l.guild_id = $1 AND (
         l.reply_message_id = $2
         OR EXISTS (SELECT 1 FROM mention_log_follow_ups f WHERE f.mention_log_id = l.id AND f.message_id = $2)
       )
       LIMIT 1`,
      [guildID, messageID]
    )
    return rows.length > 0
  } catch (e) {
    global.logger?.warn?.('Failed to check whether message is a mention reply', e)
    return false
  }
}

module.exports = { STATUSES, startMentionLog, updateMentionLog, saveMentionLog, getMentionLogs, getEvents, getAiCalls, getThread, findPostCreator, isReplyMessage }
