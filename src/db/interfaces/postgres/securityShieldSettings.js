// Postgres storage for per-guild slimmed Security Shield settings
// (migrations/075_security_shield.sql). Covers dangerous executable attachments,
// user-installed external app burst defense, edit-trap alerts, thread/poll flood
// containment, and Gemini Decision AI (gemini-decision-1) multimodal content
// moderation. Strictly non-destructive (no automatic kick/ban).
const pool = require('../../clients/postgres')

const AI_MOD_ACTIONS = Object.freeze(['alert_only', 'delete_alert', 'delete_timeout'])
const CACHE_TTL_MS = 60 * 1000

const LIMITS = Object.freeze({
  externalAppThreshold: { min: 2, max: 20 },
  externalAppWindowSec: { min: 5, max: 300 },
  editTrapMinAgeSec: { min: 30, max: 86400 },
  threadPollThreshold: { min: 2, max: 30 },
  threadPollWindowSec: { min: 5, max: 300 },
  timeoutSec: { min: 60, max: 2419200 },
  aiModThreshold: { min: 50, max: 99 },
  aiModDailyCap: { min: 0, max: 10000 }
})

const cache = new Map() // guildID -> { value, expiresAt }

function defaultSettings (guildID = null) {
  return {
    guildID: guildID ? String(guildID) : null,
    dangerousAttachmentEnabled: true,
    externalAppGuardEnabled: true,
    externalAppThreshold: 3,
    externalAppWindowSec: 15,
    editTrapAlertEnabled: true,
    editTrapMinAgeSec: 300,
    threadPollGuardEnabled: true,
    threadPollThreshold: 4,
    threadPollWindowSec: 30,
    timeoutSec: 3600,
    aiModEnabled: true,
    aiModScanImages: true,
    aiModAction: 'alert_only',
    aiModThreshold: 75,
    aiModDailyCap: 500,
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
    ['dangerousAttachmentEnabled', 'dangerous_attachment_enabled'],
    ['externalAppGuardEnabled', 'external_app_guard_enabled'],
    ['editTrapAlertEnabled', 'edit_trap_alert_enabled'],
    ['threadPollGuardEnabled', 'thread_poll_guard_enabled'],
    ['aiModEnabled', 'ai_mod_enabled'],
    ['aiModScanImages', 'ai_mod_scan_images']
  ]
  const value = {}
  for (const [camel, snake] of boolFields) {
    const raw = camel in input ? input[camel] : (snake in input ? input[snake] : undefined)
    const res = parseBool(raw, base[camel], camel)
    if (res.error) return { error: res.error }
    value[camel] = res.value
  }

  const intFields = [
    ['externalAppThreshold', 'external_app_threshold'],
    ['externalAppWindowSec', 'external_app_window_sec'],
    ['editTrapMinAgeSec', 'edit_trap_min_age_sec'],
    ['threadPollThreshold', 'thread_poll_threshold'],
    ['threadPollWindowSec', 'thread_poll_window_sec'],
    ['timeoutSec', 'timeout_sec'],
    ['aiModThreshold', 'ai_mod_threshold'],
    ['aiModDailyCap', 'ai_mod_daily_cap']
  ]
  for (const [camel, snake] of intFields) {
    const raw = camel in input ? input[camel] : (snake in input ? input[snake] : undefined)
    const res = parseBoundedInt(raw, base[camel], LIMITS[camel], camel)
    if (res.error) return { error: res.error }
    value[camel] = res.value
  }

  const rawAiAction = input.aiModAction ?? input.ai_mod_action ?? base.aiModAction
  const aiModAction = String(rawAiAction).trim()
  if (!AI_MOD_ACTIONS.includes(aiModAction)) {
    return { error: `aiModAction must be one of ${AI_MOD_ACTIONS.join(', ')}` }
  }
  value.aiModAction = aiModAction

  const rawUpdatedBy = input.updatedBy ?? input.updated_by ?? base.updatedBy ?? null
  value.updatedBy = rawUpdatedBy ? String(rawUpdatedBy).trim().slice(0, 64) : null

  return { value }
}

function rowToSettings (r) {
  if (!r) return null
  return {
    guildID: r.guild_id,
    dangerousAttachmentEnabled: Boolean(r.dangerous_attachment_enabled),
    externalAppGuardEnabled: Boolean(r.external_app_guard_enabled),
    externalAppThreshold: Number(r.external_app_threshold),
    externalAppWindowSec: Number(r.external_app_window_sec),
    editTrapAlertEnabled: Boolean(r.edit_trap_alert_enabled),
    editTrapMinAgeSec: Number(r.edit_trap_min_age_sec),
    threadPollGuardEnabled: Boolean(r.thread_poll_guard_enabled),
    threadPollThreshold: Number(r.thread_poll_threshold),
    threadPollWindowSec: Number(r.thread_poll_window_sec),
    timeoutSec: Number(r.timeout_sec),
    aiModEnabled: Boolean(r.ai_mod_enabled),
    aiModScanImages: Boolean(r.ai_mod_scan_images),
    aiModAction: r.ai_mod_action,
    aiModThreshold: Number(r.ai_mod_threshold),
    aiModDailyCap: Number(r.ai_mod_daily_cap),
    updatedBy: r.updated_by || null,
    updatedAt: r.updated_at ? new Date(r.updated_at) : null,
    isDefault: false
  }
}

const SELECT_COLS = `guild_id, dangerous_attachment_enabled, external_app_guard_enabled,
  external_app_threshold, external_app_window_sec, edit_trap_alert_enabled, edit_trap_min_age_sec,
  thread_poll_guard_enabled, thread_poll_threshold, thread_poll_window_sec, timeout_sec,
  ai_mod_enabled, ai_mod_scan_images, ai_mod_action, ai_mod_threshold, ai_mod_daily_cap,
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
       (guild_id, dangerous_attachment_enabled, external_app_guard_enabled,
        external_app_threshold, external_app_window_sec, edit_trap_alert_enabled, edit_trap_min_age_sec,
        thread_poll_guard_enabled, thread_poll_threshold, thread_poll_window_sec, timeout_sec,
        ai_mod_enabled, ai_mod_scan_images, ai_mod_action, ai_mod_threshold, ai_mod_daily_cap,
        updated_by, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,now())
     ON CONFLICT (guild_id) DO UPDATE SET
       dangerous_attachment_enabled = EXCLUDED.dangerous_attachment_enabled,
       external_app_guard_enabled = EXCLUDED.external_app_guard_enabled,
       external_app_threshold = EXCLUDED.external_app_threshold,
       external_app_window_sec = EXCLUDED.external_app_window_sec,
       edit_trap_alert_enabled = EXCLUDED.edit_trap_alert_enabled,
       edit_trap_min_age_sec = EXCLUDED.edit_trap_min_age_sec,
       thread_poll_guard_enabled = EXCLUDED.thread_poll_guard_enabled,
       thread_poll_threshold = EXCLUDED.thread_poll_threshold,
       thread_poll_window_sec = EXCLUDED.thread_poll_window_sec,
       timeout_sec = EXCLUDED.timeout_sec,
       ai_mod_enabled = EXCLUDED.ai_mod_enabled,
       ai_mod_scan_images = EXCLUDED.ai_mod_scan_images,
       ai_mod_action = EXCLUDED.ai_mod_action,
       ai_mod_threshold = EXCLUDED.ai_mod_threshold,
       ai_mod_daily_cap = EXCLUDED.ai_mod_daily_cap,
       updated_by = COALESCE(EXCLUDED.updated_by, guild_security_shield_settings.updated_by),
       updated_at = now()
     RETURNING ${SELECT_COLS}`,
    [
      gId, v.dangerousAttachmentEnabled, v.externalAppGuardEnabled,
      v.externalAppThreshold, v.externalAppWindowSec, v.editTrapAlertEnabled, v.editTrapMinAgeSec,
      v.threadPollGuardEnabled, v.threadPollThreshold, v.threadPollWindowSec, v.timeoutSec,
      v.aiModEnabled, v.aiModScanImages, v.aiModAction, v.aiModThreshold, v.aiModDailyCap,
      v.updatedBy
    ]
  )
  const saved = rowToSettings(rows[0])
  cache.set(gId, { value: saved, expiresAt: Date.now() + CACHE_TTL_MS })
  return { ...saved }
}

module.exports = {
  AI_MOD_ACTIONS,
  LIMITS,
  defaultSettings,
  validateSettingsInput,
  resetCache,
  getSettings,
  upsertSettings
}
