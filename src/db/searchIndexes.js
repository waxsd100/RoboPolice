// Builds heavy message/snapshot search indexes asynchronously via CREATE INDEX CONCURRENTLY
// after startup so large `messages` tables never block the HTTP server (preventing 502s) or
// Discord workers.
//
// Build priority is fastest-impact-first with pure-C indexes ahead of SQL expression indexes:
//   1. B-tree indexes (`alt_message_snapshots_event_ts`, `messages_guild_ts`) — seconds.
//   2. Pure-C `pg_bigm` GIN if available on the Postgres server (5x faster build than SQL
//      bigrams and accelerates 1-char, 2-char CJK like "ロリ", and 3+-char searches).
//   3. Otherwise pure-C `pg_trgm` GIN first (trusted contrib, always available on Cloud SQL
//      and Docker PG; 5x faster build, accelerates all >=3-char searches within minutes),
//      followed by the pure-SQL 2-gram GIN (`robopolice_bigrams`) for 2-char CJK terms.
//
// Also exposes cached readiness + live `pg_stat_progress_create_index` status so queries
// select the fastest valid index automatically and the Web UI can display build progress.
const pool = require('./clients/postgres')

// Distinct advisory lock ID from migrate.js (7267701).
const INDEX_LOCK_ID = 7267702
const NOT_READY_CACHE_TTL_MS = 30 * 1000
const STATUS_CACHE_TTL_MS = 5 * 1000
const DEFAULT_INDEX_WORK_MEM = '128MB'
const WORK_MEM_RE = /^\d+(?:kB|MB|GB)$/

const BASE_INDEXES = Object.freeze([
  {
    name: 'alt_message_snapshots_event_ts',
    table: 'alt_message_snapshots',
    createSql: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS alt_message_snapshots_event_ts ON alt_message_snapshots (event_ts DESC, id DESC)'
  },
  {
    name: 'messages_guild_ts',
    table: 'messages',
    createSql: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_guild_ts ON messages (guild_id, ts DESC)'
  }
])

const PG_BIGM_INDEXES = Object.freeze([
  {
    name: 'alt_message_snapshots_content_bigm',
    table: 'alt_message_snapshots',
    createSql: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS alt_message_snapshots_content_bigm ON alt_message_snapshots USING gin (lower(content) gin_bigm_ops)'
  },
  {
    name: 'messages_content_bigm',
    table: 'messages',
    createSql: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_content_bigm ON messages USING gin (lower(content) gin_bigm_ops)'
  }
])

const PG_TRGM_INDEXES = Object.freeze([
  {
    name: 'messages_content_trgm',
    table: 'messages',
    createSql: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_content_trgm ON messages USING gin (content gin_trgm_ops)'
  },
  {
    name: 'alt_message_snapshots_content_trgm',
    table: 'alt_message_snapshots',
    createSql: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS alt_message_snapshots_content_trgm ON alt_message_snapshots USING gin (content gin_trgm_ops)'
  }
])

const SQL_BIGRAM_INDEXES = Object.freeze([
  {
    name: 'alt_message_snapshots_content_bigrams',
    table: 'alt_message_snapshots',
    createSql: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS alt_message_snapshots_content_bigrams ON alt_message_snapshots USING gin (robopolice_bigrams(content))'
  },
  {
    name: 'messages_content_bigrams',
    table: 'messages',
    createSql: 'CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_content_bigrams ON messages USING gin (robopolice_bigrams(content))'
  }
])

// Retained for callers/tests inspecting the canonical SQL index list.
const SEARCH_INDEXES = Object.freeze([
  ...BASE_INDEXES,
  ...SQL_BIGRAM_INDEXES
])

const TEXT_INDEXES_BY_TABLE = Object.freeze({
  messages: [
    { mode: 'pg_bigm', name: 'messages_content_bigm' },
    { mode: 'bigrams', name: 'messages_content_bigrams' },
    { mode: 'trgm', name: 'messages_content_trgm' }
  ],
  alt_message_snapshots: [
    { mode: 'pg_bigm', name: 'alt_message_snapshots_content_bigm' },
    { mode: 'bigrams', name: 'alt_message_snapshots_content_bigrams' },
    { mode: 'trgm', name: 'alt_message_snapshots_content_trgm' }
  ]
})

const BIGRAM_INDEX_BY_TABLE = Object.freeze({
  messages: 'messages_content_bigrams',
  alt_message_snapshots: 'alt_message_snapshots_content_bigrams'
})

// indexName -> { ready: boolean, checkedAt: number }
const readyCache = new Map()
// tableName -> { mode: string, checkedAt: number }
const modeCache = new Map()
let statusCache = null // { value, checkedAt }
let activeBuildPromise = null
let activeBuildInfo = null // { indexName, table, startedAt }

function resolveIndexWorkMem () {
  const raw = String(process.env.PG_INDEX_WORK_MEM || '').trim()
  return WORK_MEM_RE.test(raw) ? raw : DEFAULT_INDEX_WORK_MEM
}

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

async function inspectIndexesMap (queryable, indexNames) {
  const { rows } = await queryable.query(
    `SELECT c.relname AS name, i.indisvalid, i.indisready
     FROM pg_class c
     JOIN pg_index i ON i.indexrelid = c.oid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])`,
    [indexNames]
  )
  const map = new Map()
  for (const r of rows) {
    map.set(r.name, { exists: true, valid: Boolean(r.indisvalid && r.indisready) })
  }
  return map
}

async function tryEnableExtension (client, extName, log) {
  try {
    await client.query(`CREATE EXTENSION IF NOT EXISTS ${extName}`)
  } catch (_) {
    // Extension may not be available or user may lack privileges; check pg_extension below.
  }
  try {
    const { rows } = await client.query('SELECT 1 FROM pg_extension WHERE extname = $1', [extName])
    if (rows.length > 0) {
      log(`Extension ${extName} is available`)
      return true
    }
  } catch (_) {}
  return false
}

function isFullBigramMode (mode) {
  return mode === 'pg_bigm' || mode === 'bigrams'
}

function hasFastTextIndexForTerm (indexMode, term) {
  const s = String(term || '')
  if (!s) return true
  const len = [...s].length
  if (indexMode === 'pg_bigm') return len >= 1
  if (indexMode === 'bigrams') return len >= 2
  if (indexMode === 'trgm') return len >= 3
  return false
}

async function getTextIndexMode (tableName, { poolImpl = pool, forceRefresh = false, now = Date.now() } = {}) {
  const candidates = TEXT_INDEXES_BY_TABLE[tableName]
  if (!candidates) return 'none'

  const cached = modeCache.get(tableName)
  if (!forceRefresh && cached) {
    if (isFullBigramMode(cached.mode)) return cached.mode
    if ((now - cached.checkedAt) < NOT_READY_CACHE_TTL_MS) return cached.mode
  }

  try {
    const names = candidates.map(c => c.name)
    const states = await inspectIndexesMap(poolImpl, names)
    let resolved = 'none'
    for (const c of candidates) {
      const valid = Boolean(states.get(c.name)?.valid)
      readyCache.set(c.name, { ready: valid, checkedAt: now })
      if (resolved === 'none' && valid) resolved = c.mode
    }
    modeCache.set(tableName, { mode: resolved, checkedAt: now })
    return resolved
  } catch (_) {
    return 'none'
  }
}

async function isBigramIndexReady (tableName, { poolImpl = pool, forceRefresh = false, now = Date.now() } = {}) {
  const indexName = BIGRAM_INDEX_BY_TABLE[tableName]
  if (!indexName) return false

  const cached = readyCache.get(indexName)
  if (!forceRefresh && cached && cached.ready) return true

  const mode = await getTextIndexMode(tableName, { poolImpl, forceRefresh, now })
  return isFullBigramMode(mode)
}

async function getSearchIndexStatus ({ poolImpl = pool, forceRefresh = false, now = Date.now() } = {}) {
  if (!forceRefresh && statusCache && (now - statusCache.checkedAt) < STATUS_CACHE_TTL_MS) {
    return statusCache.value
  }

  const mode = await getTextIndexMode('messages', { poolImpl, forceRefresh, now })
  let guildTsReady = Boolean(readyCache.get('messages_guild_ts')?.ready)
  if (!guildTsReady || forceRefresh) {
    try {
      const st = await inspectIndexState(poolImpl, 'messages_guild_ts')
      guildTsReady = st.valid
      readyCache.set('messages_guild_ts', { ready: st.valid, checkedAt: now })
    } catch (_) {}
  }

  let liveProgress = null
  if (!isFullBigramMode(mode) || !guildTsReady || activeBuildInfo) {
    try {
      const { rows } = await poolImpl.query(
        `SELECT ic.relname AS index_name, tc.relname AS table_name,
                p.phase, p.blocks_done, p.blocks_total, p.tuples_done, p.tuples_total
         FROM pg_stat_progress_create_index p
         LEFT JOIN pg_class ic ON ic.oid = p.index_relid
         LEFT JOIN pg_class tc ON tc.oid = p.relid
         WHERE tc.relname IN ('messages', 'alt_message_snapshots')
         LIMIT 1`
      )
      if (rows.length > 0) {
        const r = rows[0]
        let pct = null
        if (Number(r.blocks_total) > 0) {
          pct = Math.min(99, Math.round((Number(r.blocks_done) / Number(r.blocks_total)) * 100))
        } else if (Number(r.tuples_total) > 0) {
          pct = Math.min(99, Math.round((Number(r.tuples_done) / Number(r.tuples_total)) * 100))
        }
        liveProgress = {
          indexName: r.index_name || activeBuildInfo?.indexName || null,
          table: r.table_name || activeBuildInfo?.table || null,
          phase: r.phase || null,
          progressPct: pct
        }
      }
    } catch (_) {
      // Mock pools or older Postgres builds without pg_stat_progress_create_index.
    }
  }

  const building = Boolean(liveProgress || activeBuildInfo)
  const value = {
    mode,
    ready: isFullBigramMode(mode),
    trgmReady: mode === 'trgm' || isFullBigramMode(mode),
    guildTsReady,
    building,
    buildingIndex: liveProgress?.indexName || activeBuildInfo?.indexName || null,
    phase: liveProgress?.phase || (activeBuildInfo ? 'building index' : null),
    progressPct: liveProgress?.progressPct ?? null
  }
  statusCache = { value, checkedAt: now }
  return value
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

    const workMem = resolveIndexWorkMem()
    await client.query('SET max_parallel_maintenance_workers = 0')
    await client.query(`SET maintenance_work_mem = '${workMem}'`)

    const hasPgBigm = await tryEnableExtension(client, 'pg_bigm', log)
    const hasPgTrgm = hasPgBigm ? false : await tryEnableExtension(client, 'pg_trgm', log)

    const plan = [
      ...BASE_INDEXES,
      ...(hasPgBigm
        ? PG_BIGM_INDEXES
        : [
            ...(hasPgTrgm ? PG_TRGM_INDEXES : []),
            ...SQL_BIGRAM_INDEXES
          ])
    ]

    for (const idx of plan) {
      const state = await inspectIndexState(client, idx.name)
      if (state.valid) {
        readyCache.set(idx.name, { ready: true, checkedAt: Date.now() })
        modeCache.delete(idx.table)
        skipped.push(idx.name)
        continue
      }

      if (state.exists) {
        warn(`Dropping invalid interrupted index ${idx.name} before rebuild`)
        await client.query(`DROP INDEX CONCURRENTLY IF EXISTS "${idx.name}"`)
      }

      const startedAt = Date.now()
      activeBuildInfo = { indexName: idx.name, table: idx.table, startedAt }
      statusCache = null
      log(`Building ${idx.name} concurrently (maintenance_work_mem=${workMem})...`)
      await client.query(idx.createSql)
      const sec = ((Date.now() - startedAt) / 1000).toFixed(1)
      readyCache.set(idx.name, { ready: true, checkedAt: Date.now() })
      modeCache.delete(idx.table)
      statusCache = null
      built.push(idx.name)
      log(`Built ${idx.name} in ${sec}s`)

      // Refresh table statistics immediately after each index so the planner adopts it right away.
      log(`Analyzing ${idx.table} to refresh index statistics...`)
      await client.query(`ANALYZE ${idx.table}`)
    }

    return { acquired: true, built, skipped, hasPgBigm, hasPgTrgm }
  } catch (err) {
    clientBroken = true
    warn(`Background search index build interrupted: ${err.message}`)
    throw err
  } finally {
    activeBuildInfo = null
    statusCache = null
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
  modeCache.clear()
  statusCache = null
  activeBuildPromise = null
  activeBuildInfo = null
}

module.exports = {
  SEARCH_INDEXES,
  BASE_INDEXES,
  PG_BIGM_INDEXES,
  PG_TRGM_INDEXES,
  SQL_BIGRAM_INDEXES,
  BIGRAM_INDEX_BY_TABLE,
  INDEX_LOCK_ID,
  hasFastTextIndexForTerm,
  getTextIndexMode,
  isBigramIndexReady,
  getSearchIndexStatus,
  ensureSearchIndexes,
  ensureSearchIndexesInBackground,
  resetCacheForTest
}
