// Postgres storage for per-guild comprehensive Security Shield settings
// (migrations/075_security_shield.sql). Covers deleted-log image redaction,
// cross-channel spam containment, dangerous executable attachments, user-installed
// external app burst defense, edit-trap alerts, mass-join raid invite auto-pause,
// webhook abuse containment, thread/poll flood containment, and graduated Trust Role
// auto-promotion. Strictly non-destructive (no automatic kick/ban).
const pool = require('../../clients/postgres')

const CROSS_CHANNEL_ACTIONS = Object.freeze(['delete_only', 'delete_timeout', 'delete_role'])
const SNOWFLAKE_RE = /^\d{15,22}$/
const CACHE_TTL_MS = 60 * 1000

const LIMITS = Object.freeze({
  crossChannelThreshold: { min: 2, max: 20 },
  crossChannelWindowSec: { min: 5, max: 300 },
  externalAppThreshold: { min: 2, max: 20 },
  externalAppWindowSec: { min: 5, max: 300 },
  editTrapMinAgeSec: { min: 30, max: 86400 },
  joinRaidThreshold: { min: 3, max: 200 },
  joinRaidWindowSec: { min: 5, max: 600 },
  webhookBurstThreshold: { min: 3, max: 50 },
  webhookBurstWindowSec: { min: 3, max: 120 },
  threadPollThreshold: { min: 2, max: 30 },
  threadPollWindowSec: { min: 5, max: 300 },
  timeoutSec: { min: 60, max: 2419200 },
  trustMinMemberDays: { min: 0, max: 365 },
  trustMinAccountDays: { min: 0, max: 3650 },
  trustMinMessages: { min: 1, max: 10000 }
})

const cache = new Map() // guildID -> { value, expiresAt }

function defaultSettings (guildID = null) {
  return {
    guildID: guildID ? String(guildID) : null,
    redactDeleteLogImages: true,
    crossChannelSpamEnabled: true,
    crossChannelThreshold: 3,
    crossChannelWindowSec: 15,
    crossChannelAction: 'delete_timeout',
    dangerousAttachmentEnabled: true,
    externalAppGuardEnabled: true,
    externalAppThreshold: 3,
    externalAppWindowSec: 15,
    editTrapAlertEnabled: true,
    editTrapMinAgeSec: 300,
    joinRaidEnabled: true,
    joinRaidThreshold: 10,
    joinRaidWindowSec: 30,
    joinRaidPauseInvites: true,
    webhookGuardEnabled: true,
    webhookBurstThreshold: 5,
    webhookBurstWindowSec: 10,
    webhookAutoDelete: false,
    threadPollGuardEnabled: true,
    threadPollThreshold: 4,
    threadPollWindowSec: 30,
    punishRoleId: null,
    timeoutSec: 3600,
    trustRoleEnabled: false,
    trustRoleId: null,
    trustMinMemberDays: 3,
    trustMinAccountDays: 7,
    trustMinMessages: 10,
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
    return { error: 'Invalid security shield settings payload' }
  }
  const base = existing || defaultSettings()

  const boolFields = [
    ['redactDeleteLogImages', 'redact_delete_log_images'],
    ['crossChannelSpamEnabled', 'cross_channel_spam_enabled'],
    ['dangerousAttachmentEnabled', 'dangerous_attachment_enabled'],
    ['externalAppGuardEnabled', 'external_app_guard_enabled'],
    ['editTrapAlertEnabled', 'edit_trap_alert_enabled'],
    ['joinRaidEnabled', 'join_raid_enabled'],
    ['joinRaidPauseInvites', 'join_raid_pause_invites'],
    ['webhookGuardEnabled', 'webhook_guard_enabled'],
    ['webhookAutoDelete', 'webhook_auto_delete'],
    ['threadPollGuardEnabled', 'thread_poll_guard_enabled'],
    ['trustRoleEnabled', 'trust_role_enabled']
  ]
  const value = {}
  for (const [camel, snake] of boolFields) {
    const raw = camel in input ? input[camel] : (snake in input ? input[snake] : undefined)
    const res = parseBool(raw, base[camel], camel)
    if (res.error) return { error: res.error }
    value[camel] = res.value
  }

  const intFields = [
    ['crossChannelThreshold', 'cross_channel_threshold'],
    ['crossChannelWindowSec', 'cross_channel_window_sec'],
    ['externalAppThreshold', 'external_app_threshold'],
    ['externalAppWindowSec', 'external_app_window_sec'],
    ['editTrapMinAgeSec', 'edit_trap_min_age_sec'],
    ['joinRaidThreshold', 'join_raid_threshold'],
    ['joinRaidWindowSec', 'join_raid_window_sec'],
    ['webhookBurstThreshold', 'webhook_burst_threshold'],
    ['webhookBurstWindowSec', 'webhook_burst_window_sec'],
    ['threadPollThreshold', 'thread_poll_threshold'],
    ['threadPollWindowSec', 'thread_poll_window_sec'],
    ['timeoutSec', 'timeout_sec'],
    ['trustMinMemberDays', 'trust_min_member_days'],
    ['trustMinAccountDays', 'trust_min_account_days'],
    ['trustMinMessages', 'trust_min_messages']
  ]
  for (const [camel, snake] of intFields) {
    const raw = camel in input ? input[camel] : (snake in input ? input[snake] : undefined)
    const res = parseBoundedInt(raw, base[camel], LIMITS[camel], camel)
    if (res.error) return { error: res.error }
    value[camel] = res.value
  }

  const rawAction = input.crossChannelAction ?? input.cross_channel_action ?? base.crossChannelAction
  const crossChannelAction = String(rawAction).trim()
  if (!CROSS_CHANNEL_ACTIONS.includes(crossChannelAction)) {
    return { error: `crossChannelAction must be one of ${CROSS_CHANNEL_ACTIONS.join(', ')}` }
  }
  value.crossChannelAction = crossChannelAction

  const hasPunishRole = 'punishRoleId' in input || 'punish_role_id' in input
  const rawPunishRole = hasPunishRole ? (input.punishRoleId ?? input.punish_role_id) : base.punishRoleId
  let punishRoleId = null
  if (rawPunishRole !== undefined && rawPunishRole !== null && String(rawPunishRole).trim() !== '') {
    punishRoleId = parseRoleId(rawPunishRole)
    if (!punishRoleId) return { error: 'punishRoleId must be a valid Discord role ID (15-22 digits)' }
  }
  if (crossChannelAction === 'delete_role' && !punishRoleId) {
    return { error: 'punishRoleId is required when crossChannelAction is "delete_role"' }
  }
  value.punishRoleId = punishRoleId

  const hasTrustRole = 'trustRoleId' in input || 'trust_role_id' in input
  const rawTrustRole = hasTrustRole ? (input.trustRoleId ?? input.trust_role_id) : base.trustRoleId
  let trustRoleId = null
  if (rawTrustRole !== undefined && rawTrustRole !== null && String(rawTrustRole).trim() !== '') {
    trustRoleId = parseRoleId(rawTrustRole)
    if (!trustRoleId) return { error: 'trustRoleId must be a valid Discord role ID (15-22 digits)' }
  }
  if (value.trustRoleEnabled && !trustRoleId) {
    return { error: 'trustRoleId is required when trustRoleEnabled is true' }
  }
  value.trustRoleId = trustRoleId

  const rawUpdatedBy = input.updatedBy ?? input.updated_by ?? base.updatedBy ?? null
  value.updatedBy = rawUpdatedBy ? String(rawUpdatedBy).trim().slice(0, 64) : null

  return { value }
}

function rowToSettings (r) {
  if (!r) return null
  return {
    guildID: r.guild_id,
    redactDeleteLogImages: Boolean(r.redact_delete_log_images),
    crossChannelSpamEnabled: Boolean(r.cross_channel_spam_enabled),
    crossChannelThreshold: Number(r.cross_channel_threshold),
    crossChannelWindowSec: Number(r.cross_channel_window_sec),
    crossChannelAction: r.cross_channel_action,
    dangerousAttachmentEnabled: Boolean(r.dangerous_attachment_enabled),
    externalAppGuardEnabled: Boolean(r.external_app_guard_enabled),
    externalAppThreshold: Number(r.external_app_threshold),
    externalAppWindowSec: Number(r.external_app_window_sec),
    editTrapAlertEnabled: Boolean(r.edit_trap_alert_enabled),
    editTrapMinAgeSec: Number(r.edit_trap_min_age_sec),
    joinRaidEnabled: Boolean(r.join_raid_enabled),
    joinRaidThreshold: Number(r.join_raid_threshold),
    joinRaidWindowSec: Number(r.join_raid_window_sec),
    joinRaidPauseInvites: Boolean(r.join_raid_pause_invites),
    webhookGuardEnabled: Boolean(r.webhook_guard_enabled),
    webhookBurstThreshold: Number(r.webhook_burst_threshold),
    webhookBurstWindowSec: Number(r.webhook_burst_window_sec),
    webhookAutoDelete: Boolean(r.webhook_auto_delete),
    threadPollGuardEnabled: Boolean(r.thread_poll_guard_enabled),
    threadPollThreshold: Number(r.thread_poll_threshold),
    threadPollWindowSec: Number(r.thread_poll_window_sec),
    punishRoleId: r.punish_role_id || null,
    timeoutSec: Number(r.timeout_sec),
    trustRoleEnabled: Boolean(r.trust_role_enabled),
    trustRoleId: r.trust_role_id || null,
    trustMinMemberDays: Number(r.trust_min_member_days),
    trustMinAccountDays: Number(r.trust_min_account_days),
    trustMinMessages: Number(r.trust_min_messages),
    updatedBy: r.updated_by || null,
    updatedAt: r.updated_at ? new Date(r.updated_at) : null,
    isDefault: false
  }
}

const SELECT_COLS = `guild_id, redact_delete_log_images, cross_channel_spam_enabled,
  cross_channel_threshold, cross_channel_window_sec, cross_channel_action,
  dangerous_attachment_enabled, external_app_guard_enabled, external_app_threshold,
  external_app_window_sec, edit_trap_alert_enabled, edit_trap_min_age_sec,
  join_raid_enabled, join_raid_threshold, join_raid_window_sec, join_raid_pause_invites,
  webhook_guard_enabled, webhook_burst_threshold, webhook_burst_window_sec, webhook_auto_delete,
  thread_poll_guard_enabled, thread_poll_threshold, thread_poll_window_sec,
  punish_role_id, timeout_sec, trust_role_enabled, trust_role_id,
  trust_min_member_days, trust_min_account_days, trust_min_messages,
  updated_by, updated_at`

async function getSettings (guildID) {
  if (!guildID) return defaultSettings(null)
  const gId = String(guildID)
  const cached = cache.get(gId)
  if (cached && cached.expiresAt > Date.now()) return { ...cached.value }
  const { rows } = await pool.query(
    `SELECT ${SELECT_COLS} FROM guild_security_shield_settings WHERE guild_id = $1`,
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
    `INSERT INTO guild_security_shield_settings
       (guild_id, redact_delete_log_images, cross_channel_spam_enabled,
        cross_channel_threshold, cross_channel_window_sec, cross_channel_action,
        dangerous_attachment_enabled, external_app_guard_enabled, external_app_threshold,
        external_app_window_sec, edit_trap_alert_enabled, edit_trap_min_age_sec,
        join_raid_enabled, join_raid_threshold, join_raid_window_sec, join_raid_pause_invites,
        webhook_guard_enabled, webhook_burst_threshold, webhook_burst_window_sec, webhook_auto_delete,
        thread_poll_guard_enabled, thread_poll_threshold, thread_poll_window_sec,
        punish_role_id, timeout_sec, trust_role_enabled, trust_role_id,
        trust_min_member_days, trust_min_account_days, trust_min_messages,
        updated_by, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,now())
     ON CONFLICT (guild_id) DO UPDATE SET
       redact_delete_log_images = EXCLUDED.redact_delete_log_images,
       cross_channel_spam_enabled = EXCLUDED.cross_channel_spam_enabled,
       cross_channel_threshold = EXCLUDED.cross_channel_threshold,
       cross_channel_window_sec = EXCLUDED.cross_channel_window_sec,
       cross_channel_action = EXCLUDED.cross_channel_action,
       dangerous_attachment_enabled = EXCLUDED.dangerous_attachment_enabled,
       external_app_guard_enabled = EXCLUDED.external_app_guard_enabled,
       external_app_threshold = EXCLUDED.external_app_threshold,
       external_app_window_sec = EXCLUDED.external_app_window_sec,
       edit_trap_alert_enabled = EXCLUDED.edit_trap_alert_enabled,
       edit_trap_min_age_sec = EXCLUDED.edit_trap_min_age_sec,
       join_raid_enabled = EXCLUDED.join_raid_enabled,
       join_raid_threshold = EXCLUDED.join_raid_threshold,
       join_raid_window_sec = EXCLUDED.join_raid_window_sec,
       join_raid_pause_invites = EXCLUDED.join_raid_pause_invites,
       webhook_guard_enabled = EXCLUDED.webhook_guard_enabled,
       webhook_burst_threshold = EXCLUDED.webhook_burst_threshold,
       webhook_burst_window_sec = EXCLUDED.webhook_burst_window_sec,
       webhook_auto_delete = EXCLUDED.webhook_auto_delete,
       thread_poll_guard_enabled = EXCLUDED.thread_poll_guard_enabled,
       thread_poll_threshold = EXCLUDED.thread_poll_threshold,
       thread_poll_window_sec = EXCLUDED.thread_poll_window_sec,
       punish_role_id = EXCLUDED.punish_role_id,
       timeout_sec = EXCLUDED.timeout_sec,
       trust_role_enabled = EXCLUDED.trust_role_enabled,
       trust_role_id = EXCLUDED.trust_role_id,
       trust_min_member_days = EXCLUDED.trust_min_member_days,
       trust_min_account_days = EXCLUDED.trust_min_account_days,
       trust_min_messages = EXCLUDED.trust_min_messages,
       updated_by = COALESCE(EXCLUDED.updated_by, guild_security_shield_settings.updated_by),
       updated_at = now()
     RETURNING ${SELECT_COLS}`,
    [
      gId, v.redactDeleteLogImages, v.crossChannelSpamEnabled,
      v.crossChannelThreshold, v.crossChannelWindowSec, v.crossChannelAction,
      v.dangerousAttachmentEnabled, v.externalAppGuardEnabled, v.externalAppThreshold,
      v.externalAppWindowSec, v.editTrapAlertEnabled, v.editTrapMinAgeSec,
      v.joinRaidEnabled, v.joinRaidThreshold, v.joinRaidWindowSec, v.joinRaidPauseInvites,
      v.webhookGuardEnabled, v.webhookBurstThreshold, v.webhookBurstWindowSec, v.webhookAutoDelete,
      v.threadPollGuardEnabled, v.threadPollThreshold, v.threadPollWindowSec,
      v.punishRoleId, v.timeoutSec, v.trustRoleEnabled, v.trustRoleId,
      v.trustMinMemberDays, v.trustMinAccountDays, v.trustMinMessages,
      v.updatedBy
    ]
  )
  const saved = rowToSettings(rows[0])
  cache.set(gId, { value: saved, expiresAt: Date.now() + CACHE_TTL_MS })
  return { ...saved }
}

module.exports = {
  CROSS_CHANNEL_ACTIONS,
  LIMITS,
  SNOWFLAKE_RE,
  defaultSettings,
  parseRoleId,
  validateSettingsInput,
  resetCache,
  getSettings,
  upsertSettings
}
