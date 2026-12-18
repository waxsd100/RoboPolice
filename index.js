global.cluster = require('cluster')
if (global.cluster.isMaster) {
  require('dotenv').config()
}
global.logger = require('./src/miscellaneous/logger')
global.webhook = require('./src/miscellaneous/webhooklogger')
const { loadSecrets } = require('./src/miscellaneous/secrets')

if (global.cluster.isMaster) {
  // Workers inherit the environment when forked, so only the master reads Secret Manager.
  // Workers start only once the database schema is current.
  loadSecrets().then(async () => {
    global.logger.startup('[DB]: Checking database migrations...')
    const applied = await require('./src/db/migrate').migrate({ log: m => global.logger.startup(`[DB]: ${m}`) })
    if (applied.length) global.logger.startup(`[DB]: Applied ${applied.length} migration(s)`)
    global.logger.startup('Master node init')
    require('./primary')
    // Web dashboard + YouTube WebSub share the master HTTP server (Cloudflare Access guards `/` and `/api/*`).
    require('./src/web/server').start()
    // Build heavy message search indexes asynchronously (CREATE INDEX CONCURRENTLY) so startup never blocks HTTP/Discord.
    require('./src/db/searchIndexes').ensureSearchIndexesInBackground({
      log: m => global.logger.startup(`[DB-INDEX]: ${m}`),
      warn: m => global.logger.warn(`[DB-INDEX]: ${m}`)
    })
  }).catch(e => {
    console.error(`[STARTUP]: ${e.message}`)
    process.exit(1)
  })
} else {
  require('./replica')
}
