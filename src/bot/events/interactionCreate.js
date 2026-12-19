const fs = require('fs')
const path = require('path')
const Eris = require('eris')
const { NewsThreadChannel, PrivateThreadChannel, PublicThreadChannel } = Eris
const { EMBED_COLORS } = require('../utils/constants')
const { getEmbedFooter, getAuthorField } = require('../utils/embeds')
const { isCreator } = require('../utils/creatorIds')
const { hasStaffAccess } = require('../utils/staffAccess')
const { langOf, pick } = require('../utils/i18n') // also keeps each interaction's language
const { formatPermissions } = require('../utils/displayLabels')

const SLASH_COMMANDS_DIR = path.resolve(__dirname, '../slashcommands')

function loadSlashCommands () {
  return fs.readdirSync(SLASH_COMMANDS_DIR)
    .filter(filename => filename.endsWith('.js'))
    .map(filename => require(path.join(SLASH_COMMANDS_DIR, filename)))
}

let slashCommands = loadSlashCommands()

const waitingCustomIDs = new Map()

const LOADING_FLAG = 1 << 7 // a deferred reply still showing "thinking…"

// Wraps an interaction's response methods for the duration of one command run so we know whether
// it deferred and whether a real reply was actually delivered — even for ephemeral defers, where
// Eris' `getOriginalMessage()` can fail on Discord's API.
function trackInteractionState (interaction) {
  const state = { deferred: false, replied: false }
  const orig = []
  const wrap = (name, onOk) => {
    if (typeof interaction[name] !== 'function') return
    const hadOwn = Object.prototype.hasOwnProperty.call(interaction, name)
    const fn = interaction[name]
    orig.push([name, hadOwn, fn])
    interaction[name] = function (...args) {
      const res = fn.apply(this, args)
      return Promise.resolve(res).then(v => {
        onOk()
        return v
      })
    }
  }
  wrap('defer', () => { state.deferred = true })
  wrap('acknowledge', () => { state.deferred = true })
  wrap('createMessage', () => { state.replied = true })
  wrap('editOriginalMessage', () => { state.replied = true })
  wrap('createFollowup', () => { state.replied = true })
  state.restore = () => {
    for (const [name, hadOwn, fn] of orig) {
      if (hadOwn) interaction[name] = fn
      else delete interaction[name]
    }
  }
  return state
}

// When a slash command throws (or returns after deferring without sending any reply), make sure
// the user is not left on "thinking…" forever. A real reply that was already sent is never overwritten.
async function replyCommandFailure (interaction, state = null) {
  if (state?.replied) return
  const content = pick(interaction, {
    ja: '⚠️ コマンドの実行中にエラーが発生しました。時間をおいて再度お試しください。',
    en: '⚠️ Something went wrong while running this command. Please try again later.'
  })
  try {
    if (!interaction.acknowledged && !state?.deferred) {
      await interaction.createMessage({ content, flags: 64 })
      return
    }
    if (state?.deferred && !state.replied && typeof interaction.editOriginalMessage === 'function') {
      await interaction.editOriginalMessage({ content, embeds: [], components: [] })
      return
    }
    const original = typeof interaction.getOriginalMessage === 'function'
      ? await interaction.getOriginalMessage().catch(() => null)
      : null
    if (original && (Number(original.flags) & LOADING_FLAG) && typeof interaction.editOriginalMessage === 'function') {
      await interaction.editOriginalMessage({ content, embeds: [], components: [] })
    }
  } catch (_) {}
}

const { safePermissionsOf } = require('../utils/permissions')

function replyComponentNotice (interaction, content) {
  if (typeof interaction.createMessage !== 'function') return Promise.resolve()
  return Promise.resolve()
    .then(() => interaction.createMessage({ content, flags: Eris.Constants.MessageFlags.EPHEMERAL }))
    .catch(() => {})
}

module.exports = {
  replyCommandFailure,
  name: 'interactionCreate',
  type: 'on',
  safePermissionsOf,
  handle (interaction) {
    return new Promise((resolve, reject) => {
      if (interaction.applicationID !== global.bot.user.id) {
        resolve()
        return
      }
      if (interaction instanceof Eris.ComponentInteraction) {
        if (!interaction.member && !interaction.user) {
          resolve()
          return
        }
        const customID = interaction.data?.custom_id
        const entry = customID ? waitingCustomIDs.get(customID) : null
        if (entry) {
          const clickerID = interaction.member?.user?.id || interaction.member?.id || interaction.user?.id
          if ((entry.userID && entry.userID !== clickerID) || !clickerID) {
            replyComponentNotice(interaction, pick(interaction, {
              ja: `このボタン・メニューは実行した本人（<@${entry.userID}>）のみ操作できます。`,
              en: `Only <@${entry.userID}>, who started this action, can use these controls.`
            })).finally(() => resolve())
            return
          }
          waitingCustomIDs.delete(customID)
          clearTimeout(entry.timer)
          Promise.resolve()
            .then(() => typeof interaction.acknowledge === 'function' ? interaction.acknowledge() : undefined)
            .catch(() => {})
            .then(() => {
              entry.run(interaction)
              resolve()
            })
          return
        }
        replyComponentNotice(interaction, pick(interaction, {
          ja: 'このボタン・メニューの有効期限が切れました。もう一度コマンドを実行してください。',
          en: 'These controls have expired. Please run the command again.'
        })).finally(() => resolve())
      } else if (interaction instanceof Eris.CommandInteraction) {
        const cmdName = interaction.data?.name
        const isDmAllowed = ['help', 'invite'].includes(cmdName)
        const actorUser = interaction.member?.user || interaction.user
        if (!isDmAllowed && (!interaction.guildID || !interaction.member)) {
          interaction.createMessage({
            content: pick(interaction, {
              ja: 'このコマンドはサーバー内でのみ使用できます。',
              en: 'This command can only be used in a server.'
            }),
            flags: Eris.Constants.MessageFlags.EPHEMERAL
          }).catch(() => {})
          resolve()
          return
        }
        if (cmdName === 'reloadinteractions') {
          if (!actorUser || !isCreator(actorUser.id)) {
            interaction.createMessage({
              content: pick(interaction, { ja: 'このコマンドはBOT開発者専用です。', en: 'This command is only for the bot\'s developers.' }),
              flags: Eris.Constants.MessageFlags.EPHEMERAL
            }).catch(() => {})
            resolve()
            return
          }
          fs.readdirSync(SLASH_COMMANDS_DIR).filter(f => f.endsWith('.js')).forEach(filename => {
            delete require.cache[require.resolve(path.join(SLASH_COMMANDS_DIR, filename))]
          })
          slashCommands = loadSlashCommands()
          interaction.createMessage({ content: '🆗 reloaded slash commands', flags: Eris.Constants.MessageFlags.EPHEMERAL }).catch(() => {})
          resolve()
          return
        }
        const cachedChannel = interaction.channel?.id ? global.bot.getChannel?.(interaction.channel.id) : null
        const channel = typeof interaction.channel?.permissionsOf === 'function'
          ? interaction.channel
          : (cachedChannel || interaction.channel)
        const command = slashCommands.find(c => c.name === cmdName)
        if (command) {
          if (command?.type === 'creator' && (!actorUser || !isCreator(actorUser.id))) {
            interaction.createMessage({
              content: pick(interaction, { ja: 'このコマンドはBOT開発者専用です。', en: 'This command is only for the bot\'s developers.' }),
              flags: Eris.Constants.MessageFlags.EPHEMERAL
            }).catch(() => {})
            resolve()
            return
          }
          const targetChannel = cachedChannel || interaction.channel
          if (command.noThread && (targetChannel instanceof NewsThreadChannel || targetChannel instanceof PrivateThreadChannel || targetChannel instanceof PublicThreadChannel || [10, 11, 12].includes(targetChannel?.type))) {
            interaction.createMessage({
              embeds: [{
                title: pick(interaction, { ja: '実行できません', en: 'Cannot run here' }),
                color: EMBED_COLORS.YELLOW_ORANGE,
                description: pick(interaction, {
                  ja: `\`/${command.name}\` はスレッド内では使えません。通常のテキストチャンネルで実行してください。`,
                  en: `\`/${command.name}\` cannot be run in a thread. Please run it in a text channel.`
                }),
                footer: getEmbedFooter(global.bot.user),
                author: actorUser ? getAuthorField(actorUser) : undefined,
                thumbnail: actorUser?.dynamicAvatarURL
                  ? { url: actorUser.dynamicAvatarURL(null, 64) }
                  : undefined
              }],
              flags: Eris.Constants.MessageFlags.EPHEMERAL
            }).catch(() => {})
            resolve()
            return
          }
          const subcommand = interaction.data.options?.find(o => o.type === 1 || !('value' in o))?.name
          const userPerms = command.subcommandPerms?.[subcommand]?.userPerms ?? command.userPerms
          const botPerms = command.subcommandPerms?.[subcommand]?.botPerms ?? command.botPerms
          const lang = langOf(interaction)
          const guild = interaction.guildID ? global.bot.guilds.get(interaction.guildID) : null
          if (!isDmAllowed && !guild) {
            global.logger.warn('Interaction was used but the guild ID sent is not in cache!')
            interaction.createMessage({
              content: pick(interaction, {
                ja: 'サーバー情報の読み込み中です。少し待ってからもう一度お試しください。',
                en: 'Server cache is still loading, please try again in a moment.'
              }),
              flags: Eris.Constants.MessageFlags.EPHEMERAL
            }).catch(() => {})
            resolve()
            return
          }
          if (userPerms && userPerms.length !== 0 && interaction.member && !isCreator(actorUser.id) && !(guild?.ownerID && String(guild.ownerID) === String(actorUser.id)) && !hasStaffAccess(interaction.member.roles, guild)) {
            const guildLevelPerms = interaction.member?.permissions?.json || null
            const chanLevelPerms = typeof channel?.permissionsOf === 'function' ? safePermissionsOf(channel, interaction.member)?.json : null
            const effectiveUserPerms = command.channelScopedPerms
              ? (chanLevelPerms || guildLevelPerms || {})
              : (guildLevelPerms || chanLevelPerms || {})
            const missingPermissions = effectiveUserPerms.administrator
              ? []
              : userPerms.filter(bpName => !effectiveUserPerms[bpName])
            if (missingPermissions.length !== 0) {
              const formatted = formatPermissions(missingPermissions, lang)
              interaction.createMessage({
                embeds: [{
                  title: pick(interaction, { ja: '権限が足りません', en: 'Missing permissions' }),
                  color: EMBED_COLORS.YELLOW_ORANGE,
                  description: pick(interaction, {
                    ja: `\`/${command.name}\` を使うには次の権限が必要です: ${formatted}`,
                    en: `You need these permissions to run \`/${command.name}\`: ${formatted}`
                  }),
                  footer: getEmbedFooter(global.bot.user),
                  author: actorUser ? getAuthorField(actorUser) : undefined,
                  thumbnail: actorUser?.dynamicAvatarURL
                    ? { url: actorUser.dynamicAvatarURL(null, 64) }
                    : undefined
                }],
                flags: Eris.Constants.MessageFlags.EPHEMERAL
              }).catch(() => {})
              resolve()
              return
            }
          }
          if (botPerms && botPerms.length !== 0 && typeof channel?.permissionsOf === 'function') {
            const botChannelPermissions = safePermissionsOf(channel, global.bot.user.id)?.json
            if (botChannelPermissions) {
              const missingPermissions = botPerms.filter(bpName => !botChannelPermissions[bpName])
              if (missingPermissions.length !== 0) {
                const formatted = formatPermissions(missingPermissions, lang)
                interaction.createMessage({
                  embeds: [{
                    title: pick(interaction, { ja: 'BOT の権限が足りません', en: 'The bot is missing permissions' }),
                    color: EMBED_COLORS.YELLOW_ORANGE,
                    description: pick(interaction, {
                      ja: `\`/${command.name}\` を実行するには、このチャンネル（またはサーバー設定）で BOT に次の権限を付与してください: ${formatted}\n\n推奨権限つきの招待リンクは \`/invite\`、現在の権限診断は \`/setup status\` で確認できます。`,
                      en: `I need these permissions in this channel (or server settings) to run \`/${command.name}\`: ${formatted}\n\nSee \`/invite\` for recommended invite links, or \`/setup status\` to check permissions.`
                    }),
                    footer: getEmbedFooter(global.bot.user),
                    author: actorUser ? getAuthorField(actorUser) : undefined,
                    thumbnail: {
                      url: global.bot.user.dynamicAvatarURL(null, 64)
                    }
                  }],
                  flags: Eris.Constants.MessageFlags.EPHEMERAL
                }).catch(() => {})
                resolve()
                return
              }
            }
          }
          if (guild && interaction.member) {
            global.logger.info(`${interaction.member.username}#${interaction.member.discriminator} (${interaction.member.id}) in ${interaction.channel.id} sent /${command.name}. The guild is called "${guild.name}", owned by ${guild.ownerID} and has ${guild.memberCount} members.`)
          } else if (actorUser) {
            global.logger.info(`${actorUser.username}#${actorUser.discriminator} (${actorUser.id}) sent /${command.name} in DM/uncached context.`)
          }
          const replyState = trackInteractionState(interaction)
          Promise.resolve()
            .then(() => command.func(interaction))
            .then(async () => {
              if (replyState.deferred && !replyState.replied) {
                global.logger?.warn?.(`[INTERACTION]: /${command.name} deferred without sending a reply; sending fallback error`)
                await replyCommandFailure(interaction, replyState)
              }
            })
            .catch(async commandError => {
              global.logger.error(commandError)
              await replyCommandFailure(interaction, replyState)
            })
            .finally(() => {
              replyState.restore()
              resolve()
            })
        } else {
          resolve()
        }
      } else {
        resolve()
      }
    })
  },
  // Stops waiting for `id` without settling its promise, e.g. for the buttons that were not pressed.
  cancelCustomID (id) {
    const entry = waitingCustomIDs.get(id)
    if (entry) {
      clearTimeout(entry.timer)
      waitingCustomIDs.delete(id)
    }
  },
  awaitCustomID (id, userIDToLock, timeoutMs = 60000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waitingCustomIDs.delete(id)
        reject(new Error(`Custom ID ${id} did not receive a response.`))
      }, timeoutMs)
      timer.unref?.()
      waitingCustomIDs.set(id, {
        userID: userIDToLock,
        timer,
        run: (...toReturn) => {
          const current = waitingCustomIDs.get(id)
          if (current) {
            clearTimeout(current.timer)
            waitingCustomIDs.delete(id)
          }
          resolve(...toReturn)
        }
      })
    })
  }
}
