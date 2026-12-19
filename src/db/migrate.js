// Database migrations: the files in ./migrations, applied in the order of their number, each once,
// each in its own transaction. schema_migrations records what has been applied. The master process
// runs them at startup before any worker starts (and `npm run migrate` runs them by hand), under an
// advisory lock so two processes never apply the same migration at once.
//
// A migration is NNN_name.sql, or NNN_name.js exporting async (client) => {} for changes SQL alone
// can't make (such as re-encrypting stored data). Applied migrations are never edited: a change to
// the schema is a new file.
const fs = require('fs')
const path = require('path')

const DIR = path.join(__dirname, 'migrations')
// Any constant shared by every process of this bot: pg_advisory_lock takes a bigint.
const LOCK_ID = 7267701

function migrationFiles (dir = DIR) {
  return fs.readdirSync(dir)
    .map(file => ({ file, match: file.match(/^(\d+)_(.+)\.(sql|js)$/) }))
    .filter(f => f.match)
    .map(({ file, match }) => ({ version: Number(match[1]), name: match[2], file: path.join(dir, file), kind: match[3] }))
    .sort((a, b) => a.version - b.version)
}

async function apply (client, migration) {
  if (migration.kind === 'sql') return client.query(fs.readFileSync(migration.file, 'utf8'))
  return require(migration.file)(client)
}

const TRANSIENT_MIGRATE_ERROR = /Connection terminated|ETIMEDOUT|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|timeout exceeded|starting up|recovery mode|57P03/i
const MAX_MIGRATE_ATTEMPTS = 6
const STALE_LOCK_AGE_SEC = 600
const IDLE_IN_TX_LOCK_AGE_SEC = 60
const LOCK_RETRY_WAIT_MS = 2000

async function acquireMigrationLock (client, {
  log = () => {},
  staleLockAgeSec = STALE_LOCK_AGE_SEC,
  idleInTxLockAgeSec = IDLE_IN_TX_LOCK_AGE_SEC,
  lockRetryWaitMs = LOCK_RETRY_WAIT_MS
} = {}) {
  const tryLock = async () => {
    const res = await client.query('SELECT pg_try_advisory_lock($1) AS acquired', [LOCK_ID])
    return Boolean(res.rows[0]?.acquired)
  }

  if (await tryLock()) return

  log(`Migration lock (${LOCK_ID}) is held; waiting ${lockRetryWaitMs}ms before inspecting lock holder...`)
  await new Promise(resolve => setTimeout(resolve, lockRetryWaitMs))
  if (await tryLock()) return

  // If a previous pod was terminated mid-migration (e.g. an orphaned idle-in-transaction session),
  // its orphaned PostgreSQL backend can stay alive holding LOCK_ID and block every new pod
  // before the HTTP server starts. Only terminate active queries after 600s (or idle-in-transaction
  // after 60s) so legitimate running index migrations are never killed mid-flight.
  try {
    const { rows } = await client.query(
      `SELECT a.pid, a.usename, current_user AS me, a.state,
              EXTRACT(EPOCH FROM (now() - COALESCE(a.xact_start, a.query_start, a.backend_start)))::int AS age_sec,
              left(COALESCE(a.query, ''), 200) AS query
       FROM pg_locks l
       JOIN pg_stat_activity a ON a.pid = l.pid
       WHERE l.locktype = 'advisory'
         AND l.objsubid = 1
         AND l.classid = (($1::bigint >> 32) & 4294967295)::oid
         AND l.objid = ($1::bigint & 4294967295)::oid
         AND l.granted = true
         AND a.pid <> pg_backend_pid()`,
      [LOCK_ID]
    )
    for (const h of rows) {
      log(`Migration lock holder: pid=${h.pid} user=${h.usename} state=${h.state} age=${h.age_sec}s query=${JSON.stringify(h.query)}`)
      const sameUser = h.usename === h.me
      const ageSec = Number(h.age_sec) || 0
      const isStale = ageSec >= staleLockAgeSec ||
        (h.state === 'idle in transaction' && ageSec >= idleInTxLockAgeSec)
      if (sameUser && isStale) {
        log(`Terminating stale migration lock holder pid=${h.pid}...`)
        await client.query('SELECT pg_terminate_backend($1)', [h.pid])
      }
    }
  } catch (err) {
    log(`Could not inspect/terminate migration lock holder: ${err.message}`)
  }

  for (let i = 0; i < 20; i++) {
    await new Promise(resolve => setTimeout(resolve, 500))
    if (await tryLock()) {
      log('Acquired migration lock after clearing stale session')
      return
    }
  }

  log('Still waiting for migration lock...')
  await client.query('SELECT pg_advisory_lock($1)', [LOCK_ID])
}

// Applies what has not been applied yet. Resolves to the migrations applied.
async function migrate ({
  pool = require('./clients/postgres'),
  dir = DIR,
  log = () => {},
  retryDelayMs = 3000,
  staleLockAgeSec = STALE_LOCK_AGE_SEC,
  lockRetryWaitMs = LOCK_RETRY_WAIT_MS
} = {}) {
  const allApplied = []
  for (let attempt = 1; attempt <= MAX_MIGRATE_ATTEMPTS; attempt++) {
    let client
    let clientBroken = false
    let prevQueryTimeout
    let lockHeld = false
    try {
      client = await pool.getPostgresClient()
      if (client.connectionParameters && 'query_timeout' in client.connectionParameters) {
        prevQueryTimeout = client.connectionParameters.query_timeout
        client.connectionParameters.query_timeout = 0
      }
      if (typeof client.on === 'function' && !client._hasRoboPoliceErrorHandler) {
        client._hasRoboPoliceErrorHandler = true
        client.on('error', () => { clientBroken = true })
      }
      await client.query('SET statement_timeout = 0')
      await acquireMigrationLock(client, { log, staleLockAgeSec, lockRetryWaitMs })
      lockHeld = true
      // Index builds one process at a time and within 32 MB of maintenance memory: a parallel build
      // shares its memory through /dev/shm (64 MB on Railway), and an unbounded HNSW build can
      // exceed the Postgres container's RAM and trigger the OOM killer.
      await client.query('SET max_parallel_maintenance_workers = 0')
      await client.query("SET maintenance_work_mem = '32MB'")
      await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`)
      const applied = new Set((await client.query('SELECT version FROM schema_migrations')).rows.map(r => r.version))
      const pending = migrationFiles(dir).filter(m => !applied.has(m.version))
      for (const migration of pending) {
        log(`Applying migration ${migration.version} ${migration.name}`)
        try {
          await client.query('BEGIN')
          await apply(client, migration)
          await client.query('INSERT INTO schema_migrations (version, name) VALUES ($1, $2)', [migration.version, migration.name])
          await client.query('COMMIT')
        } catch (e) {
          await client.query('ROLLBACK').catch(() => { clientBroken = true })
          throw new Error(`Migration ${migration.version} ${migration.name} failed: ${e.message}`)
        }
        allApplied.push(migration)
      }
      if (pending.length === 0) log(`Schema up to date (${applied.size} migrations)`)
      return allApplied
    } catch (e) {
      clientBroken = true
      const errText = `${e?.code || ''} ${e?.message || e || ''}`
      if (attempt < MAX_MIGRATE_ATTEMPTS && TRANSIENT_MIGRATE_ERROR.test(errText)) {
        log(`Database connection failed during startup migration (${e.message || e}); retrying (${attempt}/${MAX_MIGRATE_ATTEMPTS})`)
        await new Promise(resolve => setTimeout(resolve, retryDelayMs * attempt))
        continue
      }
      throw e
    } finally {
      if (client) {
        if (client.connectionParameters && prevQueryTimeout !== undefined) {
          client.connectionParameters.query_timeout = prevQueryTimeout
        }
        if (!clientBroken) {
          await client.query('RESET maintenance_work_mem').catch(() => { clientBroken = true })
          await client.query('RESET max_parallel_maintenance_workers').catch(() => { clientBroken = true })
          if (lockHeld) {
            await client.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => { clientBroken = true })
          }
          await client.query('RESET statement_timeout').catch(() => { clientBroken = true })
        }
        client.release(clientBroken ? new Error('Migration client closed after error') : undefined)
      }
    }
  }
  return allApplied
}

module.exports = { migrate, migrationFiles, LOCK_ID, acquireMigrationLock, STALE_LOCK_AGE_SEC, IDLE_IN_TX_LOCK_AGE_SEC }

if (require.main === module) {
  require('dotenv').config()
  const { loadSecrets } = require('../miscellaneous/secrets')
  loadSecrets()
    .then(async () => {
      const pool = require('./clients/postgres')
      try {
        const done = await migrate({ pool, log: console.log })
        console.log(done.length ? `Applied ${done.length} migration(s).` : 'The database is up to date.')
      } finally {
        await pool.end()
      }
      process.exit(0)
    })
    .catch(e => {
      console.error(e.message)
      process.exit(1)
    })
}
