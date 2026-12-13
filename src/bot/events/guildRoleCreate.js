const send = require('../modules/webhooksender')
const { isRecentSnowflake } = require('../utils/snowflake')

module.exports = {
  name: 'guildRoleCreate',
  type: 'on',
  handle: async (guild, role) => {
    if (!guild || !role) return
    const guildRoleCreateEvent = {
      guildID: guild.id,
      eventName: 'guildRoleCreate',
      embeds: [{
        description: 'ロールが作成されました',
        fields: [{
          name: '名前',
          value: role.name || '不明'
        }, {
          name: '種類',
          value: 'ユーザー'
        }, {
          name: 'ID',
          value: `\`\`\`ini\nロール = ${role.id}\n実行者 = 不明\`\`\``
        }]
      }]
    }
    const membersList = guild.members ? [...guild.members.values()] : []
    if (!membersList.some(m => m.username === role.name)) { // if this isn't an auto role
      if (role.managed && role.tags?.bot_id) {
        guildRoleCreateEvent.embeds[0].fields[1].value = 'Bot'
      }
      const canViewAudit = guild.members?.get?.(global.bot.user.id)?.permissions?.has?.('viewAuditLog') !== false
      const logs = canViewAudit && typeof guild.getAuditLog === 'function'
        ? await guild.getAuditLog({ limit: 5, actionType: 30 }).catch(() => ({ entries: [], users: [] }))
        : { entries: [], users: [] }
      const entries = Array.isArray(logs?.entries) ? logs.entries : []
      const log = entries.find(e => e.targetID === role.id && isRecentSnowflake(e.id, 3000))
      if (log) {
        const perp = log.user
        if (!perp) return await send(guildRoleCreateEvent)
        guildRoleCreateEvent.embeds[0].fields[2].value = `\`\`\`ini\nロール = ${role.id}\n実行者 = ${perp.id}\`\`\``
        // Its own field, before the IDs: it used to replace the role's kind (種類).
        if (log.reason) guildRoleCreateEvent.embeds[0].fields.splice(2, 0, { name: '理由', value: log.reason })
        guildRoleCreateEvent.embeds[0].author = {
          name: `${perp.username}#${perp.discriminator}`,
          icon_url: perp.avatarURL
        }
        await send(guildRoleCreateEvent)
      } else {
        await send(guildRoleCreateEvent)
      }
    } else {
      guildRoleCreateEvent.embeds[0].fields[1].value = 'Bot'
      guildRoleCreateEvent.embeds[0].fields[2] = {
        name: 'ID',
        value: `\`\`\`ini\nロール = ${role.id}\n実行者 = 招待による自動作成\`\`\``
      }
      await send(guildRoleCreateEvent)
    }
  }
}
