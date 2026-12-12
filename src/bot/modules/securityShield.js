// Generic, per-guild comprehensive Anti-Raid & Security Shield (zero AI cost, zero hardcoded IDs,
// strictly non-destructive: NO automatic kick/ban):
//   1. Deleted-message log image redaction (`extractAttachmentSummary`) to prevent secondary server suspension
//   2. Server security permission & webhook audit (`auditGuildSecurity`) to close blind-spot channels
//   3. Graduated Trust Role auto-promotion (`maybePromoteTrustRole`) so @everyone media/links can be locked
//   4. User-installed External App spam burst defense (`onRawPacket` MESSAGE_CREATE) targeting the invoking user
//   5. Compromised-account cross-channel spam containment & dangerous executable attachment deletion
//   6. Message-edit entrapment ("Edit-to-Ban") moderator diff alerts (`onMessageEdit`)
//   7. Mass-join raid burst detection & Discord Incident Actions invite/DM auto-pause (`onMemberJoin`)
//   8. Non-RoboPolice Webhook abuse / hijack burst containment (`onMessage`)
//   9. Thread / Forum / Poll flood containment (`onRawPacket` THREAD_CREATE / MESSAGE_CREATE poll)

const altDB = require('../../db/interfaces/postgres/altDetection')
const securityShieldSettings = require('../../db/interfaces/postgres/securityShieldSettings')
const tokenBombSettings = require('../../db/interfaces/postgres/tokenBombSettings')
const altDetector = require('./altDetector')
const tokenBombGuard = require('./tokenBombGuard')
const wickModeration = require('./wickModeration')
const { EMBED_COLORS } = require('../utils/constants')
const { formatJstDate } = require('../utils/youtube')
const zenoh = require('../../miscellaneous/zenoh')

const DISCORD_EPOCH = 1420070400000
const MAX_TRACKED_KEYS = 5000
const ALERT_COOLDOWN_MS = 2 * 60 * 1000
const JOIN_RAID_ALERT_COOLDOWN_MS = 5 * 60 * 1000

const DANGEROUS_EXT_RE = /\.(?:exe|scr|bat|cmd|com|pif|msi|msp|vbs|vbe|jse|wsf|wsh|hta|lnk|cpl|reg|dll|apk|dmg|iso|img)$/i
const URL_RE = /https?:\/\/\S+|discord(?:\.gg|app\.com\/invite|\.com\/invite)\/[A-Za-z0-9-]+/i

// High-risk entrapment / child-safety bait phrases commonly used in Edit-to-Ban attacks.
const ENTRAPMENT_PATTERNS = [
  /何歳(?:です|なの|だ|？|\?|$)/i,
  /年齢(?:は|教えて|いくつ)/i,
  /未成年|小学生|中学生|ロリ|ショタ|児童ポルノ|児童性的/i,
  /\b(?:how old are you|are you under\s?1[38]|underage|minor|child\s+safety|predator|csam|cp\b|illegal content to minors)/i
]

const crossChannelHistory = new Map() // `${guildID}:${userID}` -> [{ ts, channelID, messageID, sig }]
const externalAppHistory = new Map() // `${guildID}:${invokingUserID}` -> [{ ts, channelID, messageID, appID }]
const webhookHistory = new Map() // `${guildID}:${webhookID}` -> [{ ts, channelID, messageID, everyonePing }]
const threadPollHistory = new Map() // `${guildID}:${userID}` -> [{ ts, kind, refID }]
const joinHistory = new Map() // guildID -> [{ ts, userID, username, accountCreatedAt, defaultAvatar }]
const trustMsgCounts = new Map() // `${guildID}:${userID}` -> number
const alertCooldowns = new Map() // key -> expiresAt

function setBounded (map, key, value, max = MAX_TRACKED_KEYS) {
  if (map.has(key)) map.delete(key)
  if (map.size >= max) {
    const oldest = map.keys().next().value
    map.delete(oldest)
  }
  map.set(key, value)
}

function resetRuntimeState () {
  crossChannelHistory.clear()
  externalAppHistory.clear()
  webhookHistory.clear()
  threadPollHistory.clear()
  joinHistory.clear()
  trustMsgCounts.clear()
  alertCooldowns.clear()
}

function isGloballyEnabled () {
  return process.env.SECURITY_SHIELD !== 'false'
}

function isOnCooldown (key, now = Date.now()) {
  const exp = alertCooldowns.get(key)
  if (!exp) return false
  if (exp <= now) {
    alertCooldowns.delete(key)
    return false
  }
  return true
}

function markCooldown (key, ms = ALERT_COOLDOWN_MS, now = Date.now()) {
  setBounded(alertCooldowns, key, now + ms)
}

function clamp (str, max) {
  const s = String(str ?? '')
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`
}

function snowflakeTimestamp (id) {
  if (!id || !/^\d{15,22}$/.test(String(id))) return null
  try {
    return Number((BigInt(String(id)) >> 22n) + BigInt(DISCORD_EPOCH))
  } catch (_) {
    return null
  }
}

function botHasPerm (guild, permName) {
  const botID = global.bot?.user?.id
  if (!guild?.id || !botID) return false
  const botMember = guild.members?.get?.(botID)
  if (!botMember?.permissions) return false
  if (typeof botMember.permissions.has === 'function') {
    return Boolean(botMember.permissions.has(permName) || botMember.permissions.has('administrator'))
  }
  return Boolean(botMember.permissions.json?.[permName] || botMember.permissions.json?.administrator)
}

function highestRolePosition (guild, member) {
  if (!guild?.roles || !member || !Array.isArray(member.roles) || !member.roles.length) return -1
  let highest = -1
  for (const rID of member.roles) {
    const r = guild.roles.get?.(rID)
    if (r && typeof r.position === 'number' && r.position > highest) highest = r.position
  }
  return highest
}

function botOutranksMember (guild, member) {
  const botID = global.bot?.user?.id
  if (!guild?.id || !botID) return false
  if (guild.ownerID && String(member?.id || member?.user?.id) === String(guild.ownerID)) return false
  const botMember = guild.members?.get?.(botID)
  if (!botMember) return false
  const botPos = highestRolePosition(guild, botMember)
  const targetPos = highestRolePosition(guild, member)
  if (botPos < 0 && targetPos < 0) return true
  return botPos > targetPos
}

async function deleteMessageByIds (channelID, messageID, reason) {
  if (!channelID || !messageID) return false
  try {
    if (typeof global.bot?.deleteMessage === 'function') {
      await global.bot.deleteMessage(channelID, messageID, reason)
      return true
    }
    if (typeof global.bot?.requestHandler?.request === 'function') {
      await global.bot.requestHandler.request('DELETE', `/channels/${channelID}/messages/${messageID}`, true, { reason })
      return true
    }
  } catch (_) {}
  return false
}

async function applyReversibleContainment (guild, member, userID, { action = 'delete_timeout', roleId = null, timeoutSec = 3600, reason = 'RoboPolice Security Shield' }) {
  if (!guild?.id || !userID || action === 'delete_only') {
    return { applied: false, action, status: 'delete_only' }
  }
  const liveMember = guild.members?.get?.(userID) || member
  if (!liveMember || liveMember.bot || liveMember.user?.bot) {
    return { applied: false, action, status: 'not_human_member' }
  }
  const auditReason = String(reason).slice(0, 500)

  if (action === 'delete_role') {
    const role = roleId ? guild.roles?.get?.(roleId) : null
    if (!roleId || !role) return { applied: false, action, status: 'role_not_found', roleID: roleId }
    if (role.managed) return { applied: false, action, status: 'managed_role', roleID: roleId }
    if (!botHasPerm(guild, 'manageRoles')) return { applied: false, action, status: 'missing_permission', roleID: roleId }
    const botPos = highestRolePosition(guild, guild.members?.get?.(global.bot?.user?.id))
    if (botPos >= 0 && typeof role.position === 'number' && botPos <= role.position) {
      return { applied: false, action, status: 'role_hierarchy', roleID: roleId }
    }
    try {
      if (typeof guild.addMemberRole === 'function') {
        await guild.addMemberRole(userID, roleId, auditReason)
      } else {
        await global.bot.requestHandler.request('PUT', `/guilds/${guild.id}/members/${userID}/roles/${roleId}`, true, { reason: auditReason })
      }
      return { applied: true, action, status: 'role_assigned', roleID: roleId }
    } catch (err) {
      return { applied: false, action, status: 'api_error', roleID: roleId, error: String(err?.message || '') }
    }
  }

  if (action === 'delete_timeout') {
    if (!botHasPerm(guild, 'moderateMembers')) return { applied: false, action, status: 'missing_permission' }
    if (!botOutranksMember(guild, liveMember)) return { applied: false, action, status: 'role_hierarchy' }
    const until = new Date(Date.now() + timeoutSec * 1000).toISOString()
    try {
      if (typeof guild.editMember === 'function') {
        await guild.editMember(userID, { communicationDisabledUntil: until }, auditReason)
      } else if (typeof global.bot?.requestHandler?.request === 'function') {
        await global.bot.requestHandler.request('PATCH', `/guilds/${guild.id}/members/${userID}`, true, {
          communication_disabled_until: until,
          reason: auditReason
        })
      } else {
        return { applied: false, action, status: 'no_api' }
      }
      return { applied: true, action, status: 'timed_out', until, timeoutSec }
    } catch (err) {
      return { applied: false, action, status: 'api_error', error: String(err?.message || '') }
    }
  }

  return { applied: false, action, status: 'unknown_action' }
}

async function markRestrictedSafe (guildID, userID, reason, userObj, now = Date.now()) {
  if (!guildID || !userID) return
  try {
    const existing = await altDB.getMemberProfile(guildID, userID).catch(() => null)
    const rank = { active: 0, left: 1, restricted: 2, kicked: 3, banned: 4 }
    if ((rank[existing?.status] ?? 0) > rank.restricted) return
    await altDB.markMemberStatus(guildID, userID, 'restricted', {
      reason,
      at: new Date(now),
      profile: {
        userID: String(userID),
        username: userObj?.username || null,
        globalName: userObj?.globalName || userObj?.global_name || null,
        accountCreatedAt: wickModeration.snowflakeToDate(userID)
      }
    })
  } catch (_) {}
}

// ==================== 1A. DELETED LOG IMAGE REDACTION ====================
function extractAttachmentSummary (attachmentUrls) {
  if (!Array.isArray(attachmentUrls) || !attachmentUrls.length) return []
  return attachmentUrls.slice(0, 10).map((raw, idx) => {
    try {
      const u = new URL(String(raw))
      const seg = decodeURIComponent(u.pathname.split('/').pop() || '')
      return seg ? `\`${seg.slice(0, 80)}\`` : `\`attachment-${idx + 1}\``
    } catch (_) {
      return `\`attachment-${idx + 1}\``
    }
  })
}

async function shouldRedactDeleteLogImages (guildID) {
  if (!isGloballyEnabled() || !guildID) return false
  const cfg = await securityShieldSettings.getSettings(guildID).catch(() => null)
  return cfg ? Boolean(cfg.redactDeleteLogImages) : true
}

// ==================== 3B. DANGEROUS EXECUTABLE ATTACHMENTS ====================
function findDangerousAttachments (attachments) {
  if (!Array.isArray(attachments) || !attachments.length) return []
  const hits = []
  for (const att of attachments) {
    const name = String(att?.filename || '').trim()
    if (!name) continue
    if (DANGEROUS_EXT_RE.test(name)) {
      hits.push({ filename: name.slice(0, 120), size: att.size ?? null })
    }
  }
  return hits
}

// ==================== 3A. COMPROMISED-ACCOUNT CROSS-CHANNEL SPAM ====================
function buildCrossChannelSignature (message) {
  const rawText = String(message?.content || '').trim().toLowerCase().replace(/\s+/g, ' ')
  const attNames = (message?.attachments || []).map(a => String(a?.filename || '').toLowerCase()).filter(Boolean).sort()
  const embedParts = (message?.embeds || []).map(e => String(e?.url || e?.title || '').toLowerCase()).filter(Boolean)
  const hasRich = attNames.length > 0 || embedParts.length > 0 || URL_RE.test(rawText)
  if (!hasRich && rawText.length < 12) return null
  return `${rawText.slice(0, 200)}|${attNames.join(',')}|${embedParts.join(',')}`
}

async function checkCrossChannelSpam (message, settings, now = Date.now()) {
  if (!settings.crossChannelSpamEnabled) return { triggered: false }
  const guild = message.channel.guild
  const userID = String(message.author.id)
  const sig = buildCrossChannelSignature(message)
  if (!sig) return { triggered: false }

  const key = `${guild.id}:${userID}`
  const cutoff = now - settings.crossChannelWindowSec * 1000
  const list = (crossChannelHistory.get(key) || []).filter(e => e.ts >= cutoff)
  list.push({ ts: now, channelID: String(message.channel.id), messageID: String(message.id || ''), sig })
  setBounded(crossChannelHistory, key, list)

  const matching = list.filter(e => e.sig === sig)
  const distinctChannels = [...new Set(matching.map(e => e.channelID))]
  if (distinctChannels.length < settings.crossChannelThreshold) return { triggered: false }

  // Consume matched records so we don't fire twice for the same burst
  setBounded(crossChannelHistory, key, list.filter(e => e.sig !== sig))

  let deletedCount = 0
  for (const item of matching) {
    if (item.messageID === String(message.id || '') && typeof message.delete === 'function') {
      try {
        await message.delete('Cross-channel spam containment')
        deletedCount++
        continue
      } catch (_) {}
    }
    if (await deleteMessageByIds(item.channelID, item.messageID, 'Cross-channel spam containment')) {
      deletedCount++
    }
  }

  const reason = `複数チャンネル横断スパム検知（${settings.crossChannelWindowSec}秒以内に${distinctChannels.length}チャンネルへ同一投稿）`
  const actionResult = await applyReversibleContainment(guild, message.member, userID, {
    action: settings.crossChannelAction,
    roleId: settings.punishRoleId,
    timeoutSec: settings.timeoutSec,
    reason
  })
  await markRestrictedSafe(guild.id, userID, reason, message.author, now)

  const wickReason = '乗っ取り／横断スパム検知'
  const embed = {
    title: '🚨 乗っ取り疑い・複数チャンネル横断スパムを遮断しました',
    color: EMBED_COLORS.RED,
    description: [
      `✅ **${distinctChannels.length} チャンネル**への連続同一投稿を検知し、**${deletedCount}/${matching.length} 件**を削除しました。`,
      actionResult.status === 'timed_out'
        ? `🔇 送信者を **${tokenBombGuard.formatDurationJa(settings.timeoutSec)}** タイムアウトしました。`
        : actionResult.status === 'role_assigned'
          ? `🏷️ 処罰ロール <@&${actionResult.roleID}> を付与しました。`
          : 'ℹ️ 自動削除＋通知のみ実行しました（自動BAN/Kickなし）。'
    ].join('\n'),
    fields: [
      {
        name: '対象ユーザー',
        value: `<@${userID}> (**${message.author.username || userID}**)\nID: \`${userID}\``
      },
      {
        name: '投稿先チャンネル',
        value: clamp(distinctChannels.map(id => `<#${id}>`).join(' '), 1024)
      },
      {
        name: 'Wick コマンド候補（手動処置用・コピペ対応）',
        value: clamp([
          `隔離: \`${wickModeration.formatWickSlashCommand('quarantine', { user: userID, reason: wickReason })}\``,
          `BAN: \`${wickModeration.formatWickSlashCommand('ban', { user: userID, reason: wickReason })}\``
        ].join('\n'), 1024)
      }
    ],
    footer: { text: 'RoboPolice Security Shield（横断スパム防御）' },
    timestamp: new Date(now)
  }
  await altDetector.postModeratorAlert(guild, embed)

  if (zenoh.isEnabled()) {
    zenoh.publishEvent({
      guildId: guild.id,
      kind: 'security',
      severity: 'high',
      title: '複数チャンネル横断スパム遮断',
      summary: `${message.author.username || userID}: ${distinctChannels.length}ch (${deletedCount}件削除 / ${actionResult.status})`,
      meta: { action: 'cross_channel_spam', userId: userID, channels: distinctChannels.length, deletedCount }
    })
  }

  return { triggered: true, distinctChannels, deletedCount, actionResult }
}

// ==================== 6. WEBHOOK ABUSE GUARD ====================
function isRoboPoliceAuditChannel (guildID, channelID) {
  const gs = global.bot?.guildSettingsCache?.[guildID]
  if (!gs?.event_logs) return false
  return Object.values(gs.event_logs).includes(String(channelID))
}

async function checkWebhookAbuse (message, settings, now = Date.now()) {
  if (!settings.webhookGuardEnabled || !message.webhookID) return { triggered: false }
  const guild = message.channel.guild
  if (isRoboPoliceAuditChannel(guild.id, message.channel.id)) return { triggered: false }

  const whId = String(message.webhookID)
  const key = `${guild.id}:${whId}`
  const cutoff = now - settings.webhookBurstWindowSec * 1000
  const everyonePing = /@(?:everyone|here)/.test(String(message.content || ''))
  const list = (webhookHistory.get(key) || []).filter(e => e.ts >= cutoff)
  list.push({ ts: now, channelID: String(message.channel.id), messageID: String(message.id || ''), everyonePing })
  setBounded(webhookHistory, key, list)

  const pingCount = list.filter(e => e.everyonePing).length
  if (list.length < settings.webhookBurstThreshold && pingCount < 2) {
    return { triggered: false }
  }

  const batch = [...list]
  webhookHistory.delete(key)

  let deletedCount = 0
  for (const item of batch) {
    if (await deleteMessageByIds(item.channelID, item.messageID, 'Webhook spam burst protection')) {
      deletedCount++
    }
  }

  let webhookDeleted = false
  if (settings.webhookAutoDelete && botHasPerm(guild, 'manageWebhooks') && typeof global.bot?.requestHandler?.request === 'function') {
    try {
      await global.bot.requestHandler.request('DELETE', `/webhooks/${whId}`, true, { reason: 'RoboPolice: Webhook spam burst detected' })
      webhookDeleted = true
    } catch (_) {}
  }

  const cdKey = `webhook:${guild.id}:${whId}`
  if (!isOnCooldown(cdKey, now)) {
    markCooldown(cdKey, ALERT_COOLDOWN_MS, now)
    await altDetector.postModeratorAlert(guild, {
      title: '🚨 Webhook スパム／乗っ取り連投を検知しました',
      color: EMBED_COLORS.RED,
      description: [
        `Webhook \`${whId}\` から ${settings.webhookBurstWindowSec}秒以内に **${batch.length}件**（\`@everyone/@here\`: ${pingCount}件）の連投を検知し、**${deletedCount}件**を削除しました。`,
        webhookDeleted
          ? '🗑️ 自動削除設定により該当 Webhook を削除しました。'
          : '💡 不正な Webhook の場合はチャンネル設定 → 連携サービス → ウェブフックから削除してください。'
      ].join('\n'),
      fields: [{ name: '対象チャンネル', value: `<#${message.channel.id}>` }],
      footer: { text: 'RoboPolice Security Shield（Webhook 防御）' },
      timestamp: new Date(now)
    })
  }

  return { triggered: true, webhookID: whId, deletedCount, webhookDeleted }
}

// ==================== 1C. GRADUATED TRUST ROLE AUTO-PROMOTION ====================
async function maybePromoteTrustRole (guild, member, settings, now = Date.now()) {
  if (!settings.trustRoleEnabled || !settings.trustRoleId || !guild?.id || !member) return { promoted: false }
  const userID = String(member.id || member.user?.id || '')
  if (!userID || member.bot || member.user?.bot) return { promoted: false }

  const roleID = settings.trustRoleId
  const role = guild.roles?.get?.(roleID)
  if (!role || role.managed) return { promoted: false }
  if (Array.isArray(member.roles) && member.roles.includes(roleID)) return { promoted: false }

  const countKey = `${guild.id}:${userID}`
  const count = (trustMsgCounts.get(countKey) || 0) + 1
  setBounded(trustMsgCounts, countKey, count)
  if (count < settings.trustMinMessages) return { promoted: false }

  const createdAt = wickModeration.snowflakeToDate(userID)
  if (createdAt && settings.trustMinAccountDays > 0) {
    const accountDays = (now - createdAt.getTime()) / 86400000
    if (accountDays < settings.trustMinAccountDays) return { promoted: false }
  }

  const joinedMs = member.joinedAt ? new Date(member.joinedAt).getTime() : null
  if (settings.trustMinMemberDays > 0) {
    if (!joinedMs || Number.isNaN(joinedMs)) return { promoted: false }
    const memberDays = (now - joinedMs) / 86400000
    if (memberDays < settings.trustMinMemberDays) return { promoted: false }
  }

  const profile = await altDB.getMemberProfile(guild.id, userID).catch(() => null)
  if (profile && ['restricted', 'kicked', 'banned'].includes(profile.status)) {
    return { promoted: false, reason: 'offender_status' }
  }

  if (!botHasPerm(guild, 'manageRoles')) return { promoted: false, reason: 'missing_permission' }
  const botPos = highestRolePosition(guild, guild.members?.get?.(global.bot?.user?.id))
  if (botPos >= 0 && typeof role.position === 'number' && botPos <= role.position) {
    return { promoted: false, reason: 'role_hierarchy' }
  }

  try {
    const reason = `Trust Role auto-promotion (${settings.trustMinMemberDays}d member / ${settings.trustMinAccountDays}d account / ${count} msgs)`
    if (typeof guild.addMemberRole === 'function') {
      await guild.addMemberRole(userID, roleID, reason)
    } else {
      await global.bot.requestHandler.request('PUT', `/guilds/${guild.id}/members/${userID}/roles/${roleID}`, true, { reason })
    }
    if (Array.isArray(member.roles) && !member.roles.includes(roleID)) member.roles.push(roleID)
    return { promoted: true, roleID }
  } catch (_) {
    return { promoted: false, reason: 'api_error' }
  }
}

// ==================== MAIN MESSAGE HOOK ====================
async function onMessage (message, { now = Date.now() } = {}) {
  if (!isGloballyEnabled()) return { handled: false }
  const guild = message?.channel?.guild
  if (!guild?.id || !message?.author) return { handled: false }
  if (global.bot?.user?.id && String(message.author.id) === String(global.bot.user.id)) {
    return { handled: false }
  }

  const settings = await securityShieldSettings.getSettings(guild.id)

  // Webhook abuse guard
  if (message.webhookID) {
    const whRes = await checkWebhookAbuse(message, settings, now)
    if (whRes.triggered) return { handled: true, type: 'webhook_abuse', ...whRes }
    return { handled: false }
  }

  if (message.author.bot) return { handled: false }

  // Dangerous executable attachment filter (delete + alert only, zero false punishment)
  if (settings.dangerousAttachmentEnabled) {
    const dangerous = findDangerousAttachments(message.attachments)
    if (dangerous.length > 0) {
      let deleted = false
      try {
        if (typeof message.delete === 'function') {
          await message.delete('Dangerous executable attachment blocked')
          deleted = true
        } else {
          deleted = await deleteMessageByIds(message.channel.id, message.id, 'Dangerous executable attachment blocked')
        }
      } catch (_) {}

      const userID = String(message.author.id)
      await altDetector.postModeratorAlert(guild, {
        title: '⚠️ 危険な実行ファイル添付を検知・削除しました',
        color: EMBED_COLORS.YELLOW_ORANGE,
        description: deleted
          ? 'マルウェア感染・トークン窃取防止のため、実行可能形式の添付ファイルを含むメッセージを削除しました（自動処罰なし）。'
          : '⚠️ 実行可能形式の添付ファイルを検知しましたが削除に失敗しました。手動で確認してください。',
        fields: [
          { name: '送信者', value: `<@${userID}> (**${message.author.username || userID}** / \`${userID}\`)` },
          { name: '対象チャンネル / ファイル', value: `<#${message.channel.id}>\n${dangerous.map(d => `・\`${d.filename}\``).join('\n')}` }
        ],
        footer: { text: 'RoboPolice Security Shield（危険添付ファイル防御）' },
        timestamp: new Date(now)
      })
      return { handled: true, type: 'dangerous_attachment', deleted, dangerous }
    }
  }

  // Compromised-account cross-channel spam burst
  const spamRes = await checkCrossChannelSpam(message, settings, now)
  if (spamRes.triggered) return { handled: true, type: 'cross_channel_spam', ...spamRes }

  // Graduated Trust Role auto-promotion
  if (settings.trustRoleEnabled && message.member) {
    await maybePromoteTrustRole(guild, message.member, settings, now).catch(() => {})
  }

  return { handled: false }
}

// ==================== 4. EDIT-TO-BAN ENTRAPMENT ALERT ====================
function hasEntrapmentPhrase (text) {
  if (!text || typeof text !== 'string') return false
  return ENTRAPMENT_PATTERNS.some(re => re.test(text))
}

async function onMessageEdit (newMessage, oldMessage, { now = Date.now() } = {}) {
  if (!isGloballyEnabled()) return { detected: false }
  const guild = newMessage?.channel?.guild
  if (!guild?.id || !newMessage?.author || newMessage.author.bot) return { detected: false }
  if (global.bot?.user?.id && String(newMessage.author.id) === String(global.bot.user.id)) return { detected: false }

  const settings = await securityShieldSettings.getSettings(guild.id)
  if (!settings.editTrapAlertEnabled) return { detected: false }

  const oldText = String(oldMessage?.content || '').trim()
  const newText = String(newMessage?.content || '').trim()
  if (!oldText || !newText || oldText === newText) return { detected: false }

  const origTs = snowflakeTimestamp(newMessage.id)
  if (!origTs) return { detected: false }
  const ageSec = Math.floor((now - origTs) / 1000)
  if (ageSec < settings.editTrapMinAgeSec) return { detected: false }

  if (!hasEntrapmentPhrase(newText) || hasEntrapmentPhrase(oldText)) {
    return { detected: false }
  }

  const userID = String(newMessage.author.id)
  const cdKey = `edittrap:${guild.id}:${newMessage.id}`
  if (isOnCooldown(cdKey, now)) return { detected: true, duplicate: true }
  markCooldown(cdKey, ALERT_COOLDOWN_MS, now)

  await altDetector.postModeratorAlert(guild, {
    title: '⚠️ 冤罪通報トラップ（過去メッセージの危険編集）の可能性を検知',
    color: EMBED_COLORS.YELLOW_ORANGE,
    description: [
      `投稿から **${tokenBombGuard.formatDurationJa(ageSec)}** 経過後に、年齢詐称／児童安全違反の冤罪通報（Edit-to-Ban）に悪用されうる語句へ書き換えられました。`,
      '自動処罰・自動削除は行っていません。前後の会話（特に他の人の短い返信）を確認し、悪質な場合は削除・対応してください。'
    ].join('\n'),
    fields: [
      {
        name: '編集者 / 場所',
        value: `<@${userID}> (**${newMessage.author.username || userID}** / \`${userID}\`)\n<#${newMessage.channel.id}> [メッセージへ移動](https://discord.com/channels/${guild.id}/${newMessage.channel.id}/${newMessage.id})`
      },
      {
        name: '編集前（元テキスト）',
        value: clamp(tokenBombGuard.redactDiscordTokens(oldText), 512)
      },
      {
        name: '編集後（現在テキスト）',
        value: clamp(tokenBombGuard.redactDiscordTokens(newText), 512)
      }
    ],
    footer: { text: 'RoboPolice Security Shield（Edit-to-Ban 冤罪編集警告・通知のみ）' },
    timestamp: new Date(now)
  })

  return { detected: true, ageSec }
}

// ==================== 5. MASS-JOIN RAID DETECTION ====================
async function onMemberJoin (guild, member, { now = Date.now() } = {}) {
  if (!isGloballyEnabled() || !guild?.id || !member) return { raidDetected: false }
  const userID = String(member.id || member.user?.id || '')
  if (!userID || member.bot || member.user?.bot) return { raidDetected: false }

  const settings = await securityShieldSettings.getSettings(guild.id)
  if (!settings.joinRaidEnabled) return { raidDetected: false }

  const cutoff = now - settings.joinRaidWindowSec * 1000
  const list = (joinHistory.get(guild.id) || []).filter(e => e.ts >= cutoff)
  const createdAt = wickModeration.snowflakeToDate(userID)
  const defaultAvatar = !(member.avatar || member.user?.avatar)
  list.push({
    ts: now,
    userID,
    username: member.username || member.user?.username || userID,
    accountCreatedAt: createdAt,
    defaultAvatar
  })
  joinHistory.set(guild.id, list.slice(-250))

  if (list.length < settings.joinRaidThreshold) return { raidDetected: false, count: list.length }

  let invitePauseResult = { paused: false, status: 'disabled' }
  if (settings.joinRaidPauseInvites) {
    invitePauseResult = await tokenBombGuard.pauseGuildInvites(guild, { now })
  }

  const cdKey = `joinraid:${guild.id}`
  let alerted = false
  if (!isOnCooldown(cdKey, now)) {
    markCooldown(cdKey, JOIN_RAID_ALERT_COOLDOWN_MS, now)
    const newAccountCount = list.filter(e => e.accountCreatedAt && (now - e.accountCreatedAt.getTime()) < 7 * 86400000).length
    const defaultAvatarCount = list.filter(e => e.defaultAvatar).length
    const sampleLines = list.slice(-10).map(e => {
      const createdPart = e.accountCreatedAt ? formatJstDate(e.accountCreatedAt) : '不明'
      return `・<@${e.userID}> (${e.username} / 作成: ${createdPart})`
    })

    const delivery = await altDetector.postModeratorAlert(guild, {
      title: '🚨 大量参加レイド（Join Raid）を検知しました',
      color: EMBED_COLORS.RED,
      description: [
        `直近 **${settings.joinRaidWindowSec}秒** 以内に **${list.length}人** の連続参加を検知しました（自動Kick/BANなし）。`,
        invitePauseResult.paused
          ? '🛡️ **Discord Incident Actions により招待リンク・DM を1時間自動一時停止しました。**'
          : (settings.joinRaidPauseInvites && invitePauseResult.status !== 'cooldown'
              ? `⚠️ 招待リンク自動一時停止に失敗しました（\`${invitePauseResult.status}\`）。手動で招待を一時停止してください。`
              : 'ℹ️ 必要に応じてサーバー設定から招待を一時停止してください。')
      ].join('\n'),
      fields: [
        {
          name: 'レイド特徴',
          value: `・作成7日未満の新規アカウント: **${newAccountCount}/${list.length}人**\n・初期アイコン率: **${defaultAvatarCount}/${list.length}人**`
        },
        {
          name: '直近の参加者（最新10人）',
          value: clamp(sampleLines.join('\n'), 1024)
        }
      ],
      footer: { text: 'RoboPolice Security Shield（大量参加レイド防御）' },
      timestamp: new Date(now)
    })
    alerted = Boolean(delivery?.sent)

    if (zenoh.isEnabled()) {
      zenoh.publishEvent({
        guildId: guild.id,
        kind: 'security',
        severity: 'critical',
        title: '大量参加レイド検知',
        summary: `${settings.joinRaidWindowSec}秒以内に${list.length}人参加（招待停止: ${invitePauseResult.paused ? '済' : invitePauseResult.status}）`,
        meta: { action: 'join_raid', count: list.length, newAccountCount, invitesPaused: invitePauseResult.paused }
      })
    }
  }

  return { raidDetected: true, count: list.length, invitePauseResult, alerted }
}

// ==================== 2 & 7. RAW GATEWAY: EXTERNAL APPS & THREAD/POLL FLOOD ====================
async function handleExternalAppPacket (guild, d, settings, now) {
  if (!settings.externalAppGuardEnabled) return { handled: false }
  const owners = d.interaction_metadata?.authorizing_integration_owners
  const isUserInstalled = Boolean(owners && owners['1'] && !owners['0'])
  const botNotInGuild = Boolean(d.author?.bot && !guild.members?.get?.(String(d.author.id)))
  const invokingUserID = String(d.interaction_metadata?.user?.id || d.interaction?.user?.id || (isUserInstalled ? owners['1'] : '') || '')
  if (!invokingUserID || (!isUserInstalled && !(botNotInGuild && (d.interaction_metadata || d.interaction)))) {
    return { handled: false }
  }

  const key = `${guild.id}:${invokingUserID}`
  const cutoff = now - settings.externalAppWindowSec * 1000
  const list = (externalAppHistory.get(key) || []).filter(e => e.ts >= cutoff)
  list.push({
    ts: now,
    channelID: String(d.channel_id),
    messageID: String(d.id || ''),
    appID: String(d.application_id || d.author?.id || 'unknown')
  })
  setBounded(externalAppHistory, key, list)

  if (list.length < settings.externalAppThreshold) return { handled: true, burst: false }

  const batch = [...list]
  externalAppHistory.delete(key)

  let deletedCount = 0
  for (const item of batch) {
    if (await deleteMessageByIds(item.channelID, item.messageID, 'External user-installed app spam burst')) {
      deletedCount++
    }
  }

  const reason = `外部アプリ（ユーザーインストール型）連投荒らし検知（${settings.externalAppWindowSec}秒以内に${batch.length}件）`
  const member = guild.members?.get?.(invokingUserID) || { id: invokingUserID, roles: [] }
  const actionResult = await applyReversibleContainment(guild, member, invokingUserID, {
    action: 'delete_timeout',
    timeoutSec: settings.timeoutSec,
    reason
  })
  await markRestrictedSafe(guild.id, invokingUserID, reason, d.interaction_metadata?.user || d.interaction?.user, now)

  const appIDs = [...new Set(batch.map(b => b.appID))]
  const wickReason = '外部アプリコマンド荒らし検知'
  await altDetector.postModeratorAlert(guild, {
    title: '🚨 外部アプリ（ユーザーインストール型）連投荒らしを遮断しました',
    color: EMBED_COLORS.RED,
    description: [
      `サーバー未導入の外部アプリによる連投（**${batch.length}件**）を検知し、**${deletedCount}件**を削除しました。`,
      actionResult.status === 'timed_out'
        ? `🔇 コマンド実行者の本人アカウント <@${invokingUserID}> を **${tokenBombGuard.formatDurationJa(settings.timeoutSec)}** タイムアウトしました。`
        : '⚠️ コマンド実行者へのタイムアウトを実行できませんでした（権限／ロール順位を確認してください）。',
      '💡 根本対策として `@everyone` ロールの **「外部のアプリを使用（Use External Apps）」** をオフにすることを推奨します（`/altcheck audit` で確認可）。'
    ].join('\n'),
    fields: [
      { name: '実行者（本人ユーザー）', value: `<@${invokingUserID}> (\`${invokingUserID}\`)` },
      { name: '悪用された外部アプリID / チャンネル', value: `App: ${appIDs.map(id => `\`${id}\``).join(', ')}\n<#${d.channel_id}>` },
      {
        name: 'Wick コマンド候補（手動処置用・コピペ対応）',
        value: clamp([
          `隔離: \`${wickModeration.formatWickSlashCommand('quarantine', { user: invokingUserID, reason: wickReason })}\``,
          `BAN: \`${wickModeration.formatWickSlashCommand('ban', { user: invokingUserID, reason: wickReason })}\``
        ].join('\n'), 1024)
      }
    ],
    footer: { text: 'RoboPolice Security Shield（Wick貫通・外部アプリ荒らし防御）' },
    timestamp: new Date(now)
  })

  return { handled: true, burst: true, invokingUserID, deletedCount, actionResult }
}

async function handleThreadOrPoll (guild, userID, kind, refID, settings, now) {
  if (!settings.threadPollGuardEnabled || !guild?.id || !userID) return { handled: false }
  const member = guild.members?.get?.(userID) || { id: userID, roles: [] }
  if (member.bot || member.user?.bot) return { handled: false }

  const key = `${guild.id}:${userID}`
  const cutoff = now - settings.threadPollWindowSec * 1000
  const list = (threadPollHistory.get(key) || []).filter(e => e.ts >= cutoff)
  list.push({ ts: now, kind, refID: String(refID || '') })
  setBounded(threadPollHistory, key, list)

  if (list.length < settings.threadPollThreshold) return { handled: true, burst: false }

  const batch = [...list]
  threadPollHistory.delete(key)

  const reason = `スレッド／投票（Poll）連続作成爆撃検知（${settings.threadPollWindowSec}秒以内に${batch.length}件）`
  const actionResult = await applyReversibleContainment(guild, member, userID, {
    action: 'delete_timeout',
    timeoutSec: settings.timeoutSec,
    reason
  })
  await markRestrictedSafe(guild.id, userID, reason, member.user || member, now)

  const cdKey = `threadpoll:${guild.id}:${userID}`
  if (!isOnCooldown(cdKey, now)) {
    markCooldown(cdKey, ALERT_COOLDOWN_MS, now)
    await altDetector.postModeratorAlert(guild, {
      title: '🚨 スレッド／フォーラム／投票（Poll）爆撃を検知しました',
      color: EMBED_COLORS.RED,
      description: [
        `<@${userID}> が **${settings.threadPollWindowSec}秒** 以内に **${batch.length}件** のスレッド／投票を連続作成しました。`,
        actionResult.status === 'timed_out'
          ? `🔇 送信者を **${tokenBombGuard.formatDurationJa(settings.timeoutSec)}** タイムアウトしました。`
          : 'ℹ️ 自動タイムアウト不可のためモデレーター通知のみ行いました。'
      ].join('\n'),
      fields: [
        { name: '対象ユーザー', value: `<@${userID}> (\`${userID}\`)` },
        { name: '検知内訳', value: batch.slice(0, 8).map(b => `・${b.kind === 'poll' ? '投票' : 'スレッド'}: \`${b.refID}\``).join('\n') }
      ],
      footer: { text: 'RoboPolice Security Shield（スレッド／投票爆撃防御）' },
      timestamp: new Date(now)
    })
  }

  return { handled: true, burst: true, count: batch.length, actionResult }
}

async function onRawPacket (packet, { now = Date.now() } = {}) {
  if (!isGloballyEnabled() || !packet || packet.op !== 0 || !packet.t || !packet.d) return { handled: false }
  const d = packet.d

  if (packet.t === 'MESSAGE_CREATE' && d.guild_id) {
    const guild = global.bot?.guilds?.get?.(String(d.guild_id))
    if (!guild) return { handled: false }
    const settings = await securityShieldSettings.getSettings(guild.id)

    if (d.author?.bot && (d.interaction_metadata || d.interaction)) {
      return handleExternalAppPacket(guild, d, settings, now)
    }
    if (d.poll && d.author?.id && !d.author.bot) {
      return handleThreadOrPoll(guild, String(d.author.id), 'poll', d.id || d.channel_id, settings, now)
    }
    return { handled: false }
  }

  if (packet.t === 'THREAD_CREATE' && d.guild_id && d.owner_id) {
    // Only act on genuinely newly created threads (ignore member-sync packets where newly_created is false)
    if (d.newly_created === false) return { handled: false }
    const guild = global.bot?.guilds?.get?.(String(d.guild_id))
    if (!guild) return { handled: false }
    const settings = await securityShieldSettings.getSettings(guild.id)
    return handleThreadOrPoll(guild, String(d.owner_id), 'thread', d.id, settings, now)
  }

  return { handled: false }
}

// ==================== 1B. FULL-SERVER SECURITY AUDIT (/altcheck audit) ====================
const PERM_BITS = Object.freeze({
  mentionEveryone: 1n << 17n,
  embedLinks: 1n << 14n,
  attachFiles: 1n << 15n,
  createPublicThreads: 1n << 35n,
  useExternalApps: 1n << 50n
})

function roleHasBit (role, permKey) {
  if (!role?.permissions) return false
  if (typeof role.permissions.has === 'function') {
    if (role.permissions.has(permKey)) return true
  }
  if (role.permissions.json?.[permKey]) return true
  const raw = role.permissions.allow ?? role.permissions.bitfield ?? null
  if (raw !== null && raw !== undefined && PERM_BITS[permKey]) {
    try {
      return (BigInt(raw) & PERM_BITS[permKey]) !== 0n
    } catch (_) {}
  }
  return false
}

function overwriteAllowsBit (ow, permKey) {
  if (!ow) return false
  if (ow.json?.[permKey]) return true
  const raw = ow.allow
  if (raw !== null && raw !== undefined && PERM_BITS[permKey]) {
    try {
      return (BigInt(raw) & PERM_BITS[permKey]) !== 0n
    } catch (_) {}
  }
  return false
}

function overwriteDeniesBit (ow, permKey) {
  if (!ow) return false
  const raw = ow.deny
  if (raw !== null && raw !== undefined && PERM_BITS[permKey]) {
    try {
      return (BigInt(raw) & PERM_BITS[permKey]) !== 0n
    } catch (_) {}
  }
  return false
}

function channelKindLabel (type) {
  if (type === 2) return 'VC内チャット'
  if (type === 15) return 'フォーラム'
  if (type === 13) return 'ステージ'
  if (type === 5) return 'アナウンス'
  return 'テキスト'
}

async function auditGuildSecurity (guild) {
  const everyoneRole = guild?.roles?.get?.(guild.id) || null
  const everyoneRisks = []
  const checkKeys = ['useExternalApps', 'attachFiles', 'embedLinks', 'mentionEveryone', 'createPublicThreads']
  for (const key of checkKeys) {
    if (roleHasBit(everyoneRole, key)) everyoneRisks.push(key)
  }

  const channelFindings = []
  const nsfwOpenChannels = []
  const channels = [...(guild?.channels?.values?.() || [])]
  for (const ch of channels) {
    if (!ch || ch.type === 4) continue // skip category headers
    const ow = ch.permissionOverwrites?.get?.(guild.id) || null
    const viewDenied = overwriteDeniesBit(ow, 'viewChannel') || (ow?.deny !== undefined && (() => {
      try { return (BigInt(ow.deny) & (1n << 10n)) !== 0n } catch (_) { return false }
    })())
    if (viewDenied) continue

    if (ch.nsfw) {
      nsfwOpenChannels.push({ id: ch.id, name: ch.name || ch.id, kind: channelKindLabel(ch.type) })
    }

    const explicitAllows = []
    for (const key of ['useExternalApps', 'attachFiles', 'embedLinks', 'mentionEveryone']) {
      if (overwriteAllowsBit(ow, key)) explicitAllows.push(key)
    }
    const isBlindSpot = ch.type === 2 || ch.type === 15 || ch.type === 13
    const inheritedMediaRisk = isBlindSpot && (
      (everyoneRisks.includes('attachFiles') && !overwriteDeniesBit(ow, 'attachFiles')) ||
      (everyoneRisks.includes('useExternalApps') && !overwriteDeniesBit(ow, 'useExternalApps'))
    )
    if (explicitAllows.length > 0 || inheritedMediaRisk) {
      channelFindings.push({
        id: ch.id,
        name: ch.name || ch.id,
        kind: channelKindLabel(ch.type),
        explicitAllows,
        inheritedBlindSpot: inheritedMediaRisk
      })
    }
  }

  const verificationLevel = typeof guild?.verificationLevel === 'number' ? guild.verificationLevel : null
  const explicitContentFilter = typeof guild?.explicitContentFilter === 'number' ? guild.explicitContentFilter : null

  let webhooks = null
  if (botHasPerm(guild, 'manageWebhooks') && typeof global.bot?.requestHandler?.request === 'function') {
    try {
      const res = await global.bot.requestHandler.request('GET', `/guilds/${guild.id}/webhooks`, true)
      if (Array.isArray(res)) {
        webhooks = res.map(w => ({ id: String(w.id), name: w.name || 'unnamed', channelId: String(w.channel_id || ''), type: w.type }))
      }
    } catch (_) {}
  }

  const [shieldCfg, tokenCfg] = await Promise.all([
    securityShieldSettings.getSettings(guild.id),
    tokenBombSettings.getSettings(guild.id)
  ])

  const scoreDeductions = []
  if (everyoneRisks.includes('useExternalApps')) scoreDeductions.push('everyone_external_apps')
  if (everyoneRisks.includes('attachFiles')) scoreDeductions.push('everyone_attach_files')
  if (everyoneRisks.includes('mentionEveryone')) scoreDeductions.push('everyone_mention_everyone')
  if (verificationLevel !== null && verificationLevel < 2) scoreDeductions.push('low_verification')
  if (explicitContentFilter !== null && explicitContentFilter < 2) scoreDeductions.push('explicit_filter_not_all')
  if (!tokenCfg.automodRuleId) scoreDeductions.push('no_token_automod')
  if (!shieldCfg.redactDeleteLogImages) scoreDeductions.push('delete_log_images_visible')
  if (nsfwOpenChannels.length > 0) scoreDeductions.push('nsfw_open_to_everyone')

  return {
    guildID: guild.id,
    guildName: guild.name || guild.id,
    everyoneRisks,
    channelFindings,
    nsfwOpenChannels,
    verificationLevel,
    explicitContentFilter,
    webhooks,
    shieldCfg,
    tokenCfg,
    scoreDeductions
  }
}

function buildSecurityAuditEmbed (audit, lang = 'ja') {
  const permName = k => ({
    useExternalApps: lang === 'en' ? 'Use External Apps' : '外部のアプリを使用',
    attachFiles: lang === 'en' ? 'Attach Files' : 'ファイルを添付',
    embedLinks: lang === 'en' ? 'Embed Links' : '埋め込みリンク',
    mentionEveryone: lang === 'en' ? 'Mention @everyone' : '@everyoneメンション',
    createPublicThreads: lang === 'en' ? 'Create Public Threads' : '公開スレッドを作成'
  }[k] || k)

  const verifLabels = lang === 'en'
    ? ['0: None', '1: Low', '2: Medium', '3: High', '4: Highest (Phone)']
    : ['0: なし（危険）', '1: 低（メール認証）', '2: 中（登録5分）', '3: 高（参加10分）', '4: 最高（電話認証）']
  const filterLabels = lang === 'en'
    ? ['0: Disabled', '1: Members without roles', '2: All members (Recommended)']
    : ['0: 無効（危険）', '1: ロールなしのみ', '2: 全メンバーをスキャン（推奨）']

  const issueCount = audit.scoreDeductions.length
  const color = issueCount === 0
    ? EMBED_COLORS.GREEN
    : (issueCount <= 2 ? EMBED_COLORS.YELLOW_ORANGE : EMBED_COLORS.RED)

  const fields = [
    {
      name: lang === 'en' ? '@everyone Risky Permissions' : '1. @everyone の危険な権限',
      value: audit.everyoneRisks.length
        ? audit.everyoneRisks.map(k => `⚠️ **${permName(k)}** が許可されています`).join('\n')
        : (lang === 'en' ? '✅ No risky permissions enabled on @everyone.' : '✅ `@everyone` に危険な権限はありません。')
    },
    {
      name: lang === 'en' ? 'Blind-Spot Channels & Overwrites' : '2. 死角チャンネル（VCチャット・フォーラム等）／NSFW 公開チェック',
      value: clamp([
        audit.channelFindings.length
          ? audit.channelFindings.slice(0, 8).map(c =>
            `⚠️ <#${c.id}> (${c.kind}): ${c.explicitAllows.length ? c.explicitAllows.map(permName).join(', ') : '死角チャンネルで @everyone 権限を継承中'}`
          ).join('\n')
          : (lang === 'en' ? '✅ No blind-spot channel overwrites found.' : '✅ 権限上書き漏れ・死角チャンネルは検出されませんでした。'),
        audit.nsfwOpenChannels.length
          ? `\n🚨 **NSFW（Explicit Filter対象外）が @everyone に公開中**: ${audit.nsfwOpenChannels.slice(0, 5).map(c => `<#${c.id}>`).join(' ')}`
          : ''
      ].filter(Boolean).join('\n'), 1024)
    },
    {
      name: lang === 'en' ? 'Discord Safety Settings & Webhooks' : '3. Discord 安全設定 ＆ Webhook 棚卸し',
      value: clamp([
        `認証レベル: ${audit.verificationLevel !== null ? (verifLabels[audit.verificationLevel] || audit.verificationLevel) : '不明'}`,
        `不適切メディアフィルタ: ${audit.explicitContentFilter !== null ? (filterLabels[audit.explicitContentFilter] || audit.explicitContentFilter) : '不明'}`,
        audit.webhooks === null
          ? 'Webhook 一覧: 確認不可（`ウェブフックの管理` 権限が必要）'
          : `Webhook 数: **${audit.webhooks.length}件**${audit.webhooks.length > 0 ? `（${audit.webhooks.slice(0, 5).map(w => `\`${w.name}\` <#${w.channelId}>`).join(', ')}）` : ''}`
      ].join('\n'), 1024)
    },
    {
      name: lang === 'en' ? 'RoboPolice Shield & AutoMod Status' : '4. RoboPolice 防御シールド連携状態',
      value: [
        `削除ログ画像プレビュー遮断: ${audit.shieldCfg.redactDeleteLogImages ? '✅ 有効（二次凍結防止）' : '⚠️ 無効'}`,
        `Discord AutoMod トークン防御: ${audit.tokenCfg.automodRuleId ? `✅ 同期済 (\`${audit.tokenCfg.automodRuleId}\`)` : '⚠️ 未設定（`/altcheck tokenguard automod` で有効化）'}`,
        `信頼ロール自動付与: ${audit.shieldCfg.trustRoleEnabled ? `✅ <@&${audit.shieldCfg.trustRoleId}>` : '⬜ 未設定（`/altcheck shield trustrole` で設定可）'}`
      ].join('\n')
    }
  ]

  return {
    title: lang === 'en' ? `🔍 Server Security Audit (${issueCount} item(s) to review)` : `🔍 サーバーセキュリティ診断（要確認 ${issueCount} 件）`,
    color,
    description: issueCount === 0
      ? (lang === 'en' ? '✅ Great! No major permission or safety gaps were found.' : '✅ 主要な権限漏れ・設定不足は見つかりませんでした！')
      : (lang === 'en'
          ? `Found **${issueCount}** security improvement item(s) to harden this server against freezing/bypass raids.`
          : `サーバー巻き添え凍結・外部アプリ貫通荒らし等に対する **${issueCount} 件** の改善ポイントが見つかりました。`),
    fields,
    footer: { text: 'RoboPolice Security Audit（読取専用・自動変更なし）' },
    timestamp: new Date()
  }
}

module.exports = {
  DANGEROUS_EXT_RE,
  ENTRAPMENT_PATTERNS,
  isGloballyEnabled,
  extractAttachmentSummary,
  shouldRedactDeleteLogImages,
  findDangerousAttachments,
  buildCrossChannelSignature,
  hasEntrapmentPhrase,
  onMessage,
  onMessageEdit,
  onMemberJoin,
  onRawPacket,
  maybePromoteTrustRole,
  auditGuildSecurity,
  buildSecurityAuditEmbed,
  resetRuntimeState
}
