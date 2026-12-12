// Per-guild Token Bombing Raid defense settings: the `token_*` columns of guild_security_settings
// (migrations/074_guild_security_settings.sql), declared on the generic settingsStore. Safe,
// non-destructive defaults (no automatic kick/ban); the row cache is shared with
// securityShieldSettings and invalidated across workers via guildSettingsUpdated IPC.
const { createSettingsStore, parseSnowflake, SNOWFLAKE_RE } = require('./settingsStore')

const ACTIONS = Object.freeze(['delete_only', 'delete_timeout', 'delete_role'])
const BURST_ACTIONS = Object.freeze(['none', 'timeout'])

const store = createSettingsStore({
  table: 'guild_security_settings',
  label: 'token bomb',
  fields: [
    { key: 'enabled', column: 'token_guard_enabled', type: 'bool', default: true },
    { key: 'action', column: 'token_action', type: 'enum', values: ACTIONS, default: 'delete_timeout' },
    { key: 'roleId', column: 'token_role_id', type: 'snowflake', default: null },
    { key: 'timeoutSec', column: 'token_timeout_sec', type: 'int', min: 60, max: 2419200, default: 86400 },
    { key: 'burstThreshold', column: 'token_burst_threshold', type: 'int', min: 2, max: 50, default: 3 },
    { key: 'burstWindowSec', column: 'token_burst_window_sec', type: 'int', min: 10, max: 3600, default: 60 },
    { key: 'burstAction', column: 'token_burst_action', type: 'enum', values: BURST_ACTIONS, default: 'timeout' },
    { key: 'pauseInvitesOnBurst', column: 'token_pause_invites_on_burst', type: 'bool', default: true },
    { key: 'scanAttachments', column: 'token_scan_attachments', type: 'bool', default: true },
    { key: 'automodRuleId', column: 'token_automod_rule_id', type: 'snowflake', default: null }
  ],
  validate: v => (v.action === 'delete_role' && !v.roleId)
    ? 'roleId must be a valid Discord role ID (15-22 digits) when action is "delete_role"'
    : null
})

async function setAutomodRuleId (guildID, ruleId, updatedBy = null) {
  return store.upsertSettings(guildID, { automodRuleId: ruleId || null, updatedBy })
}

module.exports = {
  ACTIONS,
  BURST_ACTIONS,
  SNOWFLAKE_RE,
  LIMITS: store.LIMITS,
  fields: store.fields,
  parseRoleId: parseSnowflake,
  defaultSettings: store.defaultSettings,
  validateSettingsInput: store.validateSettingsInput,
  resetCache: store.resetCache,
  getSettings: (...args) => store.getSettings(...args),
  upsertSettings: (...args) => store.upsertSettings(...args),
  setAutomodRuleId
}
