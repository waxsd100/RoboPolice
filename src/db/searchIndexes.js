// Builds heavy message/snapshot search indexes asynchronously via CREATE INDEX CONCURRENTLY
// after startup so large `messages` tables never block the HTTP server (preventing 502s) or
// Discord workers. Also exposes `isBigramIndexReady(table)` so queries only emit
// `robopolice_bigrams(content) @> ...` once the backing GIN index is valid (`indisvalid = true`).
const pool = require('./clients/postgres')

// Distinct advisory lock ID from migrate.js (7267701).
const INDEX_LOCK_ID = 7267702
const NOT_READY_CACHE_TTL_MS = 30 * 1000

// Built fastest-first so immediate wins (snapshots + guild_ts B-tree) land within seconds
// while the larger messages bigram GIN index finishes cleanly in the background.
const SEARCH_INDEXES = Object.freeze([
  {
    name: 'alt_message_snapshots_event_ts',
    table: 'alt_message_snapshots',
    createSql: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS alt_message_snapshots_event_ts ON alt_message_snapshots (event_ts DESC, id DESC)'
  },
  {
    name: 'alt_message_snapshots_content_bigrams',
    table: 'alt_message_snapshots',
    createSql: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS alt_message_snapshots_content_bigrams ON alt_message_snapshots USING gin (robopolice_bigrams(content))'
  },
  {
    name: 'messages_guild_ts',
    table: 'messages',
    createSql: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_guild_ts ON messages (guild_id, ts DESC)'
  },
  {
    name: 'messages_content_bigrams',
    table: 'messages',
    createSql: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_content_bigrams ON messages USING gin (robopolice_bigrams(content))'
  }
])

const BIGRAM_INDEX_BY_TABLE = Object.freeze({
  messages: 'messages_content_bigrams',
  alt_message_snapshots: 'alt_message_snapshots_content_bigrams'
})

// indexName -> { ready: boolean, checkedAt: number }
const readyCache = new Map()
let activeBuildPromise = null

async function inspectIndexState (queryable, indexName) {
  const { rows } = await queryable.query(
    `SELECT i.indisvalid, i.indisready
     FROM pg_class c
     JOIN pg_index i ON i.indexrelid = c.oid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = $1`,
    [indexName]
  )
  if (!rows.length) return { exists: false, valid: false }
  return { exists: true, valid: Boolean(rows[0].indisvalid && rows[0].indisready) }
}

async function isBigramIndexReady (tableName, { poolImpl = pool, forceRefresh = false, now = Date.now() } = {}) {
  const indexName = BIGRAM_INDEX_BY_TABLE[tableName]
  if (!indexName) return false

  const cached = readyCache.get(indexName)
  if (!forceRefresh && cached) {
    if (cached.ready) return true
    if ((now - cached.checkedAt) < NOT_READY_CACHE_TTL_MS) return false
  }

  try {
    const state = await inspectIndexState(poolImpl, indexName)
    readyCache.set(indexName, { ready: state.valid, checkedAt: now })
    return state.valid
  } catch (_) {
    // Fail open to plain ILIKE if catalog lookup fails transiently.
    return false
  }
}

async function ensureSearchIndexes ({ poolImpl = pool, log = () => {}, warn = () => {} } = {}) {
  let client
  let clientBroken = false
  let prevQueryTimeout
  let lockHeld = false
  const built = []
  const skipped = []

  try {
    client = await poolImpl.getPostgresClient()
    if (client.connectionParameters && 'query_timeout' in client.connectionParameters) {
      prevQueryTimeout = client.connectionParameters.query_timeout
      client.connectionParameters.query_timeout = 0
    }
    if (typeof client.on === 'function' && !client._hasRoboPoliceSearchIdxErrorHandler) {
      client._hasRoboPoliceSearchIdxErrorHandler = true
      client.on('error', () => { clientBroken = true })
    }

    await client.query('SET statement_timeout = 0')
    const lockRes = await client.query('SELECT pg_try_advisory_lock($1) AS acquired', [INDEX_LOCK_ID])
    if (!lockRes.rows[0]?.acquired) {
      log('Another process is already building search indexes; skipping')
      return { acquired: false, built, skipped }
    }
    lockHeld = true

    // Keep memory bounded like migrate.js so Cloud SQL / small Postgres instances never OOM.
    await client.query('SET max_parallel_maintenance_workers = 0')
    await client.query("SET maintenance_work_mem = '32MB'")

    const tablesToAnalyze = new Set()
    for (const idx of SEARCH_INDEXES) {
      const state = await inspectIndexState(client, idx.name)
      if (state.valid) {
        readyCache.set(idx.name, { ready: true, checkedAt: Date.now() })
        skipped.push(idx.name)
        continue
      }

      if (state.exists) {
        warn(`Dropping invalid interrupted index ${idx.name} before rebuild`)
        await client.query(`DROP INDEX CONCURRENTLY IF EXISTS "${idx.name}"`)
      }

      const startedAt = Date.now()
      log(`Building ${idx.name} concurrently...`)
      await client.query(idx.createSql)
      const sec = ((Date.now() - startedAt) / 1000).toFixed(1)
      readyCache.set(idx.name, { ready: true, checkedAt: Date.now() })
      built.push(idx.name)
      tablesToAnalyze.add(idx.table)
      log(`Built ${idx.name} in ${sec}s`)
    }

    for (const table of tablesToAnalyze) {
      log(`Analyzing ${table} to refresh index statistics...`)
      await client.query(`ANALYZE ${table}`)
    }

    return { acquired: true, built, skipped }
  } catch (err) {
    clientBroken = true
    warn(`Background search index build interrupted: ${err.message}`)
    throw err
  } finally {
    if (client) {
      if (client.connectionParameters && prevQueryTimeout !== undefined) {
        client.connectionParameters.query_timeout = prevQueryTimeout
      }
      if (!clientBroken) {
        await client.query('RESET maintenance_work_mem').catch(() => { clientBroken = true })
        await client.query('RESET max_parallel_maintenance_workers').catch(() => { clientBroken = true })
        if (lockHeld) {
          await client.query('SELECT pg_advisory_unlock($1)', [INDEX_LOCK_ID]).catch(() => { clientBroken = true })
        }
        await client.query('RESET statement_timeout').catch(() => { clientBroken = true })
      }
      client.release(clientBroken ? new Error('Search index builder client closed after error') : undefined)
    }
  }
}

function ensureSearchIndexesInBackground (opts = {}) {
  if (activeBuildPromise) return activeBuildPromise
  activeBuildPromise = ensureSearchIndexes(opts)
    .catch(() => null)
    .finally(() => { activeBuildPromise = null })
  return activeBuildPromise
}

function resetCacheForTest () {
  readyCache.clear()
  activeBuildPromise = null
}

module.exports = {
  SEARCH_INDEXES,
  BIGRAM_INDEX_BY_TABLE,
  INDEX_LOCK_ID,
  isBigramIndexReady,
  ensureSearchIndexes,
  ensureSearchIndexesInBackground,
  resetCacheForTest
}
