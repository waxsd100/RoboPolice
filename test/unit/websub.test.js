const { test, describe, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
const { Readable } = require('stream')
const websub = require('../../src/miscellaneous/websub')

const UC = 'UC' + 'h'.repeat(22)
const SECRET = 'hub-secret'

// A request as http.Server hands it over, and a response that records what was sent.
function request (method, path, { body = '', headers = {} } = {}) {
  const req = Readable.from(body ? [Buffer.from(body)] : [])
  Object.assign(req, { method, url: path, headers })
  return req
}
function response () {
  const res = { status: null, body: null, headers: {}, headersSent: false }
  res.writeHead = (status, headers) => {
    res.status = status
    res.headers = headers || {}
    res.headersSent = true
    return res
  }
  res.end = body => { res.body = body ?? null }
  return res
}
const sign = (body, secret = SECRET) => `sha1=${crypto.createHmac('sha1', secret).update(body).digest('hex')}`

describe('websub', () => {
  let saved
  const store = {
    isKnownChannel: async id => id === UC,
    saveWebsub: async (id, expires) => saved.push([id, expires])
  }
  beforeEach(() => {
    saved = []
    process.env.YOUTUBE_WEBSUB_SECRET = SECRET
    process.env.YOUTUBE_WEBSUB_URL = 'https://robo.up.railway.app/'
  })
  afterEach(() => {
    delete process.env.YOUTUBE_WEBSUB_SECRET
    delete process.env.YOUTUBE_WEBSUB_URL
  })

  test('confirms a subscription for a channel it follows with valid vt, and rejects unverified or malformed challenges', async () => {
    const topic = encodeURIComponent(websub.topicOf(UC))
    const vt = websub.verifyTokenOf(UC, SECRET)

    // Spoofed GET without verify token must not poison websub_expires_at
    const spoofed = response()
    await websub.handle(request('GET', `/youtube/websub?hub.mode=subscribe&hub.topic=${topic}&hub.challenge=abc&hub.lease_seconds=864000`), spoofed, { store })
    assert.equal(spoofed.status, 404)
    assert.equal(saved.length, 0)

    // HTML challenge reflection attempt must be rejected with 400 + nosniff
    const badChallenge = response()
    await websub.handle(request('GET', `/youtube/websub?hub.mode=subscribe&hub.topic=${topic}&hub.challenge=%3Cscript%3E&vt=${vt}`), badChallenge, { store })
    assert.equal(badChallenge.status, 400)
    assert.equal(badChallenge.headers['X-Content-Type-Options'], 'nosniff')

    const res = response()
    await websub.handle(request('GET', `/youtube/websub?hub.mode=subscribe&hub.topic=${topic}&hub.challenge=abc&hub.lease_seconds=3600&vt=${vt}`), res, { store })
    assert.deepEqual([res.status, res.body], [200, 'abc'])
    assert.equal(res.headers['X-Content-Type-Options'], 'nosniff')
    assert.equal(saved[0][0], UC)
    assert.ok(Math.abs(saved[0][1] - Date.now() - 3600 * 1000) < 5000)
  })

  test('refuses to confirm a channel it does not follow', async () => {
    const unknown = 'UC' + 'x'.repeat(22)
    const res = response()
    const topic = encodeURIComponent(websub.topicOf(unknown))
    const vt = websub.verifyTokenOf(unknown, SECRET)
    await websub.handle(request('GET', `/youtube/websub?hub.mode=subscribe&hub.topic=${topic}&hub.challenge=abc&vt=${vt}`), res, { store })
    assert.equal(res.status, 404)
  })

  test('passes on a signed notification, and silently drops an unsigned or forged one', async () => {
    const body = `<feed><entry><yt:videoId>abcdefghijk</yt:videoId><yt:channelId>${UC}</yt:channelId></entry></feed>`
    const relayed = []
    const relay = n => relayed.push(n)
    for (const signature of [sign(body), undefined, sign(body, 'wrong'), `sha1=${'あ'.repeat(40)}`]) {
      const res = response()
      await websub.handle(request('POST', '/youtube/websub', { body, headers: signature ? { 'x-hub-signature': signature } : {} }), res, { store, relay })
      assert.equal(res.status, 204)
    }
    assert.deepEqual(relayed, [{ channelID: UC, videoID: 'abcdefghijk' }])
  })

  test('answers 404 to any other path', async () => {
    const res = response()
    await websub.handle(request('GET', '/'), res, { store })
    assert.equal(res.status, 404)
  })

  test('subscribes channels that have no subscription or one running out, with the secret and vt', async () => {
    const posts = []
    const fetchImpl = async (url, init) => {
      posts.push({ url, params: Object.fromEntries(new URLSearchParams(init.body)) })
      return { ok: false, status: 202 }
    }
    await websub.renew({ websubDue: async () => [UC] }, fetchImpl)
    assert.equal(posts[0].url, 'https://pubsubhubbub.appspot.com/subscribe')
    assert.deepEqual(posts[0].params, {
      'hub.callback': `https://robo.up.railway.app/youtube/websub?vt=${websub.verifyTokenOf(UC, SECRET)}`,
      'hub.topic': websub.topicOf(UC),
      'hub.verify': 'async',
      'hub.mode': 'subscribe',
      'hub.secret': SECRET,
      'hub.lease_seconds': String(5 * 24 * 60 * 60)
    })
  })

  test('a refusal is logged with the reason the hub gives', async () => {
    const logged = []
    const logger = global.logger
    global.logger = { ...logger, warn: m => logged.push(m) }
    try {
      await websub.renew({ websubDue: async () => [UC] }, async () => ({ ok: false, status: 400, text: async () => 'Invalid value for hub.callback:\n  not reachable' }))
    } finally {
      global.logger = logger
    }
    assert.deepEqual(logged, [`[WEBSUB]: hub refused ${UC}: HTTP 400 Invalid value for hub.callback: not reachable`])
  })

  test('does not start renew loop without a public URL and a secret', () => {
    delete process.env.YOUTUBE_WEBSUB_URL
    assert.equal(websub.startRenewLoop(), null)
  })
})
