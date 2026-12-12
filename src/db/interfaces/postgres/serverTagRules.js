// Postgres storage for per-guild Discord Server Tag (User.primary_guild) watch rules
// (migrations/073_server_tag_rules.sql). Each guild independently defines rules matching
// either an origin guild snowflake (`guild_id`) or displayed tag string (`tag_text`),
// with per-rule enforcement (`role` with randomized delay or `alert` only).
const pool = require('../../clients/postgres')

const MATCH_TYPES = Object.freeze(['guild_id', 'tag_text'])
const ACTIONS = Object.freeze(['role', 'alert'])
const DEFAULT_DELAY_MIN_SEC = 30
const DEFAULT_DELAY_MAX_SEC = 300
const MAX_DELAY_SEC = 86400
const MAX_NOTE_LEN = 200
const MAX_TAG_TEXT_LEN = 16
const SNOWFLAKE_RE = /^\d{15,22}$/
const RULES_CACHE_TTL_MS = 60 * 1000

const rulesCache = new Map() // guildID -> { rules, expiresAt }

async function ensureGuild (guildID) {
  await require('./read').getGuild(guildID)
}

function resetCache (guildID = null) {
  if (guildID) rulesCache.delete(String(guildID))
  else rulesCache.clear()
}

function parseRoleId (raw) {
  if (raw === undefined || raw === null) return null
  const s = String(raw).trim()
  if (!s) return null
  const match = s.match(/^(?:<@&)?(\d{15,22})>?$/)
  return match ? match[1] : null
}

function hasControlOrSpace (s) {
  if (/\s/.test(s)) return true
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i)
    if (code < 32 || code === 127) return true
  }
  return false
}

function normalizeMatchValue (matchType, rawValue) {
  const s = String(rawValue ?? '').trim()
  if (!s) return null
  if (matchType === 'guild_id') {
    return SNOWFLAKE_RE.test(s) ? s : null
  }
  if (matchType === 'tag_text') {
    if (s.length > MAX_TAG_TEXT_LEN || hasControlOrSpace(s)) return null
    return s.toLowerCase()
  }
  return null
}

function parseDelayInt (raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return { value: fallback }
  const n = Number(raw)
  if (!Number.isInteger(n) || n < 0 || n > MAX_DELAY_SEC) {
    return { error: `delay must be an integer between 0 and ${MAX_DELAY_SEC}` }
  }
  return { value: n }
}

function validateRuleInput (input = {}, { existing = null } = {}) {
  if (!input || typeof input !== 'object') {
    return { error: 'Invalid rule payload' }
  }

  const rawMatchType = input.matchType ?? input.match_type ?? existing?.matchType ?? 'guild_id'
  const matchType = String(rawMatchType).trim()
  if (!MATCH_TYPES.includes(matchType)) {
    return { error: `matchType must be one of ${MATCH_TYPES.join(', ')}` }
  }

  const rawMatchValue = input.matchValue ?? input.match_value ?? existing?.matchValue
  const matchValue = normalizeMatchValue(matchType, rawMatchValue)
  if (!matchValue) {
    return {
      error: matchType === 'guild_id'
        ? 'matchValue must be a valid Discord server ID (15-22 digits)'
        : `matchValue must be a 1-${MAX_TAG_TEXT_LEN} character tag string without spaces`
    }
  }

  const rawAction = input.action ?? existing?.action ?? 'role'
  const action = String(rawAction).trim()
  if (!ACTIONS.includes(action)) {
    return { error: `action must be one of ${ACTIONS.join(', ')}` }
  }

  const hasRoleField = 'roleId' in input || 'role_id' in input
  const rawRole = hasRoleField ? (input.roleId ?? input.role_id) : existing?.roleId
  let roleId = null
  if (action === 'role') {
    roleId = parseRoleId(rawRole)
    if (!roleId) {
      return { error: 'roleId must be a valid Discord role ID (15-22 digits) when action is "role"' }
    }
  } else if (rawRole !== undefined && rawRole !== null && String(rawRole).trim() !== '') {
    roleId = null
  }

  const minRes = parseDelayInt(
    input.delayMinSec ?? input.delay_min_sec,
    existing?.delayMinSec ?? DEFAULT_DELAY_MIN_SEC
  )
  if (minRes.error) return { error: `delayMinSec: ${minRes.error}` }

  const maxRes = parseDelayInt(
    input.delayMaxSec ?? input.delay_max_sec,
    existing?.delayMaxSec ?? DEFAULT_DELAY_MAX_SEC
  )
  if (maxRes.error) return { error: `delayMaxSec: ${maxRes.error}` }

  if (minRes.value > maxRes.value) {
    return { error: 'delayMinSec must be less than or equal to delayMaxSec' }
  }

  const hasNoteField = 'note' in input
  const rawNote = hasNoteField ? input.note : existing?.note
  let note = null
  if (rawNote !== undefined && rawNote !== null) {
    const trimmed = String(rawNote).trim()
    if (trimmed.length > MAX_NOTE_LEN) {
      return { error: `note must be at most ${MAX_NOTE_LEN} characters` }
    }
    note = trimmed || null
  }

  const rawEnabled = 'enabled' in input ? input.enabled : (existing?.enabled ?? true)
  if (typeof rawEnabled !== 'boolean') {
    return { error: 'enabled must be a boolean' }
  }

  const rawCreatedBy = input.createdBy ?? input.created_by ?? existing?.createdBy ?? null
  const createdBy = rawCreatedBy ? String(rawCreatedBy).trim().slice(0, 64) : null

  return {
    value: {
      matchType,
      matchValue,
      action,
      roleId,
      delayMinSec: minRes.value,
      delayMaxSec: maxRes.value,
      note,
      enabled: rawEnabled,
      createdBy
    }
  }
}

function rowToRule (r) {
  if (!r) return null
  return {
    id: Number(r.id),
    guildID: r.guild_id,
    matchType: r.match_type,
    matchValue: r.match_value,
    action: r.action,
    roleId: r.role_id || null,
    delayMinSec: Number(r.delay_min_sec),
    delayMaxSec: Number(r.delay_max_sec),
    note: r.note || null,
    enabled: Boolean(r.enabled),
    createdBy: r.created_by || null,
    createdAt: r.created_at ? new Date(r.created_at) : null,
    updatedAt: r.updated_at ? new Date(r.updated_at) : null
  }
}

async function listRules (guildID, { enabledOnly = false } = {}) {
  if (!guildID) return []
  const gId = String(guildID)
  const cached = rulesCache.get(gId)
  let all
  if (cached && cached.expiresAt > Date.now()) {
    all = cached.rules
  } else {
    const { rows } = await pool.query(
      `SELECT id, guild_id, match_type, match_value, action, role_id,
              delay_min_sec, delay_max_sec, note, enabled, created_by, created_at, updated_at
       FROM guild_server_tag_rules
       WHERE guild_id = $1
       ORDER BY id ASC`,
      [gId]
    )
    all = rows.map(rowToRule)
    rulesCache.set(gId, { rules: all, expiresAt: Date.now() + RULES_CACHE_TTL_MS })
  }
  const list = enabledOnly ? all.filter(r => r.enabled) : all
  return list.map(r => ({ ...r }))
}

async function getRuleById (guildID, id) {
  const numId = Number(id)
  if (!guildID || !Number.isInteger(numId) || numId <= 0) return null
  const { rows } = await pool.query(
    `SELECT id, guild_id, match_type, match_value, action, role_id,
            delay_min_sec, delay_max_sec, note, enabled, created_by, created_at, updated_at
     FROM guild_server_tag_rules
     WHERE guild_id = $1 AND id = $2`,
    [String(guildID), numId]
  )
  return rowToRule(rows[0])
}

async function upsertRule (guildID, input = {}) {
  if (!guildID) throw Object.assign(new Error('guildID is required'), { status: 400 })
  const validated = validateRuleInput(input)
  if (validated.error) throw Object.assign(new Error(validated.error), { status: 400 })
  const v = validated.value
  const gId = String(guildID)
  await ensureGuild(gId)
  const { rows } = await pool.query(
    `INSERT INTO guild_server_tag_rules
       (guild_id, match_type, match_value, action, role_id, delay_min_sec, delay_max_sec, note, enabled, created_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now())
     ON CONFLICT (guild_id, match_type, match_value) DO UPDATE SET
       action = EXCLUDED.action,
       role_id = EXCLUDED.role_id,
       delay_min_sec = EXCLUDED.delay_min_sec,
       delay_max_sec = EXCLUDED.delay_max_sec,
       note = EXCLUDED.note,
       enabled = EXCLUDED.enabled,
       created_by = COALESCE(EXCLUDED.created_by, guild_server_tag_rules.created_by),
       updated_at = now()
     RETURNING id, guild_id, match_type, match_value, action, role_id,
               delay_min_sec, delay_max_sec, note, enabled, created_by, created_at, updated_at`,
    [gId, v.matchType, v.matchValue, v.action, v.roleId, v.delayMinSec, v.delayMaxSec, v.note, v.enabled, v.createdBy]
  )
  resetCache(gId)
  return rowToRule(rows[0])
}

async function updateRule (guildID, id, patch = {}) {
  const numId = Number(id)
  if (!guildID || !Number.isInteger(numId) || numId <= 0) {
    throw Object.assign(new Error('Invalid rule ID'), { status: 400 })
  }
  const gId = String(guildID)
  const existing = await getRuleById(gId, numId)
  if (!existing) return null

  const validated = validateRuleInput(patch, { existing })
  if (validated.error) throw Object.assign(new Error(validated.error), { status: 400 })
  const v = validated.value

  try {
    const { rows } = await pool.query(
      `UPDATE guild_server_tag_rules
       SET match_type = $3,
           match_value = $4,
           action = $5,
           role_id = $6,
           delay_min_sec = $7,
           delay_max_sec = $8,
           note = $9,
           enabled = $10,
           created_by = COALESCE($11, created_by),
           updated_at = now()
       WHERE guild_id = $1 AND id = $2
       RETURNING id, guild_id, match_type, match_value, action, role_id,
                 delay_min_sec, delay_max_sec, note, enabled, created_by, created_at, updated_at`,
      [gId, numId, v.matchType, v.matchValue, v.action, v.roleId, v.delayMinSec, v.delayMaxSec, v.note, v.enabled, v.createdBy]
    )
    resetCache(gId)
    return rowToRule(rows[0])
  } catch (err) {
    if (err?.code === '23505') {
      throw Object.assign(new Error('A rule with the same matchType and matchValue already exists in this server'), { status: 409 })
    }
    throw err
  }
}

async function deleteRule (guildID, id) {
  const numId = Number(id)
  if (!guildID || !Number.isInteger(numId) || numId <= 0) return null
  const gId = String(guildID)
  const { rows } = await pool.query(
    `DELETE FROM guild_server_tag_rules
     WHERE guild_id = $1 AND id = $2
     RETURNING id, guild_id, match_type, match_value, action, role_id,
               delay_min_sec, delay_max_sec, note, enabled, created_by, created_at, updated_at`,
    [gId, numId]
  )
  resetCache(gId)
  return rowToRule(rows[0])
}

async function deleteRuleByMatch (guildID, matchType, matchValue) {
  if (!guildID || !MATCH_TYPES.includes(matchType)) return null
  const normalized = normalizeMatchValue(matchType, matchValue)
  if (!normalized) return null
  const gId = String(guildID)
  const { rows } = await pool.query(
    `DELETE FROM guild_server_tag_rules
     WHERE guild_id = $1 AND match_type = $2 AND match_value = $3
     RETURNING id, guild_id, match_type, match_value, action, role_id,
               delay_min_sec, delay_max_sec, note, enabled, created_by, created_at, updated_at`,
    [gId, matchType, normalized]
  )
  resetCache(gId)
  return rowToRule(rows[0])
}

module.exports = {
  MATCH_TYPES,
  ACTIONS,
  DEFAULT_DELAY_MIN_SEC,
  DEFAULT_DELAY_MAX_SEC,
  MAX_DELAY_SEC,
  MAX_NOTE_LEN,
  MAX_TAG_TEXT_LEN,
  SNOWFLAKE_RE,
  parseRoleId,
  normalizeMatchValue,
  validateRuleInput,
  resetCache,
  listRules,
  getRuleById,
  upsertRule,
  updateRule,
  deleteRule,
  deleteRuleByMatch
}
