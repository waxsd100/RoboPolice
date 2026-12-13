const cluster = require('cluster')
const addListeners = require('./src/miscellaneous/workerlistener')

if (!cluster.isWorker && !process.env.BOT_TOKEN) {
  require('dotenv').config()
}

async function init () {
  try {
    const res = await fetch('https://discord.com/api/gateway/bot', {
      headers: { Authorization: `Bot ${process.env.BOT_TOKEN}` },
      signal: AbortSignal.timeout(30000)
    })
    if (!res.ok) {
      throw new Error(`Discord /gateway/bot returned HTTP ${res.status}`)
    }
    const body = await res.json()
    const totalShards = body?.shards // get recommended shard count
    if (!Number.isInteger(totalShards) || totalShards < 1) {
      throw new Error('Invalid /gateway/bot response: missing shard count')
    }
    const coreCount = require('os').cpus().length
    const shardsPerWorker = coreCount > totalShards ? 1 : Math.ceil(totalShards / coreCount) + 2
    const workerCount = Math.ceil(totalShards / shardsPerWorker)
    global.webhook.generic(`Shard manager is booting up. Discord recommends ${totalShards} shards. With the core count being ${coreCount}, there will be ${shardsPerWorker} shards per worker, and ${workerCount} workers.`)
    global.logger.startup(`[SHARDER]: TOTAL SHARDS: ${totalShards}\nCore count: ${coreCount}\nShards per worker: ${shardsPerWorker}\nWorker count: ${workerCount}`)
    for (let i = 0; i < workerCount; i++) {
      const shardStart = i * shardsPerWorker
      let shardEnd = ((i + 1) * shardsPerWorker) - 1
      if (shardEnd > totalShards - 1) shardEnd = totalShards - 1
      const rangeForShard = shardStart === shardEnd
        ? `shard ${shardStart}`
        : `shards ${shardStart}-${shardEnd}`
      const worker = cluster.fork()
      Object.assign(worker, { type: 'bot', shardStart, shardEnd, rangeForShard, totalShards })
      addListeners(worker)
    }
  } catch (err) {
    console.error('[SHARDER]: Failed to initialize Discord gateway shards:', err)
    process.exit(1)
  }
}

init()
