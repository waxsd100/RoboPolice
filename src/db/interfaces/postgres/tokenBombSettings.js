// Postgres storage for per-guild Token Bombing Raid defense settings
// (migrations/074_token_bomb_guard.sql). Provides validated per-guild configuration,
// sensible defaults (zero hardcoded IDs), and a 60s TTL cache invalidated across
// workers via guildSettingsUpdated IPC.
const pool = require('../../clients/postgres')

const ACTIONS = Object.freeze(['delete_only', 'delete_timeout', 'delete_role', 'delete_kick', 'delete_ban'])
const BURST_ACTIONS = Object.freeze(['none', 'timeout', 'kick', 'ban'])
const SNOWFLAKE_RE = /^\d{15,22}$/
const CACHE_TTL_MS = 60 * 1000

const LIMITS = Object.freeze({
  timeoutSec: { min: 60, max: 2419200 },
  banDeleteSec: { min: 0, max: 604800 },
  burstThreshold: { min: 2, max: 50 },
  burstWindowSec: { min: 10, max: 3600 }
})

const cache = new Map() // guildID -> { value, expiresAt }

function defaultSettings (guildID = null) {
  return {
    guildID: guildID ? String(guildID) : null,
    enabled: process.env.TOKEN_BOMB_GUARD_DEFAULT !== 'false',
    action: 'delete_timeout',
    roleId: null,
    timeoutSec: 86400,
    banDeleteSec: 3600,
    burstThreshold: 3,
    burstWindowSec: 60,
    burstAction: 'timeout',
    pauseInvitesOnBurst: true,
    scanAttachments: true,
    notifyUserDm: true,
    exemptModerators: true,
    automodRuleId: null,
    updatedBy: null,
    updatedAt: null,
    isDefault: true
  }
}

async function ensureGuild (guildID) {
  await require('./read').getGuild(guildID)
}

function resetCache (guildID = null) {
  if (guildID) cache.delete(String(guildID))
  else cache.clear()
}

function parseRoleId (raw) {
  if (raw === undefined || raw === null) return null
  const s = String(raw).trim()
  if (!s) return null
  const m = s.match(/^(?:<@&)?(\d{15,22})>?$/)
  return m ? m[1] : null
}

function parseBoundedInt (raw, fallback, { min, max }, name) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return { value: fallback }
  const n = Number(raw)
  if (!Number.isInteger(n) || n < min || n > max) {
    return { error: `${name} must be an integer between ${min} and ${max}` }
  }
  return { value: n }
}

function parseBool (raw, fallback, name) {
  if (raw === undefined) return { value: fallback }
  if (typeof raw !== 'boolean') return { error: `${name} must be a boolean` }
  return { value: raw }
}

function validateSettingsInput (input = {}, { existing = null } = {}) {
  if (!input || typeof input !== 'object') {
    return { error: 'Invalid token bomb settings payload' }
  }
  const base = existing || defaultSettings()

  const enabledRes = parseBool(input.enabled, base.enabled, 'enabled')
  if (enabledRes.error) return { error: enabledRes.error }

  const rawAction = input.action ?? base.action
  const action = String(rawAction).trim()
  if (!ACTIONS.includes(action)) {
    return { error: `action must be one of ${ACTIONS.join(', ')}` }
  }

  const hasRole = 'roleId' in input || 'role_id' in input
  const rawRole = hasRole ? (input.roleId ?? input.role_id) : base.roleId
  let roleId = null
  if (action === 'delete_role') {
    roleId = parseRoleId(rawRole)
    if (!roleId) {
      return { error: 'roleId must be a valid Discord role ID (15-22 digits) when action is "delete_role"' }
    }
  } else if (rawRole !== undefined && rawRole !== null && String(rawRole).trim() !== '') {
    const parsed = parseRoleId(rawRole)
    if (!parsed) return { error: 'roleId must be empty or a valid Discord role ID (15-22 digits)' }
    roleId = parsed
  }

  const timeoutRes = parseBoundedInt(input.timeoutSec ?? input.timeout_sec, base.timeoutSec, LIMITS.timeoutSec, 'timeoutSec')
  if (timeoutRes.error) return { error: timeoutRes.error }

  const banDelRes = parseBoundedInt(input.banDeleteSec ?? input.ban_delete_sec, base.banDeleteSec, LIMITS.banDeleteSec, 'banDeleteSec')
  if (banDelRes.error) return { error: banDelRes.error }

  const threshRes = parseBoundedInt(input.burstThreshold ?? input.burst_threshold, base.burstThreshold, LIMITS.burstThreshold, 'burstThreshold')
  if (threshRes.error) return { error: threshRes.error }

  const winRes = parseBoundedInt(input.burstWindowSec ?? input.burst_window_sec, base.burstWindowSec, LIMITS.burstWindowSec, 'burstWindowSec')
  if (winRes.error) return { error: winRes.error }

  const rawBurstAction = input.burstAction ?? input.burst_action ?? base.burstAction
  const burstAction = String(rawBurstAction).trim()
  if (!BURST_ACTIONS.includes(burstAction)) {
    return { error: `burstAction must be one of ${BURST_ACTIONS.join(', ')}` }
  }

  const pauseRes = parseBool(input.pauseInvitesOnBurst ?? input.pause_invites_on_burst, base.pauseInvitesOnBurst, 'pauseInvitesOnBurst')
  if (pauseRes.error) return { error: pauseRes.error }

  const attachRes = parseBool(input.scanAttachments ?? input.scan_attachments, base.scanAttachments, 'scanAttachments')
  if (attachRes.error) return { error: attachRes.error }

  const dmRes = parseBool(input.notifyUserDm ?? input.notify_user_dm, base.notifyUserDm, 'notifyUserDm')
  if (dmRes.error) return { error: dmRes.error }

  const exemptRes = parseBool(input.exemptModerators ?? input.exempt_moderators, base.exemptModerators, 'exemptModerators')
  if (exemptRes.error) return { error: exemptRes.error }

  const hasAutomod = 'automodRuleId' in input || 'automod_rule_id' in input
  const rawAutomod = hasAutomod ? (input.automodRuleId ?? input.automod_rule_id) : base.automodRuleId
  let automodRuleId = null
  if (rawAutomod !== undefined && rawAutomod !== null && String(rawAutomod).trim() !== '') {
    const s = String(rawAutomod).trim()
    if (!SNOWFLAKE_RE.test(s)) return { error: 'automodRuleId must be a valid Discord snowflake' }
    automodRuleId = s
  }

  const rawUpdatedBy = input.updatedBy ?? input.updated_by ?? base.updatedBy ?? null
  const updatedBy = rawUpdatedBy ? String(rawUpdatedBy).trim().slice(0, 64) : null

  return {
    value: {
      enabled: enabledRes.value,
      action,
      roleId,
      timeoutSec: timeoutRes.value,
      banDeleteSec: banDelRes.value,
      burstThreshold: threshRes.value,
      burstWindowSec: winRes.value,
      burstAction,
      pauseInvitesOnBurst: pauseRes.value,
      scanAttachments: attachRes.value,
      notifyUserDm: dmRes.value,
      exemptModerators: exemptRes.value,
      automodRuleId,
      updatedBy
    }
  }
}

function rowToSettings (r) {
  if (!r) return null
  return {
    guildID: r.guild_id,
    enabled: Boolean(r.enabled),
    action: r.action,
    roleId: r.role_id || null,
    timeoutSec: Number(r.timeout_sec),
    banDeleteSec: Number(r.ban_delete_sec),
    burstThreshold: Number(r.burst_threshold),
    burstWindowSec: Number(r.burst_window_sec),
    burstAction: r.burst_action,
    pauseInvitesOnBurst: Boolean(r.pause_invites_on_burst),
    scanAttachments: Boolean(r.scan_attachments),
    notifyUserDm: Boolean(r.notify_user_dm),
    exemptModerators: Boolean(r.exempt_moderators),
    automodRuleId: r.automod_rule_id || null,
    updatedBy: r.updated_by || null,
    updatedAt: r.updated_at ? new Date(r.updated_at) : null,
    isDefault: false
  }
}

async function getSettings (guildID) {
  if (!guildID) return defaultSettings(null)
  const gId = String(guildID)
  const cached = cache.get(gId)
  if (cached && cached.expiresAt > Date.now()) return { ...cached.value }
  const { rows } = await pool.query(
    `SELECT guild_id, enabled, action, role_id, timeout_sec, ban_delete_sec,
            burst_threshold, burst_window_sec, burst_action, pause_invites_on_burst,
            scan_attachments, notify_user_dm, exempt_moderators, automod_rule_id,
            updated_by, updated_at
     FROM guild_token_bomb_settings
     WHERE guild_id = $1`,
    [gId]
  )
  const value = rows[0] ? rowToSettings(rows[0]) : defaultSettings(gId)
  cache.set(gId, { value, expiresAt: Date.now() + CACHE_TTL_MS })
  return { ...value }
}

async function upsertSettings (guildID, patch = {}) {
  if (!guildID) throw Object.assign(new Error('guildID is required'), { status: 400 })
  const gId = String(guildID)
  const existing = await getSettings(gId)
  const validated = validateSettingsInput(patch, { existing })
  if (validated.error) throw Object.assign(new Error(validated.error), { status: 400 })
  const v = validated.value
  await ensureGuild(gId)
  const { rows } = await pool.query(
    `INSERT INTO guild_token_bomb_settings
       (guild_id, enabled, action, role_id, timeout_sec, ban_delete_sec,
        burst_threshold, burst_window_sec, burst_action, pause_invites_on_burst,
        scan_attachments, notify_user_dm, exempt_moderators, automod_rule_id,
        updated_by, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, now())
     ON CONFLICT (guild_id) DO UPDATE SET
       enabled = EXCLUDED.enabled,
       action = EXCLUDED.action,
       role_id = EXCLUDED.role_id,
       timeout_sec = EXCLUDED.timeout_sec,
       ban_delete_sec = EXCLUDED.ban_delete_sec,
       burst_threshold = EXCLUDED.burst_threshold,
       burst_window_sec = EXCLUDED.burst_window_sec,
       burst_action = EXCLUDED.burst_action,
       pause_invites_on_burst = EXCLUDED.pause_invites_on_burst,
       scan_attachments = EXCLUDED.scan_attachments,
       notify_user_dm = EXCLUDED.notify_user_dm,
       exempt_moderators = EXCLUDED.exempt_moderators,
       automod_rule_id = EXCLUDED.automod_rule_id,
       updated_by = COALESCE(EXCLUDED.updated_by, guild_token_bomb_settings.updated_by),
       updated_at = now()
     RETURNING guild_id, enabled, action, role_id, timeout_sec, ban_delete_sec,
               burst_threshold, burst_window_sec, burst_action, pause_invites_on_burst,
               scan_attachments, notify_user_dm, exempt_moderators, automod_rule_id,
               updated_by, updated_at`,
    [
      gId, v.enabled, v.action, v.roleId, v.timeoutSec, v.banDeleteSec,
      v.burstThreshold, v.burstWindowSec, v.burstAction, v.pauseInvitesOnBurst,
      v.scanAttachments, v.notifyUserDm, v.exemptModerators, v.automodRuleId,
      v.updatedBy
    ]
  )
  const saved = rowToSettings(rows[0])
  cache.set(gId, { value: saved, expiresAt: Date.now() + CACHE_TTL_MS })
  return { ...saved }
}

async function setAutomodRuleId (guildID, ruleId, updatedBy = null) {
  return upsertSettings(guildID, { automodRuleId: ruleId || null, updatedBy })
}

module.exports = {
  ACTIONS,
  BURST_ACTIONS,
  LIMITS,
  SNOWFLAKE_RE,
  defaultSettings,
  parseRoleId,
  validateSettingsInput,
  resetCache,
  getSettings,
  upsertSettings,
  setAutomodRuleId
}
