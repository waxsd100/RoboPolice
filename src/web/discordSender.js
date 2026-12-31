// Discord REST API v10 helpers for listing postable channels and sending messages
// from the RoboPolice Web Operations Console (master process, where `global.bot` is absent).
const { SNOWFLAKE_RE } = require('../bot/utils/snowflake')

const DISCORD_API = 'https://discord.com/api/v10'

const MAX_CONTENT_LEN = 2000
const MAX_EMBED_TITLE = 256
const MAX_EMBED_DESC = 4096
const MAX_EMBED_FOOTER = 2048
const MAX_EMBED_URL = 2048
const MAX_EMBED_TOTAL = 6000

const MAX_429_RETRIES = 2
const MAX_RETRY_WAIT_MS = 10000
const DEFAULT_TIMEOUT_MS = 15000

// Discord channel types that accept POST /channels/{id}/messages:
// 0 = GUILD_TEXT, 2 = GUILD_VOICE, 5 = GUILD_ANNOUNCEMENT,
// 10 = ANNOUNCEMENT_THREAD, 11 = PUBLIC_THREAD, 12 = PRIVATE_THREAD, 13 = GUILD_STAGE_VOICE
const TEXT_CHANNEL_TYPES = new Set([0, 5])
const VOICE_TEXT_CHANNEL_TYPES = new Set([2, 13])
const THREAD_CHANNEL_TYPES = new Set([10, 11, 12])
const POSTABLE_CHANNEL_TYPES = new Set([
  ...TEXT_CHANNEL_TYPES,
  ...VOICE_TEXT_CHANNEL_TYPES,
  ...THREAD_CHANNEL_TYPES
])
const CATEGORY_CHANNEL_TYPE = 4

const FLAG_SUPPRESS_EMBEDS = 1 << 2
const FLAG_SUPPRESS_NOTIFICATIONS = 1 << 12

const HEX_COLOR_RE = /^#?([0-9a-fA-F]{6})$/

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function parseEmbedColor (raw) {
  if (raw === undefined || raw === null || raw === '') return { value: null }
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 0 || raw > 0xffffff) {
      return { error: 'Embed の色は 0x000000〜0xFFFFFF の範囲で指定してください' }
    }
    return { value: raw }
  }
  const str = String(raw).trim()
  if (!str) return { value: null }
  const m = str.match(HEX_COLOR_RE)
  if (!m) {
    return { error: 'Embed の色は #RRGGBB 形式で指定してください（例: #14b8a6）' }
  }
  return { value: parseInt(m[1], 16) }
}

function validateHttpUrl (raw) {
  const str = String(raw || '').trim()
  if (!str) return { value: null }
  if (str.length > MAX_EMBED_URL) {
    return { error: `Embed の URL は ${MAX_EMBED_URL} 文字以内にしてください` }
  }
  let parsed
  try {
    parsed = new URL(str)
  } catch (_) {
    return { error: 'Embed の URL の形式が不正です（http:// または https:// で始めてください）' }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { error: 'Embed の URL は http:// または https:// のみ指定できます' }
  }
  return { value: parsed.toString() }
}

function validateEmbedInput (raw) {
  if (raw === undefined || raw === null) return { value: null }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'embed はオブジェクト形式で指定してください' }
  }
  const title = String(raw.title ?? '').trim()
  const description = String(raw.description ?? '').replace(/\r\n/g, '\n').trim()
  const footer = String(raw.footer ?? '').trim()
  const rawUrl = String(raw.url ?? '').trim()
  const hasAny = Boolean(title || description || footer || rawUrl)
  if (!hasAny) return { value: null }

  if (!title && !description) {
    return { error: 'Embed を使う場合はタイトルまたは説明文を入力してください' }
  }
  if (title.length > MAX_EMBED_TITLE) {
    return { error: `Embed タイトルは ${MAX_EMBED_TITLE} 文字以内にしてください（現在 ${title.length} 文字）` }
  }
  if (description.length > MAX_EMBED_DESC) {
    return { error: `Embed 説明文は ${MAX_EMBED_DESC} 文字以内にしてください（現在 ${description.length} 文字）` }
  }
  if (footer.length > MAX_EMBED_FOOTER) {
    return { error: `Embed フッターは ${MAX_EMBED_FOOTER} 文字以内にしてください（現在 ${footer.length} 文字）` }
  }
  const totalLen = title.length + description.length + footer.length
  if (totalLen > MAX_EMBED_TOTAL) {
    return { error: `Embed の合計文字数は ${MAX_EMBED_TOTAL} 文字以内にしてください（現在 ${totalLen} 文字）` }
  }

  const colorRes = parseEmbedColor(raw.color)
  if (colorRes.error) return { error: colorRes.error }

  const urlRes = validateHttpUrl(rawUrl)
  if (urlRes.error) return { error: urlRes.error }

  const embed = {}
  if (title) embed.title = title
  if (description) embed.description = description
  if (urlRes.value) embed.url = urlRes.value
  if (colorRes.value !== null) embed.color = colorRes.value
  if (footer) embed.footer = { text: footer }
  return { value: embed }
}

function buildAllowedMentions ({ allowMentions = {}, replyToMessageId = null, pingRepliedUser = false } = {}) {
  const opts = (allowMentions && typeof allowMentions === 'object' && !Array.isArray(allowMentions))
    ? allowMentions
    : {}
  const parse = []
  if (opts.users === true) parse.push('users')
  if (opts.roles === true) parse.push('roles')
  if (opts.everyone === true) parse.push('everyone')
  const result = { parse }
  if (replyToMessageId) result.replied_user = Boolean(pingRepliedUser)
  return result
}

function validateSendInput ({
  guildID = null,
  channelID = null,
  content = '',
  embed = null,
  replyToMessageId = null,
  allowMentions = null,
  pingRepliedUser = false,
  suppressNotifications = false,
  suppressEmbeds = false
} = {}) {
  const cleanGuildID = String(guildID ?? '').trim()
  if (!SNOWFLAKE_RE.test(cleanGuildID)) {
    return { error: '有効なサーバーID（guildId）を指定してください', status: 400 }
  }
  const cleanChannelID = String(channelID ?? '').trim()
  if (!SNOWFLAKE_RE.test(cleanChannelID)) {
    return { error: '有効なチャンネルID（channelId）を指定してください', status: 400 }
  }

  const rawContent = content === undefined || content === null ? '' : String(content).replace(/\r\n/g, '\n')
  const trimmedContent = rawContent.trim()
  if (rawContent.length > MAX_CONTENT_LEN) {
    return { error: `メッセージ本文は ${MAX_CONTENT_LEN} 文字以内にしてください（現在 ${rawContent.length} 文字）`, status: 400 }
  }

  const embedRes = validateEmbedInput(embed)
  if (embedRes.error) {
    return { error: embedRes.error, status: 400 }
  }

  if (!trimmedContent && !embedRes.value) {
    return { error: 'メッセージ本文または埋め込み（Embed）の内容を入力してください', status: 400 }
  }

  const cleanReplyId = String(replyToMessageId ?? '').trim()
  if (cleanReplyId && !SNOWFLAKE_RE.test(cleanReplyId)) {
    return { error: '返信先メッセージIDが不正です（15〜25桁の数字で指定してください）', status: 400 }
  }

  const allowedMentions = buildAllowedMentions({
    allowMentions,
    replyToMessageId: cleanReplyId || null,
    pingRepliedUser
  })

  let flags = 0
  if (suppressEmbeds === true) flags |= FLAG_SUPPRESS_EMBEDS
  if (suppressNotifications === true) flags |= FLAG_SUPPRESS_NOTIFICATIONS

  const discordPayload = {
    allowed_mentions: allowedMentions
  }
  if (trimmedContent) discordPayload.content = rawContent
  if (embedRes.value) discordPayload.embeds = [embedRes.value]
  if (cleanReplyId) {
    discordPayload.message_reference = {
      message_id: cleanReplyId,
      channel_id: cleanChannelID,
      guild_id: cleanGuildID,
      fail_if_not_exists: true
    }
  }
  if (flags !== 0) discordPayload.flags = flags

  return {
    value: {
      guildID: cleanGuildID,
      channelID: cleanChannelID,
      content: trimmedContent ? rawContent : '',
      embed: embedRes.value,
      replyToMessageId: cleanReplyId || null,
      allowMentions: allowedMentions,
      suppressNotifications: Boolean(suppressNotifications),
      suppressEmbeds: Boolean(suppressEmbeds),
      discordPayload
    }
  }
}

async function discordRestJson ({
  method = 'GET',
  path,
  body = null,
  token = process.env.BOT_TOKEN,
  fetchImpl = global.fetch,
  wait = sleep,
  timeoutMs = DEFAULT_TIMEOUT_MS
} = {}) {
  if (!token || typeof fetchImpl !== 'function') {
    return { ok: false, status: 503, code: null, message: 'Discord API credentials are not available', json: null }
  }

  const headers = {
    Authorization: `Bot ${token}`
  }
  const opts = { method, headers }
  if (body !== null) {
    headers['Content-Type'] = 'application/json'
    opts.body = JSON.stringify(body)
  }
  for (let attempt = 0; attempt <= MAX_429_RETRIES; attempt++) {
    const reqOpts = typeof AbortSignal?.timeout === 'function' && timeoutMs > 0
      ? { ...opts, signal: AbortSignal.timeout(timeoutMs) }
      : opts
    let res
    try {
      res = await fetchImpl(`${DISCORD_API}${path}`, reqOpts)
    } catch (err) {
      return {
        ok: false,
        status: 502,
        code: null,
        message: err?.name === 'TimeoutError'
          ? 'Discord API への接続がタイムアウトしました'
          : `Discord API との通信に失敗しました: ${err?.message || err}`,
        json: null
      }
    }

    let json = null
    if (res.status !== 204) {
      json = await res.json().catch(() => null)
    }

    if (res.status === 429 && attempt < MAX_429_RETRIES) {
      const retrySec = Number(json?.retry_after ?? res.headers?.get?.('retry-after') ?? 1)
      const waitMs = Math.min(MAX_RETRY_WAIT_MS, Math.max(250, Math.ceil((Number.isFinite(retrySec) ? retrySec : 1) * 1000)))
      await wait(waitMs)
      continue
    }

    return {
      ok: Boolean(res.ok),
      status: res.status,
      code: typeof json?.code === 'number' ? json.code : null,
      message: json?.message || (res.ok ? '' : `HTTP ${res.status}`),
      json
    }
  }

  return { ok: false, status: 429, code: null, message: 'Rate limited after retries', json: null }
}

function channelGroupRank (type) {
  if (TEXT_CHANNEL_TYPES.has(type)) return 0
  if (VOICE_TEXT_CHANNEL_TYPES.has(type)) return 1
  if (THREAD_CHANNEL_TYPES.has(type)) return 2
  return 3
}

async function listPostableChannelsRest ({
  guildID,
  token = process.env.BOT_TOKEN,
  fetchImpl = global.fetch,
  wait = sleep
} = {}) {
  const cleanGuildID = String(guildID ?? '').trim()
  if (!SNOWFLAKE_RE.test(cleanGuildID)) {
    return { error: 'Valid guildId is required', status: 400 }
  }

  const [channelsRes, threadsRes] = await Promise.all([
    discordRestJson({
      method: 'GET',
      path: `/guilds/${cleanGuildID}/channels`,
      token,
      fetchImpl,
      wait
    }),
    discordRestJson({
      method: 'GET',
      path: `/guilds/${cleanGuildID}/threads/active`,
      token,
      fetchImpl,
      wait
    }).catch(() => ({ ok: false, json: null }))
  ])

  if (!channelsRes.ok || !Array.isArray(channelsRes.json)) {
    return {
      error: channelsRes.message || 'Failed to fetch guild channels from Discord',
      status: channelsRes.status || 502
    }
  }

  const categories = new Map()
  const channelsById = new Map()
  for (const ch of channelsRes.json) {
    if (!ch?.id) continue
    channelsById.set(String(ch.id), ch)
    if (ch.type === CATEGORY_CHANNEL_TYPE) {
      categories.set(String(ch.id), {
        name: String(ch.name || ''),
        position: Number.isFinite(Number(ch.position)) ? Number(ch.position) : 0
      })
    }
  }

  const items = []
  const seen = new Set()

  for (const ch of channelsRes.json) {
    if (!ch?.id || !POSTABLE_CHANNEL_TYPES.has(ch.type)) continue
    const id = String(ch.id)
    if (seen.has(id)) continue
    seen.add(id)
    const parentId = ch.parent_id ? String(ch.parent_id) : null
    const cat = parentId ? categories.get(parentId) : null
    items.push({
      id,
      guild_id: cleanGuildID,
      name: String(ch.name || id),
      type: ch.type,
      parent_id: parentId,
      category_name: cat ? cat.name : null,
      category_position: cat ? cat.position : -1,
      parent_name: null,
      topic: typeof ch.topic === 'string' && ch.topic.trim() ? ch.topic.trim().slice(0, 300) : null,
      nsfw: Boolean(ch.nsfw),
      position: Number.isFinite(Number(ch.position)) ? Number(ch.position) : 0,
      is_thread: false,
      source: 'discord'
    })
  }

  const rawThreads = Array.isArray(threadsRes?.json?.threads) ? threadsRes.json.threads : []
  for (const th of rawThreads) {
    if (!th?.id || !THREAD_CHANNEL_TYPES.has(th.type)) continue
    if (th.thread_metadata?.archived) continue
    const id = String(th.id)
    if (seen.has(id)) continue
    seen.add(id)
    const parentId = th.parent_id ? String(th.parent_id) : null
    const parentCh = parentId ? channelsById.get(parentId) : null
    const parentCat = parentCh?.parent_id ? categories.get(String(parentCh.parent_id)) : null
    items.push({
      id,
      guild_id: cleanGuildID,
      name: String(th.name || id),
      type: th.type,
      parent_id: parentId,
      category_name: parentCat ? parentCat.name : null,
      category_position: parentCat ? parentCat.position : 9999,
      parent_name: parentCh?.name ? String(parentCh.name) : null,
      topic: null,
      nsfw: Boolean(parentCh?.nsfw),
      position: 0,
      is_thread: true,
      source: 'discord'
    })
  }

  items.sort((a, b) => {
    if (a.is_thread !== b.is_thread) return a.is_thread ? 1 : -1
    if (!a.is_thread) {
      if (a.category_position !== b.category_position) return a.category_position - b.category_position
      const rankDiff = channelGroupRank(a.type) - channelGroupRank(b.type)
      if (rankDiff !== 0) return rankDiff
      if (a.position !== b.position) return a.position - b.position
    }
    return a.name.localeCompare(b.name, 'ja')
  })

  return {
    items: items.map(({ category_position: _pos, ...rest }) => rest)
  }
}

function mapDiscordSendError (res, { hasReply = false } = {}) {
  if (res.status === 403 || res.code === 50001 || res.code === 50013) {
    return { error: 'Bot にこのチャンネルへメッセージを送信する権限がありません', status: 403 }
  }
  if (res.status === 404 || res.code === 10003) {
    return { error: '指定されたチャンネルが見つかりませんでした', status: 404 }
  }
  if (res.code === 50083) {
    return { error: 'このスレッドはアーカイブされているため送信できません', status: 400 }
  }
  if (res.status === 429) {
    return { error: 'Discord API のレート制限に達しました。少し待ってから再試行してください', status: 429 }
  }
  if (res.status === 400) {
    const errorsObj = res.json?.errors
    if (hasReply && errorsObj && errorsObj.message_reference) {
      return { error: '返信先のメッセージが見つからないか、このチャンネルのメッセージではありません', status: 400 }
    }
    return { error: `Discord がメッセージを受け付けませんでした: ${res.message || 'Bad Request'}`, status: 400 }
  }
  return {
    error: res.message || `Discord への送信に失敗しました (HTTP ${res.status || 500})`,
    status: res.status && res.status >= 400 && res.status < 600 ? res.status : 502
  }
}

async function sendChannelMessageRest ({
  guildID,
  channelID,
  discordPayload,
  token = process.env.BOT_TOKEN,
  fetchImpl = global.fetch,
  wait = sleep
} = {}) {
  // 1. Verify channel exists, is accessible, belongs to the requested guild, and accepts messages.
  const chRes = await discordRestJson({
    method: 'GET',
    path: `/channels/${channelID}`,
    token,
    fetchImpl,
    wait
  })
  if (!chRes.ok || !chRes.json) {
    if (chRes.status === 503) return { error: chRes.message, status: 503 }
    if (chRes.status === 404 || chRes.code === 10003) {
      return { error: '指定されたチャンネルが見つかりませんでした', status: 404 }
    }
    if (chRes.status === 403 || chRes.code === 50001 || chRes.code === 50013) {
      return { error: 'Bot に指定チャンネルの閲覧権限がありません', status: 403 }
    }
    return { error: chRes.message || 'チャンネル情報の確認に失敗しました', status: chRes.status || 502 }
  }

  const channel = chRes.json
  if (String(channel.guild_id || '') !== String(guildID)) {
    return { error: '指定されたチャンネルは選択中のサーバーに属していません', status: 409 }
  }
  if (!POSTABLE_CHANNEL_TYPES.has(channel.type)) {
    return { error: 'この種類のチャンネル（カテゴリ・フォーラム等）には直接メッセージを送信できません', status: 400 }
  }

  // 2. Send the message via Discord REST API v10.
  const sendRes = await discordRestJson({
    method: 'POST',
    path: `/channels/${channelID}/messages`,
    body: discordPayload,
    token,
    fetchImpl,
    wait
  })
  if (!sendRes.ok || !sendRes.json?.id) {
    return mapDiscordSendError(sendRes, { hasReply: Boolean(discordPayload?.message_reference) })
  }

  const msg = sendRes.json
  const id = String(msg.id)
  return {
    data: {
      id,
      guildId: String(guildID),
      channelId: String(channelID),
      channelName: channel.name ? String(channel.name) : null,
      channelType: channel.type,
      content: String(msg.content ?? discordPayload.content ?? ''),
      embeds: Array.isArray(msg.embeds) ? msg.embeds : (discordPayload.embeds || []),
      jumpUrl: `https://discord.com/channels/${guildID}/${channelID}/${id}`,
      timestamp: msg.timestamp || new Date().toISOString(),
      replyToMessageId: discordPayload?.message_reference?.message_id || null
    }
  }
}

module.exports = {
  DISCORD_API,
  MAX_CONTENT_LEN,
  MAX_EMBED_TITLE,
  MAX_EMBED_DESC,
  MAX_EMBED_FOOTER,
  MAX_EMBED_URL,
  MAX_EMBED_TOTAL,
  TEXT_CHANNEL_TYPES,
  VOICE_TEXT_CHANNEL_TYPES,
  THREAD_CHANNEL_TYPES,
  POSTABLE_CHANNEL_TYPES,
  FLAG_SUPPRESS_EMBEDS,
  FLAG_SUPPRESS_NOTIFICATIONS,
  parseEmbedColor,
  validateEmbedInput,
  buildAllowedMentions,
  validateSendInput,
  discordRestJson,
  listPostableChannelsRest,
  sendChannelMessageRest
}
