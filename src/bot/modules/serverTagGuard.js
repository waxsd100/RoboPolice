// Generic, per-guild Server Tag (User.primary_guild) guard (zero AI cost):
//   - Discord's API exposes `User.primary_guild` (`identity_guild_id`, `identity_enabled`, `tag`,
//     `badge`) even when RoboPolice is NOT a member of the tag's origin guild.
//   - Eris 0.17 strips `primary_guild` from parsed User objects, so this module captures raw
//     Gateway packets via `rawWS` (GUILD_MEMBER_ADD, GUILD_MEMBER_UPDATE, MESSAGE_CREATE,
//     GUILD_CREATE, GUILD_MEMBERS_CHUNK, USER_UPDATE) and also reads raw Discord REST JSON
//     (GET /users/:id, GET /guilds/:id/members) for fallback checks and full-server scans.
//   - Rules are stored per guild in PostgreSQL (`guild_server_tag_rules`) and managed via
//     `/altcheck tagrule add|remove|list` or the Web Operations Console (no env/hardcoded rules).
//     Matching uses the cached per-guild index (origin guild ID / lowercased tag -> rule).
//   - Each rule specifies:
//       - matchType: 'guild_id' (origin server ID) or 'tag_text' (case-insensitive displayed tag)
//       - action: 'role' (assign rule.roleId after random delay) or 'alert' (record + alert only)
//       - delayMinSec / delayMaxSec: randomized delay window before role assignment
//       - note / enabled
//   - When matched on a non-exempt member, RoboPolice:
//       1. Immediately persists `restricted` status in `member_activity_profiles` (so leaving
//          before a delayed role assignment finishes and rejoining still triggers enforcement),
//       2. For `action === 'role'`, waits a randomized delay (rule.delayMinSec..rule.delayMaxSec)
//          so trolls cannot deduce the trigger and raid bursts do not spike Wick Anti-Nuke,
//       3. Assigns `rule.roleId` (if action === 'role') and posts a moderator-channel alert with
//          copy-pasteable Wick Bot V5 slash commands,
//       4. Emits a Zenoh live event when enabled.

const altDB = require('../../db/interfaces/postgres/altDetection')
const serverTagRules = require('../../db/interfaces/postgres/serverTagRules')
const altDetector = require('./altDetector')
const wickModeration = require('./wickModeration')
const moderation = require('../utils/moderationActions')
const { EMBED_COLORS } = require('../utils/constants')
const { isCreator } = require('../utils/creatorIds')
const { ownerFirst } = require('../utils/priority')
const { formatJstDate } = require('../utils/youtube')
const zenoh = require('../../miscellaneous/zenoh')

const { clamp } = moderation
const SERVER_TAG_REASON_PREFIX = '要注意サーバータグ検知'
const {
  DEFAULT_DELAY_MIN_SEC,
  DEFAULT_DELAY_MAX_SEC,
  MAX_DELAY_SEC,
  SNOWFLAKE_RE
} = serverTagRules

const ALERT_COOLDOWN_MS = 6 * 60 * 60 * 1000
const REST_TAG_CACHE_TTL_MS = 10 * 60 * 1000
const MAX_CACHE_ENTRIES = 10000
const DEFAULT_SCAN_MAX_PAGES = 10
const STARTUP_SCAN_DELAY_MS = 45 * 1000

const userTagCache = new Map() // userID -> { guildID, enabled, rawEnabled, tag, badge, observedAt }
const restTagCache = new Map() // userID -> { primaryGuild, expiresAt }
const enforcedCache = new Map() // `${guildID}:${userID}:${ruleKey}` -> timestamp
const alertCooldowns = moderation.createCooldowns(MAX_CACHE_ENTRIES) // `${guildID}:${userID}:${scope}`
const recentRawJoins = moderation.createCooldowns(MAX_CACHE_ENTRIES) // `${guildID}:${userID}` — dedups rawWS + guildMemberAdd
const pendingEnforcements = new Map() // `${guildID}:${userID}` -> { timer, scheduledAt, executeAt, delayMs, ruleId, ruleKey, trigger }
const inFlight = new Set() // `${guildID}:${userID}`
let startupScanTimer = null

function setBounded (map, key, value) {
  moderation.setBounded(map, key, value, MAX_CACHE_ENTRIES)
}

function stopStartupScan () {
  if (startupScanTimer) {
    clearTimeout(startupScanTimer)
    startupScanTimer = null
  }
}

function clearPendingEnforcements () {
  for (const entry of pendingEnforcements.values()) {
    if (entry?.timer) clearTimeout(entry.timer)
  }
  pendingEnforcements.clear()
}

function resetRuntimeState () {
  stopStartupScan()
  clearPendingEnforcements()
  userTagCache.clear()
  restTagCache.clear()
  enforcedCache.clear()
  alertCooldowns.clear()
  recentRawJoins.clear()
  inFlight.clear()
}

function clampDelaySec (raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return fallback
  return Math.min(MAX_DELAY_SEC, Math.floor(n))
}

function defaultDelayRangeSec () {
  return { minSec: DEFAULT_DELAY_MIN_SEC, maxSec: DEFAULT_DELAY_MAX_SEC }
}

function pickRandomDelayMs ({ minSec, maxSec, randomFn = Math.random } = {}) {
  let lo = clampDelaySec(minSec, DEFAULT_DELAY_MIN_SEC)
  let hi = clampDelaySec(maxSec, DEFAULT_DELAY_MAX_SEC)
  if (lo > hi) [lo, hi] = [hi, lo]
  if (hi <= 0) return 0
  const loMs = lo * 1000
  const hiMs = hi * 1000
  if (loMs === hiMs) return loMs
  const r = Math.min(1, Math.max(0, Number(randomFn()) || 0))
  return Math.round(loMs + r * (hiMs - loMs))
}

function formatDelayJa (delayMs) {
  const sec = Math.max(0, Math.round((Number(delayMs) || 0) / 1000))
  if (sec <= 0) return '即時'
  if (sec < 60) return `約 ${sec} 秒後`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return rem > 0 ? `約 ${min} 分 ${rem} 秒後` : `約 ${min} 分後`
}

function formatDelayEn (delayMs) {
  const sec = Math.max(0, Math.round((Number(delayMs) || 0) / 1000))
  if (sec <= 0) return 'immediately'
  if (sec < 60) return `in ~${sec}s`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return rem > 0 ? `in ~${min}m ${rem}s` : `in ~${min}m`
}

function isGloballyEnabled () {
  return process.env.SERVER_TAG_GUARD !== 'false'
}

// Cached per-guild rule index ({ all, enabled, byGuildId, byTag }); empty when globally disabled.
async function getRuleIndex (guildID) {
  if (!isGloballyEnabled() || !guildID) return serverTagRules.buildRuleIndex([])
  try {
    return await serverTagRules.getRuleIndex(String(guildID))
  } catch (e) {
    global.logger?.warn?.(`[TAG-GUARD]: Failed to load tag rules for ${guildID}: ${e.message}`)
    return serverTagRules.buildRuleIndex([])
  }
}

// Enabled rules of a guild (frozen, shared — do not mutate).
async function getActiveRules (guildID) {
  return (await getRuleIndex(guildID)).enabled
}

function ruleIdentityKey (rule) {
  if (!rule) return 'unknown'
  return `${rule.matchType}:${rule.matchValue}`
}

function extractPrimaryGuild (obj) {
  if (!obj || typeof obj !== 'object') return null
  const raw = obj.primary_guild ||
    obj.primaryGuild ||
    obj.user?.primary_guild ||
    obj.user?.primaryGuild ||
    obj.clan ||
    obj.user?.clan ||
    null
  if (!raw || typeof raw !== 'object') return null
  const rawGuildId = raw.identity_guild_id || raw.identityGuildId || raw.guild_id || raw.guildId || null
  const guildID = rawGuildId && SNOWFLAKE_RE.test(String(rawGuildId)) ? String(rawGuildId) : null
  const tag = raw.tag ? String(raw.tag).trim() : null
  if (!guildID && !tag) return null
  const rawEnabled = raw.identity_enabled !== undefined
    ? raw.identity_enabled
    : (raw.identityEnabled !== undefined ? raw.identityEnabled : null)
  const enabled = rawEnabled !== false
  return {
    guildID,
    enabled,
    rawEnabled,
    tag: tag || null,
    badge: raw.badge ? String(raw.badge) : null
  }
}

// Matches a member's active User.primary_guild against a guild's enabled rules.
// Accepts either a rule index (O(1) Map lookups) or a plain rule array.
// Prefers exact `guild_id` rules over `tag_text` rules.
function findMatchingRule (rules, primaryGuild) {
  if (!rules || !primaryGuild || !primaryGuild.enabled) return null
  const normTag = primaryGuild.tag ? primaryGuild.tag.trim().toLowerCase() : null
  if (rules.byGuildId instanceof Map) {
    return (primaryGuild.guildID && rules.byGuildId.get(primaryGuild.guildID)) ||
      (normTag && rules.byTag.get(normTag)) ||
      null
  }
  if (!Array.isArray(rules) || !rules.length) return null
  if (primaryGuild.guildID) {
    const byGuild = rules.find(r => r.enabled !== false && r.matchType === 'guild_id' && r.matchValue === primaryGuild.guildID)
    if (byGuild) return byGuild
  }
  if (normTag) {
    const byTag = rules.find(r => r.enabled !== false && r.matchType === 'tag_text' && String(r.matchValue).toLowerCase() === normTag)
    if (byTag) return byTag
  }
  return null
}

function rememberUserTag (userID, primaryGuild, now = Date.now()) {
  if (!userID) return null
  const prev = userTagCache.get(String(userID)) || null
  if (primaryGuild) {
    setBounded(userTagCache, String(userID), { ...primaryGuild, observedAt: now })
  } else {
    setBounded(userTagCache, String(userID), { guildID: null, enabled: false, rawEnabled: null, tag: null, badge: null, observedAt: now })
  }
  return prev
}

function getCachedUserTag (userID) {
  if (!userID) return null
  const entry = userTagCache.get(String(userID))
  if (!entry || (!entry.guildID && !entry.tag)) return null
  return entry
}

async function fetchUserPrimaryGuild (userID, now = Date.now()) {
  if (!userID || typeof global.bot?.requestHandler?.request !== 'function') return null
  const cached = restTagCache.get(String(userID))
  if (cached && cached.expiresAt > now) return cached.primaryGuild
  try {
    const raw = await global.bot.requestHandler.request('GET', `/users/${userID}`, true)
    const pg = extractPrimaryGuild(raw)
    setBounded(restTagCache, String(userID), { primaryGuild: pg, expiresAt: now + REST_TAG_CACHE_TTL_MS })
    if (pg) rememberUserTag(userID, pg, now)
    return pg
  } catch (_) {
    setBounded(restTagCache, String(userID), { primaryGuild: null, expiresAt: now + 60 * 1000 })
    return null
  }
}

function isExemptMember (guild, member, userID) {
  if (!guild?.id || !userID) return true
  const id = String(userID)
  if (member?.bot || member?.user?.bot) return true
  if (global.bot?.user?.id && id === String(global.bot.user.id)) return true
  if (guild.ownerID && id === String(guild.ownerID)) return true
  if (isCreator(id)) return true
  const resolved = guild.members?.get?.(id) || member
  if (resolved && wickModeration.isModerator(resolved, guild)) return true
  return false
}

function resolveRuleRole (guild, rule) {
  const roleID = rule?.roleId || null
  if (!roleID) return { roleID: null, role: null, exists: false }
  const role = guild?.roles?.get?.(roleID) || null
  return { roleID, role, exists: Boolean(role) }
}

function buildModerationReason (rule, primaryGuild, { trigger = 'join' } = {}) {
  const parts = [SERVER_TAG_REASON_PREFIX]
  if (rule) {
    const idTag = rule.id ? `#${rule.id} ` : ''
    parts.push(`[${idTag}${rule.matchType}:${rule.matchValue}]`)
  }
  if (primaryGuild?.guildID || primaryGuild?.tag) {
    const idPart = primaryGuild.guildID || 'unknown'
    const tagPart = primaryGuild.tag ? ` [${primaryGuild.tag}]` : ''
    parts.push(`(${idPart}${tagPart})`)
  } else if (trigger === 'rejoin_persist') {
    parts.push('（再参加による処罰ロール維持）')
  }
  if (rule?.note) {
    parts.push(`— ${rule.note}`)
  }
  return parts.join(' ').slice(0, 500)
}

// Finds which active 'role' rule corresponds to a previous SERVER_TAG_REASON_PREFIX record
// so leaving before delayed enforcement or rejoining without the tag re-applies the exact rule.
function findRejoinRule (rules, moderationReason) {
  const roleRules = (rules || []).filter(r => r.enabled !== false && r.action === 'role' && r.roleId)
  if (!roleRules.length) return null
  const text = String(moderationReason || '')

  const bracket = text.match(/\[(?:#(\d+)\s+)?(guild_id|tag_text):([^\]]+)\]/)
  if (bracket) {
    const ruleId = bracket[1] ? Number(bracket[1]) : null
    const matchType = bracket[2]
    const matchValue = bracket[3].trim().toLowerCase()
    if (ruleId) {
      const byId = roleRules.find(r => r.id === ruleId)
      if (byId) return byId
    }
    const byMatch = roleRules.find(r => r.matchType === matchType && String(r.matchValue).toLowerCase() === matchValue)
    if (byMatch) return byMatch
    return null
  }

  // Legacy format fallback: e.g. `要注意サーバータグ検知 (123456789012345678 [BAD1])`
  const legacyId = text.match(/\((\d{15,22})/)
  if (legacyId) {
    const byLegacy = roleRules.find(r => r.matchType === 'guild_id' && r.matchValue === legacyId[1])
    if (byLegacy) return byLegacy
  }
  return roleRules[0]
}

async function applyPunishRole (guild, member, userID, roleID, reason) {
  return moderation.addRole(guild, member, userID, roleID, reason || SERVER_TAG_REASON_PREFIX)
}

function isOnAlertCooldown (guildID, userID, scope, now = Date.now()) {
  return alertCooldowns.isOn(`${guildID}:${userID}:${scope}`, now)
}

function markAlertCooldown (guildID, userID, scope, now = Date.now()) {
  alertCooldowns.mark(`${guildID}:${userID}:${scope}`, ALERT_COOLDOWN_MS, now)
}

function triggerLabelJa (trigger) {
  switch (trigger) {
    case 'join': return 'サーバー参加時'
    case 'member_update': return 'サーバータグ変更時'
    case 'message': return '発言時チェック'
    case 'scan': return 'サーバー内スキャン'
    case 'rejoin_persist': return '退室後の再参加（処罰ロール維持）'
    default: return '自動検知'
  }
}

function formatRuleSummary (rule, lang = 'ja') {
  const idPart = rule.id ? `#${rule.id} ` : '#? '
  const statusPart = rule.enabled === false ? (lang === 'en' ? '⬜ OFF ' : '⬜ 無効 ') : '✅ '
  const matchPart = rule.matchType === 'guild_id'
    ? (lang === 'en' ? `Server ID \`${rule.matchValue}\`` : `サーバーID \`${rule.matchValue}\``)
    : (lang === 'en' ? `Tag \`${rule.matchValue}\`` : `タグ文字列 \`${rule.matchValue}\``)
  const actionPart = rule.action === 'role'
    ? (lang === 'en'
        ? `Role <@&${rule.roleId}> (delay ${rule.delayMinSec}–${rule.delayMaxSec}s)`
        : `ロール <@&${rule.roleId}>（遅延 ${rule.delayMinSec}〜${rule.delayMaxSec}秒）`)
    : (lang === 'en' ? 'Alert only' : '通知のみ')
  const notePart = rule.note ? ` — ${rule.note}` : ''
  return `${statusPart}\`${idPart.trim()}\` ${matchPart} → ${actionPart}${notePart}`
}

function buildServerTagAlertEmbed ({
  guild,
  user,
  member = null,
  rule = null,
  primaryGuild = null,
  roleResult = null,
  trigger = 'join',
  previousReason = null,
  delayMs = 0
}) {
  const userID = String(user?.id || member?.id || member?.user?.id || '不明')
  const username = user?.username || member?.username || member?.user?.username || '不明'
  const displayName = member?.nick || user?.global_name || user?.globalName || member?.user?.globalName || username
  const createdAt = wickModeration.snowflakeToDate(userID) || (user?.createdAt ? new Date(user.createdAt) : null)

  const userLines = [
    `<@${userID}> (**${displayName}** / @${username})`,
    `ID: \`${userID}\``,
    createdAt ? `アカウント作成日: ${formatJstDate(createdAt)}` : ''
  ].filter(Boolean)

  const tagGuildID = primaryGuild?.guildID || null
  const tagLines = []
  if (rule) {
    const idLabel = rule.id ? `#${rule.id} ` : ''
    const typeLabel = rule.matchType === 'guild_id' ? 'サーバーID一致' : 'タグ文字列一致'
    tagLines.push(`一致ルール: \`${idLabel}${typeLabel}: ${rule.matchValue}\``)
    if (rule.note) tagLines.push(`ルールメモ: ${rule.note}`)
  }
  if (tagGuildID) {
    tagLines.push(`タグ元サーバーID: \`${tagGuildID}\``)
  }
  if (primaryGuild?.tag) {
    tagLines.push(`表示タグ: \`${primaryGuild.tag}\``)
  }
  if (!tagGuildID && !primaryGuild?.tag && previousReason) {
    tagLines.push(`過去の検知記録: ${previousReason}`)
  }
  tagLines.push(`検知タイミング: **${triggerLabelJa(trigger)}**`)
  if (delayMs > 0) {
    tagLines.push(`ランダム遅延付与: **${formatDelayJa(delayMs)}**`)
  }

  let actionSummary
  const roleMention = roleResult?.roleID ? `<@&${roleResult.roleID}> (\`${roleResult.roleID}\`)` : '未設定'
  switch (roleResult?.status) {
    case 'applied':
      actionSummary = `✅ 処罰ロール ${roleMention} を自動付与し、要注意（\`restricted\`）として記録しました。`
      break
    case 'alert_only':
      actionSummary = '🔔 通知専用ルールにより要注意（`restricted`）として記録し、モデレーターへ通知しました（ロール自動付与なし）。'
      break
    case 'already_has_role':
      actionSummary = `ℹ️ 既に処罰ロール ${roleMention} が付与済みです（\`restricted\` 記録を維持）。`
      break
    case 'missing_permission':
      actionSummary = `⚠️ Bot に「ロールの管理」権限がないため ${roleMention} を付与できませんでした。要注意（\`restricted\`）として記録しました。`
      break
    case 'role_hierarchy':
      actionSummary = `⚠️ Bot のロール順位が ${roleMention} 以下のため付与できませんでした。ロール設定で Bot を処罰ロールより上に配置してください。`
      break
    case 'role_not_found':
      actionSummary = `ℹ️ このサーバーには指定ロール（${roleMention}）が存在しないため、要注意（\`restricted\`）記録と通知のみ行いました。`
      break
    case 'managed_role':
      actionSummary = `⚠️ 指定ロール ${roleMention} は連携/管理ロールのため BOT から付与できません。別のロールを設定してください。`
      break
    case 'member_left':
      actionSummary = 'ℹ️ 処罰ロール付与前にユーザーがサーバーを退出したため付与できませんでした（再参加時は自動で再付与されます）。'
      break
    case 'api_error':
      actionSummary = `⚠️ 処罰ロール ${roleMention} の付与に失敗しました（${clamp(roleResult.error || 'Discord API エラー', 120)}）。`
      break
    default:
      actionSummary = 'ℹ️ 要注意（`restricted`）として記録しました。'
  }

  const wickPresent = wickModeration.isWickPresent(guild)
  if (wickPresent && roleResult?.status === 'applied') {
    actionSummary += '\n💡 Wick 導入環境では、連続付与時の誤隔離を防ぐため Wick の Anti-Nuke Whitelist へ RoboPolice を登録しておいてください。'
  }

  const wickReason = tagGuildID
    ? `要注意サーバータグ検知 (${tagGuildID}${primaryGuild?.tag ? ` / ${primaryGuild.tag}` : ''})`
    : (primaryGuild?.tag ? `要注意サーバータグ検知 (${primaryGuild.tag})` : '要注意サーバータグ検知ユーザー')
  const quarantineCmd = wickModeration.formatWickSlashCommand('quarantine', { user: userID, reason: wickReason })
  const banCmd = wickModeration.formatWickSlashCommand('ban', { user: userID, reason: wickReason })
  const casesCmd = wickModeration.formatWickSlashCommand('cases', { user: userID })

  const title = trigger === 'rejoin_persist'
    ? '🚨 要注意サーバータグ対象の再参加検知（処罰ロール再付与）'
    : (roleResult?.status === 'alert_only'
        ? '🔔 要注意サーバータグ検知（通知ルール）'
        : '🚨 要注意サーバータグ検知・自動処罰')

  return {
    title,
    color: (roleResult?.status === 'applied' || roleResult?.status === 'alert_only') ? EMBED_COLORS.RED : EMBED_COLORS.YELLOW_ORANGE,
    description: clamp(actionSummary, 2000),
    fields: [
      {
        name: '対象ユーザー',
        value: clamp(userLines.join('\n'), 1024)
      },
      {
        name: '検知内容',
        value: clamp(tagLines.join('\n'), 1024)
      },
      {
        name: 'Wick コマンド候補（追加処置用・コピペ対応）',
        value: clamp([
          '```',
          quarantineCmd,
          '```',
          `BAN: \`${banCmd}\``,
          `履歴確認: \`${casesCmd}\``
        ].join('\n'), 1024)
      }
    ],
    footer: {
      text: 'サーバータグ自動監視（Wick 共存モード）'
    },
    timestamp: new Date()
  }
}

async function executeEnforcement ({
  guild,
  member,
  user,
  userID,
  rule,
  primaryGuild,
  effectiveTrigger,
  previousReason,
  reason,
  notify,
  delayMs = 0,
  nowMs = Date.now()
}) {
  const liveGuild = global.bot?.guilds?.get?.(guild.id) || guild
  const liveMember = liveGuild.members?.get?.(userID) || member
  if (isExemptMember(liveGuild, liveMember, userID)) {
    return { applied: false, skipped: 'exempt', roleResult: null, alerted: false }
  }

  let roleResult
  if (rule.action === 'alert') {
    roleResult = { applied: false, alreadyHasRole: false, status: 'alert_only', roleID: null, roleName: null }
  } else {
    roleResult = await applyPunishRole(liveGuild, liveMember, userID, rule.roleId, reason)
  }

  // `restricted` was already persisted by checkAndEnforceMember before scheduling/executing.
  setBounded(enforcedCache, `${liveGuild.id}:${userID}:${ruleIdentityKey(rule)}`, nowMs)

  // If the member already left before a delayed assignment ran, rejoin persistence will re-apply
  // the role if they come back — no need to spam a misleading alert now.
  if (roleResult.status === 'member_left') {
    return { roleResult, alerted: false }
  }

  let delivery = { sent: false }
  const cooldownScope = `${effectiveTrigger}:${ruleIdentityKey(rule)}`
  if (notify && !isOnAlertCooldown(liveGuild.id, userID, cooldownScope, nowMs)) {
    const shouldAlert = roleResult.applied ||
      roleResult.status === 'alert_only' ||
      roleResult.status === 'missing_permission' ||
      roleResult.status === 'role_hierarchy' ||
      roleResult.status === 'role_not_found' ||
      roleResult.status === 'managed_role' ||
      roleResult.status === 'api_error' ||
      effectiveTrigger === 'join' ||
      effectiveTrigger === 'rejoin_persist'
    if (shouldAlert) {
      const embed = buildServerTagAlertEmbed({
        guild: liveGuild,
        user,
        member: liveMember,
        rule,
        primaryGuild,
        roleResult,
        trigger: effectiveTrigger,
        previousReason,
        delayMs
      })
      delivery = await altDetector.postModeratorAlert(liveGuild, embed)
      if (delivery.sent) {
        markAlertCooldown(liveGuild.id, userID, cooldownScope, nowMs)
      }
    }
  }

  if (zenoh.isEnabled() && (roleResult.applied || roleResult.status === 'alert_only' || effectiveTrigger === 'join' || effectiveTrigger === 'rejoin_persist')) {
    const uname = user?.global_name || user?.globalName || user?.username || liveMember?.username || userID
    zenoh.publishEvent({
      guildId: liveGuild.id,
      kind: 'member',
      severity: 'high',
      title: `要注意サーバータグ検知: ${uname}`,
      summary: delayMs > 0 ? `${reason}（${formatDelayJa(delayMs)}に付与）` : reason,
      meta: {
        action: rule.action === 'alert' ? 'server_tag_alert' : 'server_tag_punish',
        ruleId: rule.id || null,
        matchType: rule.matchType,
        matchValue: rule.matchValue,
        trigger: effectiveTrigger,
        userId: userID,
        username: uname,
        tagGuildId: primaryGuild?.guildID || null,
        tag: primaryGuild?.tag || null,
        roleId: roleResult.roleID || null,
        roleStatus: roleResult.status,
        delayMs
      }
    })
  }

  return { roleResult, alerted: Boolean(delivery.sent) }
}

async function checkAndEnforceMember (guild, member, {
  trigger = 'join',
  rules = null,
  primaryGuild = null,
  previousPrimaryGuild = null,
  enforce = true,
  notify = true,
  allowRestFallback = false,
  delayMs = null,
  randomFn = Math.random,
  now = Date.now()
} = {}) {
  if (!isGloballyEnabled() || !guild?.id || !member) return { matched: false }
  const activeRules = Array.isArray(rules) ? rules : await getActiveRules(guild.id)
  if (!activeRules.length) return { matched: false }

  const user = member.user || member
  const userID = String(member.id || user?.id || '')
  if (!userID) return { matched: false }
  if (isExemptMember(guild, member, userID)) return { matched: false, exempt: true }

  const flightKey = `${guild.id}:${userID}`
  if (inFlight.has(flightKey)) return { matched: false, skipped: 'in_flight' }
  if (enforce && pendingEnforcements.has(flightKey)) {
    return { matched: true, scheduled: true, skipped: 'pending_delay', userID }
  }
  inFlight.add(flightKey)

  try {
    const nowMs = now instanceof Date ? now.getTime() : Number(now) || Date.now()
    const nowDate = new Date(nowMs)
    let pg = primaryGuild || extractPrimaryGuild(member) || extractPrimaryGuild(user) || getCachedUserTag(userID)
    if (!pg && allowRestFallback) {
      pg = await fetchUserPrimaryGuild(userID, nowMs)
    }

    let matchedRule = findMatchingRule(activeRules, pg)
    let effectiveTrigger = trigger
    let previousReason = null

    if (!matchedRule && trigger === 'join') {
      const existing = await altDB.getMemberProfile(guild.id, userID).catch(() => null)
      if (existing?.status === 'restricted' && String(existing.moderationReason || '').includes(SERVER_TAG_REASON_PREFIX)) {
        const persistRule = findRejoinRule(activeRules, existing.moderationReason)
        if (persistRule) {
          matchedRule = persistRule
          effectiveTrigger = 'rejoin_persist'
          previousReason = existing.moderationReason
        }
      }
    }

    if (!matchedRule) return { matched: false, primaryGuild: pg }

    const ruleKey = ruleIdentityKey(matchedRule)
    const enforceKey = `${guild.id}:${userID}:${ruleKey}`
    if (effectiveTrigger === 'join' || effectiveTrigger === 'rejoin_persist') {
      enforcedCache.delete(enforceKey)
    } else if (effectiveTrigger === 'member_update') {
      const prevMatched = findMatchingRule([matchedRule], previousPrimaryGuild)
      const newlyEquipped = !prevMatched
      if (!newlyEquipped && enforcedCache.has(enforceKey)) {
        return { matched: true, skipped: 'already_enforced', rule: matchedRule, primaryGuild: pg }
      }
    } else if (effectiveTrigger === 'message' && enforcedCache.has(enforceKey)) {
      return { matched: true, skipped: 'already_enforced', rule: matchedRule, primaryGuild: pg }
    }

    const reason = buildModerationReason(matchedRule, pg, { trigger: effectiveTrigger })
    if (!enforce) {
      return {
        matched: true,
        rule: matchedRule,
        trigger: effectiveTrigger,
        userID,
        primaryGuild: pg,
        reason,
        roleResult: {
          applied: false,
          alreadyHasRole: false,
          status: 'dry_run',
          roleID: matchedRule.action === 'role' ? matchedRule.roleId : null
        },
        alerted: false
      }
    }

    const memberRoles = Array.isArray(member?.roles)
      ? member.roles
      : (Array.isArray(guild.members?.get?.(userID)?.roles) ? guild.members.get(userID).roles : [])
    const alreadyHas = matchedRule.action === 'role' && Boolean(matchedRule.roleId && memberRoles.includes(matchedRule.roleId))

    const effectiveDelayMs = (matchedRule.action === 'alert' || alreadyHas)
      ? 0
      : (typeof delayMs === 'number' && Number.isFinite(delayMs) && delayMs >= 0
          ? Math.floor(delayMs)
          : pickRandomDelayMs({
            minSec: matchedRule.delayMinSec,
            maxSec: matchedRule.delayMaxSec,
            randomFn
          }))

    // Immediately record `restricted` in DB before waiting so leaving during the random delay
    // and rejoining still triggers rejoin persistence.
    await moderation.markRestricted(guild.id, userID, reason, { member, user, at: nowDate, tag: 'TAG-GUARD' })

    if (effectiveDelayMs > 0) {
      const executeAt = nowMs + effectiveDelayMs
      const timer = setTimeout(() => {
        pendingEnforcements.delete(flightKey)
        Promise.resolve().then(async () => {
          // Skip if the rule was deleted or disabled while waiting out the random delay.
          if (matchedRule.id) {
            const latest = await getActiveRules(guild.id)
            const stillActive = latest.find(r => r.id === matchedRule.id)
            if (!stillActive) return
          }
          await executeEnforcement({
            guild,
            member,
            user,
            userID,
            rule: matchedRule,
            primaryGuild: pg,
            effectiveTrigger,
            previousReason,
            reason,
            notify,
            delayMs: effectiveDelayMs,
            nowMs: Date.now()
          })
        }).catch(e => {
          global.logger?.warn?.(`[TAG-GUARD]: Delayed enforcement failed for ${userID} in ${guild.id}: ${e.message}`)
        })
      }, effectiveDelayMs)
      timer.unref?.()
      pendingEnforcements.set(flightKey, {
        timer,
        scheduledAt: nowMs,
        executeAt,
        delayMs: effectiveDelayMs,
        ruleId: matchedRule.id || null,
        ruleKey,
        trigger: effectiveTrigger
      })
      return {
        matched: true,
        scheduled: true,
        delayMs: effectiveDelayMs,
        executeAt,
        rule: matchedRule,
        trigger: effectiveTrigger,
        userID,
        primaryGuild: pg,
        reason,
        roleResult: {
          applied: false,
          alreadyHasRole: false,
          status: 'scheduled',
          roleID: matchedRule.roleId,
          delayMs: effectiveDelayMs
        },
        alerted: false
      }
    }

    const res = await executeEnforcement({
      guild,
      member,
      user,
      userID,
      rule: matchedRule,
      primaryGuild: pg,
      effectiveTrigger,
      previousReason,
      reason,
      notify,
      delayMs: 0,
      nowMs
    })

    return {
      matched: true,
      scheduled: false,
      delayMs: 0,
      rule: matchedRule,
      trigger: effectiveTrigger,
      userID,
      primaryGuild: pg,
      reason,
      roleResult: res.roleResult,
      alerted: res.alerted
    }
  } finally {
    inFlight.delete(flightKey)
  }
}

function buildMemberLike (guild, rawMember, rawUser) {
  const user = rawUser || rawMember?.user || {}
  const userID = String(user.id || rawMember?.id || '')
  const cached = guild?.members?.get?.(userID) || null
  const roles = Array.isArray(rawMember?.roles)
    ? rawMember.roles
    : (Array.isArray(cached?.roles) ? cached.roles : [])
  return {
    id: userID,
    username: user.username || cached?.username || null,
    nick: rawMember?.nick ?? cached?.nick ?? null,
    avatar: rawMember?.avatar ?? cached?.avatar ?? null,
    bot: Boolean(user.bot ?? cached?.bot),
    joinedAt: rawMember?.joined_at || cached?.joinedAt || null,
    roles,
    permissions: cached?.permissions || null,
    user: {
      id: userID,
      username: user.username || cached?.user?.username || null,
      global_name: user.global_name || user.globalName || cached?.user?.globalName || null,
      avatar: user.avatar || cached?.user?.avatar || null,
      bot: Boolean(user.bot ?? cached?.user?.bot),
      primary_guild: user.primary_guild || user.primaryGuild || user.clan || null
    }
  }
}

async function onRawPacket (packet, { now = Date.now(), delayMs = null, randomFn = Math.random } = {}) {
  if (!packet || packet.op !== 0 || !packet.t || !packet.d) return { handled: false }
  const d = packet.d

  switch (packet.t) {
    case 'GUILD_CREATE':
    case 'GUILD_MEMBERS_CHUNK': {
      for (const m of d.members || []) {
        if (m?.user?.id && !m.user.bot) {
          const pg = extractPrimaryGuild(m.user)
          if (pg) rememberUserTag(m.user.id, pg, now)
        }
      }
      return { handled: true, type: packet.t }
    }
    case 'USER_UPDATE': {
      if (d.id && !d.bot) {
        rememberUserTag(d.id, extractPrimaryGuild(d), now)
      }
      return { handled: true, type: packet.t }
    }
    case 'GUILD_MEMBER_ADD': {
      const user = d.user
      if (!d.guild_id || !user?.id || user.bot) return { handled: false }
      const pg = extractPrimaryGuild(user)
      rememberUserTag(user.id, pg, now)
      if (!isGloballyEnabled()) return { handled: true, type: packet.t }
      const guild = global.bot?.guilds?.get?.(String(d.guild_id))
      if (!guild) return { handled: false }
      const index = await getRuleIndex(guild.id)
      if (!index.enabled.length) return { handled: true, type: packet.t }
      const rules = index.enabled
      const memberLike = buildMemberLike(guild, d, user)
      const result = await checkAndEnforceMember(guild, memberLike, {
        trigger: 'join',
        rules,
        primaryGuild: pg,
        allowRestFallback: false,
        delayMs,
        randomFn,
        now
      })
      if (result?.matched) {
        recentRawJoins.mark(`${guild.id}:${user.id}`, 10 * 1000, now instanceof Date ? now.getTime() : Number(now) || Date.now())
      }
      return { handled: true, type: packet.t, result }
    }
    case 'GUILD_MEMBER_UPDATE': {
      const user = d.user
      if (!d.guild_id || !user?.id || user.bot) return { handled: false }
      const pg = extractPrimaryGuild(user)
      const prev = rememberUserTag(user.id, pg, now)
      if (!isGloballyEnabled() || !pg) return { handled: true, type: packet.t }
      const guild = global.bot?.guilds?.get?.(String(d.guild_id))
      if (!guild) return { handled: false }
      const index = await getRuleIndex(guild.id)
      if (!findMatchingRule(index, pg)) return { handled: true, type: packet.t }
      const rules = index.enabled
      const memberLike = buildMemberLike(guild, d, user)
      const result = await checkAndEnforceMember(guild, memberLike, {
        trigger: 'member_update',
        rules,
        primaryGuild: pg,
        previousPrimaryGuild: prev,
        allowRestFallback: false,
        delayMs,
        randomFn,
        now
      })
      return { handled: true, type: packet.t, result }
    }
    case 'MESSAGE_CREATE': {
      const author = d.author
      if (!d.guild_id || !author?.id || author.bot) return { handled: false }
      const pg = extractPrimaryGuild(author)
      if (!pg) return { handled: false }
      const prev = rememberUserTag(author.id, pg, now)
      if (!isGloballyEnabled()) return { handled: true, type: packet.t }
      const guild = global.bot?.guilds?.get?.(String(d.guild_id))
      if (!guild) return { handled: false }
      const index = await getRuleIndex(guild.id)
      if (!findMatchingRule(index, pg)) return { handled: true, type: packet.t }
      const rules = index.enabled
      const memberLike = buildMemberLike(guild, d.member, author)
      const result = await checkAndEnforceMember(guild, memberLike, {
        trigger: 'message',
        rules,
        primaryGuild: pg,
        previousPrimaryGuild: prev,
        allowRestFallback: false,
        delayMs,
        randomFn,
        now
      })
      return { handled: true, type: packet.t, result }
    }
    default:
      return { handled: false }
  }
}

async function onMemberJoin (guild, member, { now = Date.now(), delayMs = null, randomFn = Math.random } = {}) {
  if (!isGloballyEnabled() || !guild?.id || !member) return { matched: false }
  const userID = String(member.id || member.user?.id || '')
  const nowMs = now instanceof Date ? now.getTime() : Number(now) || Date.now()
  if (userID && recentRawJoins.isOn(`${guild.id}:${userID}`, nowMs)) {
    return { matched: false, skipped: 'handled_by_raw_ws' }
  }
  const rules = await getActiveRules(guild.id)
  if (!rules.length) return { matched: false }
  return checkAndEnforceMember(guild, member, {
    trigger: 'join',
    rules,
    allowRestFallback: true,
    delayMs,
    randomFn,
    now
  })
}

// Fetches all guild members via Discord REST GET /guilds/:id/members (which returns raw JSON
// including User.primary_guild) and scans for members matching any active rule for this guild.
async function scanGuildForWatchedTags (guild, {
  enforce = true,
  notify = true,
  delayMs = null,
  randomFn = Math.random,
  maxPages = DEFAULT_SCAN_MAX_PAGES,
  now = Date.now()
} = {}) {
  const summary = {
    rulesCount: 0,
    scanned: 0,
    usedRest: false,
    matches: [],
    enforced: 0,
    scheduled: 0,
    alertedOnly: 0,
    alreadyRestricted: 0,
    failed: 0,
    skippedExempt: 0
  }
  if (!isGloballyEnabled() || !guild?.id) return summary

  const activeRules = await getActiveRules(guild.id)
  summary.rulesCount = activeRules.length
  if (!activeRules.length) return summary

  const rawMembers = []
  if (typeof global.bot?.requestHandler?.request === 'function') {
    let after = '0'
    for (let page = 0; page < maxPages; page++) {
      let batch
      try {
        batch = await global.bot.requestHandler.request('GET', `/guilds/${guild.id}/members?limit=1000&after=${after}`, true)
      } catch (_) {
        break
      }
      if (!Array.isArray(batch)) break
      summary.usedRest = true
      for (const m of batch) rawMembers.push(m)
      if (batch.length < 1000) break
      const lastID = batch[batch.length - 1]?.user?.id
      if (!lastID || String(lastID) === after) break
      after = String(lastID)
    }
  }

  const candidates = rawMembers.length > 0
    ? rawMembers.map(m => ({ member: buildMemberLike(guild, m, m.user), pg: extractPrimaryGuild(m.user) }))
    : [...(guild.members?.values?.() || [])].map(m => ({
        member: m,
        pg: extractPrimaryGuild(m) || getCachedUserTag(m.id || m.user?.id)
      }))

  for (const { member, pg } of candidates) {
    const userID = String(member?.id || member?.user?.id || '')
    if (!userID || member.bot || member.user?.bot) continue
    summary.scanned++
    if (pg) rememberUserTag(userID, pg, now)
    const matchedRule = findMatchingRule(activeRules, pg)
    if (!matchedRule) continue
    if (isExemptMember(guild, member, userID)) {
      summary.skippedExempt++
      continue
    }
    const res = await checkAndEnforceMember(guild, member, {
      trigger: 'scan',
      rules: activeRules,
      primaryGuild: pg,
      enforce,
      notify,
      allowRestFallback: false,
      delayMs,
      randomFn,
      now
    })
    summary.matches.push({
      userID,
      username: member.username || member.user?.username || userID,
      rule: matchedRule,
      primaryGuild: pg,
      roleResult: res.roleResult || null,
      scheduled: Boolean(res.scheduled),
      delayMs: res.delayMs || 0
    })
    if (res.scheduled) summary.scheduled++
    else if (res.roleResult?.status === 'applied') summary.enforced++
    else if (res.roleResult?.status === 'alert_only') summary.alertedOnly++
    else if (res.roleResult?.status === 'already_has_role') summary.alreadyRestricted++
    else if (enforce && res.roleResult && res.roleResult.status !== 'dry_run') summary.failed++
  }

  return summary
}

function startStartupScan () {
  stopStartupScan()
  if (!isGloballyEnabled() || process.env.SERVER_TAG_STARTUP_SCAN === 'false') return
  startupScanTimer = setTimeout(async () => {
    startupScanTimer = null
    if (!global.bot?.guilds) return
    const guilds = ownerFirst([...global.bot.guilds.values()])
    for (const guild of guilds) {
      try {
        const res = await scanGuildForWatchedTags(guild, { enforce: true, notify: true })
        if (res.matches.length > 0) {
          global.logger?.info?.(`[TAG-GUARD]: Startup scan in ${guild.id} (${guild.name}): rules=${res.rulesCount}, scanned=${res.scanned}, matches=${res.matches.length}, scheduled=${res.scheduled}, enforced=${res.enforced}, alerted=${res.alertedOnly}`)
        }
      } catch (e) {
        global.logger?.warn?.(`[TAG-GUARD]: Startup scan failed in ${guild.id}: ${e.message}`)
      }
    }
  }, STARTUP_SCAN_DELAY_MS)
  startupScanTimer.unref?.()
}

module.exports = {
  DEFAULT_DELAY_MIN_SEC,
  DEFAULT_DELAY_MAX_SEC,
  SERVER_TAG_REASON_PREFIX,
  defaultDelayRangeSec,
  pickRandomDelayMs,
  formatDelayJa,
  formatDelayEn,
  formatRuleSummary,
  isGloballyEnabled,
  getRuleIndex,
  getActiveRules,
  resolveRuleRole,
  extractPrimaryGuild,
  findMatchingRule,
  findRejoinRule,
  rememberUserTag,
  getCachedUserTag,
  fetchUserPrimaryGuild,
  isExemptMember,
  applyPunishRole,
  buildServerTagAlertEmbed,
  checkAndEnforceMember,
  onRawPacket,
  onMemberJoin,
  scanGuildForWatchedTags,
  startStartupScan,
  stopStartupScan,
  clearPendingEnforcements,
  resetRuntimeState,
  _pendingCount: () => pendingEnforcements.size
}
