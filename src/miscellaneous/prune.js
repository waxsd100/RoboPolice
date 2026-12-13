require('dotenv').config()

const { getRetentionDays } = require('../bot/utils/retention')
const { loadSecrets } = require('./secrets')

let _pool = null
function getPool () {
  if (!_pool) _pool = require('../db/clients/postgres')
  return _pool
}

// Deletes message rows past the retention window promised in the Privacy Policy and in /clearmydata.
//
// Two ways to run it, pick one (running both is harmless, just redundant):
//   - In-process: the bot schedules this itself on the worker owning shard 0. This is the default.
//   - External CronJob: run `node src/miscellaneous/prune.js` on a schedule with the same PG*
//     variables, and set PRUNE_EXTERNAL=true on the bot service so it stops scheduling its own sweep.
//
// Deletion is batched: on a busy server the first run can face millions of rows, and one unbounded
// DELETE would hold a long transaction open and bloat the table.

const BATCH_SIZE = 5000
const MAX_BATCHES_PER_RUN = 200 // 1M rows per run; a backlog drains over a few runs
const SWEEP_INTERVAL_MS = 1000 * 60 * 60

let sweeping = false

async function prune () {
  const days = getRetentionDays()
  // No MESSAGE_HISTORY_DAYS configured means retention is unlimited by design, not an error: a
  // deployment can deliberately keep messages forever. Prune nothing rather than failing, so an
  // external cron job (or a direct `node prune.js`) run without it set is a clean no-op, not a
  // recurring failure.
  if (!days) return { deleted: 0, mentionLogsDeleted: 0, altSnapshotsDeleted: 0, days: null }
  const pool = getPool()
  let deleted = 0
  for (let i = 0; i < MAX_BATCHES_PER_RUN; i++) {
    const res = await pool.query(
      'DELETE FROM messages WHERE id IN (SELECT id FROM messages WHERE ts < NOW() - ($1::int * INTERVAL \'1 day\') LIMIT $2)',
      [days, BATCH_SIZE]
    )
    deleted += res.rowCount
    if (res.rowCount < BATCH_SIZE) break
  }
  let mentionLogsDeleted = 0
  for (let i = 0; i < MAX_BATCHES_PER_RUN; i++) {
    const res = await pool.query(
      'DELETE FROM mention_logs WHERE id IN (SELECT id FROM mention_logs WHERE created_at < NOW() - ($1::int * INTERVAL \'1 day\') LIMIT $2)',
      [days, BATCH_SIZE]
    )
    mentionLogsDeleted += res.rowCount
    if (res.rowCount < BATCH_SIZE) break
  }
  // System instructions no AI call of a kept mention points at any more.
  if (mentionLogsDeleted) {
    await pool.query('DELETE FROM mention_ai_systems s WHERE NOT EXISTS (SELECT 1 FROM mention_ai_calls a WHERE a.system_hash = s.hash)')
  }
  let altSnapshotsDeleted = 0
  try {
    for (let i = 0; i < MAX_BATCHES_PER_RUN; i++) {
      const res = await pool.query(
        'DELETE FROM alt_message_snapshots WHERE id IN (SELECT id FROM alt_message_snapshots WHERE event_ts < NOW() - ($1::int * INTERVAL \'1 day\') LIMIT $2)',
        [days, BATCH_SIZE]
      )
      altSnapshotsDeleted += res.rowCount
      if (res.rowCount < BATCH_SIZE) break
    }
  } catch (_) {}
  return { deleted, mentionLogsDeleted, altSnapshotsDeleted, days }
}

async function sweep () {
  if (sweeping) return
  sweeping = true
  try {
    const { deleted, mentionLogsDeleted, altSnapshotsDeleted, days } = await prune()
    if (deleted > 0 || mentionLogsDeleted > 0 || altSnapshotsDeleted > 0) {
      const msg = `[PRUNE]: Deleted ${deleted.toLocaleString()} message rows, ${mentionLogsDeleted.toLocaleString()} mention_logs rows, and ${altSnapshotsDeleted.toLocaleString()} alt_message_snapshots rows older than ${days} days.`
      global.logger.info(msg)
      global.webhook.generic(msg)
    }
  } catch (e) {
    global.logger.error(`[PRUNE]: Sweep failed: ${e.message}`)
  } finally {
    sweeping = false
  }
}

function startScheduler () {
  if (process.env.PRUNE_EXTERNAL === 'true') {
    global.logger.info('[PRUNE]: PRUNE_EXTERNAL is set, leaving retention to the external cron job.')
    return
  }
  const days = getRetentionDays()
  if (!days) {
    global.logger.startup('[PRUNE]: MESSAGE_HISTORY_DAYS is not set. Message retention is unlimited: nothing will be pruned. Set it (and update the Privacy Policy / /clearmydata to match) if messages should expire.')
    return
  }
  global.logger.startup(`[PRUNE]: Message retention is ${days} days, sweeping every ${SWEEP_INTERVAL_MS / 60000} minutes.`)
  sweep()
  setInterval(sweep, SWEEP_INTERVAL_MS)
}

async function main () {
  await loadSecrets()
  const pool = getPool()
  let exitCode = 0
  try {
    const { deleted, mentionLogsDeleted, altSnapshotsDeleted, days } = await prune()
    if (days === null) {
      console.log('[PRUNE]: MESSAGE_HISTORY_DAYS is not set. Message retention is unlimited: nothing to prune.')
    } else {
      console.log(`[PRUNE]: Deleted ${deleted.toLocaleString()} message rows, ${mentionLogsDeleted.toLocaleString()} mention_logs rows, and ${altSnapshotsDeleted.toLocaleString()} alt_message_snapshots rows older than ${days} days.`)
    }
  } catch (e) {
    console.error(`[PRUNE]: ${e.message}`)
    exitCode = 1
  } finally {
    await pool.end().catch(() => {})
  }
  process.exit(exitCode)
}

if (require.main === module) {
  main().catch(e => {
    console.error(`[PRUNE]: ${e.message}`)
    process.exit(1)
  })
}

module.exports = { prune, startScheduler, getRetentionDays }
