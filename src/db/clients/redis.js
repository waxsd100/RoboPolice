const Redis = require('ioredis')

function positiveInt (name, fallback, env = process.env) {
  const n = Number(env[name])
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

function buildRedisOptions (env = process.env) {
  const opts = {
    host: env.REDIS_HOST || 'localhost',
    port: env.REDIS_PORT ? parseInt(env.REDIS_PORT, 10) : 6379,
    username: env.REDIS_USER || 'default',
    password: env.REDIS_PASSWORD,
    family: 0,
    // Bound stalled sockets so optional caches/quotas fail open instead of hanging mentions forever.
    connectTimeout: positiveInt('REDIS_CONNECT_TIMEOUT_MS', 5000, env),
    commandTimeout: positiveInt('REDIS_COMMAND_TIMEOUT_MS', 5000, env),
    maxRetriesPerRequest: positiveInt('REDIS_MAX_RETRIES_PER_REQUEST', 2, env)
  }
  if (env.REDIS_TLS === 'true') {
    opts.tls = { rejectUnauthorized: env.REDIS_TLS_REJECT_UNAUTHORIZED !== 'false' }
  }
  return opts
}

const redis = new Redis(buildRedisOptions())
redis.buildRedisOptions = buildRedisOptions

let lastErrorLogAt = 0
redis.on('error', err => {
  const now = Date.now()
  if (now - lastErrorLogAt < 10000) return
  lastErrorLogAt = now
  const msg = `[REDIS]: Client error: ${err?.message || err}`
  if (global.logger?.warn) global.logger.warn(msg)
  else console.warn(msg)
})

module.exports = redis
