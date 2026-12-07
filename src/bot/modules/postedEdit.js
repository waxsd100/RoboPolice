// Changing or deleting something the bot made earlier from a mention: a scheduled event it
// registered, a forum post it started, or any of the bot's own non-AI-reply chat messages (a
// channel post, announcement, etc.). The mention says which by replying to the bot's
// "登録しました / 投稿しました / 書き込みました" message, replying directly to the bot's own
// non-AI-reply message (or forum starter), or including its Discord message link.
// Only the bot's own non-AI-reply messages can be edited or deleted this way (never AI replies,
// other users' messages, or webhook messages), and with the same permissions it took to post.
const urlFetcher = require('../utils/urlFetcher')
const { ENTITY_TYPES } = require('./eventDrafter')
const { FORUM_TYPES, canPost } = require('./forumPost')
const { POSTABLE_TYPES, canPostAsBot, canWrite, NO_POST_PERMISSION } = require('./channelPost')
const { isCreator } = require('../utils/creatorIds')
const { hasStaffAccess } = require('../utils/staffAccess')
const mentionLogsStore = require('../../db/interfaces/postgres/mentionLogs')

const MESSAGE_LINK = /https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/channels\/(\d+)\/(\d+)\/(\d+)/
const EVENT_CONFIRM = /^イベントを(?:登録|更新)しました:\s*https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/events\/(\d+)\/(\d+)/
const MESSAGE_CONFIRM = /^(?:<#\d+>\s*に書き込みました|書き込みを更新しました):\s*https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/channels\/(\d+)\/(\d+)\/(\d+)/
const POST_CONFIRM = /^フォーラム(?:に投稿|の投稿を更新)しました:\s*https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/channels\/(\d+)\/(\d+)(?![\d/])/
const ACTIVE_EVENT_STATUSES = [1, 2] // SCHEDULED, ACTIVE; finished or cancelled ones can't change
const LOCATION_TYPES = { [ENTITY_TYPES.stage]: 'stage', [ENTITY_TYPES.voice]: 'voice', [ENTITY_TYPES.external]: 'external' }
const REPLY_MESSAGE_TYPE = 19 // Discord MessageType.REPLY

const NEW_OTHER_ACTION = /イベントに(?:して|登録|作成)|フォーラムに(?:投稿|して)|<#\d+>\s*に[^\n]*(?:書いて|書き込|投稿)/
const NEGATED_DELETE = /(?:削除|消去|取り消し|取消|撤回)しな|消さな|消すな|\b(?:don'?t|do\s+not|never)\s+(?:delete|remove)\b/i
const NEGATED_EDIT = /(?:編集|修正|変更|書き換|書き直|更新|追記|差し替)しな|直さな|変えな|\b(?:don'?t|do\s+not|never)\s+(?:edit|update|fix|rewrite|modify|replace)\b/i

const DELETE_COMMAND = /(?:(?:削除|消去|取り消し|取消|撤回)(?:$|[\s!！。、.?？]|して|しといて|しちゃって|お願い|よろしく|頼|たのむ|ください|下さい|希望|したい|してほしい|してくれ|してもらえ|いただけ|頂け|できますか|できる[?？]|ね$|よ$)|消して|消しといて|消しちゃって|消してほしい|消してくれ|消してもらえ|消せますか|消せる[?？]|消す(?:ね|よ|$)|消せ(?:$|[\s!！。、])|取り消して|取り消しといて|取り消しちゃって|取り消してほしい|取り消してくれ|取り消してもらえ|撤回して|撤回してほしい|^(?:(?:please|plz|pls)\s+)?(?:delete|remove)(?:\s+(?:this|that|it|the\s+message|this\s+message|that\s+message|message|chat|post))?(?:\s*(?:please|plz|pls))?[!.]*$)/i

const EDIT_COMMAND_CORE = /(?:(?:編集|修正|書き直|書き換|変更|追記|差し替|入れ替|置き換|更新|アップデート)(?:$|[\s!！。、.?？]|して|しといて|しちゃって|お願い|よろしく|頼|たのむ|ください|下さい|希望|したい|してほしい|してくれ|してもらえ|いただけ|頂け|できますか|できる[?？]|ね$|よ$)|直して|直しといて|直しちゃって|直してほしい|直してくれ|直してもらえ|直せますか|変えて|変えといて|変えちゃって|変えてほしい|変えてくれ|変えてもらえ|変えられますか|書き換えて|書き直して|付け加えて|付け足して|足して|追加して|\b(?:edit|update|fix|rewrite|modify|replace|append)\b)/i

const PARTIAL_DELETE_MARKER = /(?:[「『"'`][^」』"'`]+[」』"'`]\s*(?:を|は|も|だけ|の部分|とか)?\s*(?:削除|消去|消して|消し|取り消)|(?:部分|箇所|一文|一行|\d+\s*行目?|最初|最後|末尾|先頭|前半|後半|文字|単語|言葉|文言|フレーズ|誤字|脱字|名前|日時|時間|時刻|日付|場所|リンク|url|画像|写真|添付|ファイル|改行|絵文字|タグ|括弧|カッコ|注釈|注意書き|追記|だけ|のみ|の一部)\s*(?:を|は|も|だけ)?\s*(?:削除|消去|消して|消し|取り消)|から[^\n]+?(?:削除|消去|消して|消し))/i

const WHOLE_MESSAGE_NOUN = /(?:これ|それ|あれ|メッセージ|チャット|書き込み|投稿|発言|お知らせ|告知|案内|アナウンス|やつ|ヤツ|全体|全部|全文|丸ごと|まるごと|ごと|一つ|1つ|この分|そちら|こちら)$/

// Added to the message saying something was made or changed, which is what to reply to.
const EDIT_HINT = '-# 後から直すときは、このメッセージに返信する形でメンションして、直したいことを書いてください。'

const NOT_BOT_OWN_MESSAGE = 'BOT 自身のチャットメッセージ以外は編集・削除できません。'
const AI_REPLY_NOT_ALLOWED = 'AI の返信メッセージは編集・削除の対象外です（BOT 自身が書き込んだ通常メッセージのみ対応しています）。'

class EditRefused extends Error {}

function safePermissionsOf (channel, memberOrId) {
  if (!channel || typeof channel.permissionsOf !== 'function' || !memberOrId) return null
  const id = typeof memberOrId === 'string' ? memberOrId : (memberOrId.id || memberOrId.user?.id)
  if (id) {
    try {
      const perms = channel.permissionsOf(id)
      if (perms) return perms
    } catch (_) {}
  }
  if (typeof memberOrId === 'object') {
    try { return channel.permissionsOf(memberOrId) || null } catch (_) {}
  }
  return null
}

function request (method, url, body, files) {
  return global.bot.requestHandler.request(method, url, true, body, files)
}

function stripMessageLinks (text) {
  return String(text || '')
    .replace(/https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/(?:channels|events)\/\d+(?:\/\d+){1,2}\/?/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function isNonRequestQuestion (cleaned) {
  if (!/[?？]\s*$/.test(cleaned)) return false
  return !/(?:してくれ(?:る|ますか|ませんか)|してもらえ(?:る|ますか|ませんか)|いただけ(?:る|ますか|ませんか)|頂け(?:る|ますか|ませんか)|できますか|できる|消せますか|消せる|直せますか|変えられますか|いいですか|お願い(?:できますか|してもいい)|please|plz|pls)[?？\s]*$/i.test(cleaned)
}

function isPartialDelete (cleaned) {
  if (EDIT_COMMAND_CORE.test(cleaned)) return true
  if (PARTIAL_DELETE_MARKER.test(cleaned)) return true
  const objMatch = cleaned.match(/([^\s、。を]+)を(?:削除|消去|消して|消し|取り消)/)
  if (objMatch) {
    const obj = objMatch[1].trim()
    if (obj && !WHOLE_MESSAGE_NOUN.test(obj)) return true
  }
  return false
}

function isDeleteRequest (text) {
  const cleaned = stripMessageLinks(text)
  if (!cleaned || NEW_OTHER_ACTION.test(cleaned) || NEGATED_DELETE.test(cleaned) || isNonRequestQuestion(cleaned)) return false
  if (!DELETE_COMMAND.test(cleaned)) return false
  return !isPartialDelete(cleaned)
}

function isEditRequest (text) {
  const cleaned = stripMessageLinks(text)
  if (!cleaned || NEW_OTHER_ACTION.test(cleaned) || NEGATED_EDIT.test(cleaned) || isNonRequestQuestion(cleaned)) return false
  if (EDIT_COMMAND_CORE.test(cleaned)) return true
  if (!NEGATED_DELETE.test(cleaned) && DELETE_COMMAND.test(cleaned) && isPartialDelete(cleaned)) return true
  return false
}

// Strictly a message authored by the bot account itself (never another user or a webhook).
function isOwnBotMessage (msg) {
  return Boolean(msg && msg.author?.id === global.bot.user.id && !msg.webhookID)
}

function isMentionReplyRecord (guildID, messageID) {
  if (!guildID || !messageID || typeof mentionLogsStore.isReplyMessage !== 'function') return Promise.resolve(false)
  return mentionLogsStore.isReplyMessage(guildID, messageID).catch(() => false)
}

// Whether a bot message is an AI/mention reply (every mention reply in mentionEvent.js is sent
// with messageReference / REPLY type and recorded in mention_logs).
async function isAiReplyMessage (guild, msg, messageID = null) {
  if (!msg) return false
  if (msg.messageReference || msg.type === REPLY_MESSAGE_TYPE) return true
  const id = msg.id || messageID
  if (guild?.id && id && await isMentionReplyRecord(guild.id, id)) return true
  return false
}

// Eligible for bot-chat edit/delete: authored by the bot itself (not a webhook) and NOT an AI reply.
async function isBotOwnNonAiReply (guild, msg, messageID = null) {
  if (!isOwnBotMessage(msg)) return false
  return !(await isAiReplyMessage(guild, msg, messageID))
}

function canViewChannel (channel, member) {
  if (!member || isCreator(member.id)) return true
  if (!channel) return false
  const perms = safePermissionsOf(channel, member)
  if (!perms || !perms.has('viewChannel')) return false
  if (channel.type === 12 && !perms.has('manageThreads') && !channel.members?.has?.(member.id)) return false
  return true
}

// { kind, id, action? } of what the replied-to message points at, or null when it is not something
// the bot should edit/delete (e.g. another user's message, an AI reply, or normal chat about an
// announcement).
async function findTarget (guild, channelID, messageID, { request: reqText = '', hasAttachment = false } = {}) {
  const replied = await global.bot.getMessage(channelID, messageID).catch(() => null)
  if (!isOwnBotMessage(replied)) return null
  // A forum post's first message has the thread's ID; load() checks it really is a forum post.
  if (messageID === channelID) return { kind: 'forum', id: channelID }
  const content = String(replied.content || '')
  const event = content.match(EVENT_CONFIRM)
  if (event && event[1] === guild.id) return { kind: 'event', id: event[2] }
  const written = content.match(MESSAGE_CONFIRM)
  if (written && written[1] === guild.id) {
    return {
      kind: 'message',
      action: isDeleteRequest(reqText) ? 'delete' : 'edit',
      channelID: written[2],
      id: written[3]
    }
  }
  const post = content.match(POST_CONFIRM)
  if (post && post[1] === guild.id) return { kind: 'forum', id: post[2] }

  // Direct reply to any of the bot's own non-AI-reply messages (channel posts, announcements, etc.).
  // Normal questions/chat about the message return null so AI chat can still answer them.
  if (await isBotOwnNonAiReply(guild, replied, messageID)) {
    const channel = guild.channels?.get?.(channelID)
    if (channel && POSTABLE_TYPES.includes(channel.type)) {
      if (isDeleteRequest(reqText)) return { kind: 'message', action: 'delete', channelID, id: messageID }
      if (isEditRequest(reqText) || (!reqText && hasAttachment)) return { kind: 'message', action: 'edit', channelID, id: messageID }
      if (!reqText && await postedBy(guild.id, `${channelID}/${messageID}`, 'message')) {
        return { kind: 'message', action: 'edit', channelID, id: messageID }
      }
    }
  }
  return null
}

// When the requester mentions the bot with a Discord message link and asks to edit or delete it
// (without replying directly). Refuses non-bot messages, webhooks, and AI replies.
async function findTargetFromRequest (guild, reqText, member = null) {
  const isDelete = isDeleteRequest(reqText)
  const isEdit = !isDelete && isEditRequest(reqText)
  if (!isDelete && !isEdit) return null
  const link = String(reqText || '').match(MESSAGE_LINK)
  if (!link) return null
  if (link[1] !== guild.id) throw new EditRefused('別のサーバーのメッセージは編集・削除できません。')
  const channelID = link[2]
  const messageID = link[3]
  const channel = guild.channels?.get?.(channelID)
  if (!canViewChannel(channel, member)) {
    throw new EditRefused('このチャンネルのメッセージを閲覧・操作する権限がありません。')
  }
  if (!channel || !POSTABLE_TYPES.includes(channel.type)) {
    throw new EditRefused('指定されたチャンネルのメッセージは編集・削除できません。')
  }
  const targetMsg = await global.bot.getMessage(channelID, messageID).catch(() => null)
  if (!targetMsg) throw new EditRefused('指定されたメッセージが見つかりませんでした。')
  if (!isOwnBotMessage(targetMsg)) throw new EditRefused(NOT_BOT_OWN_MESSAGE)
  if (await isAiReplyMessage(guild, targetMsg, messageID)) throw new EditRefused(AI_REPLY_NOT_ALLOWED)
  return { kind: 'message', action: isDelete ? 'delete' : 'edit', channelID, id: messageID }
}

// Who asked for what the bot made at `path` ("threadID" or "channelID/messageID"), from the
// mention logs; null when unknown.
function postedBy (guildID, path, kind) {
  if (typeof mentionLogsStore.findPostCreator !== 'function') return Promise.resolve(null)
  return mentionLogsStore.findPostCreator(guildID, path, kind).catch(() => null)
}

// Downloads an existing image for the preview. The image stays even if this fails.
async function currentImage (url) {
  if (!url) return null
  try {
    return { buffer: (await urlFetcher.fetchImage(url)).buffer }
  } catch (_) {
    return { buffer: null }
  }
}

function summarizeEmbeds (embeds) {
  const parts = []
  for (const e of embeds || []) {
    const text = [e?.title, e?.description].filter(Boolean).join('\n')
    if (text) parts.push(text)
  }
  return parts.join('\n\n').slice(0, 1000)
}

// The target's present content, as the submit tool's arguments, plus what is needed to update/delete it.
async function load (guild, target, member = null) {
  if (target.kind === 'event') {
    const event = await request('GET', `/guilds/${guild.id}/scheduled-events/${target.id}`).catch(() => null)
    if (!event || event.creator_id !== global.bot.user.id) throw new EditRefused('BOT が登録したイベントではないため、直せません。')
    if (!ACTIVE_EVENT_STATUSES.includes(event.status)) throw new EditRefused('終了または中止したイベントは直せません。')
    return {
      ...target,
      link: `https://discord.com/events/${guild.id}/${event.id}`,
      current: {
        found: true,
        name: event.name,
        description: event.description || '',
        start: event.scheduled_start_time,
        end: event.scheduled_end_time || '',
        location_type: LOCATION_TYPES[event.entity_type] || 'external',
        location: event.entity_metadata?.location || '',
        channel_id: event.channel_id || ''
      },
      image: await currentImage(event.image && `https://cdn.discordapp.com/guild-events/${event.id}/${event.image}.png?size=1024`)
    }
  }

  if (target.kind === 'message') return loadMessage(guild, target, member)

  const thread = await request('GET', `/channels/${target.id}`).catch(() => null)
  const starter = thread && await global.bot.getMessage(target.id, target.id).catch(() => null)
  if (!starter || starter.author?.id !== global.bot.user.id || thread.guild_id !== guild.id) {
    throw new EditRefused('BOT が投稿したフォーラムの投稿ではないため、直せません。')
  }
  const forum = await request('GET', `/channels/${thread.parent_id}`)
  if (!FORUM_TYPES.includes(forum.type)) throw new EditRefused('フォーラムの投稿ではないため、直せません。')
  const forumChannel = guild.channels?.get?.(thread.parent_id) || global.bot?.getChannel?.(thread.parent_id) || null
  if (member) {
    if (!isCreator(member.id) && !(forumChannel && canPost(forumChannel, member))) {
      throw new EditRefused('このフォーラムに投稿する権限がないため編集できません')
    }
    if (thread.thread_metadata?.locked && !isCreator(member.id) && !safePermissionsOf(forumChannel, member)?.has('manageThreads')) {
      throw new EditRefused('ロックされたスレッドは編集できません')
    }
    const creatorID = await postedBy(guild.id, thread.id, 'forum')
    if (creatorID && creatorID !== member.id && !isCreator(member.id) && !hasStaffAccess(member.roles, guild) && !safePermissionsOf(forumChannel, member)?.has('manageThreads')) {
      throw new EditRefused('他のメンバーが作成したフォーラム投稿は編集できません')
    }
  }
  const tagNames = new Map((forum.available_tags || []).map(t => [t.id, t.name]))
  const attached = (starter.attachments || []).find(a => /^image\//.test(a.content_type || '') || /\.(jpe?g|png|webp|gif)$/i.test(a.filename || ''))
  return {
    ...target,
    link: `https://discord.com/channels/${guild.id}/${thread.id}`,
    current: {
      found: true,
      channel_id: thread.parent_id,
      title: thread.name,
      content: starter.content,
      tags: (thread.applied_tags || []).map(id => tagNames.get(id)).filter(Boolean)
    },
    image: await currentImage(attached?.url)
  }
}

// A non-AI-reply message the bot itself wrote into a channel. Only moderators may ask (checked in
// mentionEvent.js and removeMessage/updateMessage); they must also be able to write in that channel.
async function loadMessage (guild, target, member) {
  const channel = guild.channels?.get?.(target.channelID)
  if (!channel || !POSTABLE_TYPES.includes(channel.type)) {
    throw new EditRefused('指定されたチャンネルのメッセージは編集・削除できません。')
  }
  if (member && !isCreator(member.id) && !canWrite(channel, member)) {
    throw new EditRefused('このチャンネルに書き込む権限がないため編集・削除できません。')
  }
  const written = await global.bot.getMessage(target.channelID, target.id).catch(() => null)
  if (!written) throw new EditRefused('対象のメッセージが見つかりませんでした。')
  if (!isOwnBotMessage(written)) throw new EditRefused(NOT_BOT_OWN_MESSAGE)
  if (await isAiReplyMessage(guild, written, target.id)) throw new EditRefused(AI_REPLY_NOT_ALLOWED)
  const attached = (written.attachments || []).find(a => /^image\//.test(a.content_type || '') || /\.(jpe?g|png|webp|gif)$/i.test(a.filename || ''))
  return {
    ...target,
    link: `https://discord.com/channels/${guild.id}/${target.channelID}/${target.id}`,
    current: { found: true, channel_id: target.channelID, content: written.content || '' },
    embedSummary: summarizeEmbeds(written.embeds),
    attachmentCount: (written.attachments || []).length,
    image: await currentImage(attached?.url)
  }
}

// The image part of an update: unchanged ('keep'), removed ('none'), or the new rendering.
function imageChange (cover) {
  if (cover.mode === 'keep' || (cover.mode === 'none' && !cover.current)) return { keep: true }
  return { buffer: cover.buffer }
}

async function updateEvent (guild, target, { event }, cover, author) {
  if (!guild.members.get(global.bot.user.id)?.permissions.has('manageEvents')) {
    return 'BOTに「イベントの管理」権限がないため、イベントを直せませんでした。'
  }
  const external = event.entity_type === ENTITY_TYPES.external
  const image = imageChange(cover)
  await request('PATCH', `/guilds/${guild.id}/scheduled-events/${target.id}`, {
    name: event.name,
    description: event.description || '',
    // A running event refuses a new start time, even the same one.
    ...(event.scheduled_start_time !== new Date(target.current.start).toISOString() ? { scheduled_start_time: event.scheduled_start_time } : {}),
    scheduled_end_time: event.scheduled_end_time,
    entity_type: event.entity_type,
    channel_id: external ? null : event.channel_id,
    entity_metadata: external ? event.entity_metadata : null,
    ...(image.keep ? {} : { image: image.buffer ? `data:image/jpeg;base64,${image.buffer.toString('base64')}` : null }),
    reason: `Requested by ${author.username} (${author.id})`
  })
  return `イベントを更新しました: ${target.link}\n${EDIT_HINT}`
}

async function updateForumPost (guild, target, { post }, cover, author) {
  const reason = `Requested by ${author.username} (${author.id})`
  await request('PATCH', `/channels/${target.id}`, { name: post.name, applied_tags: post.applied_tags, reason })
  const image = imageChange(cover)
  const files = image.buffer ? [{ name: 'files[0]', file: image.buffer }] : undefined
  await request('PATCH', `/channels/${target.id}/messages/${target.id}`, {
    ...post.message,
    // Listing attachments replaces the old ones; leaving the list out keeps them.
    ...(image.keep ? {} : { attachments: image.buffer ? [{ id: 0, filename: 'image.jpg' }] : [] })
  }, files)
  return `フォーラムの投稿を更新しました: ${target.link}\n${EDIT_HINT}`
}

async function updateMessage (guild, target, { message }, cover, author = null, member = null) {
  if (member) {
    if (!canPostAsBot(member, guild)) throw new EditRefused(NO_POST_PERMISSION)
    const channel = guild.channels?.get?.(target.channelID)
    if (!channel || !POSTABLE_TYPES.includes(channel.type)) throw new EditRefused('対象のチャンネルが見つかりませんでした。')
    if (!isCreator(member.id) && !canWrite(channel, member)) throw new EditRefused('このチャンネルに書き込む権限がないため編集できません。')
  }
  const { channelID, ...body } = message
  const image = imageChange(cover)
  const files = image.buffer ? [{ name: 'files[0]', file: image.buffer }] : undefined
  await request('PATCH', `/channels/${target.channelID}/messages/${target.id}`, {
    ...body,
    // Listing attachments replaces the old ones; leaving the list out keeps them.
    ...(image.keep ? {} : { attachments: image.buffer ? [{ id: 0, filename: 'image.jpg' }] : [] })
  }, files)
  return `書き込みを更新しました: ${target.link}\n${EDIT_HINT}`
}

function update (guild, target, result, cover, author, member = null) {
  if (target.kind === 'event') return updateEvent(guild, target, result, cover, author)
  if (target.kind === 'message') return updateMessage(guild, target, result, cover, author, member)
  return updateForumPost(guild, target, result, cover, author)
}

async function removeMessage (guild, target, member, author) {
  if (!canPostAsBot(member, guild)) throw new EditRefused(NO_POST_PERMISSION)
  const channel = guild.channels?.get?.(target.channelID)
  if (!channel || !POSTABLE_TYPES.includes(channel.type)) {
    throw new EditRefused('対象のチャンネルが見つかりませんでした。')
  }
  if (!isCreator(member.id) && !canWrite(channel, member)) {
    throw new EditRefused('このチャンネルのメッセージを削除する権限がありません。')
  }
  if (!safePermissionsOf(channel, global.bot.user.id)?.has('viewChannel')) {
    throw new EditRefused(`BOTが <#${target.channelID}> を閲覧する権限を持っていないため、削除できませんでした。`)
  }
  const written = await global.bot.getMessage(target.channelID, target.id).catch(() => null)
  if (!written) throw new EditRefused('対象のメッセージはすでに削除されているか、見つかりませんでした。')
  if (!isOwnBotMessage(written)) throw new EditRefused(NOT_BOT_OWN_MESSAGE)
  if (await isAiReplyMessage(guild, written, target.id)) throw new EditRefused(AI_REPLY_NOT_ALLOWED)
  await request('DELETE', `/channels/${target.channelID}/messages/${target.id}`, {
    reason: `Requested by ${author.username} (${author.id})`
  })
  global.logger?.info?.(`Deleted bot message ${target.channelID}/${target.id} in ${guild.id} as requested by ${author.username} (${author.id})`)
  return `<#${target.channelID}> のメッセージを削除しました。`
}

function remove (guild, target, member, author) {
  if (target?.kind !== 'message') throw new EditRefused('削除に対応しているのは BOT 自身の通常チャットメッセージのみです。')
  return removeMessage(guild, target, member, author)
}

// What the draft changes, by name, so the requester can see nothing else is touched.
function changes (target, result) {
  if (!target || !result || (result.kind && result.kind !== target.kind)) return []
  const was = target.current
  if (target.kind === 'event') {
    const { event } = result
    if (!event) return []
    const location = event.entity_type === ENTITY_TYPES.external ? `external:${event.entity_metadata.location}` : `${LOCATION_TYPES[event.entity_type]}:${event.channel_id}`
    const wasLocation = was.location_type === 'external' ? `external:${was.location}` : `${was.location_type}:${was.channel_id}`
    const nextStart = event.scheduled_start_time ? new Date(event.scheduled_start_time).toISOString() : ''
    const prevStart = was.start ? new Date(was.start).toISOString() : ''
    const nextEnd = event.scheduled_end_time ? new Date(event.scheduled_end_time).toISOString() : ''
    const prevEnd = was.end ? new Date(was.end).toISOString() : ''
    return [
      event.name !== was.name && 'イベント名',
      (event.description || '') !== was.description && '説明',
      nextStart !== prevStart && '開始',
      nextEnd !== prevEnd && '終了',
      location !== wasLocation && '場所'
    ].filter(Boolean)
  }
  if (target.kind === 'message') {
    if (!result.message) return []
    return [result.message.content !== was.content && '本文'].filter(Boolean)
  }
  const { post, tagNames = [] } = result
  if (!post) return []
  return [
    post.name !== was.title && '題名',
    post.message.content !== was.content && '本文',
    [...tagNames].sort().join('\n') !== [...was.tags].sort().join('\n') && 'タグ'
  ].filter(Boolean)
}

module.exports = {
  findTarget,
  findTargetFromRequest,
  load,
  update,
  remove,
  changes,
  isDeleteRequest,
  isEditRequest,
  isOwnBotMessage,
  isAiReplyMessage,
  isBotOwnNonAiReply,
  EditRefused,
  EDIT_HINT
}
