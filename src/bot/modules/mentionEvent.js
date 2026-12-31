const Eris = require('eris')
const { randomUUID: uuidv4 } = require('crypto')
const { draft, revise, isConfigured, isUncensoredUsable, isUncensoredDirective, rememberThreadModel, r18Route, STORY_REQUEST_PATTERN, ENTITY_TYPES, parseModelDirective, canOverrideModelDirective } = require('./eventDrafter')
const { createTools, canRead, describeServer, worthSearching, withServerEmojis, sharedOwnerEmojis, withServerChannels, channelTheme, SHORT_TOPIC_PROMPT, StopDrafting } = require('./eventTools')
const { embedQuery } = require('../utils/embeddings')
const sokudan = require('../utils/sokudan')
const aiTranscript = require('../utils/aiTranscript')
const { withLinkCards } = require('../utils/linkCards')
const { safeLinks, isKnownUrl } = require('../utils/linkSafety')
const { reportInjection } = require('../utils/untrusted')
const { picturesFor, attachedPictures } = require('../utils/foreignEmojis')
const { EMBED_COLORS } = require('../utils/constants')
const { hasStaffAccess } = require('../utils/staffAccess')
const { isCreator } = require('../utils/creatorIds')
const { redact } = require('../utils/redact')
const { trackUsage, tokenFooter } = require('../utils/geminiUsage')
const { polish } = require('./replyPolish')
const { relatedRecent } = require('./recentTopics')
const mentionQuota = require('../utils/mentionQuota')
const { SIZES } = require('../utils/imageCrop')
const { CoverImage, MODES } = require('./coverImage')
const { FORUM_TYPES, safePermissionsOf } = require('./forumPost')
const { canPostAsBot, canWrite, NO_POST_PERMISSION } = require('./channelPost')
const postedEdit = require('./postedEdit')
const replySettingsStore = require('../../db/interfaces/postgres/replySettings')
const mentionLogsStore = require('../../db/interfaces/postgres/mentionLogs')
const omikuji = require('../utils/omikuji')
const zenoh = require('../../miscellaneous/zenoh')
const { EDIT_HINT } = postedEdit

const ANSWER_TIMEOUT_MS = 5 * 60 * 1000
// How much of the error log to show in the reply; Discord messages are capped at 2000 characters.
const MAX_ERROR_LOG = 1500
const { BUTTON } = Eris.Constants.ComponentTypes
const { PRIMARY, SECONDARY, SUCCESS, DANGER } = Eris.Constants.ButtonStyles

// Corrections to one draft; after that the requester can cancel and mention again.
const MAX_REVISIONS = 3
const BUTTONS_PER_ROW = 5

// One draft at a time per user, so repeated mentions don't stack up Gemini calls.
const inProgress = new Set()

// Typed answers we are waiting for, by "channelID:userID": the requester's next message in the
// channel is the answer (a correction, a free-text reply to a question, or what to do with the
// image, which may be an attached image alone).
const waitingReplies = new Map()

// Resolves to { text, images } (images: URLs of attached images, only when `withImages`), or null
// after the timeout.
function awaitReply (channelID, userID, { withImages = false } = {}) {
  const key = `${channelID}:${userID}`
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      waitingReplies.delete(key)
      resolve(null)
    }, ANSWER_TIMEOUT_MS)
    waitingReplies.set(key, {
      withImages,
      resolve: answer => {
        clearTimeout(timer)
        waitingReplies.delete(key)
        resolve(answer)
      }
    })
  })
}

// Hands `message` to a waiting awaitReply(), if it is the answer one is waiting for.
function takeReply (message) {
  const waiting = waitingReplies.get(`${message.channel.id}:${message.author.id}`)
  if (!waiting || isMentioned(message)) return false
  const text = message.content.trim()
  const images = waiting.withImages ? attachedImages(message) : []
  if (!text && !images.length) return false
  waiting.resolve({ text, images })
  return true
}

// The bot's own role, which Discord creates when the bot joins. Typing "@ロボポリス" offers it next
// to the bot itself, and picking it sends a role mention that otherwise looked like no mention.
function isOwnRole (guild, roleID) {
  return guild.roles.get(roleID)?.tags?.bot_id === global.bot.user.id
}

// Mentions in the text that address the bot: the bot itself or its own role.
function mentionPattern () {
  return new RegExp(`<@!?${global.bot.user.id}>|<@&(\\d+)>`, 'g')
}

// Only an explicit @mention in the text. message.mentions also includes the author of a replied-to
// message, so it is not used.
function isMentioned (message) {
  const guild = message.channel.guild
  return [...message.content.matchAll(mentionPattern())].some(m => !m[1] || isOwnRole(guild, m[1]))
}

// A Discord reply (with the mention turned off) to one of the bot's own answers: the bot's
// messages that are themselves replies, so not its logs (posted through webhooks) or other posts.
function repliesToBot (message) {
  const ref = message.referencedMessage
  return !!(message.messageReference && ref && ref.author?.id === global.bot.user.id && !ref.webhookID && ref.messageReference)
}

const MAX_MESSAGE = 2000

// Splits a long chat/novel reply (> 2,000 chars) at paragraph or sentence boundaries so the whole
// story is delivered across consecutive Discord messages without truncation.
function splitChatMessages (content, footer = '') {
  const s = String(content || '')
  const cleanFooter = footer ? String(footer).trimStart() : ''
  if (!s.trim()) {
    return cleanFooter ? [cleanFooter.slice(0, MAX_MESSAGE)] : ['']
  }
  const chunks = []
  let rest = s
  while (rest.length > 0) {
    if (rest.length <= MAX_MESSAGE) {
      chunks.push(rest)
      break
    }
    const slice = rest.slice(0, MAX_MESSAGE)
    let cut = slice.lastIndexOf('\n\n')
    if (cut < MAX_MESSAGE * 0.4) cut = slice.lastIndexOf('\n')
    if (cut < MAX_MESSAGE * 0.4) {
      const m = [...slice.matchAll(/[。！？…」』]\s*/g)].at(-1)
      if (m && m.index + m[0].length >= MAX_MESSAGE * 0.4) cut = m.index + m[0].length
    }
    if (cut < MAX_MESSAGE * 0.4) cut = MAX_MESSAGE
    chunks.push(rest.slice(0, cut).trimEnd())
    rest = rest.slice(cut).replace(/^\n+/, '')
  }
  if (!chunks.length) {
    return cleanFooter ? [cleanFooter.slice(0, MAX_MESSAGE)] : ['']
  }
  if (cleanFooter) {
    const last = chunks.length - 1
    chunks[last] = chunks[last].trimEnd()
    const appended = chunks[last] ? `${chunks[last]}\n${cleanFooter}` : cleanFooter
    if (appended.length <= MAX_MESSAGE) {
      chunks[last] = appended
    } else {
      chunks.push(cleanFooter.slice(0, MAX_MESSAGE))
    }
  }
  return chunks
}

function trustedLinkSources (contents) {
  return Array.isArray(contents) ? contents.filter(t => t?.role !== 'model') : contents
}

// A chat reply's text with only the links that came up in the conversation (the request, what it
// replies to, what the tools read): linkSafety.js. Links left out are logged.
function checkedText (text, result, guild) {
  if (!text) return text
  const { text: clean, removed } = safeLinks(text, trustedLinkSources(result.conversation?.contents))
  if (removed.length) global.logger.warn(`[INJECTION]: Left out link(s) that came from nowhere in a reply in ${guild.id}: ${removed.join(' ').slice(0, 300)}`)
  return clean
}

function checkedLinks (result, guild) {
  return checkedText(result.text, result, guild)
}

const LOCAL_FIXTURE_IMAGE_RE = /^http:\/\/127\.0\.0\.1:\d+\/[A-Za-z0-9._-]+$/

function checkedImageUrls (imageUrls, result, guild) {
  if (!Array.isArray(imageUrls) || imageUrls.length === 0) return imageUrls
  const contents = result.conversation?.contents
  const sources = trustedLinkSources(contents)
  const hasToolCalls = Array.isArray(sources) && sources.length > 1
  const kept = []
  const removed = []
  for (const u of imageUrls) {
    if (isKnownUrl(u, sources) || (!hasToolCalls && LOCAL_FIXTURE_IMAGE_RE.test(String(u || '')))) {
      kept.push(u)
    } else {
      removed.push(u)
    }
  }
  if (removed.length) {
    global.logger?.warn?.(`[INJECTION]: Left out unknown imageUrl(s) in a draft in ${guild?.id}: ${removed.join(' ').slice(0, 300)}`)
  }
  return kept
}

function checkedDraft (result, guild) {
  const imageUrls = Array.isArray(result.imageUrls) ? checkedImageUrls(result.imageUrls, result, guild) : result.imageUrls
  const base = imageUrls !== result.imageUrls ? { ...result, imageUrls } : result
  if (base.kind === 'event' && base.event) {
    const description = checkedText(base.event.description, base, guild)
    const location = base.event.entity_metadata?.location
      ? checkedText(base.event.entity_metadata.location, base, guild)
      : undefined
    return {
      ...base,
      event: {
        ...base.event,
        ...(description !== undefined ? { description } : {}),
        ...(location !== undefined ? { entity_metadata: { ...base.event.entity_metadata, location } } : {})
      }
    }
  }
  if (base.kind === 'message' && base.message?.content) {
    return { ...base, message: { ...base.message, content: checkedText(base.message.content, base, guild) } }
  }
  if (base.kind === 'forum' && base.post?.message?.content) {
    return {
      ...base,
      post: {
        ...base.post,
        message: {
          ...base.post.message,
          content: checkedText(base.post.message.content, base, guild)
        }
      }
    }
  }
  return base
}

// Talking to the bot: mentioning it, or replying to its answer.
function isAddressed (message) {
  return isMentioned(message) || repliesToBot(message)
}

let warnedUnconfigured = false
function missingSettings () {
  if (process.env.CLOUDFLARE_AI_GATEWAY_URL) return []
  return ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_AI_GATEWAY_ID'].filter(name => !process.env[name])
}

// Anyone can talk with the bot. What a request makes is checked when it is made: an event needs
// Manage Events (or the owner, an administrator, staff, or a CREATOR_IDS user), a forum post needs permission to post
// in that forum (checked in forumPost.js), and a message the bot writes into a channel needs a
// moderator or above (channelPost.js).
const NO_EVENT_PERMISSION = 'イベントを登録・変更するには「イベントの管理」権限が必要です。'

function canManageEvents (member, guild) {
  return member.id === guild.ownerID ||
    member.permissions.has('manageEvents') ||
    member.permissions.has('administrator') ||
    hasStaffAccess(member.roles, guild) ||
    isCreator(member.id)
}

// A forum channel mentioned in the request (<#id>) is where a forum post must go.
function namedForum (message) {
  for (const [, id] of message.content.matchAll(/<#(\d+)>/g)) {
    const channel = message.channel.guild.channels.get(id)
    if (channel && FORUM_TYPES.includes(channel.type)) return { id: channel.id, name: channel.name }
  }
  return null
}

function attachedImages (message) {
  return (message.attachments || [])
    .filter(a => /^image\//.test(a.content_type || '') || /\.(jpe?g|png|webp|gif|avif)(?:[?#]|$)/i.test(a.filename || a.url || ''))
    .map(a => a.url)
}

function embeddedImages (message) {
  const urls = []
  for (const e of message.embeds || []) {
    for (const img of [e?.image, e?.thumbnail]) {
      if (img?.url && !urls.includes(img.url)) urls.push(img.url)
    }
  }
  return urls
}

function extractRequest (message) {
  const guild = message.channel.guild
  return message.content
    .replace(mentionPattern(), (whole, roleID) => !roleID || isOwnRole(guild, roleID) ? '' : whole)
    .trim()
}

// What the bot says in a chat reply comes from the model; it must never ping anyone.
const NO_MENTIONS = { everyone: false, roles: false, users: false }

// A draft that could not be made: marked so it is not mistaken for a chat reply.
function failure (reason) {
  return `⚠️ **作成できませんでした**\n${reason}`
}

// The error log for the reply: message and the top of the stack, with secrets masked, since the
// reply may be in a channel many people can read.
function errorLog (e, maxLen = MAX_ERROR_LOG) {
  const text = redact(e.stack || `${e.name}: ${e.message}`)
  const escaped = text.replace(/```/g, '`\u200b``')
  const limit = Math.max(0, Math.min(MAX_ERROR_LOG, maxLen))
  const log = escaped.length > limit ? `${escaped.slice(0, limit)}\n…（以下省略）` : escaped
  return `\`\`\`\n${log}\n\`\`\``
}

// Fits an error reply inside Discord's 2,000-character limit even when e.hint is long.
function formatErrorReply (e, { hideStack = false, refId = null } = {}) {
  const rawCause = e.hint || (e.name === 'TimeoutError' ? 'AI の応答が時間内に返りませんでした' : null)
  const cause = rawCause ? redact(String(rawCause)).slice(0, 300) : null
  if (hideStack) {
    const refPart = refId ? ` [ref:${refId}]` : ''
    return `⚠️ エラーが発生しました${cause ? `（${cause}）` : ''}。時間をおいてもう一度お試しください。${refPart}`
  }
  const header = `⚠️ エラーが発生しました${cause ? `（${cause}）` : ''}。時間をおいてもう一度お試しください。\n`
  const maxLog = Math.max(0, MAX_MESSAGE - header.length - 20)
  return `${header}${errorLog(e, maxLog)}`
}

// Updates the placeholder reply with a final notice/error. If the attachment-clearing REST PATCH
// fails, falls back to Eris's reply.edit() and then a new message so the placeholder is never left
// behind silently.
async function deliverNotice (reply, message, reference, content, guildID) {
  const safe = String(content || '').slice(0, MAX_MESSAGE)
  if (reply) {
    try {
      await editReply(reply, { content: safe, embeds: [], components: [], allowedMentions: NO_MENTIONS }, null)
      return
    } catch (err) {
      global.logger?.warn(`Could not edit mention reply in ${guildID} via PATCH (${err.message}); retrying with reply.edit`)
    }
    try {
      await reply.edit({ content: safe, embeds: [], components: [], allowedMentions: NO_MENTIONS })
      return
    } catch (err) {
      global.logger?.warn(`Could not edit mention reply in ${guildID} (${err.message}); sending a new message`)
    }
  }
  await message.channel.createMessage({ content: safe, allowedMentions: NO_MENTIONS, ...reference }).catch(err => {
    global.logger?.warn(`Could not send mention fallback reply in ${guildID}: ${err.message}`)
  })
}

function sourcesField (sources) {
  return sources.length === 0 ? [] : [{ name: '参照元', value: sources.join('\n').slice(0, 1024) }]
}

// The preview shows the rendered cover as an attachment, so the requester sees the real result.
const PREVIEW_IMAGE = 'cover.jpg'
const CANDIDATES_IMAGE = 'candidates.jpg'

function coverParts (cover) {
  return {
    fields: [{ name: '画像', value: String(cover.describe() || 'なし').slice(0, 1024) }],
    image: cover.buffer ? { url: `attachment://${PREVIEW_IMAGE}` } : undefined
  }
}

// The candidates side by side, as a second embed under the draft, when there is more than one.
function candidatesEmbed (cover) {
  if (!cover.sheet) return []
  return [{
    title: '画像の候補',
    description: '左上から 画像1・画像2・画像3・画像4。黄色の枠が選択中です。下の「画像」ボタンで選べます。',
    color: EMBED_COLORS.YELLOW_ORANGE,
    image: { url: `attachment://${CANDIDATES_IMAGE}` }
  }]
}

// The files the preview shows: the cover as it will be set, and the candidate sheet.
function previewFiles (cover) {
  return [
    ...(cover.buffer ? [{ filename: PREVIEW_IMAGE, file: cover.buffer }] : []),
    ...(cover.sheet ? [{ filename: CANDIDATES_IMAGE, file: cover.sheet }] : [])
  ]
}

// Where an edit says which fields it changes, so the requester can see nothing else is touched.
function changesField (changed) {
  if (!changed) return []
  return [{ name: '変更する項目', value: changed.length ? changed.join('、') : '（文章の変更なし）' }]
}

function eventPreview ({ event, endGuessed }, sources, requester, cover, { confirmLabel, changed }) {
  const start = Math.floor(Date.parse(event.scheduled_start_time) / 1000)
  const end = Math.floor(Date.parse(event.scheduled_end_time) / 1000)
  const where = event.entity_type === ENTITY_TYPES.external
    ? event.entity_metadata.location
    : `<#${event.channel_id}>`
  const image = coverParts(cover)
  return {
    title: event.name,
    description: event.description || '（説明なし）',
    color: EMBED_COLORS.PURPLED_BLUE,
    fields: [
      { name: '開始', value: `<t:${start}:F>（<t:${start}:R>）`, inline: true },
      { name: '終了', value: `<t:${end}:F>${endGuessed ? '\n（不明のため開始から1時間後）' : ''}`, inline: true },
      { name: '場所', value: where },
      ...changesField(changed),
      ...image.fields,
      ...sourcesField(sources)
    ],
    image: image.image,
    footer: { text: `${requester.username} さんの依頼 ・ この内容でよければ「${confirmLabel}」を押してください` }
  }
}

function forumPreview ({ post, tagNames, truncated }, sources, requester, cover, { confirmLabel, changed }) {
  const image = coverParts(cover)
  return {
    title: post.name,
    description: post.message.content,
    color: EMBED_COLORS.GREEN,
    fields: [
      { name: '投稿先', value: `<#${post.channelID}>`, inline: true },
      { name: 'タグ', value: tagNames.join(', ') || 'なし', inline: true },
      ...(truncated ? [{ name: '注意', value: '本文が2000文字を超えたため、超えた分は切り捨てます。' }] : []),
      ...changesField(changed),
      ...image.fields,
      ...sourcesField(sources)
    ],
    image: image.image,
    footer: { text: `${requester.username} さんの依頼 ・ この内容でよければ「${confirmLabel}」を押してください` }
  }
}

function messagePreview ({ message, truncated }, sources, requester, cover, { confirmLabel, changed }) {
  const image = coverParts(cover)
  return {
    title: 'チャンネルへの書き込み',
    description: message.content,
    color: EMBED_COLORS.YELLOW_ORANGE,
    fields: [
      { name: '書き込み先', value: `<#${message.channelID}>`, inline: true },
      ...(truncated ? [{ name: '注意', value: '本文が2000文字を超えたため、超えた分は切り捨てます。' }] : []),
      ...changesField(changed),
      ...image.fields,
      ...sourcesField(sources)
    ],
    image: image.image,
    footer: { text: `${requester.username} さんの依頼 ・ この内容でよければ「${confirmLabel}」を押してください` }
  }
}

function deleteMessagePreview (target, requester) {
  const rawBody = target.current?.content || target.embedSummary || '（本文なし・埋め込み/添付のみ）'
  const description = rawBody.length > 1500 ? `${rawBody.slice(0, 1500)}\n…（省略）` : rawBody
  return {
    title: 'チャットの削除確認',
    description,
    color: EMBED_COLORS.RED,
    fields: [
      { name: '対象チャンネル', value: `<#${target.channelID}>`, inline: true },
      { name: '対象メッセージ', value: target.link, inline: true },
      ...(target.attachmentCount > 0 ? [{ name: '添付ファイル', value: `${target.attachmentCount} 件`, inline: true }] : [])
    ],
    footer: { text: `${requester.username} さんの依頼 ・ 削除してよければ「削除する」を押してください` }
  }
}

async function confirmDeleteMessage (reply, message, guild, target, log) {
  const buttons = [
    { label: '削除する', style: DANGER, action: 'delete' },
    { label: 'キャンセル', style: SECONDARY, action: 'cancel' }
  ]
  const picked = await choose(reply, message.author.id, {
    content: '',
    embeds: [deleteMessagePreview(target, message.author)],
    allowedMentions: NO_MENTIONS
  }, buttons, undefined, log)
  if (!picked) {
    const timeoutContent = '時間内に確認されなかったため、削除を取りやめました。'
    await reply.edit({ content: timeoutContent, embeds: [], components: [], allowedMentions: NO_MENTIONS })
    return { kind: 'cancelled', response: timeoutContent }
  }
  const { interaction } = picked
  const action = buttons[picked.index].action
  if (action === 'cancel') {
    const cancelContent = '削除をキャンセルしました。'
    await interaction.editOriginalMessage({ content: cancelContent, embeds: [], components: [] })
    return { kind: 'cancelled', response: cancelContent }
  }
  const done = await postedEdit.remove(guild, target, message.member, message.author)
  await interaction.editOriginalMessage({ content: done, embeds: [], components: [] })
  return { kind: 'message', response: done }
}

// What each kind of draft looks like and how it is created once the requester confirms.
const KINDS = {
  event: {
    preview: eventPreview,
    confirmLabel: '登録する',
    revisePrompt: 'イベントの内容（名前・日時・場所・説明）で直したいことを入力してください。画像は「画像」のボタンで変えられます（例: 開始は20時、場所はボイスチャンネル）',
    size: SIZES.eventCover,
    text: ({ event }) => ({ title: event.name, summary: event.description }),
    async create (result, guild, author, cover) {
      if (!guild.members.get(global.bot.user.id)?.permissions.has('manageEvents')) {
        return 'BOTに「イベントの管理」権限がないため、イベントを登録できませんでした。'
      }
      const created = await global.bot.requestHandler.request('POST', `/guilds/${guild.id}/scheduled-events`, true, {
        ...result.event,
        ...(cover.buffer ? { image: `data:image/jpeg;base64,${cover.buffer.toString('base64')}` } : {}),
        reason: `Requested by ${author.username} (${author.id})`
      })
      return `イベントを登録しました: https://discord.com/events/${guild.id}/${created.id}\n${EDIT_HINT}`
    }
  },
  forum: {
    preview: forumPreview,
    confirmLabel: '投稿する',
    revisePrompt: '投稿の内容（題名・本文・タグ・投稿先）で直したいことを入力してください。画像は「画像」のボタンで変えられます（例: 題名に日付を入れて、タグは募集中）',
    size: SIZES.forumImage,
    text: ({ post }) => ({ title: post.name, summary: post.message.content }),
    async create (result, guild, author, cover) {
      const { channelID, ...body } = result.post
      // The image is uploaded as files[0] and named through message.attachments, as Discord's
      // multipart convention asks; Eris sends the body as payload_json alongside it.
      const files = cover.buffer ? [{ name: 'files[0]', file: cover.buffer }] : undefined
      if (files) body.message = { ...body.message, attachments: [{ id: 0, filename: 'image.jpg' }] }
      const thread = await global.bot.requestHandler.request('POST', `/channels/${channelID}/threads`, true, {
        ...body,
        reason: `Requested by ${author.username} (${author.id})`
      }, files)
      return `フォーラムに投稿しました: https://discord.com/channels/${guild.id}/${thread.id}\n${EDIT_HINT}`
    }
  },
  message: {
    preview: messagePreview,
    confirmLabel: '書き込む',
    revisePrompt: '書き込む内容（本文・書き込み先）で直したいことを入力してください。画像は「画像」のボタンで変えられます（例: 最後に「よろしくお願いします」を足して、書き込み先は #雑談）',
    size: SIZES.forumImage,
    text: ({ message }) => ({ title: message.content.split('\n')[0].slice(0, 100), summary: message.content }),
    async create (result, guild, author, cover, member) {
      const { channelID, ...body } = result.message
      // Checked again at the moment of writing: roles and channel permissions may have changed
      // while the preview was open.
      if (!canPostAsBot(member, guild)) return NO_POST_PERMISSION
      const channel = guild.channels.get(channelID)
      if (!channel) return '書き込み先のチャンネルが見つかりませんでした。'
      if (!isCreator(member.id) && !canWrite(channel, member)) return `<#${channelID}> に書き込む権限がないため、書き込めませんでした。`
      if (!canWrite(channel, global.bot.user.id)) return `BOTが <#${channelID}> に書き込む権限を持っていないため、書き込めませんでした。`
      if (cover.buffer && !safePermissionsOf(channel, global.bot.user.id)?.has('attachFiles')) {
        return `BOTに <#${channelID}> で「ファイルを添付」する権限がないため、画像つきでは書き込めませんでした。画像を「なし」にして、もう一度依頼してください。`
      }
      const files = cover.buffer ? [{ name: 'files[0]', file: cover.buffer }] : undefined
      if (files) body.attachments = [{ id: 0, filename: 'image.jpg' }]
      const posted = await global.bot.requestHandler.request('POST', `/channels/${channelID}/messages`, true, body, files)
      global.logger.info(`Wrote a message into ${channelID} in ${guild.id} as requested by ${author.username} (${author.id})`)
      return `<#${channelID}> に書き込みました: https://discord.com/channels/${guild.id}/${channelID}/${posted.id}\n${EDIT_HINT}`
    }
  }
}

// Edits the reply. With `files` ([{ filename, file }], or null to remove all) the edit goes through
// the REST API directly: the pinned Eris cannot attach files when editing a message.
async function editReply (reply, payload, files) {
  if (files === undefined) return reply.edit({ allowedMentions: NO_MENTIONS, ...payload })
  const list = files || []
  const { allowedMentions, ...body } = payload
  return global.bot.requestHandler.request('PATCH', `/channels/${reply.channel.id}/messages/${reply.id}`, true, {
    ...body,
    // The REST API's own name for it; nothing the bot edits in should ping anyone.
    allowed_mentions: { parse: [] },
    attachments: list.map((f, id) => ({ id, filename: f.filename }))
  }, list.length ? list.map((f, i) => ({ name: `files[${i}]`, file: f.file })) : undefined)
}

// Lays buttons out in rows: buttons with the same `row` (default 0) share rows of up to five.
function buttonRows (buttons, ids) {
  const groups = new Map()
  buttons.forEach((b, i) => {
    const row = b.row ?? 0
    if (!groups.has(row)) groups.set(row, [])
    groups.get(row).push({ type: BUTTON, style: b.style, label: b.label.slice(0, 80), custom_id: ids[i] })
  })
  const rows = []
  for (const components of groups.values()) {
    for (let i = 0; i < components.length; i += BUTTONS_PER_ROW) {
      rows.push({ type: Eris.Constants.ComponentTypes.ACTION_ROW, components: components.slice(i, i + BUTTONS_PER_ROW) })
    }
  }
  return rows
}

// Shows `buttons` on the reply and waits for the requester to press one. Resolves to the pressed
// button's index and its interaction, or null if nobody pressed within the timeout. log: the
// mention's log (mentionLog), which says it is waiting meanwhile.
async function choose (reply, requesterID, message, buttons, files, log = null) {
  const { awaitCustomID, cancelCustomID } = require('../events/interactionCreate')
  const ids = buttons.map(() => uuidv4())
  await editReply(reply, { allowedMentions: NO_MENTIONS, ...message, components: buttonRows(buttons, ids) }, files)
  log?.status('waiting')
  try {
    const interaction = await Promise.race(ids.map(id => awaitCustomID(id, requesterID, ANSWER_TIMEOUT_MS)))
    return { index: ids.indexOf(interaction.data.custom_id), interaction }
  } catch (_) {
    return null
  } finally {
    ids.forEach(cancelCustomID)
    log?.status('generating')
  }
}

// Asks the requester to type their answer as their next message in the channel. Resolves to the
// text, or with `withImages` to { text, images }.
async function typedAnswer (reply, channelID, requesterID, prompt, { withImages = false, log = null } = {}) {
  await reply.edit({ content: `${prompt}（5分以内にこのチャンネルへ書き込んでください）`, embeds: [], components: [], allowedMentions: NO_MENTIONS })
  log?.status('waiting')
  const answer = await awaitReply(channelID, requesterID, { withImages }).finally(() => log?.status('generating'))
  if (answer === null) throw new StopDrafting('時間内に入力がなかったため、作成を取りやめました。')
  return withImages ? answer : answer.text
}

const IMAGE_PROMPT = '画像をどう変えるか入力してください。画像の URL を書くか画像を添付すると、その画像に差し替えます（例: 背景を夜空にして、もっと明るく、人物を消して）'
// AI image edits per draft: each is an image model call.
const MAX_IMAGE_INSTRUCTIONS = 5

// The ask_user tool: the model's question as buttons, a way to answer in words, and a way out.
function asker (reply, channelID, requesterID, log = null) {
  return async (question, options) => {
    const picked = await choose(reply, requesterID, {
      content: '',
      embeds: [{ title: '確認させてください', description: question, color: EMBED_COLORS.YELLOW_ORANGE }],
      allowedMentions: NO_MENTIONS
    }, [
      ...options.map(label => ({ label, style: PRIMARY })),
      { label: 'その他（文字で入力）', style: SECONDARY },
      { label: 'やめる', style: SECONDARY }
    ], undefined, log)
    if (!picked) throw new StopDrafting('時間内に回答がなかったため、作成を取りやめました。')
    if (picked.index === options.length + 1) throw new StopDrafting('作成をやめました。')
    const answer = picked.index === options.length
      ? await typedAnswer(reply, channelID, requesterID, `「${question}」への答えを入力してください`, { log })
      : options[picked.index]
    await reply.edit({ content: `「${answer.slice(0, 100)}」で続けます…`, embeds: [], components: [], allowedMentions: NO_MENTIONS })
    return answer
  }
}

// What a mention's usage says for its log: what was sent to the AI, what it cost, and each AI call.
function usageFields (usage) {
  return {
    prompt: usage.prompt || null,
    model: usage.models?.length ? usage.models.join(' → ') : null,
    promptTokens: usage.tokens?.prompt || 0,
    cachedTokens: usage.tokens?.cached || 0,
    outputTokens: usage.tokens?.output || 0,
    thinkingTokens: usage.tokens?.thoughts || 0,
    geminiCalls: usage.requests || 0,
    fallbacks: usage.fallbacks?.length ? [...usage.fallbacks] : undefined,
    context: usage.context?.length ? usage.context.join('; ') : null,
    aiTranscript: aiTranscript.forLog(usage)
  }
}

// A mention's log (mention_logs), made the moment the mention arrives and brought up to date as it
// is handled: its status (received, generating, waiting, then done, or failed for an error), each
// AI call as it is made, and in the end what came of it. The writes go one after another, in the order they were asked for, and
// nothing waits for them but `done`; without the database there is no log, and the mention is
// handled all the same.
function mentionLog (message, guild, request, repliedTo) {
  const startedAt = Date.now()
  const warn = e => global.logger.warn(`Could not save mention log in ${guild.id}: ${e.message}`)
  let chain = mentionLogsStore.startMentionLog({
    guildID: guild.id,
    channelID: message.channel.id,
    messageID: message.id,
    userID: message.author.id,
    userName: message.author.username || null,
    request: request || '',
    repliedToMessageID: repliedTo || null
  }).catch(e => {
    warn(e)
    return null
  })
  let current = 'received'
  const write = fields => {
    chain = chain.then(async id => {
      if (id !== null) await mentionLogsStore.updateMentionLog(id, fields).catch(warn)
      return id
    })
  }
  return {
    set: write,
    status (next) {
      if (current === 'ended' || next === current) return
      current = next
      write({ status: next })
    },
    progress: usage => { if (current !== 'ended') write(usageFields(usage)) },
    finish (outcome, usage = null) {
      current = 'ended'
      const elapsedMs = Date.now() - startedAt
      write({
        ...(usage ? usageFields(usage) : {}),
        status: outcome.kind === 'error' ? 'failed' : 'done',
        kind: outcome.kind,
        response: outcome.response ?? null,
        ...(outcome.blockReason ? { blockReason: outcome.blockReason } : {}),
        ...(outcome.followUpMessageIDs ? { followUpMessageIDs: outcome.followUpMessageIDs } : {})
      })
      if (zenoh.isEnabled()) {
        chain.then(id => {
          const finalStatus = outcome?.kind === 'error' ? 'failed' : 'done'
          const models = usage?.models || []
          const lastModel = models.length ? models[models.length - 1] : null
          const authorName = message.author?.username || message.author?.id || 'unknown'
          zenoh.publishEvent({
            guildId: guild?.id || 'global',
            kind: 'ai-log',
            severity: outcome?.kind === 'error' ? 'warn' : 'info',
            title: outcome?.kind === 'error'
              ? `AIメンション応答失敗 (${authorName})`
              : `AIメンション応答完了 (${outcome?.kind || 'chat'})`,
            summary: String(request || '').trim().slice(0, 140),
            meta: {
              logId: id ?? null,
              status: finalStatus,
              model: lastModel,
              messageKind: outcome?.kind || null,
              promptTokens: usage?.tokens?.prompt || 0,
              outputTokens: usage?.tokens?.output || 0,
              durationMs: elapsedMs,
              authorName
            }
          })
          return id
        }).catch(() => {})
      }
      return chain
    }
  }
}

async function handle (message) {
  if (takeReply(message)) return
  if (!isAddressed(message)) return
  const guild = message.channel.guild
  const reference = { messageReference: { messageID: message.id, failIfNotExists: false } }
  let request = extractRequest(message)
  const attached = attachedImages(message)
  const embedded = embeddedImages(message)
  const repliedTo = message.messageReference?.messageID
  // Logged from the moment it arrives, whatever comes of it.
  const log = mentionLog(message, guild, request, repliedTo)
  // Turned down before anything is asked of the AI: said in a line (or not at all), and logged.
  const turnDown = async content => {
    if (content) await message.channel.createMessage({ content, allowedMentions: NO_MENTIONS, ...reference }).catch(() => {})
    await log.finish({ kind: 'refused', response: content || null })
  }

  if (!isConfigured()) {
    // Say why nothing happens, but only to staff: for everyone else the feature simply isn't there.
    const missing = missingSettings()
    if (!warnedUnconfigured) {
      warnedUnconfigured = true
      global.logger.warn(`Mention drafting is disabled: ${missing.join(', ')} not set`)
    }
    return turnDown(canManageEvents(message.member, guild) ? `メンション機能が設定されていないため使えません（未設定: ${missing.join(', ')}）。` : null)
  }

  if (!request && !repliedTo && !attached.length && !embedded.length) {
    return turnDown('話したいことか、イベント・フォーラム投稿・チャンネルへの書き込みにしたい内容（文章・URL・メッセージリンク）を添えるか、元のメッセージに返信する形でメンションしてください。')
  }
  if (inProgress.has(message.author.id)) {
    return turnDown('前の依頼を処理中です。終わってからもう一度お試しください。')
  }

  inProgress.add(message.author.id)
  let distributedLockToken = null
  let reservedTokens = 0
  // Every Gemini request made for this mention is counted, and logged when it is done.
  await trackUsage(async usage => {
    let reply
    let referenced = null
    let outcome = null
    // Each AI call is written to the log as it is made.
    usage.onRecord = () => log.progress(usage)
    log.status('generating')
    try {
      reply = await message.channel.createMessage({ content: '内容を読み取っています…', allowedMentions: NO_MENTIONS, ...reference })
      log.set({ replyMessageID: reply.id })
      distributedLockToken = await mentionQuota.acquireLock(message.author.id)
      if (!distributedLockToken) {
        throw new StopDrafting('前の依頼を処理中です。終わってからもう一度お試しください。')
      }
      // /replylength, /persona, %debugfooter, %tokenlimit, %safety; without them (or the database) as by default.
      const { isOwnerGuild } = require('../utils/priority')
      const owner = isOwnerGuild(guild.id)
      const { replyLength, streamerPersona, debugFooter, congestionFastReply = true, tokenLimits, replyModel, replyThinking, aiModels, safetyFilter = !owner, uncensoredR18 = owner } = await replySettingsStore.getReplySettings(guild.id)
        .catch(() => ({ replyLength: null, streamerPersona: true, debugFooter: false, congestionFastReply: true, tokenLimits: {}, safetyFilter: !owner, uncensoredR18: owner }))
      // The same as draft: with the safety filter on, nothing goes to the uncensored model.
      const allowUncensored = Boolean(uncensoredR18) && !safetyFilter
      // Per user across every server, in tokens, against this server's limits (mentionQuota.js). Near
      // a limit, every call goes to Flex inference: slower and half the price.
      const quota = await mentionQuota.take(message.author.id, guild.id, new Date(), {
        limits: tokenLimits,
        reserveTokens: mentionQuota.DEFAULT_RESERVE_TOKENS
      })
      if (!quota.allowed) throw new StopDrafting(mentionQuota.refusal(quota))
      reservedTokens = quota.reserved || 0
      if (quota.flex) {
        usage.flex = true
        await reply.edit({ content: `利用量が上限の ${Math.floor(quota.used * 100)}% に近づいたので、低速モード（Flex）で考えています…（数分かかることがあります）`, allowedMentions: NO_MENTIONS }).catch(() => {})
      }
      let notifiedLoadFlex = false
      usage.onFlex = () => {
        if (notifiedLoadFlex || usage.flex) return
        notifiedLoadFlex = true
        return reply.edit({ content: '利用が集中しているため、低速モード（Flex）で考えています…（数分かかることがあります）', allowedMentions: NO_MENTIONS }).catch(() => {})
      }
      let notifiedFastFallback = false
      usage.onFastFallback = () => {
        if (notifiedFastFallback) return
        notifiedFastFallback = true
        return reply.edit({ content: 'AI が混み合っているため、低速モード（Flex）・深い思考をやめてすぐ返答します…', allowedMentions: NO_MENTIONS }).catch(() => {})
      }
      usage.onWait = ms => reply.edit({ content: `AI が混み合っているため、${Math.ceil(ms / 1000)} 秒待ってから再試行します…`, allowedMentions: NO_MENTIONS }).catch(() => {})
      const member = message.member
      const tools = createTools({
        guild,
        member,
        originChannel: message.channel,
        enforceUrlProvenance: true,
        seedUrls: [request, attached, embedded],
        ask: asker(reply, message.channel.id, message.author.id, log),
        progress: text => reply.edit({ content: text, allowedMentions: NO_MENTIONS }).catch(() => {}),
        streamerPersona: streamerPersona !== false
      })
      // Replying to something the bot made (or to a bot's own non-AI-reply message), or pasting
      // a message link with an edit/delete request.
      let editTarget = repliedTo
        ? await postedEdit.findTarget(guild, message.messageReference.channelID || message.channel.id, repliedTo, { request, hasAttachment: attached.length > 0 })
        : null
      if (!editTarget && request) {
        editTarget = await postedEdit.findTargetFromRequest(guild, request, message.member)
      }
      if (editTarget?.kind === 'message' && editTarget.action === 'delete') {
        if (!canPostAsBot(message.member, guild)) throw new StopDrafting(failure(NO_POST_PERMISSION))
        const target = await postedEdit.load(guild, editTarget, message.member)
        outcome = await confirmDeleteMessage(reply, message, guild, target, log)
        return
      }
      if (editTarget && !request && !attached.length) throw new StopDrafting('直したいこと（例: 開始を20時に、題名に日付を入れて）を書くか、差し替える画像を添付してメンションしてください。')
      // An image attached to the reply is what the image is to be replaced with.
      if (editTarget && !request) request = '画像を添付の画像に差し替えて'
      if (editTarget?.kind === 'event' && !canManageEvents(message.member, guild)) throw new StopDrafting(failure(NO_EVENT_PERMISSION))
      if (editTarget?.kind === 'message' && !canPostAsBot(message.member, guild)) throw new StopDrafting(failure(NO_POST_PERMISSION))
      let edit = editTarget && await postedEdit.load(guild, editTarget, message.member)
      // A mention sent as a reply ("@bot これをイベントにして") is about the replied-to message.
      // Following the replies back makes a reply to the bot's answer continue that conversation.
      referenced = repliedTo && !edit
        ? await tools.readThread(message.messageReference.channelID || message.channel.id, repliedTo).catch(e => ({ text: `（読めませんでした: ${e.message}）`, count: 1 }))
        : null
      // Attempts to take over the model are only logged: the prompt marks all of this as data.
      reportInjection(`a mention by ${message.author.id} in ${guild.id}`, request)
      if (referenced) reportInjection(`the conversation a mention in ${guild.id} replies to`, referenced.text)
      // Fetched fresh for every request. Without it the draft still works, just with less context.
      // Knowledge is looked up by what the members said, not the bot's own earlier replies.
      // What was just being talked about in the channel, as far as it bears on the request
      // (recentTopics.js); not when something the bot made is being changed.
      const theme = channelTheme(message.channel.id, guild, message.channel.name)
      let queryVecPromise = null
      const queryVector = () => {
        if (!worthSearching(request)) return Promise.resolve(null)
        if (!queryVecPromise) queryVecPromise = embedQuery(request)
        return queryVecPromise
      }
      // Started together, as none needs another: what was just said in the channel, the emojis
      // shared from the owner's servers, and how Google Decisions API reads the request (asked once
      // here and passed on to draft; null when it is not enabled or gave no answer, and the patterns decide).
      const recentPromise = (edit || referenced || !worthSearching(request))
        ? Promise.resolve([])
        : relatedRecent(message, request, { queryVector }).catch(e => {
          global.logger.warn(`Could not read the recent talk in ${message.channel.id}: ${e.message}`)
          return []
        })
      const emojisPromise = streamerPersona !== false
        ? sharedOwnerEmojis(guild, message.channel).catch(() => [])
        : Promise.resolve([])
      const allowDirectiveOverride = canOverrideModelDirective(member, guild)
      const explicitDirective = allowDirectiveOverride && Boolean(parseModelDirective(request).directive)
      const trivialGreeting = !referenced && !attached.length && !embedded.length &&
        /^(?:おはよう(?:ございます)?|こんにちは|こんばんは|おやすみ(?:なさい)?|ハロー|草+|w+|lol|お疲れ様?(?:です)?|ありがとう(?:ございます)?)[!！。.~〜]*$/i.test(request.trim())
      const decision = (sokudan.canDecide() && !edit && !explicitDirective && !trivialGreeting)
        ? await sokudan.classifyMentionRequest(request, referenced?.text, theme).catch(() => null)
        : null
      const asksForStory = typeof decision?.isStory === 'boolean' ? decision.isStory : STORY_REQUEST_PATTERN.test(request)
      const directR18 = allowUncensored && isUncensoredUsable() && ((allowDirectiveOverride && isUncensoredDirective(request, referenced, decision)) || r18Route({ request, referenced, decision }).route)
      const isBroadcastAnnouncement = message.channel?.type === 5 || Boolean(message.mentionEveryone) || /@(?:everyone|here)\b/i.test(String(message.content || ''))
      const omikujiDecision = omikuji.omikujiRoute({ decision, edit: Boolean(edit), trivialGreeting, announcement: isBroadcastAnnouncement, request })
      if (!omikujiDecision.offerTool) tools.setOmikujiToolEnabled(false)
      const routeOmikuji = omikujiDecision.route && !directR18
      if (routeOmikuji) {
        global.logger?.info(`[GEMINI-DECISION]: Omikuji request detected (${omikujiDecision.why})`)
      }
      const combinedQuery = [request, referenced?.othersText].filter(Boolean).join('\n')
      const communityKeyword = /サーバー|チャンネル|配信|動画|youtube|twitch|steam|ゲーム|イベント|フォーラム|ルール|wiki|メンバー|キャラ|名言|<#\d+>|<@!?\d+>/i
      const slimProfile = Boolean(edit) ||
        (!worthSearching(combinedQuery) && !attached.length && !embedded.length && !(theme && SHORT_TOPIC_PROMPT.test(request))) ||
        (asksForStory && !communityKeyword.test([combinedQuery, theme].filter(Boolean).join('\n'))) ||
        (routeOmikuji && !communityKeyword.test([combinedQuery, theme].filter(Boolean).join('\n')))
      const extraEmojis = await emojisPromise
      // Combined emojis, other servers' emojis, and attached/replied-to images in what was said are
      // shown to the model as images, for this request only. Fetched alongside the server's profile.
      const threadImages = edit ? [] : [...new Set([...attached, ...embedded, ...(referenced?.images || [])])]
      const [server, recent, pictures, omikujiPrepared] = await Promise.all([
        directR18
          ? null
          : describeServer(guild, member, message.channel.id, { query: request, context: referenced?.othersText, queryVector, slim: slimProfile, extraEmojis, streamerPersona: streamerPersona !== false }).catch(e => {
            global.logger.warn(`Could not describe server ${guild.id}: ${e.message}`)
            return null
          }),
        recentPromise,
        directR18
          ? attachedPictures(threadImages).catch(() => [])
          : picturesFor([request, referenced?.text], guild, threadImages, { extraEmojis }).catch(() => []),
        routeOmikuji ? tools.prepareOmikuji() : Promise.resolve(null)
      ])
      tools.allowUrlsFrom(referenced, recent, server, edit, omikujiPrepared?.text)
      // A reply brings its conversation in (`referenced`); otherwise only what was just said in the
      // channel that bears on the request (`recent`), never the bot's own earlier replies.
      let result = await draft({
        request,
        referenced,
        recent,
        replyLength,
        streamerPersona,
        safetyFilter: !!safetyFilter,
        uncensoredR18: allowUncensored,
        congestionFastReply: congestionFastReply !== false,
        model: replyModel || null,
        thinking: replyThinking || null,
        tier: aiModels?.reply?.tier || null,
        decision,
        channelName: message.channel.name,
        channelID: message.channel.id,
        server,
        forum: namedForum(message),
        images: attached,
        pictures,
        edit,
        omikuji: omikujiPrepared?.text || null,
        guild,
        member,
        tools
      })
      let revisions = 0
      let cover = null
      let needsCover = true
      let imageInstructions = 0
      let lastInstruction = null
      let replacedWithAttachment = false
      let previous = null // the draft shown before the latest correction
      let note = ''
      for (;;) {
        if (result.kind === 'chat') {
          if (!previous) {
            // Rewritten to read less like AI-made Japanese (replyPolish.js), but not what the
            // stronger model or the uncensored fallback wrote.
            if (!result.conversation?.contents?.deep && !result.conversation?.contents?.uncensored) {
              const useStreamer = streamerPersona !== false
              result = {
                ...result,
                text: await polish(result.text, {
                  guildID: guild.id,
                  streamerPersona: useStreamer,
                  styleProfile: useStreamer ? require('./streamerStyle').cachedProfile() : null
                })
              }
            }
            const { content: commentary, embeds } = await withLinkCards(withServerChannels(withServerEmojis(checkedLinks(result, guild), guild, extraEmojis), guild, message.member))
            const drawnOmikuji = tools.pendingOmikujiResult?.()
            const content = drawnOmikuji ? omikuji.composeOmikujiReply(drawnOmikuji, commentary) : commentary
            outcome = { kind: 'chat', response: content }
            const chunks = splitChatMessages(content, debugFooter ? tokenFooter(usage) : '')
            await reply.edit({ content: chunks[0], embeds: chunks.length === 1 ? embeds : [], components: [], allowedMentions: NO_MENTIONS })
            if (reply?.id) {
              const replyUrl = `https://discord.com/channels/${guild.id}/${reply.channel?.id || message.channel.id}/${reply.id}`
              await tools.commitOmikuji?.(replyUrl).catch(e => {
                global.logger?.warn?.(`Could not save omikuji draw in ${guild.id}: ${e.message}`)
              })
            }
            const sentIds = [message.id, reply?.id]
            let prevId = reply?.id || message.id
            for (let i = 1; i < chunks.length; i++) {
              const followUp = await message.channel.createMessage({
                content: chunks[i],
                embeds: i === chunks.length - 1 ? embeds : [],
                messageReference: { messageID: prevId },
                allowedMentions: NO_MENTIONS
              })
              if (followUp?.id) {
                sentIds.push(followUp.id)
                prevId = followUp.id
              }
            }
            // A reply to any of them continues this mention's conversation (mention_logs.follow_up_message_ids).
            outcome.followUpMessageIDs = sentIds.slice(2)
            rememberThreadModel(sentIds, result.conversation?.contents)
            return
          }
          // The requester asked something about the draft instead of correcting it: answer, and
          // show the draft again.
          note = withServerChannels(withServerEmojis(checkedLinks(result, guild), guild, extraEmojis), guild, message.member)
          result = { ...previous, conversation: result.conversation }
          continue
        }
        if (!result.error && result.kind === 'event' && !canManageEvents(message.member, guild)) {
          result = { ...result, error: NO_EVENT_PERMISSION }
        }
        if (!result.error && result.kind === 'message' && !canPostAsBot(message.member, guild)) {
          result = { ...result, error: NO_POST_PERMISSION }
        }
        if (result.error) {
          const errContent = failure(checkedText(String(result.error), result, guild).slice(0, 1900))
          outcome = { kind: 'error', response: errContent }
          await deliverNotice(reply, message, reference, errContent, guild.id)
          return
        }
        if (result.kind === 'message' && result.action === 'delete') {
          const target = edit?.kind === 'message' ? edit : await postedEdit.load(guild, result.target, message.member)
          outcome = await confirmDeleteMessage(reply, message, guild, target, log)
          return
        }
        if (result.kind === 'message' && result.action === 'edit' && !edit) {
          edit = await postedEdit.load(guild, result.target, message.member)
          if (result.conversation) result.conversation.edit = edit
        }
        result = checkedDraft(result, guild)

        const kind = KINDS[result.kind]
        if (!cover) {
          cover = new CoverImage(kind.size, { current: edit?.image })
          await cover.useDraft({ imageUrls: result.imageUrls, ...kind.text(result) })
        } else if (needsCover) {
          // Corrections are about the text: the image stays as it was. Switching between event and
          // forum post changes only its size.
          if (cover.size !== kind.size) await cover.resize(kind.size)
          await cover.revise({ imageUrls: result.imageUrls, ...kind.text(result) })
        }
        // An instruction about the image in the request or a correction ("背景を夜空に"). The model
        // may repeat it when revising, so only a new one is applied.
        if (!replacedWithAttachment && edit && attached.length) {
          // Changing something already posted: the attached image replaces its image, whatever the
          // model made of the request. Its instruction for this draft is then already carried out.
          replacedWithAttachment = true
          lastInstruction = result.imageInstruction
          await cover.instruct({ images: attached.slice(0, 1) })
        }
        if (needsCover && result.imageInstruction && result.imageInstruction !== lastInstruction && imageInstructions < MAX_IMAGE_INSTRUCTIONS) {
          lastInstruction = result.imageInstruction
          imageInstructions++
          await reply.edit({ content: '画像を変更しています…', embeds: [], components: [], allowedMentions: NO_MENTIONS })
          await cover.instruct({ text: result.imageInstruction })
        }
        needsCover = false
        const confirmLabel = edit ? '更新する' : kind.confirmLabel
        const embed = kind.preview(result, [...new Set(tools.sources)], message.author, cover, {
          confirmLabel,
          changed: edit ? postedEdit.changes(edit, result) : null
        })
        const canRevise = revisions < MAX_REVISIONS
        const buttons = [
          { label: confirmLabel, style: SUCCESS, action: 'create' },
          ...(canRevise ? [{ label: '内容を修正', style: PRIMARY, action: 'revise' }] : []),
          ...(imageInstructions < MAX_IMAGE_INSTRUCTIONS ? [{ label: '画像を指示で変更', style: PRIMARY, action: 'instruct' }] : []),
          { label: 'キャンセル', style: DANGER, action: 'cancel' },
          // Which candidate, then how it becomes the image: separate rows, so it is clear these
          // buttons are about the image and 内容を修正 is about the text.
          ...(cover.candidates.length > 1
            ? cover.candidates.map((_, i) => ({
              label: `画像${i + 1}`,
              style: cover.usesCandidate() && i === cover.selected ? SUCCESS : SECONDARY,
              action: `candidate:${i}`,
              row: 1
            }))
            : []),
          ...cover.modes().map(mode => ({
            label: `画像: ${mode === 'ai' && cover.mode === 'ai' ? 'AIで作り直す' : MODES[mode]}`,
            style: mode === cover.mode ? SUCCESS : SECONDARY,
            action: `image:${mode}`,
            row: 2
          }))
        ]
        const picked = await choose(reply, message.author.id, {
          content: [note.slice(0, 1500), canRevise ? '' : `内容の修正は${MAX_REVISIONS}回までです。`].filter(Boolean).join('\n\n'),
          allowedMentions: NO_MENTIONS,
          embeds: [embed, ...candidatesEmbed(cover)]
        }, buttons, previewFiles(cover), log)
        if (!picked) {
          const timeoutContent = '時間内に確認されなかったため、取りやめました。'
          outcome = { kind: 'cancelled', response: timeoutContent }
          await reply.edit({ content: timeoutContent, components: [], allowedMentions: NO_MENTIONS })
          return
        }
        const { interaction } = picked
        const action = buttons[picked.index].action
        if (action === 'cancel') {
          const cancelContent = 'キャンセルしました。'
          outcome = { kind: 'cancelled', response: cancelContent }
          await interaction.editOriginalMessage({ content: cancelContent, components: [] })
          return
        }
        if (action === 'create') {
          const done = edit
            ? await postedEdit.update(guild, edit, result, cover, message.author, message.member)
            : await kind.create(result, guild, message.author, cover, message.member)
          outcome = { kind: result.kind, response: done }
          await interaction.editOriginalMessage({ content: done, components: [] })
          return
        }
        if (action.startsWith('candidate:') || action.startsWith('image:')) {
          if (action === 'image:ai' && cover.needsAiRender()) await reply.edit({ content: 'AI で画像を作成しています…', components: [], allowedMentions: NO_MENTIONS })
          await cover.pick(action)
          continue
        }
        if (action === 'instruct') {
          const answer = await typedAnswer(reply, message.channel.id, message.author.id, IMAGE_PROMPT, { withImages: true, log })
          imageInstructions++
          await reply.edit({ content: '画像を変更しています…', allowedMentions: NO_MENTIONS })
          await cover.instruct(answer)
          continue
        }
        const correction = await typedAnswer(reply, message.channel.id, message.author.id, kind.revisePrompt, { log })
        tools.allowUrlsFrom(correction)
        await reply.edit({ content: '修正を反映しています…', allowedMentions: NO_MENTIONS })
        previous = result
        note = ''
        result = await revise(result.conversation, correction)
        revisions++
        needsCover = true
      }
    } catch (e) {
      if (e instanceof StopDrafting || e instanceof postedEdit.EditRefused) {
        outcome = { kind: 'refused', response: e.message }
        await deliverNotice(reply, message, reference, e.message, guild.id)
        return
      }
      // Google refused to answer (its own filters, which no setting turns off): not a fault of the
      // bot, so no error, log dump or webhook; the requester is told in a line, in character.
      if (e.blocked) {
        global.logger.info(`[GEMINI]: A mention in ${guild.id} was refused by Google (${e.blocked})`)
        const content = 'ごめん、その内容は AI（Google）の制限で答えられなかった…！言い方や中身を変えてもう一回どうぞ。'
        outcome = { kind: 'refused', response: content, blockReason: e.blocked }
        await deliverNotice(reply, message, reference, content, guild.id)
        return
      }
      const refId = uuidv4().slice(0, 8)
      global.logger.error(e)
      // The console log alone is easy to miss; also send it to the error webhook the operators watch.
      try {
        global.webhook?.error?.(redact(`Drafting from a mention in ${guild.id} failed: ${e.message} [ref:${refId}]`).slice(0, 2000))
      } catch (_) {}
      const isPublicChan = Boolean(guild?.id && canRead(message.channel, guild.id))
      const hideStack = isPublicChan && !isCreator(message.author.id) && !canManageEvents(message.member, guild) && !hasStaffAccess(message.member?.roles, guild)
      const content = formatErrorReply(e, { hideStack, refId })
      outcome = { kind: 'error', response: content }
      await deliverNotice(reply, message, reference, content, guild.id)
    } finally {
      inProgress.delete(message.author.id)
      await mentionQuota.releaseReservation(message.author.id, reservedTokens).catch(() => {})
      await mentionQuota.releaseLock(message.author.id, distributedLockToken).catch(() => {})
      // Whatever it ended in, the tokens it used count against the user's limits.
      await mentionQuota.record(message.author.id, usage.cost).catch(() => {})
      // The request as it was answered (a reply with only an image is asked as replacing the image).
      log.set({ request: request || '' })
      await log.finish(outcome || { kind: 'error', response: null }, usage).catch(() => {})
      global.logger.info(`Mention drafting in ${guild.id}: ${usage.requests} Gemini request(s), ${usage.retries} retried after HTTP 429`)
    }
  })
}

module.exports = { handle, extractRequest, splitChatMessages, checkedDraft, formatErrorReply }
