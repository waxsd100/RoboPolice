// Search messages containing a specific word/phrase and delete them from Discord + PostgreSQL.
// Shared by the `/purgeword` slash command (bot worker) and the Web Operations Console (master).
//
// Deletion strategy follows Discord's API rules:
//   - Messages strictly under 14 days old (with a 5-minute clock-skew margin) and >= 2 in the same
//     channel use POST /channels/{channel_id}/messages/bulk-delete (up to 100 IDs per request).
//   - Single messages or messages >= 14 days old use DELETE /channels/{channel_id}/messages/{id}.
//   - If bulk-delete returns 400 (e.g. error 50034 for an aged message), that chunk falls back to
//     single deletes automatically.
//   - If a channel returns 403 (Missing Access / Missing Permissions), remaining items in that
//     channel are marked `missing_permission` immediately without wasting API calls.
const pool = require('../../db/clients/postgres')
const searchIndexes = require('../../db/searchIndexes')
const { fromStoredContent, toStoredContent } = require('../../db/interfaces/postgres/create')
const deleteDB = require('../../db/interfaces/postgres/delete')
const altDB = require('../../db/interfaces/postgres/altDetection')
const messageBatcher = require('../../db/messageBatcher')
const zenoh = require('../../miscellaneous/zenoh')
const workerListener = require('../../miscellaneous/workerlistener')
const botDeleteRegistry = require('../utils/botDeleteRegistry')
const { snowflakeToMs, SNOWFLAKE_RE } = require('../utils/snowflake')
const { clamp } = require('../utils/textClean')

const DISCORD_API = 'https://discord.com/api/v10'
const MATCH_MODES = Object.freeze(['contains', 'word', 'exact'])
const MAX_WORD_LEN = 100
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 100
const MAX_DAYS = 365
const MAX_DELETE_PER_RUN = 100
const BULK_DELETE_CHUNK_SIZE = 100
// Discord rejects bulk-delete for messages >= 14 days old; keep a 5-minute safety margin.
const BULK_DELETE_MAX_AGE_MS = (14 * 24 * 60 * 60 * 1000) - (5 * 60 * 1000)
const LIVE_SCAN_MAX_MESSAGES = 500
const LIVE_SCAN_PAGE_SIZE = 100
const MAX_429_RETRIES = 3
const MAX_RETRY_WAIT_MS = 15000
const MAX_RESET_WAIT_MS = 10000
const MAX_AUDIT_REASON_LEN = 500
const WORD_FILTER_SCAN_CAP = 2000

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function cleanWord (raw) {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  return s.slice(0, MAX_WORD_LEN)
}

function normalizeMatchMode (raw) {
  const s = String(raw || 'contains').trim().toLowerCase()
  return MATCH_MODES.includes(s) ? s : 'contains'
}

function clampLimit (raw, fallback = DEFAULT_LIMIT, max = MAX_LIMIT) {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(Math.floor(n), max)
}

function parseDays (raw) {
  if (raw === undefined || raw === null || raw === '') return null
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return null
  return Math.min(Math.floor(n), MAX_DAYS)
}

function escapeLike (text) {
  return String(text || '').replace(/[\\%_]/g, m => `\\${m}`)
}

function escapeRegExp (text) {
  return String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// Builds a safe literal-escaped matcher for whole-word / token matching across ASCII and Unicode.
// For ASCII edges (letters/digits/underscore), avoids matching inside a longer ASCII identifier
// (e.g. "cat" does not match "category"). For non-ASCII letters/digits, requires start/end or
// whitespace/punctuation/symbol boundaries.
function buildWordRegex (word) {
  const escaped = escapeRegExp(word)
  const chars = [...word]
  const first = chars[0] || ''
  const last = chars[chars.length - 1] || ''
  const leftBoundary = /^[A-Za-z0-9_]$/.test(first)
    ? '(?<![A-Za-z0-9_])'
    : (/^[\p{L}\p{N}]$/u.test(first) ? '(?<=^|[\\s\\p{P}\\p{S}])' : '')
  const rightBoundary = /^[A-Za-z0-9_]$/.test(last)
    ? '(?![A-Za-z0-9_])'
    : (/^[\p{L}\p{N}]$/u.test(last) ? '(?=$|[\\s\\p{P}\\p{S}])' : '')
  return new RegExp(`${leftBoundary}${escaped}${rightBoundary}`, 'iu')
}

function matchesWord (content, word, matchMode = 'contains') {
  const q = cleanWord(word)
  if (!q) return false
  const text = String(content ?? '')
  if (!text) return false
  const mode = normalizeMatchMode(matchMode)
  if (mode === 'exact') {
    return text.trim().toLowerCase() === q.toLowerCase()
  }
  if (mode === 'word') {
    return buildWordRegex(q).test(text)
  }
  return text.toLowerCase().includes(q.toLowerCase())
}

function isBulkDeleteEligible (messageID, now = Date.now()) {
  const ts = snowflakeToMs(messageID)
  if (ts === null) return false
  return (now - ts) < BULK_DELETE_MAX_AGE_MS
}

function decodeStoredContent (stored) {
  return fromStoredContent(stored)
}

function hasBigramSupport (term) {
  return [...String(term || '').split(String.fromCharCode(1)).join('')].length >= 2
}

function hasTrigramSupport (term) {
  return [...String(term || '')].length >= 3
}

// Builds a SQL predicate matching both raw text and `toStoredContent`-escaped text stored in
// PostgreSQL `messages` / `alt_message_snapshots` (e.g. URLs `https:\/\/...`, `foo\_bar`).
// Adapts automatically to the fastest ready text GIN index:
//   - `pg_bigm`: pure-C `lower(col) LIKE lower($p)` (default `\` escape) accelerates >=1-char terms
//   - `bigrams`: `robopolice_bigrams(col) @> robopolice_bigrams($p)` accelerates >=2-char terms
//   - `trgm`: `col ILIKE $p ESCAPE '\'` (also paired in exact mode for >=3-char) uses pg_trgm GIN
//   - `none`: plain `ILIKE` / `lower(btrim(...))` without unindexed per-row function overhead
function buildStoredContentPredicate (columnSql, search, mode, params, { useBigrams = undefined, indexMode = undefined } = {}) {
  const stored = toStoredContent(search)
  const hasDistinctStored = Boolean(stored && stored !== 'None' && stored !== search)
  const effectiveMode = indexMode || (useBigrams === false ? 'none' : 'bigrams')

  const branchSql = term => {
    if (effectiveMode === 'pg_bigm') {
      params.push(`%${escapeLike(term)}%`)
      const pLike = `$${params.length}`
      if (mode === 'exact') {
        params.push(term)
        const pEq = `$${params.length}`
        return `(lower(${columnSql}) LIKE lower(${pLike}) AND lower(btrim(${columnSql})) = lower(${pEq}))`
      }
      return `lower(${columnSql}) LIKE lower(${pLike})`
    }

    if (effectiveMode === 'bigrams' && hasBigramSupport(term)) {
      if (mode === 'exact') {
        params.push(term)
        const pTerm = `$${params.length}`
        return `(robopolice_bigrams(${columnSql}) @> robopolice_bigrams(${pTerm}) AND lower(btrim(${columnSql})) = lower(${pTerm}))`
      }
      params.push(`%${escapeLike(term)}%`)
      const pLike = `$${params.length}`
      params.push(term)
      const pTerm = `$${params.length}`
      return `(robopolice_bigrams(${columnSql}) @> robopolice_bigrams(${pTerm}) AND ${columnSql} ILIKE ${pLike} ESCAPE '\\')`
    }

    if (mode === 'exact') {
      if (effectiveMode === 'trgm' && hasTrigramSupport(term)) {
        params.push(`%${escapeLike(term)}%`)
        const pLike = `$${params.length}`
        params.push(term)
        const pEq = `$${params.length}`
        return `(${columnSql} ILIKE ${pLike} ESCAPE '\\' AND lower(btrim(${columnSql})) = lower(${pEq}))`
      }
      params.push(term)
      const pTerm = `$${params.length}`
      return `lower(btrim(${columnSql})) = lower(${pTerm})`
    }

    params.push(`%${escapeLike(term)}%`)
    const pLike = `$${params.length}`
    return `${columnSql} ILIKE ${pLike} ESCAPE '\\'`
  }

  const primary = branchSql(search)
  if (!hasDistinctStored) return primary
  const secondary = branchSql(stored)
  return `(${primary} OR ${secondary})`
}

function summarizeTargets (items, now = Date.now()) {
  const channelMap = new Map()
  const guildMap = new Map()
  let bulkEligibleCount = 0
  let oldMessageCount = 0
  for (const item of items) {
    const chID = String(item.channel_id || item.channelID || '')
    if (!chID) continue
    const chName = item.channel_name || item.channelName || null
    const gID = String(item.guild_id || item.guildID || '')
    const gName = item.guild_name || item.guildName || null
    const entry = channelMap.get(chID) || { channelID: chID, channelName: chName, count: 0 }
    if (!entry.channelName && chName) entry.channelName = chName
    entry.count++
    channelMap.set(chID, entry)

    if (gID) {
      const gEntry = guildMap.get(gID) || { guildID: gID, guildName: gName, count: 0 }
      if (!gEntry.guildName && gName) gEntry.guildName = gName
      gEntry.count++
      guildMap.set(gID, gEntry)
    }

    if (isBulkDeleteEligible(item.id, now)) bulkEligibleCount++
    else oldMessageCount++
  }
  const channelBreakdown = [...channelMap.values()].sort((a, b) => b.count - a.count)
  const guildBreakdown = [...guildMap.values()].sort((a, b) => b.count - a.count)
  return { channelBreakdown, guildBreakdown, bulkEligibleCount, oldMessageCount }
}

function liveAuthorAvatarUrl (msg, guildID = null) {
  const uid = String(msg?.author?.id || '').trim()
  if (!SNOWFLAKE_RE.test(uid)) return null
  const mHash = String(msg?.member?.avatar || '').trim()
  const gid = String(guildID || '').trim()
  if (gid && SNOWFLAKE_RE.test(gid) && /^[a-zA-Z0-9_]+$/.test(mHash)) {
    return `https://cdn.discordapp.com/guilds/${gid}/users/${uid}/avatars/${mHash}.${mHash.startsWith('a_') ? 'gif' : 'png'}?size=128`
  }
  const uHash = String(msg?.author?.avatar || '').trim()
  if (/^[a-zA-Z0-9_]+$/.test(uHash)) {
    return `https://cdn.discordapp.com/avatars/${uid}/${uHash}.${uHash.startsWith('a_') ? 'gif' : 'png'}?size=128`
  }
  if (typeof msg?.author?.avatarURL === 'string' && /^https:\/\/cdn\.discordapp\.com\//.test(msg.author.avatarURL)) {
    return msg.author.avatarURL
  }
  try {
    const idx = Number((BigInt(uid) >> 22n) % 6n)
    return `https://cdn.discordapp.com/embed/avatars/${idx}.png`
  } catch (_) {
    return null
  }
}

// Scans recent messages directly from a Discord channel via Eris `channel.getMessages` so
// messages in unlogged / ignored channels (or guilds without message logging) can still be purged.
async function scanLiveChannel (channel, {
  guildID,
  word,
  authorID = null,
  days = null,
  matchMode = 'contains',
  maxScan = LIVE_SCAN_MAX_MESSAGES,
  now = Date.now()
} = {}) {
  if (!channel || typeof channel.getMessages !== 'function') return []
  const cutoffMs = days ? now - (days * 24 * 60 * 60 * 1000) : null
  const matches = []
  let before = null
  let scanned = 0

  while (scanned < maxScan) {
    const batchLimit = Math.min(LIVE_SCAN_PAGE_SIZE, maxScan - scanned)
    let page
    try {
      const opts = { limit: batchLimit }
      if (before) opts.before = before
      page = await channel.getMessages(opts)
    } catch (err) {
      global.logger?.warn?.(`[WORD-PURGE]: Live scan failed for channel ${channel.id}: ${err?.message || err}`)
      break
    }
    if (!Array.isArray(page) || page.length === 0) break
    scanned += page.length

    let hitCutoff = false
    for (const msg of page) {
      if (!msg?.id) continue
      const msgMs = typeof msg.timestamp === 'number' ? msg.timestamp : (snowflakeToMs(msg.id) || 0)
      if (cutoffMs !== null && msgMs > 0 && msgMs < cutoffMs) {
        hitCutoff = true
        continue
      }
      const msgAuthorId = String(msg.author?.id || '')
      if (authorID && msgAuthorId !== String(authorID)) continue
      if (word && !matchesWord(msg.content, word, matchMode)) continue
      const effGuildId = String(guildID || channel.guild?.id || '')
      matches.push({
        id: String(msg.id),
        guild_id: effGuildId,
        channel_id: String(channel.id),
        channel_name: channel.name || null,
        author_id: msgAuthorId || null,
        author_username: msg.author?.username || null,
        author_global_name: msg.author?.globalName || msg.author?.global_name || null,
        author_nick: msg.member?.nick || null,
        author_avatar_url: liveAuthorAvatarUrl(msg, effGuildId),
        author_bot: Boolean(msg.author?.bot),
        content: String(msg.content || ''),
        ts: msgMs ? new Date(msgMs).toISOString() : null,
        from_live_scan: true
      })
    }

    before = page[page.length - 1].id
    if (hitCutoff || page.length < batchLimit) break
  }

  return matches
}

// Scans recent messages directly from Discord REST API (works in master Web Console process
// where `global.bot` is not available) so unlogged or newly sent messages can be found & deleted.
async function scanLiveChannelRest ({
  channelID,
  guildID = null,
  guildName = null,
  channelName = null,
  word = '',
  authorID = null,
  days = null,
  matchMode = 'contains',
  maxScan = LIVE_SCAN_MAX_MESSAGES,
  token = process.env.BOT_TOKEN,
  fetchImpl = global.fetch,
  wait = sleep,
  now = Date.now()
} = {}) {
  if (!channelID || !SNOWFLAKE_RE.test(String(channelID)) || !token || typeof fetchImpl !== 'function') return []
  const cutoffMs = days ? now - (days * 24 * 60 * 60 * 1000) : null
  const matches = []
  let before = null
  let scanned = 0

  while (scanned < maxScan) {
    const batchLimit = Math.min(LIVE_SCAN_PAGE_SIZE, maxScan - scanned)
    const qs = before ? `limit=${batchLimit}&before=${encodeURIComponent(before)}` : `limit=${batchLimit}`
    let page = null
    for (let attempt = 0; attempt <= MAX_429_RETRIES; attempt++) {
      let res
      try {
        res = await fetchImpl(`${DISCORD_API}/channels/${channelID}/messages?${qs}`, {
          method: 'GET',
          headers: { Authorization: `Bot ${token}` }
        })
      } catch (err) {
        global.logger?.warn?.(`[WORD-PURGE]: REST live scan network error for ${channelID}: ${err?.message || err}`)
        return matches
      }
      if (res.status === 429 && attempt < MAX_429_RETRIES) {
        const json = await res.json().catch(() => null)
        const retrySec = Number(json?.retry_after ?? res.headers?.get?.('retry-after') ?? 1)
        await wait(Math.min(MAX_RETRY_WAIT_MS, Math.max(250, Math.ceil((Number.isFinite(retrySec) ? retrySec : 1) * 1000))))
        continue
      }
      if (!res.ok) return matches
      page = await res.json().catch(() => null)
      break
    }
    if (!Array.isArray(page) || page.length === 0) break
    scanned += page.length

    let hitCutoff = false
    for (const msg of page) {
      if (!msg?.id) continue
      const msgMs = msg.timestamp ? Date.parse(msg.timestamp) : (snowflakeToMs(msg.id) || 0)
      if (cutoffMs !== null && msgMs > 0 && msgMs < cutoffMs) {
        hitCutoff = true
        continue
      }
      const msgAuthorId = String(msg.author?.id || '')
      if (authorID && msgAuthorId !== String(authorID)) continue
      if (word && !matchesWord(msg.content, word, matchMode)) continue
      const attachmentUrls = Array.isArray(msg.attachments) ? msg.attachments.map(a => a?.url).filter(Boolean) : []
      matches.push({
        id: String(msg.id),
        guild_id: guildID ? String(guildID) : null,
        guild_name: guildName || null,
        channel_id: String(channelID),
        channel_name: channelName || null,
        author_id: msgAuthorId || null,
        author_username: msg.author?.username || null,
        author_global_name: msg.author?.global_name || msg.author?.globalName || null,
        author_nick: msg.member?.nick || null,
        author_avatar_url: liveAuthorAvatarUrl(msg, guildID),
        author_bot: Boolean(msg.author?.bot),
        content: String(msg.content || ''),
        attachment_urls: attachmentUrls,
        ts: msgMs ? new Date(msgMs).toISOString() : null,
        from_live_scan: true
      })
    }

    before = page[page.length - 1].id
    if (hitCutoff || page.length < batchLimit) break
  }

  return matches
}

// Searches stored messages in PostgreSQL (and optionally merges recent live messages from a
// specific Discord channel). Only returns messages with a valid channel_id (required for deletion).
async function searchMatchingMessages ({
  guildID = null,
  word,
  channelID = null,
  authorID = null,
  days = null,
  matchMode = 'contains',
  limit = DEFAULT_LIMIT,
  offset = 0,
  liveChannel = null,
  includeLiveRest = false,
  token = process.env.BOT_TOKEN,
  fetchImpl = global.fetch,
  wait = sleep,
  flushBatch = false,
  poolImpl = pool,
  useBigrams = undefined,
  now = Date.now()
} = {}) {
  const clean = cleanWord(word)
  if (!clean) {
    return {
      word: clean,
      matchMode: normalizeMatchMode(matchMode),
      total: 0,
      items: [],
      truncated: false,
      channelBreakdown: [],
      guildBreakdown: [],
      bulkEligibleCount: 0,
      oldMessageCount: 0,
      liveScanned: false
    }
  }

  const mode = normalizeMatchMode(matchMode)
  const lim = clampLimit(limit, DEFAULT_LIMIT, MAX_LIMIT)
  const off = Math.max(0, Math.floor(Number(offset) || 0))
  const safeDays = parseDays(days)

  if (flushBatch && typeof messageBatcher?.submitBatch === 'function') {
    await messageBatcher.submitBatch(Infinity).catch(() => {})
  }

  const conds = ['m.channel_id IS NOT NULL']
  const params = []

  if (guildID) {
    params.push(String(guildID))
    conds.push(`m.guild_id = $${params.length}`)
  }
  if (channelID) {
    params.push(String(channelID))
    conds.push(`m.channel_id = $${params.length}`)
  }
  if (authorID) {
    params.push(String(authorID))
    conds.push(`m.author_id = $${params.length}`)
  }
  if (safeDays) {
    params.push(safeDays)
    conds.push(`m.ts >= now() - ($${params.length}::int * INTERVAL '1 day')`)
  }
  const indexMode = useBigrams !== undefined
    ? (useBigrams ? 'bigrams' : 'none')
    : (poolImpl === pool ? await searchIndexes.getTextIndexMode('messages') : 'bigrams')
  conds.push(buildStoredContentPredicate('m.content', clean, mode, params, { indexMode }))

  const where = `WHERE ${conds.join(' AND ')}`
  const buildEnrichedQuery = limitOffsetClause => `
    WITH matched AS (
      SELECT m.id, m.guild_id, m.channel_id, m.author_id, m.content, m.ts
      FROM messages m
      ${where}
      ORDER BY m.ts DESC
      ${limitOffsetClause}
    )
    SELECT m.id, m.guild_id, g.name AS guild_name, m.channel_id, c.name AS channel_name,
           m.author_id, p.username AS author_username, p.global_name AS author_global_name,
           p.nick AS author_nick, p.avatar_url AS author_avatar_url,
           m.content, m.ts
    FROM matched m
    LEFT JOIN guilds g ON g.id = m.guild_id
    LEFT JOIN discord_channels c ON c.id = m.channel_id
    LEFT JOIN member_activity_profiles p ON p.guild_id = m.guild_id AND p.user_id = m.author_id
    ORDER BY m.ts DESC`

  let dbTotal = 0
  let dbItems = []
  let dbHasMore = false
  let totalExact = true

  if (mode === 'word') {
    const fetchCap = Math.min(Math.max((off + lim) * 6, 300), WORD_FILTER_SCAN_CAP)
    const { rows } = await poolImpl.query(
      buildEnrichedQuery(`LIMIT $${params.length + 1}`),
      [...params, fetchCap]
    )
    const decoded = rows.map(r => ({ ...r, content: decodeStoredContent(r.content) }))
    const filtered = decoded.filter(r => matchesWord(r.content, clean, 'word'))
    dbHasMore = filtered.length > off + lim || rows.length >= fetchCap
    totalExact = rows.length < fetchCap
    dbTotal = filtered.length
    dbItems = filtered.slice(off, off + lim)
  } else {
    const { rows } = await poolImpl.query(
      buildEnrichedQuery(`LIMIT $${params.length + 1} OFFSET $${params.length + 2}`),
      [...params, lim + 1, off]
    )
    dbHasMore = rows.length > lim
    const pageRows = dbHasMore ? rows.slice(0, lim) : rows
    dbItems = pageRows.map(r => ({ ...r, content: decodeStoredContent(r.content) }))
    totalExact = !dbHasMore && (dbItems.length > 0 || off === 0)
    dbTotal = off + dbItems.length
  }

  let items = dbItems
  let total = dbTotal
  let hasMore = dbHasMore
  let liveScanned = false

  if ((liveChannel || (includeLiveRest && channelID)) && off === 0) {
    liveScanned = true
    const liveMatches = liveChannel
      ? await scanLiveChannel(liveChannel, {
        guildID,
        word: clean,
        authorID,
        days: safeDays,
        matchMode: mode,
        now
      })
      : await scanLiveChannelRest({
        channelID,
        guildID,
        word: clean,
        authorID,
        days: safeDays,
        matchMode: mode,
        token,
        fetchImpl,
        wait,
        now
      })
    if (liveMatches.length > 0) {
      const byId = new Map()
      for (const r of dbItems) byId.set(String(r.id), r)
      let addedFromLive = 0
      for (const lm of liveMatches) {
        if (!byId.has(lm.id)) {
          byId.set(lm.id, lm)
          addedFromLive++
        }
      }
      total = Math.max(dbTotal + addedFromLive, byId.size)
      if (byId.size > lim) hasMore = true
      items = [...byId.values()]
        .sort((a, b) => {
          const ta = a.ts ? new Date(a.ts).getTime() : (snowflakeToMs(a.id) || 0)
          const tb = b.ts ? new Date(b.ts).getTime() : (snowflakeToMs(b.id) || 0)
          return tb - ta
        })
        .slice(0, lim)
    }
  }

  const summary = summarizeTargets(items, now)
  return {
    word: clean,
    matchMode: mode,
    total,
    hasMore,
    totalExact,
    items,
    truncated: hasMore || total > items.length,
    ...summary,
    liveScanned
  }
}

function encodeAuditReason (reason) {
  const clean = clamp(String(reason || 'RoboPolice word purge').replace(/[\r\n]+/g, ' ').trim(), MAX_AUDIT_REASON_LEN)
  return encodeURIComponent(clean || 'RoboPolice word purge')
}

function isPermissionCode (status, code) {
  return status === 403 || code === 50013 || code === 50001
}

function isAlreadyGoneCode (status, code) {
  return status === 404 || code === 10008 || code === 10003
}

function isBulkAgeOrInvalidError (status, code) {
  return status === 400 && (code === 50034 || code === 50035 || code === 10008 || code === 0 || code === null)
}

async function discordRequest ({ method, path, body = null, reason = '', token, fetchImpl = global.fetch, wait = sleep }) {
  const headers = {
    Authorization: `Bot ${token}`
  }
  if (reason) headers['X-Audit-Log-Reason'] = encodeAuditReason(reason)
  const opts = { method, headers }
  if (body !== null) {
    headers['Content-Type'] = 'application/json'
    opts.body = JSON.stringify(body)
  }

  for (let attempt = 0; attempt <= MAX_429_RETRIES; attempt++) {
    const res = await fetchImpl(`${DISCORD_API}${path}`, opts)
    let json = null
    if (res.status !== 204) {
      json = await res.json().catch(() => null)
    }

    if (res.status === 429 && attempt < MAX_429_RETRIES) {
      const retrySec = Number(json?.retry_after ?? res.headers?.get?.('retry-after') ?? 1)
      const waitMs = Math.min(MAX_RETRY_WAIT_MS, Math.max(250, Math.ceil((Number.isFinite(retrySec) ? retrySec : 1) * 1000)))
      await wait(waitMs)
      continue
    }

    const remaining = res.headers?.get?.('x-ratelimit-remaining')
    if (remaining === '0' && res.ok) {
      const resetAfter = Number(res.headers?.get?.('x-ratelimit-reset-after') || 0)
      if (Number.isFinite(resetAfter) && resetAfter > 0) {
        await wait(Math.min(MAX_RESET_WAIT_MS, Math.ceil(resetAfter * 1000)))
      }
    }

    return {
      ok: res.ok,
      status: res.status,
      code: typeof json?.code === 'number' ? json.code : null,
      message: json?.message || (res.ok ? '' : `HTTP ${res.status}`)
    }
  }

  return { ok: false, status: 429, code: null, message: 'Rate limited after retries' }
}

// Creates a unified transport supporting either direct Discord REST API (works in master & worker)
// or an Eris bot fallback when BOT_TOKEN is not set (e.g. unit tests with a mocked global.bot).
function createDeleteTransport ({ token = process.env.BOT_TOKEN, bot = null, fetchImpl = global.fetch, wait = sleep } = {}) {
  if (token && typeof fetchImpl === 'function') {
    return {
      available: true,
      async bulkDelete (channelID, ids, reason) {
        return discordRequest({
          method: 'POST',
          path: `/channels/${channelID}/messages/bulk-delete`,
          body: { messages: ids },
          reason,
          token,
          fetchImpl,
          wait
        })
      },
      async deleteOne (channelID, messageID, reason) {
        return discordRequest({
          method: 'DELETE',
          path: `/channels/${channelID}/messages/${messageID}`,
          reason,
          token,
          fetchImpl,
          wait
        })
      }
    }
  }

  if (bot && (typeof bot.deleteMessage === 'function' || typeof bot.deleteMessages === 'function')) {
    return {
      available: true,
      async bulkDelete (channelID, ids, reason) {
        if (typeof bot.deleteMessages !== 'function') {
          return { ok: false, status: 400, code: 0, message: 'bulkDelete unavailable' }
        }
        try {
          await bot.deleteMessages(channelID, ids, reason)
          return { ok: true, status: 204, code: null, message: '' }
        } catch (err) {
          return {
            ok: false,
            status: err?.status || err?.statusCode || err?.res?.statusCode || 500,
            code: typeof err?.code === 'number' ? err.code : null,
            message: String(err?.message || 'Unknown error')
          }
        }
      },
      async deleteOne (channelID, messageID, reason) {
        try {
          await bot.deleteMessage(channelID, messageID, reason)
          return { ok: true, status: 204, code: null, message: '' }
        } catch (err) {
          return {
            ok: false,
            status: err?.status || err?.statusCode || err?.res?.statusCode || 500,
            code: typeof err?.code === 'number' ? err.code : null,
            message: String(err?.message || 'Unknown error')
          }
        }
      }
    }
  }

  return { available: false }
}

// Deletes a bounded list of `{ id, channelID }` (or `{ id, channel_id }`) messages from Discord,
// snapshots moderator-deleted rows for alt-detection integrity, and cleans up PostgreSQL `messages`.
async function deleteMessagesFromDiscord ({
  guildID = null,
  targets = [],
  reason = 'RoboPolice word purge',
  word = '',
  moderatorID = null,
  actorLabel = null,
  bot = null,
  token = process.env.BOT_TOKEN,
  fetchImpl = global.fetch,
  wait = sleep,
  altDBImpl = altDB,
  deleteDBImpl = deleteDB,
  now = Date.now(),
  onProgress = null
} = {}) {
  const deduped = []
  const seen = new Set()
  for (const t of Array.isArray(targets) ? targets : []) {
    const id = String(t?.id || t?.messageID || '').trim()
    const channelID = String(t?.channelID || t?.channel_id || '').trim()
    if (!SNOWFLAKE_RE.test(id) || !SNOWFLAKE_RE.test(channelID)) continue
    if (seen.has(id)) continue
    seen.add(id)
    deduped.push({ id, channelID, channelName: t?.channelName || t?.channel_name || null })
    if (deduped.length >= MAX_DELETE_PER_RUN) break
  }

  if (deduped.length === 0) {
    return {
      requested: 0,
      deleted: 0,
      alreadyDeleted: 0,
      missingPermission: 0,
      failed: 0,
      deletedIds: [],
      alreadyDeletedIds: [],
      channels: []
    }
  }

  const transport = createDeleteTransport({ token, bot, fetchImpl, wait })
  if (!transport.available) {
    const err = new Error('Discord API credentials are not available')
    err.status = 503
    throw err
  }

  // Notify bot deletion registry BEFORE calling Discord API (both in-process for /purgeword
  // workers and via cluster IPC when called from the master Web Console process) so the
  // incoming MESSAGE_DELETE / MESSAGE_DELETE_BULK gateway event records `deleted_by = 'purge'`
  // (検索削除) immediately instead of racing Discord's audit log or falling back to `self` / `bulk`.
  const targetIds = deduped.map(d => d.id)
  const effectiveModeratorID = moderatorID || bot?.user?.id || global.bot?.user?.id || null
  botDeleteRegistry.markBotDeleted(targetIds, { deletedBy: 'purge', moderatorID: effectiveModeratorID })
  if (typeof workerListener?.broadcast === 'function') {
    workerListener.broadcast({ type: 'botDeletingMessages', ids: targetIds, deletedBy: 'purge', moderatorID: effectiveModeratorID })
  }

  // Group by channel to maximize bulk-delete efficiency.
  const byChannel = new Map()
  for (const item of deduped) {
    const list = byChannel.get(item.channelID) || []
    list.push(item)
    byChannel.set(item.channelID, list)
  }

  const deletedIds = []
  const alreadyDeletedIds = []
  const channelResults = []
  let missingPermission = 0
  let failed = 0
  let processed = 0

  const reportProgress = () => {
    if (typeof onProgress === 'function') {
      try { onProgress({ processed, total: deduped.length, deleted: deletedIds.length }) } catch (_) {}
    }
  }

  for (const [channelID, items] of byChannel.entries()) {
    const chStat = {
      channelID,
      channelName: items.find(i => i.channelName)?.channelName || null,
      deleted: 0,
      alreadyDeleted: 0,
      missingPermission: 0,
      failed: 0
    }

    const recent = []
    const singleQueue = []
    for (const item of items) {
      if (isBulkDeleteEligible(item.id, now)) recent.push(item.id)
      else singleQueue.push(item.id)
    }
    if (recent.length === 1) {
      singleQueue.unshift(recent.pop())
    }

    let channelForbidden = false

    // 1. Bulk-delete chunks for recent (< 14 days) messages when >= 2 exist in this channel.
    for (let i = 0; i < recent.length; i += BULK_DELETE_CHUNK_SIZE) {
      const chunk = recent.slice(i, i + BULK_DELETE_CHUNK_SIZE)
      if (channelForbidden) {
        chStat.missingPermission += chunk.length
        missingPermission += chunk.length
        processed += chunk.length
        continue
      }
      if (chunk.length === 1) {
        singleQueue.push(chunk[0])
        continue
      }
      const res = await transport.bulkDelete(channelID, chunk, reason)
      if (res.ok) {
        deletedIds.push(...chunk)
        chStat.deleted += chunk.length
        processed += chunk.length
        reportProgress()
      } else if (isPermissionCode(res.status, res.code)) {
        channelForbidden = true
        chStat.missingPermission += chunk.length
        missingPermission += chunk.length
        processed += chunk.length
      } else if (isAlreadyGoneCode(res.status, res.code)) {
        // Channel gone (10003) or all messages missing -> mark alreadyDeleted
        alreadyDeletedIds.push(...chunk)
        chStat.alreadyDeleted += chunk.length
        processed += chunk.length
        if (res.code === 10003) {
          // Unknown Channel: remaining single items in this channel are gone too
          for (const rem of singleQueue.splice(0)) {
            alreadyDeletedIds.push(rem)
            chStat.alreadyDeleted++
            processed++
          }
          break
        }
      } else if (isBulkAgeOrInvalidError(res.status, res.code)) {
        // One or more messages aged past 14 days or invalid: fall back to individual deletes.
        singleQueue.unshift(...chunk)
      } else {
        chStat.failed += chunk.length
        failed += chunk.length
        processed += chunk.length
        global.logger?.warn?.(`[WORD-PURGE]: Bulk delete failed in ${channelID}: HTTP ${res.status} (${res.code ?? 'no-code'}) ${res.message}`)
      }
    }

    // 2. Individual deletes for old (>= 14 days) or single/fallback messages.
    for (let idx = 0; idx < singleQueue.length; idx++) {
      const messageID = singleQueue[idx]
      if (channelForbidden) {
        chStat.missingPermission++
        missingPermission++
        processed++
        continue
      }
      const res = await transport.deleteOne(channelID, messageID, reason)
      if (res.ok) {
        deletedIds.push(messageID)
        chStat.deleted++
      } else if (isAlreadyGoneCode(res.status, res.code)) {
        alreadyDeletedIds.push(messageID)
        chStat.alreadyDeleted++
        if (res.code === 10003) {
          const rest = singleQueue.slice(idx + 1)
          alreadyDeletedIds.push(...rest)
          chStat.alreadyDeleted += rest.length
          processed += rest.length + 1
          break
        }
      } else if (isPermissionCode(res.status, res.code)) {
        channelForbidden = true
        chStat.missingPermission++
        missingPermission++
      } else {
        chStat.failed++
        failed++
        global.logger?.warn?.(`[WORD-PURGE]: Delete failed for ${channelID}/${messageID}: HTTP ${res.status} (${res.code ?? 'no-code'}) ${res.message}`)
      }
      processed++
      reportProgress()
    }

    channelResults.push(chStat)
  }

  // Unmark any targets we failed to delete (e.g. 403 Missing Permissions) so a subsequent
  // self-deletion by the author is not misattributed to a moderator.
  const succeededSet = new Set([...deletedIds, ...alreadyDeletedIds])
  const failedIds = targetIds.filter(id => !succeededSet.has(id))
  if (failedIds.length > 0) {
    botDeleteRegistry.unmarkBotDeleted(failedIds)
    if (typeof workerListener?.broadcast === 'function') {
      workerListener.broadcast({ type: 'botUnmarkDeletingMessages', ids: failedIds })
    }
  }

  // Preserve search-purged snapshots before removing from `messages` (idempotent NOT EXISTS
  // + upgrades any snapshot row inserted milliseconds earlier by the worker's messageDelete/Bulk).
  if (deletedIds.length > 0 && typeof altDBImpl?.snapshotMessagesBeforeDelete === 'function') {
    await altDBImpl.snapshotMessagesBeforeDelete(deletedIds, {
      deletedBy: 'purge',
      moderatorID: effectiveModeratorID
    }).catch(e => {
      global.logger?.warn?.(`[WORD-PURGE]: snapshotMessagesBeforeDelete failed: ${e.message}`)
    })
  }

  const cleanupIds = [...deletedIds, ...alreadyDeletedIds]
  if (cleanupIds.length > 0 && typeof deleteDBImpl?.deleteMessages === 'function') {
    await deleteDBImpl.deleteMessages(cleanupIds).catch(e => {
      global.logger?.warn?.(`[WORD-PURGE]: DB deleteMessages failed: ${e.message}`)
    })
  }

  if (deletedIds.length > 0 && zenoh.isEnabled()) {
    const summaryParts = [
      word ? `検索語: "${clamp(word, 40)}"` : null,
      `${deletedIds.length}件削除`,
      alreadyDeletedIds.length ? `既削除 ${alreadyDeletedIds.length}件` : null,
      missingPermission ? `権限不足 ${missingPermission}件` : null,
      actorLabel ? `実行: ${actorLabel}` : null
    ].filter(Boolean)
    zenoh.publishEvent({
      guildId: guildID || 'global',
      kind: 'security',
      severity: 'warn',
      title: word ? `単語検索削除を実行 (${deletedIds.length}件)` : `メッセージ一括削除を実行 (${deletedIds.length}件)`,
      summary: summaryParts.join(' / '),
      meta: {
        action: 'word_purge',
        word: word || null,
        deleted: deletedIds.length,
        alreadyDeleted: alreadyDeletedIds.length,
        missingPermission,
        failed,
        moderatorID: moderatorID || null
      }
    })
  }

  return {
    requested: deduped.length,
    deleted: deletedIds.length,
    alreadyDeleted: alreadyDeletedIds.length,
    missingPermission,
    failed,
    deletedIds,
    alreadyDeletedIds,
    channels: channelResults
  }
}

module.exports = {
  MATCH_MODES,
  MAX_WORD_LEN,
  DEFAULT_LIMIT,
  MAX_LIMIT,
  MAX_DAYS,
  MAX_DELETE_PER_RUN,
  BULK_DELETE_CHUNK_SIZE,
  BULK_DELETE_MAX_AGE_MS,
  LIVE_SCAN_MAX_MESSAGES,
  cleanWord,
  normalizeMatchMode,
  clampLimit,
  parseDays,
  escapeLike,
  escapeRegExp,
  buildWordRegex,
  matchesWord,
  isBulkDeleteEligible,
  decodeStoredContent,
  buildStoredContentPredicate,
  summarizeTargets,
  scanLiveChannel,
  scanLiveChannelRest,
  searchMatchingMessages,
  encodeAuditReason,
  createDeleteTransport,
  deleteMessagesFromDiscord
}
