const cluster = require('cluster')
const checkForMissingSettings = require('../utils/recoverSettings')
const prune = require('../../miscellaneous/prune')
const youtubeSync = require('../modules/youtubeSync')
const embeddingIndexer = require('../modules/embeddingIndexer')
const liveWatcher = require('../modules/liveWatcher')
const { saveGuildDetails } = require('../../db/interfaces/postgres/update')

let failedHealthCheckCount = 0

module.exports = {
  name: 'ready',
  type: 'once',
  handle: async () => {
    global.logger.info(`Worker instance hosting ${cluster.worker.rangeForShard} on id ${cluster.worker.id} is now ready to serve requests. This shard or shard range has ${global.bot.guilds.size} guilds and ${global.bot.users.size} users cached.`)
    global.webhook.generic(`Worker instance hosting ${cluster.worker.rangeForShard} on id ${cluster.worker.id} is now ready to serve requests. This shard or shard range has ${global.bot.guilds.size} guilds and ${global.bot.users.size} users cached.`)

    const hasShardZero = Boolean(global.bot.shards.find(s => s.id === 0))
    if (hasShardZero) { // only check for missing settings once
      await checkForMissingSettings()
      await require('../utils/syncSlashCommands').syncGlobalSlashCommands()
      prune.startScheduler() // one worker owns the sweep so shards don't duplicate the delete
      embeddingIndexer.startIndexer() // the same worker embeds videos and messages for every server
      require('../modules/summaryBatch').startBatchWatcher() // ...and watches the video summary batches (/youtube summarize)
      require('../modules/wikiKnowledge').startWiki() // ...and reads the community wiki (WIKI_URLS)
      require('../modules/twitterKnowledge').startTwitter() // ...and the streamer's X posts (TWITTER_ACCOUNTS)
      require('../modules/twitchSync').startTwitch() // ...and the archives of the Twitch channels (TWITCH_CHANNELS)
      require('../modules/steamSync').startSteam() // ...and the games and reviews of the Steam accounts (STEAM_ACCOUNTS)
      require('../modules/streamerStyle').startStyle() // ...and synthesizes the streamer's speaking-style profile
      // ...and, once, finds the channel of messages stored before channels were recorded.
      require('../../miscellaneous/backfillChannels').startBackfill()
    }
    // Every worker warms its L1 speaking-style cache from Redis/Postgres and checks uncensored fallback.
    require('../modules/streamerStyle').warmCache()
    require('../modules/eventDrafter').startUncensoredCheck({ notifyWebhook: hasShardZero })
    // Every worker keeps the details of the servers it hosts current (member counts change hourly enough).
    const saveDetails = () => Promise.all([...global.bot.guilds.values()].map(g => saveGuildDetails(g)))
      .catch(e => global.logger.warn(`Could not save server details: ${e.message}`))
    saveDetails()
    setInterval(saveDetails, 60 * 60 * 1000)
    // ...and describes their emojis, in the background.
    require('../modules/emojiDescriber').startDescriber()
    // The worker hosting the owner's servers reads the streamer's past messages there.
    require('../modules/discordKnowledge').startDiscordKnowledge()
    // Every worker reads back the past messages of the servers it hosts that keep messages.
    require('../modules/historyBackfill').startHistoryBackfill()
    // Every worker learns what the servers it hosts are like (SERVER_LORE=true).
    require('../modules/serverLore').startServerLore()
    // Every worker checks the servers it hosts for new YouTube videos.
    youtubeSync.startAutoSync()
    // ...and follows their streams, for those that turned stream events on.
    liveWatcher.startWatcher()
    // Every worker syncs its hosted servers' BAN lists / Audit Log bans into Postgres for cross-server checks.
    require('../modules/crossServerBan').startBanSync()
    // Every worker scans hosted servers for members wearing watched server tags (with randomized delay before role assignment).
    require('../modules/serverTagGuard').startStartupScan()
    setInterval(() => {
      if (global.bot.shards.filter(shard => shard.latency === Infinity && shard.status === 'disconnected').length !== 0) {
        failedHealthCheckCount++
        global.logger.warn(`[${cluster.worker.rangeForShard}] Found disconnected shards ${global.bot.shards.filter(shard => shard.latency === Infinity && shard.status === 'disconnected').map(s => s.id).join(', ')}, failure count is ${failedHealthCheckCount}`)
        if (failedHealthCheckCount >= 5) {
          global.logger.warn(`[${cluster.worker.rangeForShard}] Shard health check failed 5 times in a row, hard resetting shards`)
          global.webhook.error(`[${cluster.worker.rangeForShard}] Shard health check failed 5 times in a row, hard resetting shards`)
          failedHealthCheckCount = 0
          global.bot.shards.forEach(shard => {
            shard.hardReset()
            shard.connect()
          })
        }
      } else if (failedHealthCheckCount > 0) {
        failedHealthCheckCount--
      }
    }, 1000 * 60)
  }
}
