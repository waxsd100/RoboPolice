// Shared, strictly non-destructive moderation primitives used by the automated guards
// (serverTagGuard, tokenBombGuard, securityShield). Nothing here kicks or bans: the only actions
// are message deletion, Discord communication timeout, adding a configured role, and recording
// `restricted` in member_activity_profiles.
//
// Every action returns a `{ status, ... }` object instead of throwing so callers can report the
// exact outcome (missing_permission, role_hierarchy, member_left, ...) in moderator alerts.
const altDB = require('../../db/interfaces/postgres/altDetection')
const { DISCORD_EPOCH, snowflakeToMs, snowflakeToDate } = require('./snowflake')
const { clamp } = require('./textClean')
const { safePermissionsOf } = require('./permissions')

const MAX_TIMEOUT_SEC = 2419200 // Discord's 28-day communication timeout ceiling
const MIN_TIMEOUT_SEC = 60
const MAX_AUDIT_REASON = 500

// Map insert that evicts the oldest entry once `max` keys are held (insertion-ordered LRU-ish).
function setBounded (map, key, value, max) {
  if (map.has(key)) map.delete(key)
  if (map.size >= max) map.delete(map.keys().next().value)
  map.set(key, value)
}

// Bounded "key -> expiresAt" cooldown registry.
function createCooldowns (max = 5000) {
  const map = new Map()
  return {
    isOn (key, now = Date.now()) {
      const exp = map.get(key)
      if (!exp) return false
      if (exp <= now) {
        map.delete(key)
        return false
      }
      return true
    },
    mark (key, ms, now = Date.now()) {
      setBounded(map, key, now + ms, max)
    },
    clear () {
      map.clear()
    },
    get size () {
      return map.size
    }
  }
}

function formatDurationJa (sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0))
  if (s < 60) return `${s}秒`
  if (s < 3600) return `${Math.round(s / 60)}分`
  if (s < 86400) return `${Math.round(s / 3600)}時間`
  return `${Math.round(s / 86400)}日`
}

function auditReason (reason, fallback = 'RoboPolice') {
  return String(reason || fallback).slice(0, MAX_AUDIT_REASON)
}

function botMember (guild) {
  const botID = global.bot?.user?.id
  if (!guild?.id || !botID) return null
  return guild.members?.get?.(botID) || null
}

function botHasPerm (guild, permName) {
  const me = botMember(guild)
  if (!me?.permissions) return false
  if (typeof me.permissions.has === 'function') {
    try {
      return Boolean(me.permissions.has('administrator') || me.permissions.has(permName))
    } catch (_) {
      return Boolean(me.permissions.json?.administrator || me.permissions.json?.[permName])
    }
  }
  return Boolean(me.permissions.json?.administrator || me.permissions.json?.[permName])
}

// Highest role position of a member, or -1 when they hold no (known) roles.
function highestRolePosition (guild, member) {
  if (!guild?.roles || !Array.isArray(member?.roles) || !member.roles.length) return -1
  let highest = -1
  for (const rID of member.roles) {
    const pos = guild.roles.get?.(rID)?.position
    if (typeof pos === 'number' && pos > highest) highest = pos
  }
  return highest
}

// Whether the bot may timeout / restrict this member under Discord's role hierarchy.
function canModerateMember (guild, member) {
  const targetID = String(member?.id || member?.user?.id || '')
  if (!guild?.id || !targetID) return false
  if (guild.ownerID && String(guild.ownerID) === targetID) return false
  if (global.bot?.user?.id && String(global.bot.user.id) === targetID) return false
  const targetPos = highestRolePosition(guild, member)
  if (targetPos < 0) return true
  return highestRolePosition(guild, botMember(guild)) > targetPos
}

function isHttp404 (err) {
  return err?.status === 404 || err?.statusCode === 404 || err?.res?.statusCode === 404 || err?.code === 404
}

function isUnknownMessageError (err) {
  return err?.code === 10008 || isHttp404(err) || /unknown message/i.test(String(err?.message || ''))
}

function isUnknownMemberError (err) {
  return err?.code === 10007 || isHttp404(err) || /unknown member/i.test(String(err?.message || ''))
}

const botDeleteRegistry = require('./botDeleteRegistry')

// Deletes a message given an Eris Message or `{ channelID, messageID }`.
async function deleteMessage (target, reason = 'RoboPolice') {
  const channelID = target?.channel?.id || target?.channelID || target?.channel_id || null
  const messageID = target?.messageID || target?.id || null
  const why = auditReason(reason)
  const botUserID = global.bot?.user?.id || null
  if (messageID) botDeleteRegistry.markBotDeleted([messageID], { deletedBy: 'bot', moderatorID: botUserID })
  try {
    if (typeof target?.delete === 'function') {
      await target.delete(why)
    } else if (channelID && messageID && typeof global.bot?.deleteMessage === 'function') {
      await global.bot.deleteMessage(channelID, messageID, why)
    } else if (channelID && messageID && typeof global.bot?.requestHandler?.request === 'function') {
      await global.bot.requestHandler.request('DELETE', `/channels/${channelID}/messages/${messageID}`, true, { reason: why })
    } else {
      if (messageID) botDeleteRegistry.unmarkBotDeleted([messageID])
      return { deleted: false, status: 'no_api' }
    }
    return { deleted: true, status: 'deleted' }
  } catch (err) {
    if (isUnknownMessageError(err)) return { deleted: true, status: 'already_deleted' }
    if (messageID) botDeleteRegistry.unmarkBotDeleted([messageID])
    global.logger?.warn?.(`[MODERATION]: Failed to delete message ${messageID}: ${err?.message}`)
    return { deleted: false, status: 'api_error', error: String(err?.message || '') }
  }
}

// Reversible Discord communication timeout — NEVER kicks or bans.
async function timeoutMember (guild, member, userID, { timeoutSec, reason } = {}) {
  if (!guild?.id || !userID) return { applied: false, status: 'no_target' }
  if (!botHasPerm(guild, 'moderateMembers')) return { applied: false, status: 'missing_permission' }
  const target = guild.members?.get?.(String(userID)) || member || { id: String(userID), roles: [] }
  if (!canModerateMember(guild, target)) return { applied: false, status: 'role_hierarchy' }
  const sec = Math.min(MAX_TIMEOUT_SEC, Math.max(MIN_TIMEOUT_SEC, Math.floor(Number(timeoutSec) || 3600)))
  // Leave a 10s safety margin below Discord's hard 28-day ceiling so minor clock skew never 400s.
  const effectiveSec = Math.min(sec, MAX_TIMEOUT_SEC - 10)
  const until = new Date(Date.now() + effectiveSec * 1000).toISOString()
  const why = auditReason(reason)
  try {
    if (typeof guild.editMember === 'function') {
      await guild.editMember(userID, { communicationDisabledUntil: until }, why)
    } else if (typeof global.bot?.requestHandler?.request === 'function') {
      await global.bot.requestHandler.request('PATCH', `/guilds/${guild.id}/members/${userID}`, true, {
        communication_disabled_until: until,
        reason: why
      })
    } else {
      return { applied: false, status: 'no_api' }
    }
    return { applied: true, status: 'timed_out', until, timeoutSec: sec }
  } catch (err) {
    if (isUnknownMemberError(err)) return { applied: false, status: 'member_left' }
    return { applied: false, status: 'api_error', error: String(err?.message || '') }
  }
}

const DANGEROUS_ROLE_PERMS = Object.freeze([
  'administrator',
  'manageGuild',
  'manageRoles',
  'manageChannels',
  'manageWebhooks',
  'banMembers',
  'kickMembers',
  'moderateMembers',
  'mentionEveryone'
])

function hasDangerousRolePermissions (role) {
  const perms = role?.permissions
  if (!perms) return false
  for (const permName of DANGEROUS_ROLE_PERMS) {
    if (perms.json && perms.json[permName]) return true
    if (typeof perms.has === 'function') {
      try {
        if (perms.has(permName)) return true
      } catch (_) {}
    }
  }
  return false
}

// Adds a configured role after checking existence, managed flag, dangerous perms, permission and hierarchy.
async function addRole (guild, member, userID, roleID, reason) {
  const base = { applied: false, alreadyHasRole: false, roleID: roleID || null, roleName: null }
  if (!roleID) return { ...base, status: 'role_not_found' }
  const role = guild?.roles?.get?.(roleID) || null
  if (!role) return { ...base, status: 'role_not_found' }
  const out = { ...base, roleName: role.name || roleID }
  const live = guild.members?.get?.(String(userID)) || member
  if (Array.isArray(live?.roles) && live.roles.includes(roleID)) {
    return { ...out, alreadyHasRole: true, status: 'already_has_role' }
  }
  if (role.managed) return { ...out, status: 'managed_role' }
  if (hasDangerousRolePermissions(role)) return { ...out, status: 'dangerous_role_permissions' }
  if (!botHasPerm(guild, 'manageRoles')) return { ...out, status: 'missing_permission' }
  const botPos = highestRolePosition(guild, botMember(guild))
  if (typeof role.position === 'number' && (botPos < 0 || botPos <= role.position)) {
    return { ...out, status: 'role_hierarchy' }
  }
  const why = auditReason(reason)
  try {
    if (typeof guild.addMemberRole === 'function') {
      await guild.addMemberRole(userID, roleID, why)
    } else if (typeof global.bot?.addGuildMemberRole === 'function') {
      await global.bot.addGuildMemberRole(guild.id, userID, roleID, why)
    } else if (typeof global.bot?.requestHandler?.request === 'function') {
      await global.bot.requestHandler.request('PUT', `/guilds/${guild.id}/members/${userID}/roles/${roleID}`, true, { reason: why })
    } else {
      return { ...out, status: 'no_api' }
    }
    return { ...out, applied: true, status: 'applied' }
  } catch (err) {
    if (isUnknownMemberError(err)) return { ...out, status: 'member_left' }
    global.logger?.warn?.(`[MODERATION]: Failed to assign role ${roleID} to ${userID} in ${guild.id}: ${err?.message}`)
    return { ...out, status: 'api_error', error: String(err?.message || '') }
  }
}

// Profile snapshot for member_activity_profiles from any mix of Eris member / raw Gateway user.
function buildProfileSnapshot (member, user) {
  const userID = String(user?.id || member?.id || member?.user?.id || '')
  if (!userID) return null
  // Prefer the global user avatar hash for the /avatars/:id/:hash CDN URL; member.avatar is a
  // guild-specific hash that 404s on the global avatar endpoint.
  const avatarHash = user?.avatar || member?.user?.avatar || member?.avatar || null
  const joined = member?.joinedAt || member?.joined_at || null
  const joinedDate = joined ? new Date(joined) : null
  return {
    userID,
    username: user?.username || member?.username || member?.user?.username || null,
    globalName: user?.global_name || user?.globalName || member?.user?.globalName || member?.user?.global_name || null,
    nick: member?.nick || null,
    avatarHash,
    avatarURL: avatarHash
      ? `https://cdn.discordapp.com/avatars/${userID}/${avatarHash}.${String(avatarHash).startsWith('a_') ? 'gif' : 'png'}?size=256`
      : null,
    accountCreatedAt: snowflakeToDate(userID),
    joinedAt: joinedDate && !Number.isNaN(joinedDate.getTime()) ? joinedDate : null
  }
}

// Records `restricted` (never downgrading kicked/banned). Never throws.
async function markRestricted (guildID, userID, reason, { member = null, user = null, at = new Date(), tag = 'MODERATION' } = {}) {
  if (!guildID || !userID) return false
  try {
    const profile = buildProfileSnapshot(member, user || { id: userID }) || { userID: String(userID) }
    return await altDB.markRestrictedUnlessEscalated(String(guildID), String(userID), { reason, at, profile })
  } catch (e) {
    global.logger?.warn?.(`[${tag}]: Failed to persist restricted status for ${userID} in ${guildID}: ${e.message}`)
    return false
  }
}

module.exports = {
  DISCORD_EPOCH,
  MAX_TIMEOUT_SEC,
  DANGEROUS_ROLE_PERMS,
  hasDangerousRolePermissions,
  clamp,
  safePermissionsOf,
  setBounded,
  createCooldowns,
  snowflakeToMs,
  snowflakeToDate,
  formatDurationJa,
  botMember,
  botHasPerm,
  highestRolePosition,
  canModerateMember,
  deleteMessage,
  timeoutMember,
  addRole,
  buildProfileSnapshot,
  markRestricted
}
