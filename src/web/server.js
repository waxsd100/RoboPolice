// Unified HTTP server for RoboPolice (master process):
//   - /youtube/websub  -> YouTube PubSubHubbub callback (bypassable in Cloudflare Access)
//   - /healthz         -> Liveness check
//   - /api/*           -> Web dashboard REST API (read + server/AI settings management)
//   - /, /assets/*     -> Static Web console SPA (guarded by Cloudflare Access, no in-app auth)
//
// Set WEB_DASHBOARD=false to disable the Web UI & /api/* while keeping /youtube/websub if configured.
const http = require('http')
const fs = require('fs')
const path = require('path')
const cluster = require('cluster')
const websub = require('../miscellaneous/websub')
const zenoh = require('../miscellaneous/zenoh')
const { createApiHandler, sendJson } = require('./api')

const PUBLIC_DIR = path.resolve(__dirname, 'public')
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
}
const CSP_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: https://cdn.discordapp.com https://media.discordapp.net",
  "connect-src 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'"
].join('; ')

const SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Content-Security-Policy': CSP_POLICY
})

const SSE_HEADERS = Object.freeze({
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains'
})

const MAX_SSE_CLIENTS = 32

function isEnabled () {
  return process.env.WEB_DASHBOARD !== 'false'
}

function portOf () {
  const n = Number(process.env.WEB_PORT || process.env.PORT)
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : 8080
}

function resolveStaticCandidate (pathname, publicDir = PUBLIC_DIR) {
  let decoded
  try {
    decoded = decodeURIComponent(pathname)
  } catch (_) {
    return null
  }
  const rel = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '')
  const candidate = path.resolve(publicDir, rel)
  if (!candidate.startsWith(publicDir + path.sep) && candidate !== publicDir) return null
  return candidate
}

function resolveStaticFile (pathname, publicDir = PUBLIC_DIR) {
  const candidate = resolveStaticCandidate(pathname, publicDir)
  if (!candidate) return null
  try {
    const stat = fs.statSync(candidate)
    if (stat.isFile()) return candidate
  } catch (_) {}
  return null
}

async function resolveStaticFileAsync (pathname, publicDir = PUBLIC_DIR) {
  const candidate = resolveStaticCandidate(pathname, publicDir)
  if (!candidate) return null
  try {
    const stat = await fs.promises.stat(candidate)
    if (stat.isFile()) return candidate
  } catch (_) {}
  return null
}

async function serveFile (res, filePath, method = 'GET') {
  const ext = path.extname(filePath).toLowerCase()
  const contentType = MIME_TYPES[ext] || 'application/octet-stream'
  const isHtml = ext === '.html'
  const buf = await fs.promises.readFile(filePath)
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': contentType,
    'Content-Length': buf.length,
    'Cache-Control': isHtml ? 'no-cache' : 'public, max-age=300'
  })
  res.end(method === 'HEAD' ? undefined : buf)
}

function disabledZenohStatus () {
  return {
    enabled: zenoh.isEnabled(),
    connected: false,
    workerOnline: false,
    bot: null,
    worker: null,
    recentCount: 0,
    clientCount: 0
  }
}

function createHandler ({ apiHandler = null, websubStore = null, websubRelay = undefined, zenohHub = null, disabledStreams = null, publicDir = PUBLIC_DIR, maxSseClients = MAX_SSE_CLIENTS } = {}) {
  const handleApi = apiHandler || createApiHandler()
  let cachedYoutubeStore = websubStore
  const getYoutubeStore = () => {
    if (!cachedYoutubeStore) cachedYoutubeStore = require('../db/interfaces/postgres/youtube')
    return cachedYoutubeStore
  }

  return async function handleRequest (req, res) {
    const url = new URL(req.url || '/', 'http://localhost')
    const pathname = url.pathname
    const method = req.method || 'GET'

    if (pathname === '/healthz') {
      if (method !== 'GET' && method !== 'HEAD') {
        res.writeHead(405, SECURITY_HEADERS).end()
        return
      }
      return sendJson(res, 200, {
        ok: true,
        webDashboard: isEnabled(),
        websub: websub.enabled(),
        uptimeSec: Math.floor(process.uptime()),
        zenoh: zenohHub ? zenohHub.getStatus() : disabledZenohStatus()
      })
    }

    if (pathname === websub.PATH) {
      if (!websub.enabled()) {
        res.writeHead(404, SECURITY_HEADERS).end()
        return
      }
      const opts = { store: getYoutubeStore() }
      if (websubRelay) opts.relay = websubRelay
      await websub.handle(req, res, opts)
      return
    }

    if (!isEnabled()) {
      res.writeHead(404, SECURITY_HEADERS).end()
      return
    }

    if (pathname === '/api/events/stream') {
      if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' })
      if (zenohHub) {
        if (zenohHub.getStatus().clientCount >= maxSseClients) {
          return sendJson(res, 503, { error: 'Too many active event streams' })
        }
        zenohHub.attachClient(req, res, { guildId: url.searchParams.get('guildId') || null })
      } else {
        if (disabledStreams && disabledStreams.size >= maxSseClients) {
          return sendJson(res, 503, { error: 'Too many active event streams' })
        }
        res.writeHead(200, SSE_HEADERS)
        res.flushHeaders?.()
        res.write(`retry: 30000\nevent: snapshot\ndata: ${JSON.stringify({ enabled: false, connected: false, statuses: { bot: null, worker: null }, feed: [] })}\n\n`)
        if (disabledStreams) {
          disabledStreams.add(res)
          const cleanup = () => disabledStreams.delete(res)
          req.on?.('close', cleanup)
          res.on?.('close', cleanup)
        } else {
          res.end()
        }
      }
      return
    }

    if (pathname === '/api/realtime/status') {
      if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' })
      return sendJson(res, 200, zenohHub ? zenohHub.getStatus() : disabledZenohStatus())
    }

    if (pathname === '/api' || pathname.startsWith('/api/')) {
      await handleApi(req, res, url)
      return
    }

    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, SECURITY_HEADERS).end()
      return
    }

    const staticFile = await resolveStaticFileAsync(pathname, publicDir)
    if (staticFile) {
      await serveFile(res, staticFile, method)
      return
    }

    // SPA fallback for client-side paths without file extensions (e.g. /alerts, /settings)
    if (!path.extname(pathname)) {
      const indexFile = await resolveStaticFileAsync('/', publicDir)
      if (indexFile) {
        await serveFile(res, indexFile, method)
        return
      }
    }

    res.writeHead(404, SECURITY_HEADERS).end('Not Found')
  }
}

function createServer (options = {}) {
  const disabledStreams = new Set()
  const handler = createHandler({ ...options, disabledStreams })
  const server = http.createServer((req, res) => {
    handler(req, res).catch(e => {
      global.logger?.warn?.(`[WEB]: Unhandled HTTP error: ${e.message}`)
      if (!res.headersSent) res.writeHead(500, SECURITY_HEADERS).end('Internal Server Error')
    })
  })
  server.headersTimeout = 15000
  server.requestTimeout = 30000
  server.on('close', () => {
    for (const r of disabledStreams) {
      try { r.end() } catch (_) {}
    }
    disabledStreams.clear()
  })
  return server
}

function currentBotStatus () {
  return {
    online: true,
    uptimeSec: Math.floor(process.uptime()),
    memoryRssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
    workers: Object.keys(cluster.workers || {}).length,
    pid: process.pid,
    workerEnabled: zenoh.isWorkerEnabled()
  }
}

function start (options = {}) {
  const dashboardOn = isEnabled()
  const websubOn = websub.enabled()
  if (!dashboardOn && !websubOn) return null

  const ownedHub = dashboardOn && !options.zenohHub && zenoh.isEnabled()
    ? zenoh.createEventHub()
    : null
  const zenohHub = options.zenohHub || ownedHub

  const server = createServer({ ...options, zenohHub })
  const port = options.port ?? portOf()
  const host = options.host ?? '0.0.0.0'
  let statusTimer = null

  server.listen(port, host, () => {
    const features = []
    if (dashboardOn) features.push('Web Dashboard')
    if (websubOn) features.push(`YouTube WebSub (${websub.callbackURL()})`)
    if (zenohHub) features.push('Zenoh Realtime Hub')
    global.logger?.startup?.(`[WEB]: Listening on http://${host}:${port} [${features.join(' + ')}]`)

    if (ownedHub) ownedHub.start()
    if (dashboardOn && zenoh.isEnabled()) {
      zenoh.publishBotStatus(currentBotStatus())
      statusTimer = setInterval(() => {
        zenoh.publishBotStatus(currentBotStatus())
      }, 30 * 1000)
      statusTimer.unref?.()
    }
  })

  server.on('close', () => {
    if (statusTimer) {
      clearInterval(statusTimer)
      statusTimer = null
    }
    if (ownedHub) ownedHub.stop()
  })

  if (websubOn) websub.startRenewLoop(options.websubStore || null)
  return server
}

module.exports = { start, createServer, createHandler, isEnabled, portOf, resolveStaticFile, PUBLIC_DIR, SECURITY_HEADERS, MAX_SSE_CLIENTS }
