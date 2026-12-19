// Client and SSE bridge for internal Eclipse Zenoh router (zenoh-plugin-rest).
// When ZENOH_REST_URL is unset, all exports gracefully act as no-ops / disabled.
const crypto = require('crypto')

const VALID_KINDS = new Set(['alt-alert', 'cross-ban', 'ai-log', 'member', 'live', 'security'])
const VALID_SEVERITIES = new Set(['info', 'warn', 'high', 'critical', 'ok'])
const SEGMENT_RE = /^[A-Za-z0-9_-]{1,64}$/
const KEY_EXPR_RE = /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/

const RING_SLOTS = 100
const MAX_LOCAL_FEED = 100
const MAX_SSE_CLIENTS = 32
const PUBLISH_CB_THRESHOLD = 5
const PUBLISH_CB_COOLDOWN_MS = 10 * 1000
const WORKER_CB_THRESHOLD = 3
const WORKER_CB_COOLDOWN_MS = 15 * 1000

const SSE_SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains'
})

let slotSeq = 0
let publishBreaker = { failures: 0, openUntil: 0 }
let workerBreaker = { failures: 0, openUntil: 0 }

function resetRuntimeState () {
  slotSeq = 0
  publishBreaker = { failures: 0, openUntil: 0 }
  workerBreaker = { failures: 0, openUntil: 0 }
}

function zenohAuthHeaders (extra = {}) {
  const user = process.env.ZENOH_USER
  const pass = process.env.ZENOH_PASSWORD
  if (user && pass) {
    const token = Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')
    return { ...extra, Authorization: `Basic ${token}` }
  }
  return { ...extra }
}

function canonicalizeForHmac (value) {
  if (value === null || value === undefined || typeof value !== 'object') {
    return JSON.stringify(value ?? null)
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalizeForHmac).join(',')}]`
  }
  const keys = Object.keys(value).filter(k => value[k] !== undefined).sort()
  return `{${keys.map(k => `${JSON.stringify(k)}:${canonicalizeForHmac(value[k])}`).join(',')}}`
}

function signEvent (event, secret = process.env.ZENOH_HMAC_SECRET) {
  if (!secret || !event || typeof event !== 'object') return null
  const { sig: _omit, ...unsigned } = event
  return crypto.createHmac('sha256', secret).update(canonicalizeForHmac(unsigned)).digest('hex')
}

function verifyEventSignature (event, secret = process.env.ZENOH_HMAC_SECRET) {
  if (!secret) return true
  if (!event || typeof event !== 'object' || typeof event.sig !== 'string' || !event.sig) return false
  const expectedHex = signEvent(event, secret)
  if (!expectedHex) return false
  const expected = Buffer.from(expectedHex, 'utf8')
  const actual = Buffer.from(event.sig, 'utf8')
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual)
}

function restBaseUrl () {
  const raw = String(process.env.ZENOH_REST_URL || '').trim()
  if (!raw) return null
  try {
    const u = new URL(raw)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    return u.toString().replace(/\/+$/, '')
  } catch (_) {
    return null
  }
}

function isEnabled () {
  return Boolean(restBaseUrl())
}

function isWorkerEnabled () {
  if (!isEnabled()) return false
  return process.env.ZENOH_WORKER_ENABLED !== 'false'
}

function envPositiveMs (name, fallback) {
  const n = Number(process.env[name])
  return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback
}

function queryTimeoutMs (keyExpr = '') {
  if (keyExpr.includes('image')) return envPositiveMs('ZENOH_IMAGE_TIMEOUT_MS', 15000)
  if (keyExpr.includes('text')) return envPositiveMs('ZENOH_TEXT_TIMEOUT_MS', 8000)
  if (keyExpr.includes('avatar')) return envPositiveMs('ZENOH_AVATAR_TIMEOUT_MS', 6000)
  return envPositiveMs('ZENOH_QUERY_TIMEOUT_MS', 8000)
}

function publishTimeoutMs () {
  return envPositiveMs('ZENOH_PUBLISH_TIMEOUT_MS', 2000)
}

function sanitizeSegment (seg, fallback = 'global') {
  if (seg === undefined || seg === null) return fallback
  const trimmed = String(seg).trim()
  if (SEGMENT_RE.test(trimmed)) return trimmed
  return fallback
}

function nextRingSlot () {
  const n = (Math.floor(Date.now() / 17) + process.pid + (++slotSeq)) % RING_SLOTS
  return String(n).padStart(2, '0')
}

function sanitizeMeta (meta) {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return {}
  return meta
}

async function putJson (base, keyExpr, data, { fetchImpl = fetch, timeoutMs = publishTimeoutMs() } = {}) {
  const res = await fetchImpl(`${base}/${keyExpr}`, {
    method: 'PUT',
    headers: zenohAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(timeoutMs)
  })
  return Boolean(res && res.ok)
}

async function publishEvent ({ guildId, kind, severity = 'info', title, summary = '', meta = {} } = {}, { fetchImpl = fetch } = {}) {
  const base = restBaseUrl()
  if (!base) return { ok: false, disabled: true }
  const now = Date.now()
  if (publishBreaker.openUntil > now) return { ok: false, skipped: true }

  const safeGuild = sanitizeSegment(guildId, 'global')
  const safeKind = VALID_KINDS.has(kind) ? kind : 'member'
  const safeSeverity = VALID_SEVERITIES.has(severity) ? severity : 'info'
  const slot = nextRingSlot()
  const event = {
    id: crypto.randomUUID ? crypto.randomUUID() : `${now}-${slot}-${++slotSeq}`,
    ts: new Date(now).toISOString(),
    guildId: safeGuild,
    kind: safeKind,
    severity: safeSeverity,
    title: String(title || safeKind).slice(0, 200),
    summary: String(summary || '').slice(0, 600),
    meta: sanitizeMeta(meta)
  }
  if (process.env.ZENOH_HMAC_SECRET) {
    event.sig = signEvent(event, process.env.ZENOH_HMAC_SECRET)
  }

  try {
    const [okLive, okSlot] = await Promise.all([
      putJson(base, `robopolice/events/${safeGuild}/${safeKind}`, event, { fetchImpl }),
      putJson(base, `robopolice/feed/slot/${slot}`, event, { fetchImpl })
    ])
    if (okLive || okSlot) {
      publishBreaker.failures = 0
      publishBreaker.openUntil = 0
      return { ok: true, event, slot }
    }
    publishBreaker.failures++
    if (publishBreaker.failures >= PUBLISH_CB_THRESHOLD) {
      publishBreaker.openUntil = Date.now() + PUBLISH_CB_COOLDOWN_MS
    }
    return { ok: false, event }
  } catch (_) {
    publishBreaker.failures++
    if (publishBreaker.failures >= PUBLISH_CB_THRESHOLD) {
      publishBreaker.openUntil = Date.now() + PUBLISH_CB_COOLDOWN_MS
    }
    return { ok: false }
  }
}

async function publishBotStatus (status, { fetchImpl = fetch } = {}) {
  const base = restBaseUrl()
  if (!base) return false
  try {
    const payload = {
      online: true,
      ts: new Date().toISOString(),
      ...(status && typeof status === 'object' ? status : {})
    }
    return await putJson(base, 'robopolice/status/bot', payload, { fetchImpl })
  } catch (_) {
    return false
  }
}

function recordWorkerFailure () {
  workerBreaker.failures++
  if (workerBreaker.failures >= WORKER_CB_THRESHOLD) {
    workerBreaker.openUntil = Date.now() + WORKER_CB_COOLDOWN_MS
  }
}

function resetWorkerBreaker () {
  workerBreaker.failures = 0
  workerBreaker.openUntil = 0
}

function extractFirstQueryValue (samples) {
  if (!Array.isArray(samples)) return null
  for (const sample of samples) {
    if (!sample || sample.key === 'ERROR' || sample.value === undefined || sample.value === null) continue
    if (typeof sample.value === 'string' && sample.encoding && sample.encoding.includes('json')) {
      try {
        return JSON.parse(sample.value)
      } catch (_) {
        continue
      }
    }
    return sample.value
  }
  return null
}

async function queryWorker (keyExpr, payload, { timeoutMs, fetchImpl = fetch, allowWhenWorkerDisabled = false } = {}) {
  const base = restBaseUrl()
  if (!base) return null
  if (!allowWhenWorkerDisabled && !isWorkerEnabled()) return null
  if (!keyExpr || !KEY_EXPR_RE.test(keyExpr)) return null

  const now = Date.now()
  if (workerBreaker.openUntil > now) return null

  const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Number(timeoutMs)
    : queryTimeoutMs(keyExpr)

  try {
    const res = await fetchImpl(`${base}/${keyExpr}`, {
      method: 'POST',
      headers: zenohAuthHeaders({
        'Content-Type': 'application/json',
        Accept: 'application/json'
      }),
      body: JSON.stringify(payload ?? {}),
      signal: AbortSignal.timeout(effectiveTimeout)
    })
    if (!res || !res.ok) {
      recordWorkerFailure()
      return null
    }
    const samples = await res.json().catch(() => null)
    const val = extractFirstQueryValue(samples)
    if (val === null) {
      recordWorkerFailure()
      return null
    }
    resetWorkerBreaker()
    return val
  } catch (_) {
    recordWorkerFailure()
    return null
  }
}

function normalizeSampleValue (sample) {
  if (!sample || sample.key === 'ERROR' || sample.value === undefined || sample.value === null) return null
  if (typeof sample.value === 'string') {
    try {
      return JSON.parse(sample.value)
    } catch (_) {
      return sample.value
    }
  }
  return sample.value
}

function dedupeAndSortFeed (items) {
  const byId = new Map()
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const key = item.id || `${item.ts || ''}:${item.guildId || ''}:${item.kind || ''}:${item.title || ''}`
    if (!byId.has(key)) byId.set(key, item)
  }
  return [...byId.values()]
    .sort((a, b) => Date.parse(b.ts || 0) - Date.parse(a.ts || 0))
    .slice(0, MAX_LOCAL_FEED)
}

async function fetchSnapshot ({ restUrl = restBaseUrl(), fetchImpl = fetch } = {}) {
  const empty = { statuses: { bot: null, worker: null }, feed: [] }
  if (!restUrl) return empty
  const base = String(restUrl).replace(/\/+$/, '')

  const getJson = async pathExpr => {
    try {
      const res = await fetchImpl(`${base}/${pathExpr}`, {
        method: 'GET',
        headers: zenohAuthHeaders({ Accept: 'application/json' }),
        signal: AbortSignal.timeout(queryTimeoutMs())
      })
      if (!res || !res.ok) return []
      const data = await res.json().catch(() => [])
      return Array.isArray(data) ? data : []
    } catch (_) {
      return []
    }
  }

  const [statusSamples, feedSamples] = await Promise.all([
    getJson('robopolice/status/**'),
    getJson('robopolice/feed/slot/*')
  ])

  const statuses = { bot: null, worker: null }
  for (const s of statusSamples) {
    if (!s?.key || !s.key.startsWith('robopolice/status/')) continue
    const name = s.key.slice('robopolice/status/'.length).split('/')[0]
    if (!name) continue
    const val = normalizeSampleValue(s)
    if (val && typeof val === 'object') statuses[name] = val
  }

  const rawFeed = []
  for (const s of feedSamples) {
    const val = normalizeSampleValue(s)
    if (val && typeof val === 'object' && val.kind && verifyEventSignature(val)) rawFeed.push(val)
  }
  return { statuses, feed: dedupeAndSortFeed(rawFeed) }
}

function parseSseFrames (buffer) {
  const frames = []
  let rest = buffer
  for (;;) {
    const match = rest.match(/\r?\n\r?\n/)
    if (!match) break
    const idx = match.index
    const block = rest.slice(0, idx)
    rest = rest.slice(idx + match[0].length)
    let eventName = ''
    const dataLines = []
    for (const rawLine of block.split(/\r?\n/)) {
      if (!rawLine || rawLine.startsWith(':')) continue
      const colon = rawLine.indexOf(':')
      const field = colon === -1 ? rawLine : rawLine.slice(0, colon)
      let val = colon === -1 ? '' : rawLine.slice(colon + 1)
      if (val.startsWith(' ')) val = val.slice(1)
      if (field === 'event') eventName = val
      else if (field === 'data') dataLines.push(val)
    }
    if (dataLines.length > 0) {
      frames.push({ event: eventName, data: dataLines.join('\n') })
    }
  }
  return { frames, rest }
}

function matchesGuildFilter (event, guildId) {
  if (!guildId) return true
  if (!event?.guildId || event.guildId === 'global') return true
  return event.guildId === guildId
}

function isWorkerOnline (workerStatus, now = Date.now()) {
  if (!workerStatus || typeof workerStatus !== 'object') return false
  if (workerStatus.online === false) return false
  if (!workerStatus.ts) return true
  const ageMs = now - Date.parse(workerStatus.ts)
  return Number.isFinite(ageMs) && ageMs <= 60 * 1000
}

function createEventHub ({ restUrl = restBaseUrl(), fetchImpl = fetch, pingIntervalMs = 25000 } = {}) {
  const base = restUrl ? String(restUrl).replace(/\/+$/, '') : null
  const clients = new Set()
  const statuses = { bot: null, worker: null }
  let recentFeed = []
  let connectedEvents = false
  let connectedStatuses = false
  let stopped = false
  let pingTimer = null
  const reconnectTimers = new Set()
  const activeControllers = new Set()

  function getStatus () {
    const worker = statuses.worker || null
    return {
      enabled: Boolean(base),
      connected: connectedEvents,
      statusStreamConnected: connectedStatuses,
      workerOnline: isWorkerOnline(worker),
      bot: statuses.bot || null,
      worker,
      recentCount: recentFeed.length,
      clientCount: clients.size
    }
  }

  function getSnapshot (guildId = null) {
    return {
      enabled: Boolean(base),
      connected: connectedEvents,
      statuses: { ...statuses },
      feed: recentFeed.filter(ev => matchesGuildFilter(ev, guildId))
    }
  }

  function writeSse (res, eventName, payload) {
    try {
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`)
      return true
    } catch (_) {
      return false
    }
  }

  function broadcastEvent (ev) {
    recentFeed = dedupeAndSortFeed([ev, ...recentFeed])
    for (const client of [...clients]) {
      if (!matchesGuildFilter(ev, client.guildId)) continue
      if (!writeSse(client.res, 'rp-event', ev)) clients.delete(client)
    }
  }

  function broadcastStatus (name, val) {
    statuses[name] = val
    const payload = { name, status: val, statuses: { ...statuses } }
    for (const client of [...clients]) {
      if (!writeSse(client.res, 'status', payload)) clients.delete(client)
    }
  }

  function handleUpstreamSample (rawJson) {
    let sample
    try {
      sample = JSON.parse(rawJson)
    } catch (_) {
      return
    }
    const key = sample?.key
    if (!key || key === 'ERROR') return
    const val = normalizeSampleValue(sample)
    if (!val || typeof val !== 'object') return

    if (key.startsWith('robopolice/events/')) {
      if (!verifyEventSignature(val)) return
      if (!val.id) val.id = `${Date.now()}-${++slotSeq}`
      if (!val.ts) val.ts = new Date().toISOString()
      broadcastEvent(val)
    } else if (key.startsWith('robopolice/status/')) {
      const name = key.slice('robopolice/status/'.length).split('/')[0]
      if (name) broadcastStatus(name, val)
    }
  }

  function openUpstreamStream (pathExpr, onConnectedChange) {
    let attempt = 0

    const scheduleReconnect = () => {
      if (stopped || !base) return
      const delayMs = Math.min(15000, 1000 * Math.pow(2, Math.min(attempt, 4)))
      attempt++
      const t = setTimeout(() => {
        reconnectTimers.delete(t)
        connect()
      }, delayMs)
      t.unref?.()
      reconnectTimers.add(t)
    }

    const connect = async () => {
      if (stopped || !base) return
      const controller = new AbortController()
      activeControllers.add(controller)
      try {
        const res = await fetchImpl(`${base}/${pathExpr}`, {
          method: 'GET',
          headers: zenohAuthHeaders({ Accept: 'text/event-stream' }),
          signal: controller.signal
        })
        if (!res || !res.ok || !res.body) {
          onConnectedChange(false)
          scheduleReconnect()
          return
        }
        attempt = 0
        onConnectedChange(true)
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buf = ''
        for (;;) {
          if (stopped) break
          const { done, value } = await reader.read()
          if (done || stopped) break
          buf += decoder.decode(value, { stream: true })
          const parsed = parseSseFrames(buf)
          buf = parsed.rest
          for (const frame of parsed.frames) {
            if (!frame.event || frame.event === 'PUT' || frame.event === 'put' || frame.event === 'SAMPLE') {
              handleUpstreamSample(frame.data)
            }
          }
        }
      } catch (_) {
        // Reconnect below unless stopped
      } finally {
        activeControllers.delete(controller)
        onConnectedChange(false)
        scheduleReconnect()
      }
    }

    connect()
  }

  function refreshSnapshot () {
    if (stopped || !base) return
    fetchSnapshot({ restUrl: base, fetchImpl }).then(snap => {
      if (stopped) return
      if (snap.statuses.bot) statuses.bot = snap.statuses.bot
      if (snap.statuses.worker) statuses.worker = snap.statuses.worker
      if (snap.feed.length) recentFeed = dedupeAndSortFeed([...recentFeed, ...snap.feed])
    }).catch(() => {})
  }

  function start () {
    if (!base) return
    stopped = false
    refreshSnapshot()

    openUpstreamStream('robopolice/events/**', ok => {
      const becameConnected = ok && !connectedEvents
      connectedEvents = ok
      if (becameConnected) refreshSnapshot()
    })
    openUpstreamStream('robopolice/status/**', ok => { connectedStatuses = ok })

    if (!pingTimer && pingIntervalMs > 0) {
      pingTimer = setInterval(() => {
        for (const client of [...clients]) {
          try {
            client.res.write(': ping\n\n')
          } catch (_) {
            clients.delete(client)
          }
        }
      }, pingIntervalMs)
      pingTimer.unref?.()
    }
  }

  function stop () {
    stopped = true
    connectedEvents = false
    connectedStatuses = false
    if (pingTimer) {
      clearInterval(pingTimer)
      pingTimer = null
    }
    for (const t of reconnectTimers) clearTimeout(t)
    reconnectTimers.clear()
    for (const c of activeControllers) {
      try { c.abort() } catch (_) {}
    }
    activeControllers.clear()
    for (const client of [...clients]) {
      try { client.res.end() } catch (_) {}
    }
    clients.clear()
  }

  function attachClient (req, res, { guildId = null } = {}) {
    if (clients.size >= MAX_SSE_CLIENTS) {
      res.writeHead(503, {
        ...SSE_SECURITY_HEADERS,
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
      })
      res.end(JSON.stringify({ error: 'Too many SSE clients' }))
      return null
    }
    const safeGuildFilter = guildId ? sanitizeSegment(guildId, '') : null
    res.writeHead(200, {
      ...SSE_SECURITY_HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    })
    res.flushHeaders?.()
    writeSse(res, 'snapshot', getSnapshot(safeGuildFilter || null))

    const client = { res, guildId: safeGuildFilter || null }
    clients.add(client)
    const cleanup = () => clients.delete(client)
    res.on?.('close', cleanup)
    return client
  }

  return {
    start,
    stop,
    getStatus,
    getSnapshot,
    attachClient,
    _handleUpstreamSample: handleUpstreamSample
  }
}

module.exports = {
  isEnabled,
  isWorkerEnabled,
  restBaseUrl,
  sanitizeSegment,
  signEvent,
  verifyEventSignature,
  publishEvent,
  publishBotStatus,
  queryTimeoutMs,
  queryWorker,
  createEventHub,
  isWorkerOnline,
  resetRuntimeState
}
