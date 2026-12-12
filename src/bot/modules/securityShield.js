// Generic, per-guild slimmed Security Shield (zero hardcoded IDs, strictly non-destructive:
// NO automatic kick/ban, zero overlap with Wick or Discord built-in features):
//   1. Server security permission & webhook audit (`auditGuildSecurity`) to close blind-spot channels
//   2. User-installed External App spam burst defense (`onRawPacket` MESSAGE_CREATE) targeting the invoking user
//   3. Dangerous executable attachment deletion (.exe, .scr, .bat, etc. — Discord AutoMod cannot filter filenames)
//   4. Message-edit entrapment ("Edit-to-Ban") moderator diff alerts refined by Gemini Decision AI (`onMessageEdit`)
//   5. Thread / Forum / Poll flood containment (`onRawPacket` THREAD_CREATE / MESSAGE_CREATE poll)
//   6. Gemini Decision AI (`gemini-decision-1`) multimodal (text + image) content moderation (`onMessage`)

const securityShieldSettings = require('../../db/interfaces/postgres/securityShieldSettings')
const tokenBombSettings = require('../../db/interfaces/postgres/tokenBombSettings')
const altDetector = require('./altDetector')
const tokenBombGuard = require('./tokenBombGuard')
const wickModeration = require('./wickModeration')
const sokudan = require('../utils/sokudan')
const moderation = require('../utils/moderationActions')
const { EMBED_COLORS } = require('../utils/constants')
const zenoh = require('../../miscellaneous/zenoh')

const MAX_TRACKED_KEYS = 5000
const ALERT_COOLDOWN_MS = 2 * 60 * 1000
const AI_MOD_MAX_IMAGE_BYTES = 4 * 1024 * 1024
const AI_MOD_IMAGE_TIMEOUT_MS = 4000
const AI_MOD_MAX_IMAGES = 2
const AI_MOD_MIN_TEXT_CHARS = 8

const DANGEROUS_EXT_RE = /\.(?:exe|scr|bat|cmd|com|pif|msi|msp|vbs|vbe|jse|wsf|wsh|hta|lnk|cpl|reg|dll|apk|dmg|iso|img)$/i
const URL_RE = /https?:\/\/\S+|discord(?:\.gg|app\.com\/invite|\.com\/invite)\/[A-Za-z0-9-]+/i
const DISCORD_CDN_HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net'])
const IMAGE_MIME_BY_EXT = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
})

// High-risk entrapment / child-safety bait phrases commonly used in Edit-to-Ban attacks.
const ENTRAPMENT_PATTERNS = [
  /何歳(?:です|なの|だ|？|\?|$)/i,
  /年齢(?:は|教えて|いくつ)/i,
  /未成年|小学生|中学生|ロリ|ショタ|児童ポルノ|児童性的/i,
  /\b(?:how old are you|are you under\s?1[38]|underage|minor|child\s+safety|predator|csam|cp\b|illegal content to minors)/i
]

const externalAppHistory = new Map() // `${guildID}:${invokingUserID}` -> [{ ts, channelID, messageID, appID }]
const threadPollHistory = new Map() // `${guildID}:${userID}` -> [{ ts, kind, refID }]
const alertCooldowns = moderation.createCooldowns(MAX_TRACKED_KEYS)
const { clamp, botHasPerm, formatDurationJa } = moderation

function setBounded (map, key, value) {
  moderation.setBounded(map, key, value, MAX_TRACKED_KEYS)
}

function resetRuntimeState () {
  externalAppHistory.clear()
  threadPollHistory.clear()
  alertCooldowns.clear()
  aiQuota.memory.clear()
}

function isGloballyEnabled () {
  return process.env.SECURITY_SHIELD !== 'false'
}

function isOnCooldown (key, now = Date.now()) {
  return alertCooldowns.isOn(key, now)
}

function markCooldown (key, ms = ALERT_COOLDOWN_MS, now = Date.now()) {
  alertCooldowns.mark(key, ms, now)
}

function applyTimeout (guild, member, userID, { timeoutSec, reason }) {
  return moderation.timeoutMember(guild, member, userID, { timeoutSec, reason })
}

function markRestrictedSafe (guildID, userID, reason, userObj, now = Date.now()) {
  return moderation.markRestricted(guildID, userID, reason, { user: userObj || { id: userID }, at: new Date(now), tag: 'SHIELD' })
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

// ==================== GEMINI DECISION AI MULTIMODAL MODERATION ====================
// Per-guild daily (Japan time, like mentionQuota) Gemini Decision AI budget. Counted in Redis when
// the bot's shared client is available (survives restarts, shared by every worker), falling back
// to process memory if Redis is unreachable: the cap limits cost and must never block moderation.
const AI_QUOTA_TTL_SECONDS = 2 * 24 * 60 * 60

function jstDay (now = Date.now()) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date(now))
}

const aiQuota = {
  memory: new Map(), // `${guildID}:${YYYY-MM-DD}` -> number
  redis () {
    return global.redis && typeof global.redis.multi === 'function' ? global.redis : null
  },
  key (guildID, now) {
    return `shield-ai:${guildID}:${jstDay(now)}`
  },
  async increment (guildID, now) {
    const key = this.key(guildID, now)
    const redis = this.redis()
    if (redis) {
      try {
        const [[, count]] = await redis.multi().incr(key).expire(key, AI_QUOTA_TTL_SECONDS).exec()
        return Number(count) || 0
      } catch (_) {}
    }
    const next = (this.memory.get(key) || 0) + 1
    setBounded(this.memory, key, next)
    return next
  },
  async usage (guildID, now) {
    const key = this.key(guildID, now)
    const redis = this.redis()
    if (redis) {
      try {
        return Number(await redis.get(key)) || 0
      } catch (_) {}
    }
    return this.memory.get(key) || 0
  }
}

// Counts one check and reports whether it is within `cap` (0 = unlimited, still counted).
async function consumeDailyAiQuota (guildID, cap, now = Date.now()) {
  const used = await aiQuota.increment(guildID, now)
  return !cap || cap <= 0 || used <= cap
}

async function getDailyAiUsage (guildID, now = Date.now()) {
  return aiQuota.usage(guildID, now)
}

function inferImageMime (att) {
  const ct = String(att?.content_type || att?.contentType || '').split(';')[0].trim().toLowerCase()
  if (['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(ct)) return ct
  const name = String(att?.filename || '').toLowerCase()
  for (const [ext, mime] of Object.entries(IMAGE_MIME_BY_EXT)) {
    if (name.endsWith(ext)) return mime
  }
  return null
}

function isSafeDiscordCdnUrl (rawUrl) {
  try {
    const u = new URL(String(rawUrl || ''))
    if (u.protocol !== 'https:') return false
    return DISCORD_CDN_HOSTS.has(u.hostname.toLowerCase())
  } catch (_) {
    return false
  }
}

async function fetchDiscordImageBase64 (att) {
  const mime = inferImageMime(att)
  if (!mime) return null
  if (typeof att?.size === 'number' && att.size > AI_MOD_MAX_IMAGE_BYTES) return null
  const url = att?.proxy_url || att?.url
  if (!isSafeDiscordCdnUrl(url)) return null

  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(AI_MOD_IMAGE_TIMEOUT_MS)
    })
    if (!res.ok) return null
    const contentLen = Number(res.headers.get('content-length') || 0)
    if (contentLen > AI_MOD_MAX_IMAGE_BYTES) return null
    const buf = Buffer.from(await res.arrayBuffer())
    if (!buf.length || buf.length > AI_MOD_MAX_IMAGE_BYTES) return null
    return { type: 'image', data: buf.toString('base64'), mime_type: mime, resolution: 'low' }
  } catch (_) {
    return null
  }
}

function aiCategoryLabelJa (category) {
  return {
    scam_phishing: '詐欺・フィッシング・乗っ取り誘導',
    harassment_threat: '誹謗中傷・脅迫・ヘイト・荒らし煽動',
    nsfw_gore: '露骨な不適切画像（NSFW／グロ・暴力）',
    doxxing_illegal: '個人情報晒し（Doxxing）・違法行為教唆',
    safety_blocked: 'Google セーフティフィルタ遮断（高リスク疑い）'
  }[category] || category
}

function aiModActionLabelJa (action) {
  return {
    alert_only: 'モデレーター通知のみ',
    delete_alert: '高確信度のみ即時削除＋通知',
    delete_timeout: '高確信度のみ即時削除＋タイムアウト'
  }[action] || action
}

async function screenMessageWithDecisionAi (message, settings, now = Date.now()) {
  if (!settings.aiModEnabled || !sokudan.canDecide()) return { flagged: false }
  const guild = message.channel.guild
  const rawText = String(message.content || '').trim()
  const imageAtts = settings.aiModScanImages
    ? (message.attachments || []).filter(a =>
        Boolean(inferImageMime(a)) &&
        !(typeof a?.size === 'number' && a.size > AI_MOD_MAX_IMAGE_BYTES) &&
        isSafeDiscordCdnUrl(a?.proxy_url || a?.url)
      ).slice(0, AI_MOD_MAX_IMAGES)
    : []

  const hasUrlOrPing = URL_RE.test(rawText) || /@(?:everyone|here)/.test(rawText)
  if (!imageAtts.length && [...rawText].length < AI_MOD_MIN_TEXT_CHARS && !hasUrlOrPing) {
    return { flagged: false, skipped: 'trivial' }
  }

  if (!(await consumeDailyAiQuota(guild.id, settings.aiModDailyCap, now))) {
    return { flagged: false, skipped: 'daily_cap' }
  }

  const safeText = tokenBombGuard.redactDiscordTokens(rawText)
  const isNsfwChannel = Boolean(message.channel?.nsfw)
  const headerLines = [
    message.channel?.name ? `チャンネル: #${message.channel.name}` : '',
    isNsfwChannel ? 'チャンネル種別: 年齢制限（NSFW）チャンネル' : 'チャンネル種別: 一般（非NSFW）チャンネル',
    imageAtts.length ? `添付画像数: ${imageAtts.length}枚` : ''
  ].filter(Boolean)

  const blocks = [{
    type: 'text',
    text: `${headerLines.join('\n')}\n\n投稿本文:\n${safeText || '（テキストなし・画像のみ）'}`
  }]

  const imageBlocks = (await Promise.all(imageAtts.map(fetchDiscordImageBase64))).filter(Boolean)
  blocks.push(...imageBlocks)
  const scannedImages = imageBlocks.length
  if (!safeText && scannedImages === 0) return { flagged: false, skipped: 'no_content' }

  const threshold = Math.max(0.5, Math.min(0.99, Number(settings.aiModThreshold || 75) / 100))
  const verdict = await sokudan.classifyModerationRisk(blocks, { threshold })
  if (!verdict || !verdict.isViolation) {
    return { flagged: false, verdict }
  }

  // Inside designated NSFW channels, allow adult content unless Google safety blocked or non-NSFW violation.
  if (isNsfwChannel && verdict.category === 'nsfw_gore' && !verdict.safetyBlocked) {
    return { flagged: false, verdict, skipped: 'nsfw_channel_allowed' }
  }

  const userID = String(message.author.id)
  const highConfidence = verdict.safetyBlocked || verdict.severity >= 1.5 || verdict.violationProb >= Math.max(threshold, 0.85)
  let deleted = false
  let timeoutResult = { applied: false, status: 'alert_only' }

  if (highConfidence && (settings.aiModAction === 'delete_alert' || settings.aiModAction === 'delete_timeout')) {
    deleted = (await moderation.deleteMessage(message, `Gemini Decision AI moderation: ${verdict.category}`)).deleted

    if (settings.aiModAction === 'delete_timeout') {
      const reason = `Gemini 判定AI モデレーション検知（${aiCategoryLabelJa(verdict.category)}）`
      timeoutResult = await applyTimeout(guild, message.member, userID, { timeoutSec: settings.timeoutSec, reason })
      if (timeoutResult.applied) {
        await markRestrictedSafe(guild.id, userID, reason, message.author, now)
      }
    }
  }

  const cdKey = `aimod:${guild.id}:${message.id || userID}`
  if (!isOnCooldown(cdKey, now)) {
    markCooldown(cdKey, ALERT_COOLDOWN_MS, now)
    const pct = Math.round(verdict.violationProb * 100)
    const wickReason = `AI判定アラート: ${verdict.category}`
    const actionSummary = deleted
      ? (timeoutResult.status === 'timed_out'
          ? `✅ 高確信度のためメッセージを削除し、送信者を **${formatDurationJa(settings.timeoutSec)}** タイムアウトしました（自動BAN/Kickなし）。`
          : '✅ 高確信度のためメッセージを削除しました（自動処罰なし）。')
      : 'ℹ️ 自動削除・自動処罰は行っていません。内容を確認して必要に応じ対応してください。'

    await altDetector.postModeratorAlert(guild, {
      title: '🤖 Gemini 判定AIが問題投稿の疑いを検知しました',
      color: highConfidence ? EMBED_COLORS.RED : EMBED_COLORS.YELLOW_ORANGE,
      description: [
        `判定カテゴリ: **${aiCategoryLabelJa(verdict.category)}**`,
        `違反確信度: **${pct}%** ／ 深刻度スコア: **${Number(verdict.severity || 0).toFixed(2)} / 2.00**${scannedImages > 0 ? `（画像 ${scannedImages} 枚を判定に含む）` : ''}`,
        actionSummary
      ].join('\n'),
      fields: [
        {
          name: '送信者 / 場所',
          value: `<@${userID}> (**${message.author.username || userID}** / \`${userID}\`)\n<#${message.channel.id}>${!deleted && message.id ? ` [メッセージへ移動](https://discord.com/channels/${guild.id}/${message.channel.id}/${message.id})` : ''}`
        },
        {
          name: '投稿内容（抜粋）',
          value: clamp(safeText || `（画像添付 ${imageAtts.map(a => `\`${a.filename}\``).join(', ')}）`, 512)
        },
        {
          name: 'Wick コマンド候補（手動処置用・コピペ対応）',
          value: clamp([
            `タイムアウト: \`${wickModeration.formatWickSlashCommand('timeout', { user: userID, duration: '1h', reason: wickReason })}\``,
            `隔離: \`${wickModeration.formatWickSlashCommand('quarantine', { user: userID, reason: wickReason })}\``,
            `BAN: \`${wickModeration.formatWickSlashCommand('ban', { user: userID, reason: wickReason })}\``
          ].join('\n'), 1024)
        }
      ],
      footer: { text: `RoboPolice Gemini Decision AI (${sokudan.geminiDecisionModel()})` },
      timestamp: new Date(now)
    })

    if (zenoh.isEnabled()) {
      zenoh.publishEvent({
        guildId: guild.id,
        kind: 'security',
        severity: highConfidence ? 'high' : 'warn',
        title: `Gemini判定AI検知: ${aiCategoryLabelJa(verdict.category)}`,
        summary: `${message.author.username || userID} (${pct}% / ${deleted ? '削除済' : '通知のみ'})`,
        meta: { action: 'ai_moderation', category: verdict.category, confidence: pct, userId: userID, deleted }
      })
    }
  }

  return { flagged: true, verdict, deleted, timeoutResult, scannedImages }
}

// ==================== MAIN MESSAGE HOOK ====================
// `deferAi: true` (used by the live messageCreate hook) runs the Gemini Decision AI screening in
// the background so a 1s+ model call never delays caching, commands, or mention replies; the
// promise is returned as `deferred`. Dangerous attachments are always handled inline.
async function onMessage (message, { now = Date.now(), deferAi = false } = {}) {
  if (!isGloballyEnabled()) return { handled: false }
  const guild = message?.channel?.guild
  if (!guild?.id || !message?.author || message.author.bot || message.webhookID) return { handled: false }
  if (global.bot?.user?.id && String(message.author.id) === String(global.bot.user.id)) {
    return { handled: false }
  }

  const settings = await securityShieldSettings.getSettings(guild.id)

  // 3B. Dangerous executable attachment filter (delete + alert only, zero false punishment)
  if (settings.dangerousAttachmentEnabled) {
    const dangerous = findDangerousAttachments(message.attachments)
    if (dangerous.length > 0) {
      const { deleted } = await moderation.deleteMessage(message, 'Dangerous executable attachment blocked')

      const userID = String(message.author.id)
      await altDetector.postModeratorAlert(guild, {
        title: '⚠️ 危険な実行ファイル添付を検知・削除しました',
        color: EMBED_COLORS.YELLOW_ORANGE,
        description: deleted
          ? 'マルウェア感染・トークン窃取防止のため、実行可能形式の添付ファイルを含むメッセージを削除しました（自動処罰なし）。'
          : '⚠️ 実行可能形式の添付ファイルを検知しましたが削除に失敗しました。手動で確認してください。',
        fields: [
          { name: '送信者', value: `<@${userID}> (**${message.author.username || userID}** / \`${userID}\`)` },
          { name: '対象チャンネル / ファイル', value: clamp(`<#${message.channel.id}>\n${dangerous.map(d => `・\`${d.filename}\``).join('\n')}`, 1024) }
        ],
        footer: { text: 'RoboPolice Security Shield（危険添付ファイル防御）' },
        timestamp: new Date(now)
      })
      return { handled: true, type: 'dangerous_attachment', deleted, dangerous }
    }
  }

  // Gemini Decision AI multimodal content moderation
  if (settings.aiModEnabled && sokudan.canDecide()) {
    if (deferAi) {
      const deferred = screenMessageWithDecisionAi(message, settings, now).catch(e => {
        global.logger?.warn?.(`[SHIELD]: Gemini Decision AI screening failed for ${message.id}: ${e.message}`)
        return { flagged: false }
      })
      return { handled: false, deferred }
    }
    const aiRes = await screenMessageWithDecisionAi(message, settings, now)
    if (aiRes.flagged) return { handled: true, type: 'ai_moderation', ...aiRes }
  }

  return { handled: false }
}

// ==================== 4. EDIT-TO-BAN ENTRAPMENT ALERT (WITH GEMINI DECISION AI) ====================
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

  const origTs = moderation.snowflakeToMs(newMessage.id)
  if (!origTs) return { detected: false }
  const ageSec = Math.floor((now - origTs) / 1000)
  if (ageSec < settings.editTrapMinAgeSec) return { detected: false }

  if (!hasEntrapmentPhrase(newText) || hasEntrapmentPhrase(oldText)) {
    return { detected: false }
  }

  // Refine with Gemini Decision AI when available to suppress benign typo/topic edits.
  let aiVerdict = null
  if (sokudan.canDecide()) {
    aiVerdict = await sokudan.classifyEditTrap(oldText, newText, { ageSec }).catch(() => null)
    if (aiVerdict && !aiVerdict.isEntrapment) {
      return { detected: false, filteredByAi: true, aiVerdict }
    }
  }

  const userID = String(newMessage.author.id)
  const cdKey = `edittrap:${guild.id}:${newMessage.id}`
  if (isOnCooldown(cdKey, now)) return { detected: true, duplicate: true }
  markCooldown(cdKey, ALERT_COOLDOWN_MS, now)

  const aiNote = aiVerdict
    ? `\n🤖 Gemini 判定AI評価: **${aiVerdict.intent === 'malicious_trap' ? '悪質な罠編集の疑い強' : '要確認'}**（確信度 ${Math.round(aiVerdict.entrapmentProb * 100)}%）`
    : ''

  await altDetector.postModeratorAlert(guild, {
    title: '⚠️ 冤罪通報トラップ（過去メッセージの危険編集）の可能性を検知',
    color: EMBED_COLORS.YELLOW_ORANGE,
    description: [
      `投稿から **${formatDurationJa(ageSec)}** 経過後に、年齢詐称／児童安全違反の冤罪通報（Edit-to-Ban）に悪用されうる語句へ書き換えられました。${aiNote}`,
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

  return { detected: true, ageSec, aiVerdict }
}

// ==================== 2 & 7. RAW GATEWAY: EXTERNAL APPS & THREAD/POLL FLOOD ====================
async function handleExternalAppPacket (guild, d, settings, now) {
  if (!settings.externalAppGuardEnabled) return { handled: false }
  const owners = d.interaction_metadata?.authorizing_integration_owners
  // If Discord explicitly marks this as guild-installed (owner key '0'), never treat it as an
  // external user-installed app even when the guild bot is not currently in Eris' member cache.
  if (owners && owners['0']) return { handled: false }
  const isUserInstalled = Boolean(owners && owners['1'])
  const botNotInGuild = !owners && Boolean(d.author?.bot && !guild.members?.get?.(String(d.author.id)))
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

  const deletions = await Promise.all(batch.map(item => moderation.deleteMessage(
    { channelID: item.channelID, messageID: item.messageID },
    'External user-installed app spam burst'
  )))
  const deletedCount = deletions.filter(d => d.deleted).length

  const reason = `外部アプリ（ユーザーインストール型）連投荒らし検知（${settings.externalAppWindowSec}秒以内に${batch.length}件）`
  const member = guild.members?.get?.(invokingUserID) || { id: invokingUserID, roles: [] }
  const actionResult = await applyTimeout(guild, member, invokingUserID, {
    timeoutSec: settings.timeoutSec,
    reason
  })
  if (actionResult.applied) {
    await markRestrictedSafe(guild.id, invokingUserID, reason, d.interaction_metadata?.user || d.interaction?.user, now)
  }

  const appIDs = [...new Set(batch.map(b => b.appID))]
  const wickReason = '外部アプリコマンド荒らし検知'
  await altDetector.postModeratorAlert(guild, {
    title: '🚨 外部アプリ（ユーザーインストール型）連投荒らしを遮断しました',
    color: EMBED_COLORS.RED,
    description: [
      `サーバー未導入の外部アプリによる連投（**${batch.length}件**）を検知し、**${deletedCount}件**を削除しました。`,
      actionResult.status === 'timed_out'
        ? `🔇 コマンド実行者の本人アカウント <@${invokingUserID}> を **${formatDurationJa(settings.timeoutSec)}** タイムアウトしました。`
        : '⚠️ コマンド実行者へのタイムアウトを実行できませんでした（権限／ロール順位を確認してください）。',
      '💡 根本対策として `@everyone` ロールの **「外部のアプリを使用（Use External Apps）」** をオフにすることを推奨します（`/altcheck audit` で確認可）。'
    ].join('\n'),
    fields: [
      { name: '実行者（本人ユーザー）', value: `<@${invokingUserID}> (\`${invokingUserID}\`)` },
      { name: '悪用された外部アプリID / チャンネル', value: clamp(`App: ${appIDs.map(id => `\`${id}\``).join(', ')}\n<#${d.channel_id}>`, 1024) },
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
  const actionResult = await applyTimeout(guild, member, userID, {
    timeoutSec: settings.timeoutSec,
    reason
  })
  if (actionResult.applied) {
    await markRestrictedSafe(guild.id, userID, reason, member.user || member, now)
  }

  const cdKey = `threadpoll:${guild.id}:${userID}`
  if (!isOnCooldown(cdKey, now)) {
    markCooldown(cdKey, ALERT_COOLDOWN_MS, now)
    await altDetector.postModeratorAlert(guild, {
      title: '🚨 スレッド／フォーラム／投票（Poll）爆撃を検知しました',
      color: EMBED_COLORS.RED,
      description: [
        `<@${userID}> が **${settings.threadPollWindowSec}秒** 以内に **${batch.length}件** のスレッド／投票を連続作成しました。`,
        actionResult.status === 'timed_out'
          ? `🔇 送信者を **${formatDurationJa(settings.timeoutSec)}** タイムアウトしました。`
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
    const isAppMessage = Boolean(d.author?.bot && (d.interaction_metadata || d.interaction))
    const isPoll = Boolean(d.poll && d.author?.id && !d.author.bot)
    if (!isAppMessage && !isPoll) return { handled: false }
    const guild = global.bot?.guilds?.get?.(String(d.guild_id))
    if (!guild) return { handled: false }
    const settings = await securityShieldSettings.getSettings(guild.id)
    if (isAppMessage) return handleExternalAppPacket(guild, d, settings, now)
    return handleThreadOrPoll(guild, String(d.author.id), 'poll', d.id || d.channel_id, settings, now)
  }

  if (packet.t === 'THREAD_CREATE' && d.guild_id && d.owner_id) {
    if (d.newly_created === false) return { handled: false }
    const guild = global.bot?.guilds?.get?.(String(d.guild_id))
    if (!guild) return { handled: false }
    const settings = await securityShieldSettings.getSettings(guild.id)
    return handleThreadOrPoll(guild, String(d.owner_id), 'thread', d.id, settings, now)
  }

  return { handled: false }
}

// ==================== 1B. FULL-SERVER SECURITY AUDIT (/altcheck audit) ====================
// Raw Discord permission bits. Checked directly on the BigInt bitfield instead of Eris'
// `Permission#has(name)`: Eris 0.16 has no `useExternalApps` constant, and `has()` on an unknown
// name evaluates `BigInt & undefined`, which throws a TypeError (this crashed /altcheck audit).
const PERM_BITS = Object.freeze({
  viewChannel: 1n << 10n,
  embedLinks: 1n << 14n,
  attachFiles: 1n << 15n,
  mentionEveryone: 1n << 17n,
  createPublicThreads: 1n << 35n,
  useExternalApps: 1n << 50n
})

function bitSet (raw, permKey) {
  const bit = PERM_BITS[permKey]
  if (raw === null || raw === undefined || !bit) return false
  try {
    return (BigInt(raw) & bit) !== 0n
  } catch (_) {
    return false
  }
}

function roleHasBit (role, permKey) {
  const perms = role?.permissions
  if (!perms) return false
  const raw = typeof perms === 'object' ? (perms.allow ?? perms.bitfield ?? null) : perms
  if (raw !== null && raw !== undefined) return bitSet(raw, permKey)
  return Boolean(perms.json?.[permKey])
}

function overwriteAllowsBit (ow, permKey) {
  return Boolean(ow) && bitSet(ow.allow, permKey)
}

function overwriteDeniesBit (ow, permKey) {
  return Boolean(ow) && bitSet(ow.deny, permKey)
}

function channelKindLabel (type, lang = 'ja') {
  if (lang === 'en') {
    if (type === 2) return 'Voice Chat'
    if (type === 15) return 'Forum'
    if (type === 16) return 'Media'
    if (type === 13) return 'Stage'
    if (type === 5) return 'Announcement'
    return 'Text'
  }
  if (type === 2) return 'VC内チャット'
  if (type === 15) return 'フォーラム'
  if (type === 16) return 'メディア'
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
    if (!ch || ch.type === 4 || ch.type === 10 || ch.type === 11 || ch.type === 12) continue
    const ow = ch.permissionOverwrites?.get?.(guild.id) || null
    if (overwriteDeniesBit(ow, 'viewChannel')) continue
    // Also skip channels inside a private category (where @everyone viewChannel is denied on the
    // parent and not explicitly allowed on the child).
    const parent = ch.parentID ? guild?.channels?.get?.(ch.parentID) : null
    const parentOw = parent?.permissionOverwrites?.get?.(guild.id) || null
    if (!overwriteAllowsBit(ow, 'viewChannel') && overwriteDeniesBit(parentOw, 'viewChannel')) continue

    if (ch.nsfw) {
      nsfwOpenChannels.push({ id: ch.id, name: ch.name || ch.id, type: ch.type, kind: channelKindLabel(ch.type) })
    }

    const explicitAllows = []
    for (const key of ['useExternalApps', 'attachFiles', 'embedLinks', 'mentionEveryone']) {
      if (overwriteAllowsBit(ow, key)) explicitAllows.push(key)
    }
    const isBlindSpot = ch.type === 2 || ch.type === 15 || ch.type === 16 || ch.type === 13
    const inheritedMediaRisk = isBlindSpot && (
      (everyoneRisks.includes('attachFiles') && !overwriteDeniesBit(ow, 'attachFiles')) ||
      (everyoneRisks.includes('useExternalApps') && !overwriteDeniesBit(ow, 'useExternalApps'))
    )
    if (explicitAllows.length > 0 || inheritedMediaRisk) {
      channelFindings.push({
        id: ch.id,
        name: ch.name || ch.id,
        type: ch.type,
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
  const en = lang === 'en'
  const permName = k => ({
    useExternalApps: en ? 'Use External Apps' : '外部のアプリを使用',
    attachFiles: en ? 'Attach Files' : 'ファイルを添付',
    embedLinks: en ? 'Embed Links' : '埋め込みリンク',
    mentionEveryone: en ? 'Mention @everyone' : '@everyoneメンション',
    createPublicThreads: en ? 'Create Public Threads' : '公開スレッドを作成'
  }[k] || k)

  const verifLabels = en
    ? ['0: None', '1: Low', '2: Medium', '3: High', '4: Highest (Phone)']
    : ['0: なし（危険）', '1: 低（メール認証）', '2: 中（登録5分）', '3: 高（参加10分）', '4: 最高（電話認証）']
  const filterLabels = en
    ? ['0: Disabled', '1: Members without roles', '2: All members (Recommended)']
    : ['0: 無効（危険）', '1: ロールなしのみ', '2: 全メンバーをスキャン（推奨）']

  const issueCount = audit.scoreDeductions.length
  const color = issueCount === 0
    ? EMBED_COLORS.GREEN
    : (issueCount <= 2 ? EMBED_COLORS.YELLOW_ORANGE : EMBED_COLORS.RED)

  const fields = [
    {
      name: en ? '1. @everyone Risky Permissions' : '1. @everyone の危険な権限',
      value: audit.everyoneRisks.length
        ? audit.everyoneRisks.map(k => en ? `⚠️ **${permName(k)}** is allowed` : `⚠️ **${permName(k)}** が許可されています`).join('\n')
        : (en ? '✅ No risky permissions enabled on `@everyone`.' : '✅ `@everyone` に危険な権限はありません。')
    },
    {
      name: en ? '2. Blind-Spot Channels & Public NSFW' : '2. 死角チャンネル（VCチャット・フォーラム等）／NSFW 公開チェック',
      value: clamp([
        audit.channelFindings.length
          ? audit.channelFindings.slice(0, 8).map(c => {
            const kind = typeof c.type === 'number' ? channelKindLabel(c.type, lang) : c.kind
            const detail = c.explicitAllows.length
              ? c.explicitAllows.map(permName).join(', ')
              : (en ? 'inherits risky @everyone permissions in blind-spot channel' : '死角チャンネルで @everyone 権限を継承中')
            return `⚠️ <#${c.id}> (${kind}): ${detail}`
          }).join('\n')
          : (en ? '✅ No blind-spot channel overwrites found.' : '✅ 権限上書き漏れ・死角チャンネルは検出されませんでした。'),
        audit.nsfwOpenChannels.length
          ? (en
              ? `\n🚨 **NSFW (exempt from Explicit Filter) open to @everyone**: ${audit.nsfwOpenChannels.slice(0, 5).map(c => `<#${c.id}>`).join(' ')}`
              : `\n🚨 **NSFW（Explicit Filter対象外）が @everyone に公開中**: ${audit.nsfwOpenChannels.slice(0, 5).map(c => `<#${c.id}>`).join(' ')}`)
          : ''
      ].filter(Boolean).join('\n'), 1024)
    },
    {
      name: en ? '3. Discord Safety Settings & Webhooks' : '3. Discord 安全設定 ＆ Webhook 棚卸し',
      value: clamp(en
        ? [
            `Verification level: ${audit.verificationLevel !== null ? (verifLabels[audit.verificationLevel] || audit.verificationLevel) : 'Unknown'}`,
            `Explicit media filter: ${audit.explicitContentFilter !== null ? (filterLabels[audit.explicitContentFilter] || audit.explicitContentFilter) : 'Unknown'}`,
            audit.webhooks === null
              ? 'Webhooks: unavailable (requires `Manage Webhooks` permission)'
              : `Webhooks: **${audit.webhooks.length}**${audit.webhooks.length > 0 ? ` (${audit.webhooks.slice(0, 5).map(w => `\`${w.name}\` <#${w.channelId}>`).join(', ')})` : ''}`
          ].join('\n')
        : [
            `認証レベル: ${audit.verificationLevel !== null ? (verifLabels[audit.verificationLevel] || audit.verificationLevel) : '不明'}`,
            `不適切メディアフィルタ: ${audit.explicitContentFilter !== null ? (filterLabels[audit.explicitContentFilter] || audit.explicitContentFilter) : '不明'}`,
            audit.webhooks === null
              ? 'Webhook 一覧: 確認不可（`ウェブフックの管理` 権限が必要）'
              : `Webhook 数: **${audit.webhooks.length}件**${audit.webhooks.length > 0 ? `（${audit.webhooks.slice(0, 5).map(w => `\`${w.name}\` <#${w.channelId}>`).join(', ')}）` : ''}`
          ].join('\n'), 1024)
    },
    {
      name: en ? '4. RoboPolice Shield & AutoMod Status' : '4. RoboPolice 防御シールド連携状態',
      value: (en
        ? [
            `Discord AutoMod token shield: ${audit.tokenCfg.automodRuleId ? `✅ Synced (\`${audit.tokenCfg.automodRuleId}\`)` : '⚠️ Not set (enable via `/altcheck tokenguard automod`)'}`,
            `Gemini Decision AI moderation: ${audit.shieldCfg.aiModEnabled ? (sokudan.canDecide() ? `✅ Enabled (\`${audit.shieldCfg.aiModAction}\` / threshold ${audit.shieldCfg.aiModThreshold}%)` : '⚠️ Enabled (AI Gateway disconnected)') : '⬜ Disabled'}`
          ]
        : [
            `Discord AutoMod トークン防御: ${audit.tokenCfg.automodRuleId ? `✅ 同期済 (\`${audit.tokenCfg.automodRuleId}\`)` : '⚠️ 未設定（`/altcheck tokenguard automod` で有効化）'}`,
            `Gemini 判定AIモデレーション: ${audit.shieldCfg.aiModEnabled ? (sokudan.canDecide() ? `✅ 有効（${aiModActionLabelJa(audit.shieldCfg.aiModAction)}／しきい値 ${audit.shieldCfg.aiModThreshold}%）` : '⚠️ 有効（AI Gateway 未接続）') : '⬜ 無効'}`
          ]).join('\n')
    }
  ]

  return {
    title: en ? `🔍 Server Security Audit (${issueCount} item(s) to review)` : `🔍 サーバーセキュリティ診断（要確認 ${issueCount} 件）`,
    color,
    description: issueCount === 0
      ? (en ? '✅ Great! No major permission or safety gaps were found.' : '✅ 主要な権限漏れ・設定不足は見つかりませんでした！')
      : (en
          ? `Found **${issueCount}** security improvement item(s) to harden this server against freezing/bypass raids.`
          : `サーバー巻き添え凍結・外部アプリ貫通荒らし等に対する **${issueCount} 件** の改善ポイントが見つかりました。`),
    fields,
    footer: { text: en ? 'RoboPolice Security Audit (read-only, no changes made)' : 'RoboPolice Security Audit（読取専用・自動変更なし）' },
    timestamp: new Date()
  }
}

module.exports = {
  DANGEROUS_EXT_RE,
  ENTRAPMENT_PATTERNS,
  isGloballyEnabled,
  findDangerousAttachments,
  hasEntrapmentPhrase,
  aiCategoryLabelJa,
  aiModActionLabelJa,
  getDailyAiUsage,
  screenMessageWithDecisionAi,
  onMessage,
  onMessageEdit,
  onRawPacket,
  auditGuildSecurity,
  buildSecurityAuditEmbed,
  resetRuntimeState
}
