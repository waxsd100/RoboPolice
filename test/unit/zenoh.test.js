const { test, describe, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const http = require('http')
const zenoh = require('../../src/miscellaneous/zenoh')

function createMockZenohServer () {
  const puts = []
  const posts = []
  const sseClients = new Map()
  const snapshotStatuses = new Map()
  const snapshotSlots = new Map()
  let nextMode = { status: 200, postResult: null }

  const server = http.createServer((req, res) => {
    const key = req.url.replace(/^\/+/, '')
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8')
      let bodyJson = null
      try { bodyJson = bodyStr ? JSON.parse(bodyStr) : null } catch (_) {}

      if (nextMode.status >= 400) {
        res.writeHead(nextMode.status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'forced error' }))
        return
      }

      if (req.method === 'PUT') {
        puts.push({ key, body: bodyJson })
        const sample = { key, value: bodyJson, encoding: 'application/json', timestamp: new Date().toISOString() }
        if (key.startsWith('robopolice/status/')) snapshotStatuses.set(key, sample)
        if (key.startsWith('robopolice/feed/slot/')) snapshotSlots.set(key, sample)
        res.writeHead(200)
        res.end('ok')
        return
      }

      if (req.method === 'POST') {
        posts.push({ key, body: bodyJson })
        const value = typeof nextMode.postResult === 'function'
          ? nextMode.postResult(key, bodyJson)
          : nextMode.postResult
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify([{ key, value, encoding: 'application/json' }]))
        return
      }

      if (req.method === 'GET' && String(req.headers.accept || '').includes('text/event-stream')) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        })
        res.write(': connected\n\n')
        if (!sseClients.has(key)) sseClients.set(key, new Set())
        sseClients.get(key).add(res)
        res.on('close', () => sseClients.get(key)?.delete(res))
        return
      }

      if (req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        if (key.startsWith('robopolice/status/')) {
          res.end(JSON.stringify([...snapshotStatuses.values()]))
        } else if (key.startsWith('robopolice/feed/slot/')) {
          res.end(JSON.stringify([...snapshotSlots.values()]))
        } else {
          res.end('[]')
        }
        return
      }

      res.writeHead(405)
      res.end()
    })
  })

  return {
    server,
    puts,
    posts,
    snapshotStatuses,
    snapshotSlots,
    setMode (opts) {
      nextMode = { status: 200, postResult: null, ...opts }
    },
    pushSse (keyExpr, sample) {
      const set = sseClients.get(keyExpr)
      if (!set) return
      const payload = `event: PUT\ndata: ${JSON.stringify(sample)}\n\n`
      for (const r of set) r.write(payload)
    },
    async start () {
      await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
      const { port } = server.address()
      return `http://127.0.0.1:${port}`
    },
    async close () {
      for (const set of sseClients.values()) {
        for (const r of set) {
          try { r.end() } catch (_) {}
        }
      }
      sseClients.clear()
      await new Promise(resolve => server.close(resolve))
    }
  }
}

describe('zenoh client & SSE hub', () => {
  let mock
  let baseUrl
  let hubs = []
  let prevRest
  let prevWorker

  beforeEach(async () => {
    prevRest = process.env.ZENOH_REST_URL
    prevWorker = process.env.ZENOH_WORKER_ENABLED
    delete process.env.ZENOH_REST_URL
    delete process.env.ZENOH_WORKER_ENABLED
    zenoh.resetRuntimeState()
    hubs = []
    mock = createMockZenohServer()
    baseUrl = await mock.start()
  })

  afterEach(async () => {
    for (const h of hubs) h.stop()
    await mock.close()
    zenoh.resetRuntimeState()
    if (prevRest === undefined) delete process.env.ZENOH_REST_URL
    else process.env.ZENOH_REST_URL = prevRest
    if (prevWorker === undefined) delete process.env.ZENOH_WORKER_ENABLED
    else process.env.ZENOH_WORKER_ENABLED = prevWorker
  })

  test('acts as safe no-op when ZENOH_REST_URL is unset or invalid', async () => {
    assert.equal(zenoh.isEnabled(), false)
    assert.equal(zenoh.isWorkerEnabled(), false)
    const pub = await zenoh.publishEvent({ guildId: '100', kind: 'alt-alert', title: 'test' })
    assert.deepEqual(pub, { ok: false, disabled: true })
    assert.equal(await zenoh.queryWorker('robopolice/worker/alt/score-batch', { items: [] }), null)

    process.env.ZENOH_REST_URL = 'ftp://invalid.example'
    assert.equal(zenoh.restBaseUrl(), null)
    assert.equal(zenoh.isEnabled(), false)
  })

  test('sanitizeSegment prevents path traversal and enforces segment rules', () => {
    assert.equal(zenoh.sanitizeSegment('123456789'), '123456789')
    assert.equal(zenoh.sanitizeSegment('guild_a-1'), 'guild_a-1')
    assert.equal(zenoh.sanitizeSegment('../etc/passwd', 'global'), 'global')
    assert.equal(zenoh.sanitizeSegment('a/b', 'fallback'), 'fallback')
    assert.equal(zenoh.sanitizeSegment('', 'global'), 'global')
  })

  test('publishEvent writes live topic + bounded ring slot and trips publish circuit breaker after 5 failures', async () => {
    process.env.ZENOH_REST_URL = baseUrl
    const okRes = await zenoh.publishEvent({
      guildId: '100',
      kind: 'alt-alert',
      severity: 'high',
      title: '別垢検知',
      summary: 'テスト要約',
      meta: { score: 88 }
    })
    assert.equal(okRes.ok, true)
    assert.equal(mock.puts.length, 2)
    assert.equal(mock.puts[0].key, 'robopolice/events/100/alt-alert')
    assert.match(mock.puts[1].key, /^robopolice\/feed\/slot\/\d{2}$/)
    assert.equal(mock.puts[0].body.severity, 'high')
    assert.equal(mock.puts[0].body.meta.score, 88)

    const secRes = await zenoh.publishEvent({
      guildId: '100',
      kind: 'security',
      severity: 'critical',
      title: 'トークン爆撃検知',
      summary: '即時削除済み'
    })
    assert.equal(secRes.ok, true)
    assert.equal(secRes.event.kind, 'security')
    assert.equal(secRes.event.severity, 'critical')
    assert.equal(mock.puts[2].key, 'robopolice/events/100/security')

    mock.setMode({ status: 500 })
    for (let i = 0; i < 5; i++) {
      const r = await zenoh.publishEvent({ guildId: '100', kind: 'member', title: `fail-${i}` })
      assert.equal(r.ok, false)
      assert.equal(Boolean(r.skipped), false)
    }
    const skipped = await zenoh.publishEvent({ guildId: '100', kind: 'member', title: 'circuit-open' })
    assert.deepEqual(skipped, { ok: false, skipped: true })
  })

  test('queryWorker posts JSON, rejects bad keyExpr, respects disable flag, and opens circuit breaker after 3 failures', async () => {
    process.env.ZENOH_REST_URL = baseUrl
    mock.setMode({ postResult: (_k, b) => ({ echo: b.items.length, elapsedMs: 1 }) })

    const res = await zenoh.queryWorker('robopolice/worker/alt/score-batch', { items: [{ id: '1' }, { id: '2' }] })
    assert.deepEqual(res, { echo: 2, elapsedMs: 1 })
    assert.equal(mock.posts.length, 1)

    assert.equal(await zenoh.queryWorker('robopolice/../bad', {}), null)
    assert.equal(mock.posts.length, 1)

    process.env.ZENOH_WORKER_ENABLED = 'false'
    assert.equal(zenoh.isWorkerEnabled(), false)
    assert.equal(await zenoh.queryWorker('robopolice/worker/alt/score-batch', { items: [] }), null)
    assert.equal(mock.posts.length, 1)

    process.env.ZENOH_WORKER_ENABLED = 'true'
    mock.setMode({ status: 503 })
    for (let i = 0; i < 3; i++) {
      assert.equal(await zenoh.queryWorker('robopolice/worker/alt/score-batch', { items: [] }), null)
    }
    mock.setMode({ status: 200, postResult: { shouldNotRun: true } })
    assert.equal(await zenoh.queryWorker('robopolice/worker/alt/score-batch', { items: [] }), null)
    assert.equal(mock.posts.length, 1)
  })

  test('createEventHub merges snapshot, streams SSE events with guild filter, and checks worker TTL', async () => {
    process.env.ZENOH_REST_URL = baseUrl
    const nowIso = new Date().toISOString()
    mock.snapshotStatuses.set('robopolice/status/worker', {
      key: 'robopolice/status/worker',
      value: { online: true, version: '0.1.0', threads: 4, ts: nowIso },
      encoding: 'application/json'
    })
    mock.snapshotSlots.set('robopolice/feed/slot/01', {
      key: 'robopolice/feed/slot/01',
      value: { id: 'old-1', ts: nowIso, guildId: '100', kind: 'live', severity: 'info', title: '配信開始' },
      encoding: 'application/json'
    })

    const hub = zenoh.createEventHub({ restUrl: baseUrl, pingIntervalMs: 0 })
    hubs.push(hub)
    hub.start()

    // Wait briefly for upstream snapshot + SSE connections to establish
    for (let i = 0; i < 30 && !hub.getStatus().connected; i++) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    const status = hub.getStatus()
    assert.equal(status.enabled, true)
    assert.equal(status.connected, true)
    assert.equal(status.workerOnline, true)
    assert.equal(status.worker.threads, 4)

    const recordedAll = []
    const recordedG1 = []
    const makeFakeRes = target => ({
      headers: null,
      writeHead (code, hdrs) {
        this.statusCode = code
        this.headers = hdrs
      },
      write (chunk) {
        target.push(chunk)
      },
      end () {},
      on () {}
    })
    const fakeReq = { on () {} }
    hub.attachClient(fakeReq, makeFakeRes(recordedAll))
    hub.attachClient(fakeReq, makeFakeRes(recordedG1), { guildId: '100' })

    // Initial snapshot frame sent to both clients
    assert.ok(recordedAll[0].startsWith('event: snapshot\n'))

    mock.pushSse('robopolice/events/**', {
      key: 'robopolice/events/200/cross-ban',
      value: { id: 'ev-200', ts: nowIso, guildId: '200', kind: 'cross-ban', severity: 'high', title: 'Guild 200' },
      encoding: 'application/json'
    })
    mock.pushSse('robopolice/events/**', {
      key: 'robopolice/events/100/alt-alert',
      value: { id: 'ev-100', ts: nowIso, guildId: '100', kind: 'alt-alert', severity: 'high', title: 'Guild 100' },
      encoding: 'application/json'
    })
    mock.pushSse('robopolice/events/**', {
      key: 'robopolice/events/global/live',
      value: { id: 'ev-gl', ts: nowIso, guildId: 'global', kind: 'live', severity: 'info', title: 'Global WebSub' },
      encoding: 'application/json'
    })

    for (let i = 0; i < 30 && recordedAll.length < 4; i++) {
      await new Promise(resolve => setTimeout(resolve, 25))
    }

    assert.equal(recordedAll.length, 4)
    assert.equal(recordedG1.length, 3)
    assert.ok(recordedG1.every(c => !c.includes('ev-200')))

    // Worker online TTL helper check
    assert.equal(zenoh.isWorkerOnline({ online: true, ts: new Date(Date.now() - 10 * 1000).toISOString() }), true)
    assert.equal(zenoh.isWorkerOnline({ online: true, ts: new Date(Date.now() - 90 * 1000).toISOString() }), false)
    assert.equal(zenoh.isWorkerOnline({ online: false, ts: new Date().toISOString() }), false)
  })

  test('queryTimeoutMs applies per-workload defaults and env overrides', () => {
    const saved = {
      img: process.env.ZENOH_IMAGE_TIMEOUT_MS,
      txt: process.env.ZENOH_TEXT_TIMEOUT_MS,
      av: process.env.ZENOH_AVATAR_TIMEOUT_MS,
      q: process.env.ZENOH_QUERY_TIMEOUT_MS
    }
    try {
      delete process.env.ZENOH_IMAGE_TIMEOUT_MS
      delete process.env.ZENOH_TEXT_TIMEOUT_MS
      delete process.env.ZENOH_AVATAR_TIMEOUT_MS
      delete process.env.ZENOH_QUERY_TIMEOUT_MS

      assert.equal(zenoh.queryTimeoutMs('robopolice/worker/image/process'), 15000)
      assert.equal(zenoh.queryTimeoutMs('robopolice/worker/image/emoji-combine'), 15000)
      assert.equal(zenoh.queryTimeoutMs('robopolice/worker/text/parse'), 8000)
      assert.equal(zenoh.queryTimeoutMs('robopolice/worker/avatar/similarity'), 6000)
      assert.equal(zenoh.queryTimeoutMs('robopolice/worker/alt/score-batch'), 8000)

      process.env.ZENOH_IMAGE_TIMEOUT_MS = '22000'
      process.env.ZENOH_TEXT_TIMEOUT_MS = '9500'
      assert.equal(zenoh.queryTimeoutMs('robopolice/worker/image/process'), 22000)
      assert.equal(zenoh.queryTimeoutMs('robopolice/worker/text/parse'), 9500)
    } finally {
      for (const [k, env] of [['img', 'ZENOH_IMAGE_TIMEOUT_MS'], ['txt', 'ZENOH_TEXT_TIMEOUT_MS'], ['av', 'ZENOH_AVATAR_TIMEOUT_MS'], ['q', 'ZENOH_QUERY_TIMEOUT_MS']]) {
        if (saved[k] === undefined) delete process.env[env]
        else process.env[env] = saved[k]
      }
    }
  })
})
