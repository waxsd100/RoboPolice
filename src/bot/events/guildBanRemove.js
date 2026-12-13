const send = require('../modules/webhooksender')
const altDetector = require('../modules/altDetector')
const crossServerBan = require('../modules/crossServerBan')
const { isRecentSnowflake } = require('../utils/snowflake')

module.exports = {
  name: 'guildBanRemove',
  type: 'on',
  handle: async (guild, user) => {
    if (!guild || !user) return
    crossServerBan.onGuildUnban(guild, user)
    altDetector.onMemberUnban(guild, user).catch(e => {
      global.logger?.warn(`[ALT]: onMemberUnban failed in ${guild.id}: ${e.message}`)
    })
    const guildBanRemoveEvent = {
      guildID: guild.id,
      eventName: 'guildBanRemove',
      embeds: [{
        author: {
          name: `${user.username}#${user.discriminator}`,
          icon_url: user.avatarURL
        },
        description: `${user.username}#${user.discriminator} のBANが解除されました`,
        fields: [{
          name: 'ユーザー情報',
          value: `${user.username}#${user.discriminator} (${user.id}) ${user.mention} ${user.bot ? '\nBOTです' : ''}`
        }, {
          name: '理由',
          value: '理由なし'
        }, {
          name: 'ID',
          value: `\`\`\`ini\nユーザー = ${user.id}\n実行者 = 不明\`\`\``
        }],
        color: 3553599
      }]
    }
    const canViewAudit = guild.members?.get?.(global.bot.user.id)?.permissions?.has?.('viewAuditLog') !== false
    const logs = canViewAudit && typeof guild.getAuditLog === 'function'
      ? await guild.getAuditLog({ limit: 5, actionType: 23 }).catch(() => ({ entries: [], users: [] }))
      : { entries: [], users: [] }
    const entries = Array.isArray(logs?.entries) ? logs.entries : []
    const log = entries.find(e => e.targetID === user.id && isRecentSnowflake(e.id, 3000))
    if (log && log.user && log.user.username) { // if the audit log is less than 3 seconds off
      const perp = log.user
      if (log.reason) guildBanRemoveEvent.embeds[0].fields[1].value = log.reason
      guildBanRemoveEvent.embeds[0].fields[2].value = `\`\`\`ini\nユーザー = ${user.id}\n実行者 = ${perp.id}\`\`\``
      guildBanRemoveEvent.embeds[0].footer = {
        text: `${perp.username}#${perp.discriminator}`,
        icon_url: perp.avatarURL
      }
      await send(guildBanRemoveEvent)
    } else {
      await send(guildBanRemoveEvent)
    }
  }
}
