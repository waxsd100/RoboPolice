const send = require('../modules/webhooksender')
const { User } = require('eris')
const altDetector = require('../modules/altDetector')
const { isRecentSnowflake } = require('../utils/snowflake')

function formatElapsedJa (timestampMs) {
  const diffHours = Math.max(0, Math.floor(Math.abs(Date.now() - timestampMs) / 3600000))
  const days = Math.floor(diffHours / 24)
  const hours = diffHours % 24
  return `${days} 日と ${hours} 時間前`
}

module.exports = {
  name: 'guildMemberRemove',
  type: 'on',
  handle: async (guild, member) => {
    if (!guild || !member) return
    if (!member.roles) {
      member = new User({ id: member.id, ...member.user }, global.bot)
    }
    const roles = []
    if (Array.isArray(member.roles)) {
      member.roles.forEach(roleID => {
        const role = guild.roles?.get?.(roleID)
        if (role) roles.push(role)
      })
    }
    const rolesField = {
      name: 'ロール',
      value: roles.length === 0 ? 'なし' : roles.map(r => r.name).join(', ')
    }
    if (!rolesField.value) rolesField.value = 'なし'
    const event = {
      guildID: guild.id,
      eventName: 'guildMemberRemove'
    }
    const canViewAuditLog = guild.members?.get?.(global.bot.user.id)?.permissions?.has?.('viewAuditLog') !== false
    const logs = canViewAuditLog
      ? await guild.getAuditLog({ limit: 5, actionType: 20 }).catch(() => ({ entries: [], users: [] }))
      : { entries: [], users: [] }
    let log
    if (logs && Array.isArray(logs.entries) && logs.entries.length !== 0) {
      log = logs.entries.find(e => e?.targetID === member.id && isRecentSnowflake(e.id, 3000))
    }
    if (log && log.user) {
      const user = log.user
      event.eventName = 'guildMemberKick'
      event.embeds = [{
        author: {
          name: `${member.username}#${member.discriminator} ${member.nick ? `(${member.nick})` : ''}`,
          icon_url: member.avatarURL
        },
        color: 16711680,
        description: `${member.username}#${member.discriminator} ${member.nick ? `(${member.nick})` : ''} がキックされました`,
        fields: [{
          name: 'ユーザー情報',
          value: `${member.username}#${member.discriminator} (${member.id}) ${member.mention} ${member.bot ? '\nBOTです' : ''}`
        }],
        footer: {
          text: `${user.username}#${user.discriminator}`,
          icon_url: user.avatarURL
        }
      }]
      if (member.roles) {
        event.embeds[0].fields.push(rolesField, {
          name: '参加日時',
          value: `<t:${Math.round(member.joinedAt / 1000)}:F> (${formatElapsedJa(member.joinedAt)})`
        })
      }
      event.embeds[0].fields.push({
        name: '作成日時',
        value: `<t:${Math.round(member.createdAt / 1000)}:F> (${formatElapsedJa(member.createdAt)})`
      }, {
        name: '理由',
        value: log.reason ? log.reason : '理由なし'
      }, {
        name: 'ID',
        value: `\`\`\`ini\nユーザー = ${member.id}\n実行者 = ${user.id}\`\`\``
      })
      altDetector.onMemberLeave(guild, member, { kicked: true, reason: log.reason || null }).catch(e => {
        global.logger?.warn(`[ALT]: onMemberLeave(kick) failed in ${guild.id}: ${e.message}`)
      })
      return send(event)
    } else {
      // TODO: redo purge audit log stuff eventually (update: copy from patron bot eventually)
      event.embeds = [{
        author: {
          name: `${member.username}#${member.discriminator}`,
          icon_url: member.avatarURL
        },
        color: 16711680,
        description: `${member.username}#${member.discriminator} がサーバーから退出しました`,
        fields: [{
          name: 'ユーザー情報',
          value: `${member.username}#${member.discriminator} (${member.id}) ${member.mention} ${member.bot ? '\nBOTです' : ''}`
        }]
      }]
      if (member.roles) {
        event.embeds[0].fields.push(rolesField, {
          name: '参加日時',
          value: `<t:${Math.round(member.joinedAt / 1000)}:F> (<t:${Math.round(member.joinedAt / 1000)}:R>)`
        })
      }
      event.embeds[0].fields.push({
        name: '作成日時',
        value: `<t:${Math.round(member.createdAt / 1000)}:F> (<t:${Math.round(member.createdAt / 1000)}:R>)`
      }, {
        name: 'ID',
        value: `\`\`\`ini\nユーザー = ${member.id}\`\`\``
      })
      altDetector.onMemberLeave(guild, member, { kicked: false }).catch(e => {
        global.logger?.warn(`[ALT]: onMemberLeave failed in ${guild.id}: ${e.message}`)
      })
      return send(event)
    }
  }
}
