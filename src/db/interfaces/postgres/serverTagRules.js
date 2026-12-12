// Postgres storage for per-guild Discord Server Tag (User.primary_guild) watch rules
// (migrations/073_server_tag_rules.sql). Each guild independently defines rules matching
// either an origin guild snowflake (`guild_id`) or displayed tag string (`tag_text`),
// with per-rule enforcement (`role` with randomized delay or `alert` only).
//
// Reads are served from a per-guild 60s cache that also holds a pre-built lookup index of the
// enabled rules (origin guild ID -> rule, lowercased tag -> rule), so the Gateway hot path
// (every MESSAGE_CREATE / GUILD_MEMBER_UPDATE from a tagged user) is an O(1) Map lookup with no
// per-event array copies.
const pool = require('../../clients/postgres')
const { SNOWFLAKE_RE, parseSnowflake, parseBoundedInt, normalizeActor, isBlank } = require('./settingsStore')

const MATCH_TYPES = Object.freeze(['guild_id', 'tag_text'])
const ACTIONS = Object.freeze(['role', 'alert'])
const DEFAULT_DELAY_MIN_SEC = 30
const DEFAULT_DELAY_MAX_SEC = 300
const MAX_DELAY_SEC = 86400
const MAX_NOTE_LEN = 200
const MAX_TAG_TEXT_LEN = 16
const RULES_CACHE_TTL_MS = 60 * 1000
const COLUMNS = `id, guild_id, match_type, match_value, action, role_id,
  delay_min_sec, delay_max_sec, note, enabled, updated_by, created_at, updated_at`

const rulesCache = new Map() // guildID -> { index, expiresAt }

function resetCache (guildID = null) {
  if (guildID) rulesCache.delete(String(guildID))
  else rulesCache.clear()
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

function pick (input, camel, snake, fallback) {
  if (camel in input) return input[camel]
  if (snake in input) return input[snake]
  return fallback
}

function validateRuleInput (input = {}, { existing = null } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { error: 'Invalid rule payload' }
  }

  const matchType = String(pick(input, 'matchType', 'match_type', existing?.matchType ?? 'guild_id')).trim()
  if (!MATCH_TYPES.includes(matchType)) {
    return { error: `matchType must be one of ${MATCH_TYPES.join(', ')}` }
  }

  const matchValue = normalizeMatchValue(matchType, pick(input, 'matchValue', 'match_value', existing?.matchValue))
  if (!matchValue) {
    return {
      error: matchType === 'guild_id'
        ? 'matchValue must be a valid Discord server ID (15-22 digits)'
        : `matchValue must be a 1-${MAX_TAG_TEXT_LEN} character tag string without spaces`
    }
  }

  const action = String(input.action ?? existing?.action ?? 'role').trim()
  if (!ACTIONS.includes(action)) {
    return { error: `action must be one of ${ACTIONS.join(', ')}` }
  }

  // alert rules never carry a role (enforced by the guild_server_tag_rules_role_matches_action CHECK).
  let roleId = null
  if (action === 'role') {
    roleId = parseSnowflake(pick(input, 'roleId', 'role_id', existing?.roleId))
    if (!roleId) {
      return { error: 'roleId must be a valid Discord role ID (15-22 digits) when action is "role"' }
    }
  }

  const delayLimits = { min: 0, max: MAX_DELAY_SEC }
  const minRes = parseBoundedInt(
    pick(input, 'delayMinSec', 'delay_min_sec', undefined),
    existing?.delayMinSec ?? DEFAULT_DELAY_MIN_SEC,
    delayLimits,
    'delayMinSec'
  )
  if (minRes.error) return { error: minRes.error }
  const maxRes = parseBoundedInt(
    pick(input, 'delayMaxSec', 'delay_max_sec', undefined),
    existing?.delayMaxSec ?? DEFAULT_DELAY_MAX_SEC,
    delayLimits,
    'delayMaxSec'
  )
  if (maxRes.error) return { error: maxRes.error }
  if (minRes.value > maxRes.value) {
    return { error: 'delayMinSec must be less than or equal to delayMaxSec' }
  }

  const rawNote = 'note' in input ? input.note : existing?.note
  let note = null
  if (!isBlank(rawNote)) {
    note = String(rawNote).trim()
    if (note.length > MAX_NOTE_LEN) {
      return { error: `note must be at most ${MAX_NOTE_LEN} characters` }
    }
  }

  const enabled = 'enabled' in input ? input.enabled : (existing?.enabled ?? true)
  if (typeof enabled !== 'boolean') {
    return { error: 'enabled must be a boolean' }
  }

  // `createdBy` is accepted as a legacy alias of `updatedBy`.
  const updatedBy = normalizeActor(
    input.updatedBy ?? input.updated_by ?? input.createdBy ?? input.created_by ?? existing?.updatedBy ?? null
  )

  return {
    value: {
      matchType,
      matchValue,
      action,
      roleId,
      delayMinSec: minRes.value,
      delayMaxSec: maxRes.value,
      note,
      enabled,
      updatedBy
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
    updatedBy: r.updated_by || null,
    createdAt: r.created_at ? new Date(r.created_at) : null,
    updatedAt: r.updated_at ? new Date(r.updated_at) : null
  }
}

// Builds the immutable per-guild lookup index from a list of rules.
function buildRuleIndex (rules) {
  const all = Object.freeze(rules.map(r => Object.freeze({ ...r })))
  const enabled = Object.freeze(all.filter(r => r.enabled))
  const byGuildId = new Map()
  const byTag = new Map()
  for (const r of enabled) {
    if (r.matchType === 'guild_id' && !byGuildId.has(r.matchValue)) byGuildId.set(r.matchValue, r)
    if (r.matchType === 'tag_text') {
      const tag = String(r.matchValue).toLowerCase()
      if (!byTag.has(tag)) byTag.set(tag, r)
    }
  }
  return Object.freeze({ all, enabled, byGuildId, byTag })
}

const EMPTY_INDEX = buildRuleIndex([])

async function getRuleIndex (guildID) {
  if (!guildID) return EMPTY_INDEX
  const gId = String(guildID)
  const cached = rulesCache.get(gId)
  if (cached && cached.expiresAt > Date.now()) return cached.index
  const { rows } = await pool.query(
    `SELECT ${COLUMNS} FROM guild_server_tag_rules WHERE guild_id = $1 ORDER BY id ASC`,
    [gId]
  )
  const index = buildRuleIndex(rows.map(rowToRule))
  rulesCache.set(gId, { index, expiresAt: Date.now() + RULES_CACHE_TTL_MS })
  return index
}

// Returns mutable copies (safe for API responses / callers that annotate rules).
async function listRules (guildID, { enabledOnly = false } = {}) {
  const index = await getRuleIndex(guildID)
  return (enabledOnly ? index.enabled : index.all).map(r => ({ ...r }))
}

function validRuleId (guildID, id) {
  const numId = Number(id)
  return guildID && Number.isInteger(numId) && numId > 0 ? numId : null
}

async function getRuleById (guildID, id) {
  const numId = validRuleId(guildID, id)
  if (!numId) return null
  const { rows } = await pool.query(
    `SELECT ${COLUMNS} FROM guild_server_tag_rules WHERE guild_id = $1 AND id = $2`,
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
  await require('./read').getGuild(gId)
  const { rows } = await pool.query(
    `INSERT INTO guild_server_tag_rules
       (guild_id, match_type, match_value, action, role_id, delay_min_sec, delay_max_sec, note, enabled, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (guild_id, match_type, match_value) DO UPDATE SET
       action = EXCLUDED.action,
       role_id = EXCLUDED.role_id,
       delay_min_sec = EXCLUDED.delay_min_sec,
       delay_max_sec = EXCLUDED.delay_max_sec,
       note = EXCLUDED.note,
       enabled = EXCLUDED.enabled,
       updated_by = COALESCE(EXCLUDED.updated_by, guild_server_tag_rules.updated_by),
       updated_at = now()
     RETURNING ${COLUMNS}`,
    [gId, v.matchType, v.matchValue, v.action, v.roleId, v.delayMinSec, v.delayMaxSec, v.note, v.enabled, v.updatedBy]
  )
  resetCache(gId)
  return rowToRule(rows[0])
}

async function updateRule (guildID, id, patch = {}) {
  const numId = validRuleId(guildID, id)
  if (!numId) throw Object.assign(new Error('Invalid rule ID'), { status: 400 })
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
           updated_by = COALESCE($11, updated_by),
           updated_at = now()
       WHERE guild_id = $1 AND id = $2
       RETURNING ${COLUMNS}`,
      [gId, numId, v.matchType, v.matchValue, v.action, v.roleId, v.delayMinSec, v.delayMaxSec, v.note, v.enabled, v.updatedBy]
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
  const numId = validRuleId(guildID, id)
  if (!numId) return null
  const gId = String(guildID)
  const { rows } = await pool.query(
    `DELETE FROM guild_server_tag_rules WHERE guild_id = $1 AND id = $2 RETURNING ${COLUMNS}`,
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
     RETURNING ${COLUMNS}`,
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
  parseRoleId: parseSnowflake,
  normalizeMatchValue,
  validateRuleInput,
  buildRuleIndex,
  resetCache,
  getRuleIndex,
  listRules,
  getRuleById,
  upsertRule,
  updateRule,
  deleteRule,
  deleteRuleByMatch
}
