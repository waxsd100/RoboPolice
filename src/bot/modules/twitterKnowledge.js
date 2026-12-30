// The streamer's own X (Twitter) posts as knowledge, next to the wiki (wikiKnowledge.js).
// TWITTER_ACCOUNTS names the accounts (comma-separated, without @). Their posts are read through
// FxTwitter's public API (api.fxtwitter.com), newest first, page by page: the first time up to
// TWITTER_MAX_PAGES pages back, afterwards until posts already stored. Reposts of others are left
// out; replies are kept. Every TWITTER_REFRESH_HOURS (default 6), one request every 2 seconds.
//
// Posts are stored in x_posts. Each month's posts also become one page of the knowledge tables as
// source 'x' (title "@account のポスト（2026年10月）", one line per post with its date and URL), so
// knowledge is taken out of them and they are searched with search_wiki like the wiki. Only the
// months with new posts are written again, and within them only the parts that changed are read again.
//
// FxTwitter is a third-party service, not X's API: it may change or stop. When it fails, nothing
// stored is lost and the next run tries again.
const { knowledgeSetting } = require('../utils/knowledgeDefaults')
const knowledgeStore = require('../../db/interfaces/postgres/xKnowledge')
const store = require('../../db/interfaces/postgres/xPosts')

const API = 'https://api.fxtwitter.com/2/profile'
const V1_API = 'https://api.fxtwitter.com'
const DEFAULT_REFRESH_HOURS = 6
const DEFAULT_MAX_PAGES = 100
const DELAY_MS = 2000
const MAX_PART = 1500
const TIMEOUT_MS = 20 * 1000
const FAILURE_RETRIES = 3
const QUARTER_HOUR_MS = 15 * 60 * 1000
const QUARTER_OFFSET_MS = 30 * 1000
const MIN_RETRY_DELAY_MS = 60 * 1000

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const resolvedIds = new Map()

function clearIdCache () {
  resolvedIds.clear()
}

function accounts () {
  return String(knowledgeSetting('TWITTER_ACCOUNTS')).split(',').map(s => s.trim().replace(/^@/, '')).filter(a => /^\w{1,15}$/.test(a))
}

function enabled () {
  return accounts().length !== 0
}

function setting (name, fallback) {
  const n = Number(process.env[name])
  return process.env[name] && Number.isFinite(n) && n > 0 ? n : fallback
}

const TRIES = 3

// FxTwitter now and then answers a request it answers fine a moment later with 404 or 5xx, so a
// failed request is tried again a few times before giving up.
async function getJSON (url, { fetchImpl = fetch, wait = sleep } = {}) {
  let last
  for (let i = 0; i < TRIES; i++) {
    if (i) await wait(DELAY_MS * 2 * i)
    try {
      const res = await fetchImpl(url, { headers: { 'User-Agent': 'RoboPolice (+https://github.com/waxsd100/RoboPolice)' }, signal: AbortSignal.timeout(TIMEOUT_MS) })
      if (res.ok) return res.json()
      last = new Error(`FxTwitter ${url}: HTTP ${res.status}`)
    } catch (e) {
      last = e
    }
  }
  throw last
}

function timelineUrl (target, { cursor = null, withReplies = false } = {}) {
  const params = []
  if (withReplies) params.push('with_replies=true')
  if (cursor) params.push(`cursor=${encodeURIComponent(cursor)}`)
  return `${API}/${target}/statuses${params.length ? `?${params.join('&')}` : ''}`
}

// FxTwitter's v2 handle lookup intermittently fails with HTTP 404 when X's shared guest session is
// rate-limited, while the v1 profile endpoint still returns the numeric rest_id which v2 accepts
// as `id:<rest_id>`.
async function resolveUserId (account, { fetchJSON = getJSON, idCache = resolvedIds } = {}) {
  const key = account.toLowerCase()
  if (idCache.has(key)) return idCache.get(key)
  try {
    const data = await fetchJSON(`${V1_API}/${encodeURIComponent(account)}`)
    const id = String(data?.user?.id || '').trim()
    if (/^\d+$/.test(id)) {
      idCache.set(key, id)
      return id
    }
  } catch (_) {}
  return null
}

// A post as stored, or null for a repost of someone else's.
function toPost (t, account) {
  if (t.reposted_by || String(t.author?.screen_name || '').toLowerCase() !== account.toLowerCase()) return null
  const out = {
    id: String(t.id),
    account,
    url: t.url || `https://x.com/${account}/status/${t.id}`,
    text: String(t.text || '').trim(),
    createdAt: new Date(t.created_timestamp ? t.created_timestamp * 1000 : t.created_at),
    replyTo: t.replying_to?.screen_name || null,
    mediaUrls: [...(t.media?.photos || []), ...(t.media?.videos || [])].map(m => m.url).filter(Boolean)
  }
  if (t.author?.description) {
    Object.defineProperty(out, 'authorProfile', {
      value: {
        name: t.author.name || account,
        screenName: t.author.screen_name || account,
        description: String(t.author.description).trim(),
        location: t.author.location || null,
        website: t.author.website?.url || null,
        followers: Number.isInteger(t.author.followers) ? t.author.followers : null,
        joined: t.author.joined || null
      }
    })
  }
  return out
}

function profilePage (account, author) {
  const lines = [
    `名前: ${author.name} (@${author.screenName})`,
    `自己紹介: ${author.description}`,
    author.location ? `場所: ${author.location}` : '',
    author.website ? `Webサイト: ${author.website}` : '',
    Number.isInteger(author.followers) ? `フォロワー数: ${author.followers}` : '',
    author.joined ? `アカウント作成日: ${String(author.joined).slice(0, 10)}` : '',
    `URL: https://x.com/${account}`
  ].filter(Boolean)
  return {
    url: `https://x.com/${account}#profile`,
    title: `@${account} のプロフィール`,
    sections: [{ heading: `@${account} のプロフィール`, text: lines.join('\n'), images: [] }]
  }
}

async function fetchFirstPage (account, { fetchJSON = getJSON, idCache = resolvedIds } = {}) {
  const key = account.toLowerCase()
  const cachedId = idCache.get(key)
  let target = cachedId ? `id:${cachedId}` : encodeURIComponent(account)
  let lastErr
  try {
    return { data: await fetchJSON(timelineUrl(target)), target, withReplies: false }
  } catch (e) {
    lastErr = e
  }

  if (!cachedId) {
    const numericId = await resolveUserId(account, { fetchJSON, idCache })
    if (numericId) {
      target = `id:${numericId}`
      try {
        return { data: await fetchJSON(timelineUrl(target)), target, withReplies: false }
      } catch (e) {
        lastErr = e
      }
    }
  }

  // Fallback to with_replies=true, which hits X's UserTweetsAndReplies query path when UserTweets fails.
  try {
    return { data: await fetchJSON(timelineUrl(target, { withReplies: true })), target, withReplies: true }
  } catch (e) {
    throw lastErr || e
  }
}

// The account's posts, newest first, until `known` posts or `maxPages` pages.
async function readTimeline (account, { known = new Set(), maxPages = setting('TWITTER_MAX_PAGES', DEFAULT_MAX_PAGES), fetchJSON = getJSON, delay = DELAY_MS, idCache = resolvedIds } = {}) {
  const posts = []
  let cursor = null
  let target = encodeURIComponent(account)
  let withReplies = false
  for (let page = 0; page < maxPages; page++) {
    let data
    if (page === 0) {
      const first = await fetchFirstPage(account, { fetchJSON, idCache })
      data = first.data
      target = first.target
      withReplies = first.withReplies
    } else {
      data = await fetchJSON(timelineUrl(target, { cursor, withReplies }))
    }
    const results = data.results || []
    const own = results.map(t => toPost(t, account)).filter(Boolean)
    posts.push(...own.filter(p => !known.has(p.id)))
    // A page whose own posts are all stored already: everything older is stored too.
    if (!results.length || (own.length && own.every(p => known.has(p.id)))) break
    cursor = data.cursor?.bottom
    if (!cursor) break
    await sleep(delay)
  }
  return posts
}

const monthOf = date => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit' }).format(date)
const dayOf = date => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(date)
const pageUrl = (account, month) => `https://x.com/${account}#${month}`

// One month's posts as the parts of a page: one line per post, cut into parts of at most MAX_PART.
function monthSections (account, month, posts) {
  const [year, m] = month.split('-')
  const lines = posts.map(p => `[${dayOf(new Date(p.created_at))}]${p.reply_to ? ` @${p.reply_to} への返信:` : ''} ${p.text.replace(/\s+/g, ' ')} ${p.url}`)
  const sections = []
  let current = []
  for (const line of lines) {
    if (current.length && [...current, line].join('\n').length > MAX_PART) {
      sections.push(current)
      current = []
    }
    current.push(line.slice(0, MAX_PART))
  }
  if (current.length) sections.push(current)
  return {
    title: `@${account} のポスト（${year}年${Number(m)}月）`,
    sections: sections.map((s, i) => ({ heading: `${year}年${Number(m)}月 ${i + 1}`, text: s.join('\n'), images: [] }))
  }
}

// Delay until the next :00:30 / :15:30 / :30:30 / :45:30 window, when FxTwitter's upstream
// 15-minute quota resets (at least MIN_RETRY_DELAY_MS).
function nextQuarterHourDelayMs (now = Date.now()) {
  const next = Math.ceil((now - QUARTER_OFFSET_MS) / QUARTER_HOUR_MS) * QUARTER_HOUR_MS + QUARTER_OFFSET_MS
  const delta = next - now
  return delta >= MIN_RETRY_DELAY_MS ? delta : delta + QUARTER_HOUR_MS
}

// Reads new posts of every account and writes the months they are in. Resolves to how many were new.
let running = false
async function refresh ({ fetchJSON } = {}) {
  if (running || !enabled()) return null
  running = true
  try {
    let added = 0
    for (const account of accounts()) {
      const known = await store.knownIds(account)
      const posts = await readTimeline(account, { known, ...(fetchJSON ? { fetchJSON, delay: 0 } : {}) })
      const author = posts.find(p => p.authorProfile)?.authorProfile
      if (author) {
        const prof = profilePage(account, author)
        await knowledgeStore.savePage(prof.url, prof.title, prof.sections)
      }
      const fresh = await store.savePosts(posts)
      for (const month of new Set(fresh.map(p => monthOf(p.createdAt)))) {
        const page = monthSections(account, month, await store.postsOfMonth(account, month))
        await knowledgeStore.savePage(pageUrl(account, month), page.title, page.sections)
      }
      if (fresh.length) global.logger.info(`[X]: ${fresh.length} new post(s) of @${account}`)
      added += fresh.length
    }
    if (added) await require('./wikiKnowledge').processPending(m => global.logger.warn(`[X]: ${m}`))
    return added
  } catch (e) {
    global.logger.warn(`[X]: Reading posts failed, trying again later: ${e.message}`)
    return null
  } finally {
    running = false
  }
}

function startTwitter () {
  if (!enabled()) return null
  global.logger.startup(`[X]: Reading the posts of ${accounts().map(a => `@${a}`).join(', ')} as knowledge.`)
  let retryTimer = null
  const clearRetry = () => {
    if (retryTimer) {
      clearTimeout(retryTimer)
      retryTimer = null
    }
  }
  const runWithRetry = (retriesLeft = FAILURE_RETRIES) => {
    clearRetry()
    refresh().then(res => {
      if (res === null && enabled() && retriesLeft > 0) {
        retryTimer = setTimeout(() => runWithRetry(retriesLeft - 1), nextQuarterHourDelayMs())
        retryTimer.unref?.()
      }
    }).catch(() => {})
  }
  runWithRetry()
  return setInterval(() => runWithRetry(), setting('TWITTER_REFRESH_HOURS', DEFAULT_REFRESH_HOURS) * 3600 * 1000)
}

module.exports = { startTwitter, refresh, readTimeline, getJSON, toPost, profilePage, monthSections, accounts, enabled, resolveUserId, clearIdCache, nextQuarterHourDelayMs }
