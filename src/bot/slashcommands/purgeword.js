const Eris = require('eris')
const { randomUUID: uuidv4 } = require('crypto')
const wordPurge = require('../modules/wordPurge')
const tokenBombGuard = require('../modules/tokenBombGuard')
const pool = require('../../db/clients/postgres')
const { EMBED_COLORS } = require('../utils/constants')
const { getEmbedFooter } = require('../utils/embeds')
const { isCreator } = require('../utils/creatorIds')
const { hasStaffAccess } = require('../utils/staffAccess')
const { safePermissionsOf } = require('../utils/permissions')
const { snowflakeToMs } = require('../utils/snowflake')
const { clamp } = require('../utils/textClean')
const { langOf, pick } = require('../utils/i18n')

const EPHEMERAL = Eris.Constants.MessageFlags.EPHEMERAL
const NO_PINGS = { everyone: false, roles: false, users: false }
const CONFIRM_TIMEOUT_MS = 2 * 60 * 1000
const PREVIEW_LIMIT = 8

function getOption (interaction, name) {
  return interaction.data?.options?.find(o => o.name === name)?.value
}

function matchModeLabel (mode, lang) {
  if (lang === 'en') {
    if (mode === 'exact') return 'Exact message'
    if (mode === 'word') return 'Whole word'
    return 'Contains'
  }
  if (mode === 'exact') return '完全一致'
  if (mode === 'word') return '単語一致'
  return '部分一致'
}

// Checks whether the invoking moderator has Manage Messages (and View Channel) on a specific
// channel, preventing a channel-scoped moderator from purging messages in other channels.
function canUserModerateChannel (guild, member, channelID) {
  const actorID = member?.user?.id || member?.id
  if (!actorID || !guild) return false
  if (guild.ownerID && String(guild.ownerID) === String(actorID)) return true
  if (isCreator(actorID)) return true
  const guildPerms = member.permissions?.json || {}
  if (guildPerms.administrator) return true

  const ch = guild.channels?.get?.(channelID) || guild.threads?.get?.(channelID) || global.bot?.getChannel?.(channelID)
  if (!ch) return false
  const perms = safePermissionsOf(ch, member)?.json || {}
  if (perms.administrator) return true
  const hasExplicitView = perms.viewChannel !== undefined || perms.readMessages !== undefined
  const canView = perms.viewChannel !== undefined
    ? Boolean(perms.viewChannel)
    : (perms.readMessages !== undefined ? Boolean(perms.readMessages) : false)
  if (hasStaffAccess(member.roles, guild)) {
    return hasExplicitView ? canView : typeof ch.permissionsOf !== 'function'
  }
  return canView && Boolean(perms.manageMessages)
}

function botCanDeleteInChannel (guild, channelID) {
  const botID = global.bot?.user?.id
  if (!botID || !guild) return true
  const ch = guild.channels?.get?.(channelID) || guild.threads?.get?.(channelID) || global.bot?.getChannel?.(channelID)
  if (!ch) return true
  const perms = safePermissionsOf(ch, botID)?.json
  if (!perms) return true
  return Boolean(perms.administrator || perms.manageMessages)
}

function resolveGuildChannel (guild, channelID) {
  if (!channelID) return null
  return guild?.channels?.get?.(channelID) ||
    guild?.threads?.get?.(channelID) ||
    global.bot?.getChannel?.(channelID) ||
    null
}

function formatSnippet (content) {
  const safe = tokenBombGuard.redactDiscordTokens(String(content || ''))
    .replace(/\s+/g, ' ')
    .replace(/`/g, '\'')
    .trim()
  return clamp(safe || '<本文なし>', 90)
}

function formatPreviewLines (items, guildID, lang) {
  return items.slice(0, PREVIEW_LIMIT).map((m, i) => {
    const ms = m.ts ? new Date(m.ts).getTime() : (snowflakeToMs(m.id) || 0)
    const tsTag = ms > 0 ? `<t:${Math.floor(ms / 1000)}:R>` : ''
    const author = m.author_id ? `<@${m.author_id}>` : (lang === 'en' ? 'Unknown' : '不明')
    const jumpUrl = m.channel_id ? `https://discord.com/channels/${guildID}/${m.channel_id}/${m.id}` : ''
    const jump = jumpUrl ? ` [↗](${jumpUrl})` : ''
    return `${i + 1}. <#${m.channel_id}> ${author} ${tsTag}${jump}\n   ${formatSnippet(m.content)}`
  }).join('\n')
}

function buildPreviewEmbed ({ guild, search, word, channelID, userID, days, limit, dryRun, skippedChannels, missingBotPermChannels, lang }) {
  const safeWord = tokenBombGuard.redactDiscordTokens(word)
  const scopeText = channelID
    ? `<#${channelID}>`
    : (lang === 'en' ? 'Entire server (stored history)' : 'サーバー全体（保存履歴）')

  const condLines = [
    lang === 'en' ? `• Word: \`${safeWord}\` (${matchModeLabel(search.matchMode, lang)})` : `• 検索語: \`${safeWord}\`（${matchModeLabel(search.matchMode, lang)}）`,
    lang === 'en' ? `• Scope: ${scopeText}` : `• 対象範囲: ${scopeText}`,
    userID ? (lang === 'en' ? `• User: <@${userID}>` : `• 対象ユーザー: <@${userID}>`) : null,
    days ? (lang === 'en' ? `• Period: Last ${days} day(s)` : `• 対象期間: 直近 ${days} 日間`) : null,
    lang === 'en' ? `• Limit: up to ${limit} message(s)` : `• 上限: 最大 ${limit} 件`
  ].filter(Boolean)

  const targetCount = search.items.length
  const totalCount = search.total
  const isCapped = Boolean(search.truncated || totalCount > targetCount)
  const countLabel = search.totalExact === false
    ? `${totalCount}+`
    : String(totalCount)
  const countLine = isCapped
    ? (lang === 'en'
        ? `Matched **${countLabel}** message(s) — showing and targeting the newest **${targetCount}** (limit: ${limit}).`
        : `**${search.totalExact === false ? `${totalCount} 件以上` : `${totalCount} 件`}** が一致しました（新しい順の上限 **${targetCount} 件** を削除対象にします）。`)
    : (lang === 'en'
        ? `Matched **${targetCount}** message(s).`
        : `**${targetCount} 件** のメッセージが一致しました。`)

  const notes = []
  if (search.oldMessageCount > 0) {
    notes.push(lang === 'en'
      ? `⏳ ${search.oldMessageCount} message(s) are older than 14 days and will be deleted one by one.`
      : `⏳ うち **${search.oldMessageCount} 件** は14日超えのため、1件ずつ順番に削除されます（数十秒かかる場合があります）。`)
  }
  if (missingBotPermChannels.length > 0) {
    const chList = missingBotPermChannels.slice(0, 5).map(id => `<#${id}>`).join(', ')
    notes.push(lang === 'en'
      ? `⚠️ Bot lacks Manage Messages in: ${chList}`
      : `⚠️ BOT に「メッセージの管理」権限が無いチャンネルがあります: ${chList}`)
  }
  if (skippedChannels > 0) {
    notes.push(lang === 'en'
      ? `ℹ️ Excluded messages from ${skippedChannels} channel(s) where you do not have Manage Messages.`
      : `ℹ️ あなたに「メッセージの管理」権限が無い ${skippedChannels} チャンネル分は除外しました。`)
  }
  if (search.liveScanned) {
    notes.push(lang === 'en'
      ? '🔎 Includes recent live Discord channel history (up to 500 messages).'
      : '🔎 対象チャンネルの最新履歴（最大500件）も直接スキャンして照合しています。')
  }

  const channelList = search.channelBreakdown
    .slice(0, 10)
    .map(c => `<#${c.channelID}>: **${c.count}**${lang === 'en' ? '' : '件'}`)
    .join(' / ')

  const fields = [
    {
      name: lang === 'en' ? 'Search conditions' : '検索条件',
      value: clamp(condLines.join('\n'), 1024)
    }
  ]

  if (channelList) {
    fields.push({
      name: lang === 'en' ? 'Channels affected' : '対象チャンネル内訳',
      value: clamp(channelList, 1024)
    })
  }

  fields.push({
    name: lang === 'en'
      ? `Preview (first ${Math.min(PREVIEW_LIMIT, targetCount)} of ${targetCount})`
      : `一致メッセージのプレビュー（先頭 ${Math.min(PREVIEW_LIMIT, targetCount)} / ${targetCount} 件）`,
    value: clamp(formatPreviewLines(search.items, guild.id, lang), 1024)
  })

  if (notes.length > 0) {
    fields.push({
      name: lang === 'en' ? 'Notes' : '注意点',
      value: clamp(notes.join('\n'), 1024)
    })
  }

  return {
    title: dryRun
      ? (lang === 'en' ? '🔎 Word Search Preview (Dry Run)' : '🔎 単語検索結果（確認のみ）')
      : (lang === 'en' ? '⚠️ Confirm Word Message Deletion' : '⚠️ 単語一致メッセージの削除確認'),
    color: dryRun ? EMBED_COLORS.PURPLED_BLUE : EMBED_COLORS.YELLOW_ORANGE,
    description: dryRun
      ? countLine
      : `${countLine}\n${lang === 'en' ? '**Deleted Discord messages cannot be restored.** Review the preview below before confirming.' : '**削除した Discord メッセージは元に戻せません。** プレビューを確認のうえ実行してください。'}`,
    fields,
    footer: global.bot?.user ? getEmbedFooter(global.bot.user) : undefined,
    timestamp: new Date()
  }
}

function buildResultEmbed ({ word, matchMode, result, lang }) {
  const safeWord = tokenBombGuard.redactDiscordTokens(word)
  const hasProblems = result.missingPermission > 0 || result.failed > 0
  const allFailed = result.deleted === 0 && result.alreadyDeleted === 0 && hasProblems
  const color = allFailed ? EMBED_COLORS.RED : (hasProblems ? EMBED_COLORS.YELLOW_ORANGE : EMBED_COLORS.GREEN)

  const lines = [
    lang === 'en' ? `• Deleted: **${result.deleted}**` : `• 削除完了: **${result.deleted} 件**`,
    result.alreadyDeleted > 0
      ? (lang === 'en' ? `• Already deleted on Discord (DB cleaned): **${result.alreadyDeleted}**` : `• Discord上で既に削除済み（DBのみ整理）: **${result.alreadyDeleted} 件**`)
      : null,
    result.missingPermission > 0
      ? (lang === 'en' ? `• Missing permission: **${result.missingPermission}**` : `• 権限不足でスキップ: **${result.missingPermission} 件**`)
      : null,
    result.failed > 0
      ? (lang === 'en' ? `• Failed: **${result.failed}**` : `• 失敗: **${result.failed} 件**`)
      : null
  ].filter(Boolean)

  const chSummary = result.channels
    .slice(0, 10)
    .map(c => {
      const parts = [
        lang === 'en' ? `${c.deleted} deleted` : `${c.deleted}件削除`,
        c.alreadyDeleted ? (lang === 'en' ? `${c.alreadyDeleted} already gone` : `${c.alreadyDeleted}件既削除`) : null,
        c.missingPermission ? (lang === 'en' ? `${c.missingPermission} no perm` : `${c.missingPermission}件権限不足`) : null,
        c.failed ? (lang === 'en' ? `${c.failed} failed` : `${c.failed}件失敗`) : null
      ].filter(Boolean)
      return `<#${c.channelID}>: ${parts.join(' / ')}`
    }).join('\n')

  const fields = [{
    name: lang === 'en' ? 'Summary' : '実行結果',
    value: lines.join('\n')
  }]
  if (chSummary) {
    fields.push({
      name: lang === 'en' ? 'By channel' : 'チャンネル別内訳',
      value: clamp(chSummary, 1024)
    })
  }

  return {
    title: allFailed
      ? (lang === 'en' ? '❌ Deletion Failed' : '❌ メッセージの削除に失敗しました')
      : (hasProblems
          ? (lang === 'en' ? '⚠️ Deletion Completed with Warnings' : '⚠️ 一部スキップありで削除を完了しました')
          : (lang === 'en' ? '✅ Word Purge Complete' : '✅ 単語一致メッセージを削除しました')),
    color,
    description: lang === 'en'
      ? `Word: \`${safeWord}\` (${matchModeLabel(matchMode, lang)})`
      : `検索語: \`${safeWord}\`（${matchModeLabel(matchMode, lang)}）`,
    fields,
    footer: global.bot?.user ? getEmbedFooter(global.bot.user) : undefined,
    timestamp: new Date()
  }
}

async function guildHasStoredMessages (guildID) {
  try {
    const { rows } = await pool.query('SELECT 1 FROM messages WHERE guild_id = $1 LIMIT 1', [guildID])
    return rows.length > 0
  } catch (_) {
    return true
  }
}

module.exports = {
  name: 'purgeword',
  userPerms: ['manageMessages'],
  channelScopedPerms: true,
  canUserModerateChannel,
  botCanDeleteInChannel,
  buildPreviewEmbed,
  buildResultEmbed,
  func: async interaction => {
    const lang = langOf(interaction)
    const guild = global.bot?.guilds?.get?.(interaction.guildID)
    if (!guild) {
      return interaction.createMessage({
        content: pick(interaction, {
          ja: 'サーバー情報を取得できませんでした。少し待ってから再度お試しください。',
          en: 'Could not load server information. Please try again shortly.'
        }),
        flags: EPHEMERAL
      }).catch(() => {})
    }

    const rawWord = getOption(interaction, 'word')
    const word = wordPurge.cleanWord(rawWord)
    if (!word) {
      return interaction.createMessage({
        content: pick(interaction, {
          ja: '検索する単語・フレーズを 1〜100 文字で指定してください。',
          en: 'Please provide a word or phrase to search for (1-100 characters).'
        }),
        flags: EPHEMERAL
      }).catch(() => {})
    }

    const channelID = getOption(interaction, 'channel') || null
    const userID = getOption(interaction, 'user') || null
    const days = wordPurge.parseDays(getOption(interaction, 'days'))
    const limit = wordPurge.clampLimit(getOption(interaction, 'limit'), wordPurge.DEFAULT_LIMIT, wordPurge.MAX_LIMIT)
    const matchMode = wordPurge.normalizeMatchMode(getOption(interaction, 'match'))
    const dryRun = Boolean(getOption(interaction, 'dry_run'))

    if (channelID && !canUserModerateChannel(guild, interaction.member, channelID)) {
      return interaction.createMessage({
        content: pick(interaction, {
          ja: `<#${channelID}> のメッセージを削除する権限がありません（「チャンネルを見る」と「メッセージの管理」が必要です）。`,
          en: `You do not have permission to delete messages in <#${channelID}> (requires View Channel and Manage Messages).`
        }),
        flags: EPHEMERAL
      }).catch(() => {})
    }

    let deferred = false
    if (typeof interaction.defer === 'function') {
      try {
        await interaction.defer(EPHEMERAL)
        deferred = true
      } catch (err) {
        global.logger?.warn?.(`[PURGEWORD]: defer failed: ${err?.message || err}`)
      }
    }

    const reply = async payload => {
      const safe = { allowedMentions: NO_PINGS, ...payload }
      if (deferred && typeof interaction.editOriginalMessage === 'function') {
        const { flags: _f, ...editPayload } = safe
        return interaction.editOriginalMessage(editPayload).catch(() => {})
      }
      return interaction.createMessage({ ...safe, flags: EPHEMERAL }).catch(() => {})
    }

    let liveChannel = channelID ? resolveGuildChannel(guild, channelID) : null
    if (!channelID && !(await guildHasStoredMessages(guild.id))) {
      // Fallback for servers without DB message logging enabled yet: scan the current channel live.
      liveChannel = resolveGuildChannel(guild, interaction.channel?.id)
    }

    const rawSearch = await wordPurge.searchMatchingMessages({
      guildID: guild.id,
      word,
      channelID,
      authorID: userID,
      days,
      matchMode,
      limit,
      liveChannel,
      flushBatch: true
    })

    // Enforce per-channel permissions for the invoking moderator.
    const skippedChannelSet = new Set()
    const allowedItems = rawSearch.items.filter(m => {
      if (canUserModerateChannel(guild, interaction.member, m.channel_id)) return true
      skippedChannelSet.add(m.channel_id)
      return false
    })

    const summary = wordPurge.summarizeTargets(allowedItems)
    const search = {
      ...rawSearch,
      items: allowedItems,
      total: skippedChannelSet.size > 0 ? allowedItems.length : rawSearch.total,
      ...summary
    }

    if (search.items.length === 0) {
      const safeWord = tokenBombGuard.redactDiscordTokens(word)
      const hint = !channelID
        ? (lang === 'en'
            ? '\nTip: If message logging was not enabled for a channel, specify `channel:` to scan recent Discord history directly.'
            : '\nヒント: ログ未設定・対象外チャンネルのメッセージを探す場合は、`channel:` を指定すると最新履歴を直接スキャンできます。')
        : ''
      return reply({
        embeds: [{
          title: lang === 'en' ? '🔎 No Matching Messages Found' : '🔎 一致するメッセージは見つかりませんでした',
          color: EMBED_COLORS.PURPLED_BLUE,
          description: (lang === 'en'
            ? `No messages matched \`${safeWord}\` (${matchModeLabel(matchMode, lang)}).`
            : `\`${safeWord}\`（${matchModeLabel(matchMode, lang)}）に一致するメッセージはありませんでした。`) + hint,
          footer: global.bot?.user ? getEmbedFooter(global.bot.user) : undefined,
          timestamp: new Date()
        }],
        components: []
      })
    }

    const missingBotPermChannels = search.channelBreakdown
      .map(c => c.channelID)
      .filter(chID => !botCanDeleteInChannel(guild, chID))

    const previewEmbed = buildPreviewEmbed({
      guild,
      search,
      word,
      channelID: channelID || (!rawSearch.items.length ? null : (liveChannel && !channelID ? liveChannel.id : null)),
      userID,
      days,
      limit,
      dryRun,
      skippedChannels: skippedChannelSet.size,
      missingBotPermChannels,
      lang
    })

    if (dryRun) {
      return reply({ embeds: [previewEmbed], components: [] })
    }

    const actionID = uuidv4()
    const confirmID = `${actionID}:confirm`
    const cancelID = `${actionID}:cancel`
    const actorUser = interaction.member?.user || interaction.user
    const actorID = actorUser?.id || interaction.member?.id

    const components = [{
      type: Eris.Constants.ComponentTypes.ACTION_ROW,
      components: [
        {
          type: Eris.Constants.ComponentTypes.BUTTON,
          style: Eris.Constants.ButtonStyles.DANGER,
          custom_id: confirmID,
          label: lang === 'en'
            ? `Delete ${search.items.length} message(s)`
            : `${search.items.length} 件を削除する`
        },
        {
          type: Eris.Constants.ComponentTypes.BUTTON,
          style: Eris.Constants.ButtonStyles.SECONDARY,
          custom_id: cancelID,
          label: lang === 'en' ? 'Cancel' : 'キャンセル'
        }
      ]
    }]

    await reply({ embeds: [previewEmbed], components })

    const interactionEvents = require('../events/interactionCreate')
    let chosen = null
    try {
      chosen = await Promise.race([
        interactionEvents.awaitCustomID(confirmID, actorID, CONFIRM_TIMEOUT_MS).then(() => 'confirm'),
        interactionEvents.awaitCustomID(cancelID, actorID, CONFIRM_TIMEOUT_MS).then(() => 'cancel')
      ])
    } catch (_) {
      chosen = 'timeout'
    } finally {
      interactionEvents.cancelCustomID(confirmID)
      interactionEvents.cancelCustomID(cancelID)
    }

    if (chosen === 'cancel') {
      return reply({
        embeds: [{
          title: lang === 'en' ? 'Cancelled' : 'キャンセルしました',
          color: EMBED_COLORS.PURPLED_BLUE,
          description: lang === 'en' ? 'No messages were deleted.' : 'メッセージは削除されていません。',
          footer: global.bot?.user ? getEmbedFooter(global.bot.user) : undefined
        }],
        components: []
      })
    }

    if (chosen !== 'confirm') {
      return reply({
        embeds: [{
          title: lang === 'en' ? 'Confirmation Timed Out' : '確認の有効期限が切れました',
          color: EMBED_COLORS.YELLOW_ORANGE,
          description: lang === 'en'
            ? 'No messages were deleted. Run `/purgeword` again if you still want to delete them.'
            : '2分以内に操作がなかったため中止しました（メッセージは削除されていません）。必要な場合は再度 `/purgeword` を実行してください。',
          footer: global.bot?.user ? getEmbedFooter(global.bot.user) : undefined
        }],
        components: []
      })
    }

    await reply({
      embeds: [{
        title: lang === 'en' ? '🗑️ Deleting Messages…' : '🗑️ メッセージを削除しています…',
        color: EMBED_COLORS.YELLOW_ORANGE,
        description: lang === 'en'
          ? `Deleting **${search.items.length}** matching message(s)…`
          : `一致した **${search.items.length} 件** のメッセージを削除しています…`,
        footer: global.bot?.user ? getEmbedFooter(global.bot.user) : undefined
      }],
      components: []
    })

    const actorTag = actorUser?.username ? `${actorUser.username} (${actorID})` : String(actorID || 'moderator')
    const result = await wordPurge.deleteMessagesFromDiscord({
      guildID: guild.id,
      targets: search.items,
      word,
      reason: `RoboPolice /purgeword ("${word}") by ${actorTag}`,
      moderatorID: actorID || null,
      actorLabel: actorTag,
      bot: global.bot
    })

    return reply({
      embeds: [buildResultEmbed({ word, matchMode, result, lang })],
      components: []
    })
  }
}
