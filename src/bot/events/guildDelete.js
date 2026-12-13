const deleteGuild = require('../../db/interfaces/postgres/delete').deleteGuild
const { deleteGuildYouTube } = require('../../db/interfaces/postgres/youtube')

module.exports = {
  name: 'guildDelete',
  type: 'on',
  handle: async guild => {
    if (!guild?.id) return
    if (global.bot?.guildSettingsCache) delete global.bot.guildSettingsCache[guild.id]
    await deleteGuild(guild.id)
    await deleteGuildYouTube(guild.id)
  }
}
