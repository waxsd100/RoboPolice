// Per-guild Security Shield settings: the non-`token_*` columns of guild_security_settings
// (migrations/074_guild_security_settings.sql), declared on the generic settingsStore. Covers
// dangerous executable attachments, user-installed external app bursts, edit-trap alerts,
// thread/poll flood containment, and Gemini Decision AI multimodal moderation. Strictly
// non-destructive (no automatic kick/ban).
const { createSettingsStore } = require('./settingsStore')

const AI_MOD_ACTIONS = Object.freeze(['alert_only', 'delete_alert', 'delete_timeout'])

const store = createSettingsStore({
  table: 'guild_security_settings',
  label: 'security shield',
  fields: [
    { key: 'dangerousAttachmentEnabled', column: 'dangerous_attachment_enabled', type: 'bool', default: true },
    { key: 'externalAppGuardEnabled', column: 'external_app_guard_enabled', type: 'bool', default: true },
    { key: 'externalAppThreshold', column: 'external_app_threshold', type: 'int', min: 2, max: 20, default: 3 },
    { key: 'externalAppWindowSec', column: 'external_app_window_sec', type: 'int', min: 5, max: 300, default: 15 },
    { key: 'editTrapAlertEnabled', column: 'edit_trap_alert_enabled', type: 'bool', default: true },
    { key: 'editTrapMinAgeSec', column: 'edit_trap_min_age_sec', type: 'int', min: 30, max: 86400, default: 300 },
    { key: 'threadPollGuardEnabled', column: 'thread_poll_guard_enabled', type: 'bool', default: true },
    { key: 'threadPollThreshold', column: 'thread_poll_threshold', type: 'int', min: 2, max: 30, default: 4 },
    { key: 'threadPollWindowSec', column: 'thread_poll_window_sec', type: 'int', min: 5, max: 300, default: 30 },
    { key: 'timeoutSec', column: 'shield_timeout_sec', type: 'int', min: 60, max: 2419200, default: 3600 },
    { key: 'aiModEnabled', column: 'ai_mod_enabled', type: 'bool', default: true },
    { key: 'aiModScanImages', column: 'ai_mod_scan_images', type: 'bool', default: true },
    { key: 'aiModAction', column: 'ai_mod_action', type: 'enum', values: AI_MOD_ACTIONS, default: 'alert_only' },
    { key: 'aiModThreshold', column: 'ai_mod_threshold', type: 'int', min: 50, max: 99, default: 75 },
    { key: 'aiModDailyCap', column: 'ai_mod_daily_cap', type: 'int', min: 0, max: 10000, default: 500 }
  ]
})

module.exports = {
  AI_MOD_ACTIONS,
  LIMITS: store.LIMITS,
  fields: store.fields,
  defaultSettings: store.defaultSettings,
  validateSettingsInput: store.validateSettingsInput,
  resetCache: store.resetCache,
  getSettings: (...args) => store.getSettings(...args),
  upsertSettings: (...args) => store.upsertSettings(...args)
}
