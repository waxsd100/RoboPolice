// Push notifications from YouTube (WebSub, formerly PubSubHubbub), so a new stream is seen in
// seconds rather than at the next poll. Runs in the master process: it subscribes every configured
// channel at Google's hub, renews the subscriptions before they lapse, and answers the hub's
// callbacks over HTTP, passing each notification to the workers (src/bot/modules/liveWatcher.js).
//
// Needs a public HTTPS address for the service (YOUTUBE_WEBSUB_URL, e.g. a Railway domain) and a
// secret the hub signs notifications with (YOUTUBE_WEBSUB_SECRET). Without both, nothing runs and
// streams are still found by polling.
const crypto = require('crypto')
const zenoh = require('./zenoh')

function broadcast (message) {
  return require('./workerlistener').broadcast(message)
}

const HUB = 'https://pubsubhubbub.appspot.com/subscribe'
const PATH = '/youtube/websub'
const LEASE_SECONDS = 5 * 24 * 60 * 60
const RENEW_EVERY_MS = 60 * 60 * 1000
const RENEW_BEFORE_MS = 24 * 60 * 60 * 1000
const MAX_BODY = 256 * 1024
const CHALLENGE_RE = /^[A-Za-z0-9._~-]{1,256}$/
const WEBSUB_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'no-store'
})

const topicOf = channelID => `https://www.youtube.com/xml/feeds/videos.xml?channel_id=${channelID}`
const channelOfTopic = topic => String(topic || '').match(/channel_id=(UC[\w-]{22})/)?.[1] || null

function enabled () {
  return !!(process.env.YOUTUBE_WEBSUB_URL && process.env.YOUTUBE_WEBSUB_SECRET && process.env.YOUTUBE_API_KEY)
}

function callbackURL () {
  return `${process.env.YOUTUBE_WEBSUB_URL.replace(/\/+$/, '')}${PATH}`
}

function verifyTokenOf (channelID, secret = process.env.YOUTUBE_WEBSUB_SECRET) {
  if (!secret || !channelID) return ''
  return crypto.createHmac('sha256', secret).update(`websub-verify:${channelID}`).digest('hex').slice(0, 32)
}

function validVerifyToken (channelID, given, secret = process.env.YOUTUBE_WEBSUB_SECRET) {
  const expectedHex = verifyTokenOf(channelID, secret)
  if (!expectedHex || typeof given !== 'string' || !given) return false
  const expected = Buffer.from(expectedHex, 'utf8')
  const actual = Buffer.from(given, 'utf8')
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual)
}

// The hub signs each notification with the secret given when subscribing: X-Hub-Signature: sha1=…
function validSignature (body, header, secret = process.env.YOUTUBE_WEBSUB_SECRET) {
  const [algorithm, given] = String(header || '').split('=')
  if (!['sha1', 'sha256'].includes(algorithm) || !given || !secret) return false
  const expected = Buffer.from(crypto.createHmac(algorithm, secret).update(body).digest('hex'))
  const actual = Buffer.from(given)
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual)
}

// The channel and video a notification is about (an Atom entry), or null.
function parseNotification (xml) {
  const channelID = xml.match(/<yt:channelId>(UC[\w-]{22})<\/yt:channelId>/)?.[1]
  const videoID = xml.match(/<yt:videoId>([\w-]{11})<\/yt:videoId>/)?.[1]
  return channelID ? { channelID, videoID: videoID || null } : null
}

// Handles one request. store: { isKnownChannel, saveWebsub }; relay(notification) passes it on.
async function handle (req, res, { store, relay = n => broadcast({ type: 'youtubePush', ...n }) }) {
  const url = new URL(req.url, 'http://localhost')
  if (url.pathname !== PATH) {
    res.writeHead(404, WEBSUB_HEADERS).end()
    return
  }
  if (req.method === 'GET') {
    // The hub confirming a (un)subscription: echo the challenge only for channels we follow (subscribe)
    // or channels we no longer follow (unsubscribe), gated by our HMAC verify token when configured.
    const mode = url.searchParams.get('hub.mode')
    const topic = url.searchParams.get('hub.topic') || ''
    const channelID = channelOfTopic(topic)
    if (!channelID || topic !== topicOf(channelID) || (mode !== 'subscribe' && mode !== 'unsubscribe')) {
      res.writeHead(404, WEBSUB_HEADERS).end()
      return
    }
    const challenge = url.searchParams.get('hub.challenge') || ''
    if (!CHALLENGE_RE.test(challenge)) {
      res.writeHead(400, WEBSUB_HEADERS).end()
      return
    }
    if (process.env.YOUTUBE_WEBSUB_SECRET) {
      if (!validVerifyToken(channelID, url.searchParams.get('vt'), process.env.YOUTUBE_WEBSUB_SECRET)) {
        res.writeHead(404, WEBSUB_HEADERS).end()
        return
      }
    }
    let wanted = false
    if (mode === 'subscribe') {
      wanted = await store.isKnownChannel(channelID)
    } else if (mode === 'unsubscribe') {
      wanted = !(await store.isKnownChannel(channelID))
    }
    if (!wanted) {
      res.writeHead(404, WEBSUB_HEADERS).end()
      return
    }
    if (mode === 'subscribe') {
      const rawLease = Number(url.searchParams.get('hub.lease_seconds'))
      const lease = Number.isFinite(rawLease) && rawLease > 0 ? Math.min(rawLease, LEASE_SECONDS * 2) : LEASE_SECONDS
      await store.saveWebsub(channelID, new Date(Date.now() + lease * 1000))
    }
    res.writeHead(200, { ...WEBSUB_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' }).end(challenge)
    return
  }
  if (req.method === 'POST') {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
      size += chunk.length
      if (size > MAX_BODY) {
        res.writeHead(413, WEBSUB_HEADERS).end()
        req.destroy?.()
        return
      }
      chunks.push(chunk)
    }
    const body = Buffer.concat(chunks)
    // A notification that isn't signed with our secret is not from the hub: ignore it, but answer
    // 2xx as the WebSub spec asks, so a forger learns nothing.
    if (validSignature(body, req.headers['x-hub-signature'])) {
      const notification = parseNotification(body.toString('utf8'))
      if (notification) {
        relay(notification)
        if (zenoh.isEnabled()) {
          zenoh.publishEvent({
            guildId: 'global',
            kind: 'live',
            severity: 'info',
            title: `YouTube WebSub プッシュ受信 (${notification.channelID})`,
            summary: notification.videoID ? `videoId: ${notification.videoID}` : 'チャンネル更新通知',
            meta: {
              source: 'websub',
              channelId: notification.channelID,
              videoId: notification.videoID || null
            }
          })
        }
      }
    }
    res.writeHead(204, WEBSUB_HEADERS).end()
    return
  }
  res.writeHead(405, WEBSUB_HEADERS).end()
}

// Asks the hub to (re)subscribe a channel; the hub confirms through a GET to the callback.
async function subscribe (channelID, modeOrFetch = 'subscribe', maybeFetch = fetch) {
  const mode = typeof modeOrFetch === 'string' ? modeOrFetch : 'subscribe'
  const fetchImpl = typeof modeOrFetch === 'function' ? modeOrFetch : maybeFetch
  const secret = process.env.YOUTUBE_WEBSUB_SECRET
  const hubCallback = secret ? `${callbackURL()}?vt=${verifyTokenOf(channelID, secret)}` : callbackURL()
  const params = {
    'hub.callback': hubCallback,
    'hub.topic': topicOf(channelID),
    'hub.verify': 'async',
    'hub.mode': mode,
    'hub.lease_seconds': String(LEASE_SECONDS)
  }
  if (secret) params['hub.secret'] = secret
  const res = await fetchImpl(HUB, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params),
    signal: AbortSignal.timeout(15000)
  })
  if (!res.ok && res.status !== 202) {
    // The hub says why in the body (e.g. an unreachable callback, or a secret over 200 bytes).
    const reason = await Promise.resolve(res.text?.()).catch(() => '')
    throw new Error(`hub refused ${channelID}: HTTP ${res.status}${reason ? ` ${String(reason).replace(/\s+/g, ' ').trim().slice(0, 300)}` : ''}`)
  }
}

// Subscribes channels that have no subscription or whose subscription runs out within a day.
async function renew (store, fetchImpl) {
  if (!store) {
    if (!enabled()) return
    store = require('../db/interfaces/postgres/youtube')
  }
  for (const channelID of await store.websubDue(new Date(Date.now() + RENEW_BEFORE_MS))) {
    await subscribe(channelID, fetchImpl).catch(e => global.logger.warn(`[WEBSUB]: ${e.message}`))
  }
}

function startRenewLoop (store = null) {
  if (!enabled()) return null
  const dbStore = store || require('../db/interfaces/postgres/youtube')
  renew(dbStore).catch(e => global.logger.warn(`[WEBSUB]: ${e.message}`))
  const timer = setInterval(() => renew(dbStore).catch(e => global.logger.warn(`[WEBSUB]: ${e.message}`)), RENEW_EVERY_MS)
  timer.unref?.()
  return timer
}

module.exports = { startRenewLoop, enabled, callbackURL, verifyTokenOf, handle, subscribe, renew, broadcast, validSignature, parseNotification, topicOf, PATH }
