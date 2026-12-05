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
const websub = require('../miscellaneous/websub')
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
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'DENY'
}

function isEnabled () {
  return process.env.WEB_DASHBOARD !== 'false'
}

function portOf () {
  const n = Number(process.env.WEB_PORT || process.env.PORT)
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : 8080
}

function resolveStaticFile (pathname, publicDir = PUBLIC_DIR) {
  let decoded
  try {
    decoded = decodeURIComponent(pathname)
  } catch (_) {
    return null
  }
  const rel = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '')
  const candidate = path.resolve(publicDir, rel)
  if (!candidate.startsWith(publicDir + path.sep) && candidate !== publicDir) return null
  try {
    const stat = fs.statSync(candidate)
    if (stat.isFile()) return candidate
  } catch (_) {}
  return null
}

function serveFile (res, filePath, method = 'GET') {
  const ext = path.extname(filePath).toLowerCase()
  const contentType = MIME_TYPES[ext] || 'application/octet-stream'
  const isHtml = ext === '.html'
  const buf = fs.readFileSync(filePath)
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': contentType,
    'Content-Length': buf.length,
    'Cache-Control': isHtml ? 'no-cache' : 'public, max-age=300'
  })
  res.end(method === 'HEAD' ? undefined : buf)
}

function createHandler ({ apiHandler = null, websubStore = null, websubRelay = undefined, publicDir = PUBLIC_DIR } = {}) {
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
        uptimeSec: Math.floor(process.uptime())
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

    if (pathname === '/api' || pathname.startsWith('/api/')) {
      await handleApi(req, res, url)
      return
    }

    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, SECURITY_HEADERS).end()
      return
    }

    const staticFile = resolveStaticFile(pathname, publicDir)
    if (staticFile) {
      serveFile(res, staticFile, method)
      return
    }

    // SPA fallback for client-side paths without file extensions (e.g. /alerts, /settings)
    if (!path.extname(pathname)) {
      const indexFile = path.join(publicDir, 'index.html')
      if (fs.existsSync(indexFile)) {
        serveFile(res, indexFile, method)
        return
      }
    }

    res.writeHead(404, SECURITY_HEADERS).end('Not Found')
  }
}

function createServer (options = {}) {
  const handler = createHandler(options)
  return http.createServer((req, res) => {
    handler(req, res).catch(e => {
      global.logger?.warn?.(`[WEB]: Unhandled HTTP error: ${e.message}`)
      if (!res.headersSent) res.writeHead(500, SECURITY_HEADERS).end('Internal Server Error')
    })
  })
}

function start (options = {}) {
  const dashboardOn = isEnabled()
  const websubOn = websub.enabled()
  if (!dashboardOn && !websubOn) return null

  const server = createServer(options)
  const port = options.port ?? portOf()
  const host = options.host ?? '0.0.0.0'
  server.listen(port, host, () => {
    const features = []
    if (dashboardOn) features.push('Web Dashboard')
    if (websubOn) features.push(`YouTube WebSub (${websub.callbackURL()})`)
    global.logger?.startup?.(`[WEB]: Listening on http://${host}:${port} [${features.join(' + ')}]`)
  })
  if (websubOn) websub.startRenewLoop(options.websubStore || null)
  return server
}

module.exports = { start, createServer, createHandler, isEnabled, portOf, resolveStaticFile, PUBLIC_DIR }
