// Generic, per-guild Token Bombing Raid defense (zero AI cost, zero hardcoded IDs):
//   - "Token Bombing" (サーバー凍結荒らし / トークン爆撃) floods a Discord server with
//     Discord authentication tokens and reports the server to Discord Trust & Safety to get
//     the guild and its owner suspended.
//   - Defense in depth (non-destructive: no automatic kick/ban to avoid false-positive damage):
//       Layer 1 — Discord native AutoMod provisioning (`syncAutoModRule`): blocks tokens
//                 BEFORE the message is ever posted on Discord using Rust-compatible regex.
//       Layer 2 — Real-time message / edit / embed / text-attachment inspection covering
//                 AutoMod blind spots (attachments, zero-width / Markdown obfuscation,
//                 external apps / webhooks, edits, or servers without AutoMod).
//       Layer 3 — Strict structural validation (Base64-decoded Discord Snowflake check +
//                 HMAC entropy check) to eliminate false positives on JWTs, hashes, or URLs.
//       Layer 4 — Instant message deletion, safe reversible per-guild containment
//                 (`delete_only`, `delete_timeout`, or `delete_role`), coordinated burst/raid
//                 escalation + Discord Incident Actions invite/DM pause, and 100% token-redacted
//                 moderator alerts with copy-pasteable Wick Bot V5 slash commands.

const tokenBombSettings = require('../../db/interfaces/postgres/tokenBombSettings')
const altDetector = require('./altDetector')
const wickModeration = require('./wickModeration')
const moderation = require('../utils/moderationActions')
const { EMBED_COLORS } = require('../utils/constants')
const { formatJstDate } = require('../utils/time')
const { DISCORD_EPOCH, snowflakeToDate } = require('../utils/snowflake')
const zenoh = require('../../miscellaneous/zenoh')

const TOKEN_BOMB_REASON_PREFIX = 'トークン爆撃検知'
const AUTOMOD_RULE_NAME = 'RoboPolice: Token Bombing Shield'

// Rust-regex compatible patterns for Discord native AutoMod (no lookarounds, <= 260 chars).
const AUTOMOD_TOKEN_REGEX_PATTERNS = Object.freeze([
  '[A-Za-z0-9_-]{23,28}\\.[A-Za-z0-9_-]{6,7}\\.[A-Za-z0-9_-]{27,64}',
  'mfa\\.[A-Za-z0-9_-]{80,100}'
])

const STANDARD_TOKEN_RE = /(?<![A-Za-z0-9_-])([A-Za-z0-9_-]{23,28})\.([A-Za-z0-9_-]{6,7})\.([A-Za-z0-9_-]{27,64})(?![A-Za-z0-9_-])/g
const MFA_TOKEN_RE = /(?<![A-Za-z0-9_-])(mfa\.[A-Za-z0-9_-]{80,100})(?![A-Za-z0-9_-])/g
const MARKDOWN_WRAPPER_RE = /(\|\||`+|\*+|~~)/g

function isInvisibleCode (c) {
  return (c >= 0x200B && c <= 0x200F) ||
    (c >= 0x202A && c <= 0x202E) ||
    (c >= 0x2060 && c <= 0x206F) ||
    c === 0xFEFF || c === 0x00AD || c === 0x034F || c === 0x180E
}

function stripInvisibleChars (text) {
  let out = ''
  let changed = false
  for (let i = 0; i < text.length; i++) {
    if (isInvisibleCode(text.charCodeAt(i))) {
      changed = true
    } else {
      out += text[i]
    }
  }
  return changed ? out : text
}

const MAX_ATTACHMENT_BYTES = 256 * 1024
const MAX_ATTACHMENTS_PER_MSG = 3
const ATTACHMENT_FETCH_TIMEOUT_MS = 3000
const ALLOWED_ATTACHMENT_HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net'])
const TEXT_ATTACHMENT_EXT_RE = /\.(?:txt|log|json|csv|md|js|ts|py|env|yml|yaml|xml|html|htm|cfg|ini|conf|list|sh|bat|ps1)$/i

const BURST_PAUSE_COOLDOWN_MS = 15 * 60 * 1000
const BURST_PAUSE_DURATION_MS = 60 * 60 * 1000
const MAX_BURST_HISTORY = 200

const burstEvents = new Map() // guildID -> [{ ts, userID, channelID }]
const pauseCooldowns = new Map() // guildID -> expiresAt
const processedMessages = new Set() // `${guildID}:${messageID}:${phase}`
const MAX_PROCESSED_MESSAGES = 5000

function resetRuntimeState () {
  burstEvents.clear()
  pauseCooldowns.clear()
  processedMessages.clear()
}

function isGloballyEnabled () {
  return process.env.TOKEN_BOMB_GUARD !== 'false'
}

function decodeDiscordTokenUserId (part1, now = Date.now()) {
  if (!part1 || typeof part1 !== 'string') return null
  try {
    const normalized = part1.replace(/-/g, '+').replace(/_/g, '/')
    const padLen = (4 - (normalized.length % 4)) % 4
    const decoded = Buffer.from(normalized + '='.repeat(padLen), 'base64').toString('utf8')
    if (!/^\d{17,20}$/.test(decoded)) return null
    const idBig = BigInt(decoded)
    const ts = Number((idBig >> 22n) + BigInt(DISCORD_EPOCH))
    const maxTs = now + 365 * 24 * 60 * 60 * 1000
    if (!Number.isFinite(ts) || ts < DISCORD_EPOCH || ts > maxTs) return null
    return decoded
  } catch (_) {
    return null
  }
}

function hasSufficientEntropy (str, minUnique) {
  if (!str || str.length < minUnique) return false
  return new Set(str).size >= minUnique
}

function maskTokenSummary (rawToken) {
  const s = String(rawToken || '')
  if (s.length <= 8) return '[REDACTED]'
  return `${s.slice(0, 4)}…[REDACTED](len=${s.length})`
}

function scanStringOnce (text, { obfuscated = false, source = 'content', filename = null, now = Date.now() } = {}) {
  if (!text || typeof text !== 'string') return []
  const hits = []

  STANDARD_TOKEN_RE.lastIndex = 0
  let m
  while ((m = STANDARD_TOKEN_RE.exec(text)) !== null) {
    const [full, p1, p2, p3] = m
    const decodedUserId = decodeDiscordTokenUserId(p1, now)
    if (!decodedUserId) continue
    if (!hasSufficientEntropy(p2, 3) || !hasSufficientEntropy(p3, 6)) continue
    hits.push({
      kind: 'standard',
      decodedUserId,
      masked: maskTokenSummary(full),
      obfuscated,
      source,
      filename
    })
  }

  MFA_TOKEN_RE.lastIndex = 0
  while ((m = MFA_TOKEN_RE.exec(text)) !== null) {
    const [full] = m
    const body = full.slice(4)
    if (!hasSufficientEntropy(body, 10)) continue
    hits.push({
      kind: 'mfa',
      decodedUserId: null,
      masked: maskTokenSummary(full),
      obfuscated,
      source,
      filename
    })
  }

  return hits
}

// Detects valid Discord User/Bot/MFA tokens in text, including zero-width & Markdown obfuscation.
// Returns sanitized metadata ONLY — never returns raw token secrets.
function detectDiscordTokens (text, { source = 'content', filename = null, now = Date.now() } = {}) {
  if (!text || typeof text !== 'string') return []
  const direct = scanStringOnce(text, { obfuscated: false, source, filename, now })
  if (direct.length > 0) return direct

  const strippedInvisible = stripInvisibleChars(text)
  if (strippedInvisible !== text) {
    const invHits = scanStringOnce(strippedInvisible, { obfuscated: true, source, filename, now })
    if (invHits.length > 0) return invHits
  }

  const strippedMarkdown = strippedInvisible.replace(MARKDOWN_WRAPPER_RE, '')
  if (strippedMarkdown !== strippedInvisible) {
    const mdHits = scanStringOnce(strippedMarkdown, { obfuscated: true, source, filename, now })
    if (mdHits.length > 0) return mdHits
  }

  return []
}

// Redacts any Discord token-like strings from text (used to prevent audit logs or alerts from
// re-posting raw tokens onto Discord).
function redactDiscordTokens (text) {
  if (!text || typeof text !== 'string') return String(text ?? '')
  let out = text
    .replace(STANDARD_TOKEN_RE, '[REDACTED:discord-token]')
    .replace(MFA_TOKEN_RE, '[REDACTED:discord-token]')
  if (detectDiscordTokens(out).length > 0) {
    out = stripInvisibleChars(out)
      .replace(MARKDOWN_WRAPPER_RE, '')
      .replace(STANDARD_TOKEN_RE, '[REDACTED:discord-token]')
      .replace(MFA_TOKEN_RE, '[REDACTED:discord-token]')
  }
  return out
}

function isInspectableTextAttachment (att) {
  if (!att || typeof att !== 'object') return false
  const urlStr = att.url || att.proxy_url || ''
  if (!urlStr) return false
  let parsed
  try {
    parsed = new URL(urlStr)
  } catch (_) {
    return false
  }
  if (parsed.protocol !== 'https:' || !ALLOWED_ATTACHMENT_HOSTS.has(parsed.hostname)) return false
  if (typeof att.size === 'number' && att.size > MAX_ATTACHMENT_BYTES) return false

  const ct = String(att.content_type || att.contentType || '').toLowerCase()
  if (ct.startsWith('text/') || ct.includes('json') || ct.includes('javascript') || ct.includes('xml')) {
    return true
  }
  const name = String(att.filename || '')
  return TEXT_ATTACHMENT_EXT_RE.test(name)
}

async function fetchAttachmentText (att, fetchFn = global.fetch) {
  if (typeof fetchFn !== 'function') return null
  const urlStr = att.url || att.proxy_url
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  const timer = controller ? setTimeout(() => controller.abort(), ATTACHMENT_FETCH_TIMEOUT_MS) : null
  timer?.unref?.()
  try {
    const opts = controller ? { redirect: 'error', signal: controller.signal } : { redirect: 'error' }
    const res = await fetchFn(urlStr, opts)
    if (!res || !res.ok) return null
    const contentLen = Number(res.headers?.get?.('content-length') || 0)
    if (contentLen > MAX_ATTACHMENT_BYTES) return null
    const text = await res.text()
    return text.length > MAX_ATTACHMENT_BYTES ? text.slice(0, MAX_ATTACHMENT_BYTES) : text
  } catch (_) {
    return null
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function extractEmbedTexts (embeds) {
  if (!Array.isArray(embeds) || !embeds.length) return []
  const parts = []
  for (const e of embeds) {
    if (!e || typeof e !== 'object') continue
    if (e.title) parts.push(String(e.title))
    if (e.description) parts.push(String(e.description))
    if (e.author?.name) parts.push(String(e.author.name))
    if (e.footer?.text) parts.push(String(e.footer.text))
    for (const f of e.fields || []) {
      if (f?.name) parts.push(String(f.name))
      if (f?.value) parts.push(String(f.value))
    }
  }
  return parts
}

async function scanAttachmentsForTokens (message, { fetchFn = global.fetch, now = Date.now() } = {}) {
  if (!Array.isArray(message?.attachments) || !message.attachments.length) return []
  const inspectable = message.attachments.filter(isInspectableTextAttachment).slice(0, MAX_ATTACHMENTS_PER_MSG)
  const bodies = await Promise.all(inspectable.map(att => fetchAttachmentText(att, fetchFn)))
  const hits = []
  bodies.forEach((body, i) => {
    if (body) hits.push(...detectDiscordTokens(body, { source: 'attachment', filename: inspectable[i].filename || 'file', now }))
  })
  return hits
}

async function scanMessageForTokens (message, { scanAttachments = true, fetchFn = global.fetch, now = Date.now() } = {}) {
  const hits = []
  if (message?.content) {
    hits.push(...detectDiscordTokens(String(message.content), { source: 'content', now }))
  }
  for (const text of extractEmbedTexts(message?.embeds)) {
    hits.push(...detectDiscordTokens(text, { source: 'embed', now }))
  }
  if (scanAttachments) {
    hits.push(...await scanAttachmentsForTokens(message, { fetchFn, now }))
  }
  return hits
}

const { botHasPerm, clamp, formatDurationJa } = moderation

function recordBurstEvent (guildID, userID, channelID, { windowSec, threshold, now = Date.now() }) {
  const gId = String(guildID)
  const cutoff = now - windowSec * 1000
  const list = (burstEvents.get(gId) || []).filter(e => e.ts >= cutoff)
  list.push({ ts: now, userID: String(userID || 'unknown'), channelID: String(channelID || '') })
  if (list.length > MAX_BURST_HISTORY) list.splice(0, list.length - MAX_BURST_HISTORY)
  burstEvents.set(gId, list)

  const uniqueUsers = new Set(list.map(e => e.userID)).size
  return {
    count: list.length,
    uniqueUsers,
    windowSec,
    threshold,
    active: list.length >= threshold
  }
}

function getRecentBurstSummary (guildID, windowSec = 60, now = Date.now()) {
  const cutoff = now - windowSec * 1000
  const list = (burstEvents.get(String(guildID)) || []).filter(e => e.ts >= cutoff)
  return {
    count: list.length,
    uniqueUsers: new Set(list.map(e => e.userID)).size
  }
}

const ACTION_RANK = Object.freeze({
  delete_only: 0,
  delete_role: 1,
  delete_timeout: 2
})

function resolveEffectiveAction (baseAction, burstInfo, burstAction) {
  if (!burstInfo?.active || burstAction !== 'timeout') return baseAction
  return (ACTION_RANK.delete_timeout) > (ACTION_RANK[baseAction] ?? 0) ? 'delete_timeout' : baseAction
}

const DELETE_REASON = 'Token bombing protection: Discord authentication token detected'

async function applyMemberAction (guild, member, userID, action, settings, auditReason, { author = null, webhookID = null } = {}) {
  if (!userID || action === 'delete_only') {
    return { applied: false, action, status: 'delete_only' }
  }
  const liveMember = guild.members?.get?.(userID) || member || null
  const isBotOrWebhook = Boolean(webhookID || author?.bot || liveMember?.bot || liveMember?.user?.bot)
  if (isBotOrWebhook || (!liveMember && !author)) {
    return { applied: false, action, status: 'not_human_member' }
  }
  const targetMember = liveMember || { id: userID, roles: [], user: author }
  const reason = auditReason || TOKEN_BOMB_REASON_PREFIX
  if (action === 'delete_role') {
    const res = await moderation.addRole(guild, targetMember, userID, settings.roleId, reason)
    return { ...res, action, status: res.status === 'applied' ? 'role_assigned' : res.status }
  }
  if (action === 'delete_timeout') {
    const res = await moderation.timeoutMember(guild, targetMember, userID, { timeoutSec: settings.timeoutSec, reason })
    return { ...res, action }
  }
  return { applied: false, action, status: 'unknown_action' }
}

// Calls Discord's official Security Actions API (PUT /guilds/:id/incident-actions) to
// temporarily pause invites & DMs during a coordinated token-bombing raid wave.
async function pauseGuildInvites (guild, { durationMs = BURST_PAUSE_DURATION_MS, now = Date.now() } = {}) {
  if (!guild?.id) return { paused: false, status: 'no_guild' }
  const cooldownUntil = pauseCooldowns.get(guild.id) || 0
  if (cooldownUntil > now) return { paused: false, status: 'cooldown' }
  if (!botHasPerm(guild, 'manageGuild')) return { paused: false, status: 'missing_permission' }
  if (typeof global.bot?.requestHandler?.request !== 'function') return { paused: false, status: 'no_api' }

  const untilIso = new Date(now + durationMs).toISOString()
  try {
    await global.bot.requestHandler.request('PUT', `/guilds/${guild.id}/incident-actions`, true, {
      invites_disabled_until: untilIso,
      dms_disabled_until: untilIso
    })
    pauseCooldowns.set(guild.id, now + BURST_PAUSE_COOLDOWN_MS)
    return { paused: true, status: 'paused', until: untilIso }
  } catch (err) {
    global.logger?.warn?.(`[TOKEN-GUARD]: Failed to pause invites in ${guild.id}: ${err?.message}`)
    return { paused: false, status: 'api_error', error: String(err?.message || '') }
  }
}

function actionLabelJa (action) {
  switch (action) {
    case 'delete_only': return '即時削除＋通知のみ'
    case 'delete_timeout': return '即時削除＋タイムアウト'
    case 'delete_role': return '即時削除＋処罰ロール付与'
    default: return action
  }
}

function burstActionLabelJa (action) {
  switch (action) {
    case 'none': return '昇格なし'
    case 'timeout': return 'タイムアウトへ昇格'
    default: return action
  }
}

function buildTokenBombAlertEmbed ({
  guild,
  message,
  hits,
  deleteResult,
  actionResult,
  burstInfo,
  invitePauseResult,
  isEdit = false
}) {
  const author = message?.author || {}
  const userID = String(author.id || '不明')
  const username = author.username || '不明'
  const createdAt = snowflakeToDate(userID)

  const sources = [...new Set(hits.map(h => {
    if (h.source === 'attachment') return `添付ファイル (${h.filename || 'file'})`
    if (h.source === 'embed') return 'Embed内テキスト'
    return isEdit ? 'メッセージ編集' : 'メッセージ本文'
  }))]
  const hasObfuscated = hits.some(h => h.obfuscated)
  const decodedIds = [...new Set(hits.map(h => h.decodedUserId).filter(Boolean))]

  const summaryLines = []
  summaryLines.push(deleteResult.deleted
    ? '✅ トークン含有メッセージを**即時削除**しました（監査ログ・DB へも生トークンは保存していません）。'
    : '⚠️ トークン含有メッセージの削除に失敗しました。**至急手動で削除してください！**')

  switch (actionResult?.status) {
    case 'timed_out':
      summaryLines.push(`🔇 送信者を **${formatDurationJa(actionResult.timeoutSec)}** タイムアウトしました。`)
      break
    case 'role_assigned':
      summaryLines.push(`🏷️ 送信者へ処罰ロール <@&${actionResult.roleID}> を付与しました。`)
      break
    case 'missing_permission':
      summaryLines.push('⚠️ Bot の権限不足により送信者への自動処置を実行できませんでした。')
      break
    case 'role_hierarchy':
      summaryLines.push('⚠️ Bot のロール順位不足により送信者への自動処置を実行できませんでした。')
      break
    case 'delete_only':
      summaryLines.push('ℹ️ 設定（`delete_only`）により削除と通知のみ実行しました。')
      break
    default:
      break
  }

  if (burstInfo?.active) {
    summaryLines.push(`🚨 **トークン爆撃レイド（バースト）検知**: 直近 ${burstInfo.windowSec}秒以内に **${burstInfo.count}件**（${burstInfo.uniqueUsers}アカウント）のトークン投下を確認！`)
    if (invitePauseResult?.paused) {
      summaryLines.push('🛡️ **招待リンク・DM を1時間自動一時停止（Discord Incident Actions）**しました。')
    }
  }

  const detailLines = [
    `チャンネル: <#${message?.channel?.id || '0'}>`,
    `検出箇所: **${sources.join(' / ')}**${hasObfuscated ? '（難読化・ゼロ幅文字回避を検知）' : ''}`,
    `検出件数: **${hits.length}件**（完全マスク済み・生トークン非表示）`,
    decodedIds.length ? `トークン内デコード済み対象ID: ${decodedIds.slice(0, 3).map(id => `\`${id}\``).join(', ')}` : '',
    `プレビュー: ${hits.slice(0, 2).map(h => `\`${h.masked}\``).join(', ')}`
  ].filter(Boolean)

  const wickReason = 'トークン爆撃荒らし検知（Discord認証トークン投下）'
  const banCmd = wickModeration.formatWickSlashCommand('ban', { user: userID, reason: wickReason })
  const quarantineCmd = wickModeration.formatWickSlashCommand('quarantine', { user: userID, reason: wickReason })
  const casesCmd = wickModeration.formatWickSlashCommand('cases', { user: userID })

  return {
    title: burstInfo?.active
      ? '🚨🚨 トークン爆撃レイド検知・緊急防御発動'
      : '🛡️ Discord 認証トークン投下を検知・即時削除',
    color: EMBED_COLORS.RED,
    description: clamp(summaryLines.join('\n'), 2000),
    fields: [
      {
        name: '送信者',
        value: clamp([
          `<@${userID}> (**${username}**)`,
          `ID: \`${userID}\`${message?.webhookID ? ` (Webhook: \`${message.webhookID}\`)` : ''}`,
          createdAt ? `アカウント作成日: ${formatJstDate(createdAt)}` : ''
        ].filter(Boolean).join('\n'), 1024)
      },
      {
        name: '検知詳細（生トークン完全遮断）',
        value: clamp(detailLines.join('\n'), 1024)
      },
      {
        name: 'Wick コマンド候補（手動処置用・コピペ対応）',
        value: clamp([
          '```',
          banCmd,
          '```',
          `隔離: \`${quarantineCmd}\``,
          `履歴確認: \`${casesCmd}\``
        ].join('\n'), 1024)
      }
    ],
    footer: {
      text: 'トークン爆撃荒らし防御（自動BAN/Kickなし・生トークン非保存）'
    },
    timestamp: new Date()
  }
}

function markProcessed (dedupKey) {
  processedMessages.add(dedupKey)
  if (processedMessages.size > MAX_PROCESSED_MESSAGES) {
    processedMessages.delete(processedMessages.values().next().value)
  }
}

// Deletes the offending message, applies the configured (non-destructive) containment, records
// `restricted` only when a containment action was actually applied (delete_only never marks the
// author, to avoid flagging single accidental pastes), and alerts moderators.
async function handleDetection (guild, message, settings, hits, { isEdit, now }) {
  const userID = String(message.author.id)
  const deleteResult = await moderation.deleteMessage(message, DELETE_REASON)
  const burstInfo = recordBurstEvent(guild.id, userID, message.channel.id, {
    windowSec: settings.burstWindowSec,
    threshold: settings.burstThreshold,
    now
  })

  const effectiveAction = resolveEffectiveAction(settings.action, burstInfo, settings.burstAction)
  const auditReason = `${TOKEN_BOMB_REASON_PREFIX} (${hits.length} token(s)${burstInfo.active ? ` / BURST ${burstInfo.count}` : ''})`
  const actionResult = await applyMemberAction(guild, message.member, userID, effectiveAction, settings, auditReason, {
    author: message.author,
    webhookID: message.webhookID
  })

  const [invitePauseResult] = await Promise.all([
    burstInfo.active && settings.pauseInvitesOnBurst
      ? pauseGuildInvites(guild, { now })
      : { paused: false, status: 'not_triggered' },
    actionResult.applied && !message.webhookID && !message.author.bot
      ? moderation.markRestricted(guild.id, userID, auditReason, { member: message.member, user: message.author, at: new Date(now), tag: 'TOKEN-GUARD' })
      : false
  ])

  const embed = buildTokenBombAlertEmbed({
    guild,
    message,
    hits,
    deleteResult,
    actionResult,
    burstInfo,
    invitePauseResult,
    isEdit
  })
  const delivery = await altDetector.postModeratorAlert(guild, embed)

  if (zenoh.isEnabled()) {
    zenoh.publishEvent({
      guildId: guild.id,
      kind: 'security',
      severity: burstInfo.active ? 'critical' : 'high',
      title: burstInfo.active ? 'トークン爆撃レイド検知' : 'Discord認証トークン投下検知',
      summary: `${message.author.username || userID} のトークン含有メッセージを削除（${actionResult.status}）`,
      meta: {
        action: 'token_bomb_guard',
        userId: userID,
        channelId: message.channel.id,
        tokenCount: hits.length,
        deleted: deleteResult.deleted,
        punishStatus: actionResult.status,
        burstActive: burstInfo.active,
        burstCount: burstInfo.count,
        invitesPaused: invitePauseResult.paused
      }
    })
  }

  return {
    detected: true,
    hits,
    deleteResult,
    actionResult,
    burstInfo,
    invitePauseResult,
    alerted: Boolean(delivery?.sent)
  }
}

// `deferAttachments: true` (used by the live messageCreate/messageUpdate hooks) scans content and
// embeds inline — so raw tokens are never cached or re-logged — while attachment downloads (up to
// 3 x 3s) run in the background instead of delaying every message's normal processing. The
// background result is exposed as `deferred` (a Promise) for callers/tests that want to await it.
async function onMessage (message, { isEdit = false, fetchFn = global.fetch, now = Date.now(), deferAttachments = false } = {}) {
  if (!isGloballyEnabled()) return { detected: false }
  const guild = message?.channel?.guild
  if (!guild?.id || !message?.author) return { detected: false }
  if (global.bot?.user?.id && String(message.author.id) === String(global.bot.user.id)) {
    return { detected: false }
  }

  const dedupKey = `${guild.id}:${message.id || 'noid'}:${isEdit ? 'edit' : 'create'}`
  if (processedMessages.has(dedupKey)) return { detected: true, duplicate: true, hits: [] }

  const settings = await tokenBombSettings.getSettings(guild.id)
  if (!settings.enabled) return { detected: false }

  const scanAttachments = settings.scanAttachments && !deferAttachments
  const hits = await scanMessageForTokens(message, { scanAttachments, fetchFn, now })
  if (hits.length) {
    if (processedMessages.has(dedupKey)) return { detected: true, duplicate: true, hits }
    markProcessed(dedupKey)
    return handleDetection(guild, message, settings, hits, { isEdit, now })
  }

  if (deferAttachments && settings.scanAttachments && message.attachments?.some?.(isInspectableTextAttachment)) {
    const deferred = scanAttachmentsForTokens(message, { fetchFn, now })
      .then(attHits => {
        if (!attHits.length || processedMessages.has(dedupKey)) return { detected: false }
        markProcessed(dedupKey)
        return handleDetection(guild, message, settings, attHits, { isEdit, now: Date.now() })
      })
      .catch(e => {
        global.logger?.warn?.(`[TOKEN-GUARD]: Deferred attachment scan failed for ${message.id}: ${e.message}`)
        return { detected: false }
      })
    return { detected: false, deferred }
  }
  return { detected: false }
}

// Provisions or updates a Discord native AutoMod rule (`RoboPolice: Token Bombing Shield`)
// that blocks Discord tokens BEFORE they are posted to the server.
async function syncAutoModRule (guild, { actorId = null } = {}) {
  if (!guild?.id) return { ok: false, status: 'no_guild', error: 'Guild not found' }
  if (!botHasPerm(guild, 'manageGuild')) {
    return { ok: false, status: 'missing_permission', error: 'Bot lacks Manage Server (manageGuild) permission required for AutoMod rules' }
  }
  if (typeof global.bot?.requestHandler?.request !== 'function') {
    return { ok: false, status: 'no_api', error: 'Discord REST API unavailable' }
  }

  const settings = await tokenBombSettings.getSettings(guild.id)
  const dest = await altDetector.resolveAlertDestination(guild).catch(() => null)
  const actions = [
    {
      type: 1, // BLOCK_MESSAGE
      metadata: {
        custom_message: 'セキュリティ保護のため、Discord認証トークンを含むメッセージの送信はブロックされました。'
      }
    }
  ]
  const destChannel = dest?.channelID ? guild.channels?.get?.(dest.channelID) : null
  const validAlertChannel = Boolean(dest?.channelID && (!destChannel || destChannel.type === undefined || destChannel.type === 0 || destChannel.type === 5))
  if (validAlertChannel) {
    actions.push({
      type: 2, // SEND_ALERT_MESSAGE
      metadata: { channel_id: dest.channelID }
    })
  }
  if (botHasPerm(guild, 'moderateMembers') && settings.action === 'delete_timeout') {
    actions.push({
      type: 3, // TIMEOUT
      metadata: { duration_seconds: Math.min(2419200, Math.max(60, settings.timeoutSec || 3600)) }
    })
  }

  const basePayload = {
    name: AUTOMOD_RULE_NAME,
    event_type: 1, // MESSAGE_SEND
    trigger_metadata: {
      regex_patterns: [...AUTOMOD_TOKEN_REGEX_PATTERNS]
    },
    actions,
    enabled: true
  }

  let existingRules = []
  try {
    const res = await global.bot.requestHandler.request('GET', `/guilds/${guild.id}/auto-moderation/rules`, true)
    if (Array.isArray(res)) existingRules = res
  } catch (err) {
    return { ok: false, status: 'api_error', error: String(err?.message || 'Failed to list AutoMod rules') }
  }

  const existing = existingRules.find(r =>
    (settings.automodRuleId && String(r.id) === String(settings.automodRuleId)) ||
    r.name === AUTOMOD_RULE_NAME
  )

  try {
    let rule
    if (existing) {
      // PATCH /auto-moderation/rules/:id does not accept trigger_type (create-only field).
      rule = await global.bot.requestHandler.request('PATCH', `/guilds/${guild.id}/auto-moderation/rules/${existing.id}`, true, basePayload)
    } else {
      rule = await global.bot.requestHandler.request('POST', `/guilds/${guild.id}/auto-moderation/rules`, true, {
        ...basePayload,
        trigger_type: 1 // KEYWORD
      })
    }
    const ruleId = String(rule?.id || existing?.id || '')
    if (ruleId) {
      await tokenBombSettings.setAutomodRuleId(guild.id, ruleId, actorId ? `discord:${actorId}` : null)
    }
    return {
      ok: true,
      status: existing ? 'updated' : 'created',
      ruleId,
      alertChannelId: validAlertChannel ? dest.channelID : null,
      hasTimeoutAction: actions.some(a => a.type === 3)
    }
  } catch (err) {
    return { ok: false, status: 'api_error', error: String(err?.message || 'Failed to save AutoMod rule') }
  }
}

async function removeAutoModRule (guild, { actorId = null } = {}) {
  if (!guild?.id) return { ok: false, status: 'no_guild', error: 'Guild not found' }
  if (!botHasPerm(guild, 'manageGuild')) {
    return { ok: false, status: 'missing_permission', error: 'Bot lacks Manage Server (manageGuild) permission' }
  }
  if (typeof global.bot?.requestHandler?.request !== 'function') {
    return { ok: false, status: 'no_api', error: 'Discord REST API unavailable' }
  }

  const settings = await tokenBombSettings.getSettings(guild.id)
  let targetId = settings.automodRuleId
  if (!targetId) {
    try {
      const res = await global.bot.requestHandler.request('GET', `/guilds/${guild.id}/auto-moderation/rules`, true)
      const hit = Array.isArray(res) ? res.find(r => r.name === AUTOMOD_RULE_NAME) : null
      if (hit) targetId = String(hit.id)
    } catch (_) {}
  }
  if (!targetId) return { ok: false, status: 'not_found', error: 'No RoboPolice AutoMod rule is currently registered' }

  try {
    await global.bot.requestHandler.request('DELETE', `/guilds/${guild.id}/auto-moderation/rules/${targetId}`, true)
    await tokenBombSettings.setAutomodRuleId(guild.id, null, actorId ? `discord:${actorId}` : null)
    return { ok: true, status: 'deleted', ruleId: targetId }
  } catch (err) {
    if (err?.code === 10066 || err?.code === 404 || err?.status === 404 || err?.statusCode === 404 || err?.res?.statusCode === 404) {
      await tokenBombSettings.setAutomodRuleId(guild.id, null, actorId ? `discord:${actorId}` : null)
      return { ok: true, status: 'already_deleted', ruleId: targetId }
    }
    return { ok: false, status: 'api_error', error: String(err?.message || 'Failed to delete AutoMod rule') }
  }
}

module.exports = {
  TOKEN_BOMB_REASON_PREFIX,
  AUTOMOD_RULE_NAME,
  AUTOMOD_TOKEN_REGEX_PATTERNS,
  MAX_ATTACHMENT_BYTES,
  isGloballyEnabled,
  decodeDiscordTokenUserId,
  detectDiscordTokens,
  redactDiscordTokens,
  isInspectableTextAttachment,
  scanAttachmentsForTokens,
  scanMessageForTokens,
  recordBurstEvent,
  getRecentBurstSummary,
  resolveEffectiveAction,
  actionLabelJa,
  burstActionLabelJa,
  formatDurationJa,
  buildTokenBombAlertEmbed,
  onMessage,
  pauseGuildInvites,
  syncAutoModRule,
  removeAutoModRule,
  resetRuntimeState
}
