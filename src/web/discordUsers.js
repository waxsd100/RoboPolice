// Cached Discord user & guild member profile resolver for the Web Operations Console.
// Resolves real Discord display names (nick / global_name / username), avatars (server avatar,
// global avatar, or official Clyde default avatar), bot/APP badges, and role colors.
const defaultPool = require('../db/clients/postgres')
const { SNOWFLAKE_RE } = require('../bot/utils/snowflake')
const { discordRestJson } = require('./discordSender')

const AVATAR_HASH_RE = /^[a-zA-Z0-9_]+$/
const VALID_AVATAR_SIZES = new Set([32, 64, 128, 256, 512])

const HIT_TTL_MS = 15 * 60 * 1000
const MISS_TTL_MS = 5 * 60 * 1000
const ROLES_TTL_MS = 15 * 60 * 1000
const BOT_TTL_MS = 60 * 60 * 1000
const MAX_CACHE_ENTRIES = 2500
const MAX_ROLE_CACHE_ENTRIES = 200
const DEFAULT_TIMEOUT_MS = 2000
const DEFAULT_BUDGET_MS = 2500
const DEFAULT_CONCURRENCY = 5
const DEFAULT_MAX_REMOTE = 20

const memberCache = new Map()
const userCache = new Map()
const guildRolesCache = new Map()
const inflight = new Map()
let botProfileCache = null

function getCached (map, key, now = Date.now()) {
  const entry = map.get(key)
  if (!entry) return { hit: false, value: null }
  if (entry.expiresAt <= now) {
    map.delete(key)
    return { hit: false, value: null }
  }
  return { hit: true, value: entry.value }
}

function setCached (map, key, value, ttlMs, maxSize = MAX_CACHE_ENTRIES, now = Date.now()) {
  if (map.has(key)) map.delete(key)
  map.set(key, { value, expiresAt: now + ttlMs })
  while (map.size > maxSize) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function clearCaches () {
  memberCache.clear()
  userCache.clear()
  guildRolesCache.clear()
  inflight.clear()
  botProfileCache = null
}

function defaultAvatarUrl (userId, discriminator = '0') {
  const uid = String(userId || '').trim()
  if (!SNOWFLAKE_RE.test(uid)) return null
  const disc = String(discriminator ?? '0').trim()
  if (disc && disc !== '0' && /^\d{1,4}$/.test(disc)) {
    return `https://cdn.discordapp.com/embed/avatars/${Number(disc) % 5}.png`
  }
  try {
    const idx = Number((BigInt(uid) >> 22n) % 6n)
    return `https://cdn.discordapp.com/embed/avatars/${idx}.png`
  } catch (_) {
    return 'https://cdn.discordapp.com/embed/avatars/0.png'
  }
}

function buildAvatarUrl ({
  userId,
  guildId = null,
  userAvatar = null,
  memberAvatar = null,
  discriminator = '0',
  size = 128
} = {}) {
  const uid = String(userId || '').trim()
  if (!SNOWFLAKE_RE.test(uid)) return null
  const safeSize = VALID_AVATAR_SIZES.has(size) ? size : 128
  const gid = String(guildId || '').trim()
  const mHash = String(memberAvatar || '').trim()
  if (gid && SNOWFLAKE_RE.test(gid) && mHash && AVATAR_HASH_RE.test(mHash)) {
    const ext = mHash.startsWith('a_') ? 'gif' : 'png'
    return `https://cdn.discordapp.com/guilds/${gid}/users/${uid}/avatars/${mHash}.${ext}?size=${safeSize}`
  }
  const uHash = String(userAvatar || '').trim()
  if (uHash && AVATAR_HASH_RE.test(uHash)) {
    const ext = uHash.startsWith('a_') ? 'gif' : 'png'
    return `https://cdn.discordapp.com/avatars/${uid}/${uHash}.${ext}?size=${safeSize}`
  }
  return defaultAvatarUrl(uid, discriminator)
}

function formatRoleColor (colorInt) {
  const n = Number(colorInt)
  if (!Number.isInteger(n) || n <= 0 || n > 0xffffff) return null
  return `#${n.toString(16).padStart(6, '0')}`
}

function resolveHighestRoleColor (roleIds, roleMap) {
  if (!Array.isArray(roleIds) || !roleIds.length || !(roleMap instanceof Map) || !roleMap.size) return null
  let best = null
  for (const rawId of roleIds) {
    const r = roleMap.get(String(rawId))
    if (!r || !r.color) continue
    if (!best || r.position > best.position) best = r
  }
  return best ? formatRoleColor(best.color) : null
}

function dedupeInflight (key, fn) {
  if (inflight.has(key)) return inflight.get(key)
  const p = Promise.resolve()
    .then(fn)
    .finally(() => {
      if (inflight.get(key) === p) inflight.delete(key)
    })
  inflight.set(key, p)
  return p
}

async function getGuildRoleColors (guildId, {
  token = process.env.BOT_TOKEN,
  fetchImpl = global.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS
} = {}) {
  const gid = String(guildId || '').trim()
  if (!token || !SNOWFLAKE_RE.test(gid)) return new Map()
  const cached = getCached(guildRolesCache, gid)
  if (cached.hit) return cached.value

  return dedupeInflight(`roles:${gid}`, async () => {
    const res = await discordRestJson({
      method: 'GET',
      path: `/guilds/${gid}/roles`,
      token,
      fetchImpl,
      timeoutMs
    })
    if (!res.ok || !Array.isArray(res.json)) {
      const empty = new Map()
      setCached(guildRolesCache, gid, empty, MISS_TTL_MS, MAX_ROLE_CACHE_ENTRIES)
      return empty
    }
    const map = new Map()
    for (const r of res.json) {
      if (!r?.id) continue
      const color = Number(r.color) || 0
      if (color > 0) {
        map.set(String(r.id), { color, position: Number(r.position) || 0 })
      }
    }
    setCached(guildRolesCache, gid, map, ROLES_TTL_MS, MAX_ROLE_CACHE_ENTRIES)
    return map
  })
}

async function fetchUserProfile (userId, {
  token = process.env.BOT_TOKEN,
  fetchImpl = global.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS
} = {}) {
  const uid = String(userId || '').trim()
  if (!token || !SNOWFLAKE_RE.test(uid)) return null
  const cached = getCached(userCache, uid)
  if (cached.hit) return cached.value

  return dedupeInflight(`user:${uid}`, async () => {
    const res = await discordRestJson({
      method: 'GET',
      path: `/users/${uid}`,
      token,
      fetchImpl,
      timeoutMs
    })
    if (!res.ok || !res.json?.id) {
      setCached(userCache, uid, null, MISS_TTL_MS)
      return null
    }
    const u = res.json
    const profile = {
      userId: String(u.id),
      guildId: null,
      username: u.username || null,
      globalName: u.global_name || null,
      nick: null,
      avatarUrl: buildAvatarUrl({
        userId: u.id,
        userAvatar: u.avatar,
        discriminator: u.discriminator
      }),
      bot: Boolean(u.bot),
      roleColor: null
    }
    setCached(userCache, uid, profile, HIT_TTL_MS)
    return profile
  })
}

async function fetchMemberProfile (guildId, userId, {
  token = process.env.BOT_TOKEN,
  fetchImpl = global.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS
} = {}) {
  const uid = String(userId || '').trim()
  if (!token || !SNOWFLAKE_RE.test(uid)) return null
  const gid = String(guildId || '').trim()
  if (!gid || !SNOWFLAKE_RE.test(gid)) {
    return fetchUserProfile(uid, { token, fetchImpl, timeoutMs })
  }

  const mKey = `${gid}:${uid}`
  const cached = getCached(memberCache, mKey)
  if (cached.hit) return cached.value

  return dedupeInflight(`member:${mKey}`, async () => {
    const res = await discordRestJson({
      method: 'GET',
      path: `/guilds/${gid}/members/${uid}`,
      token,
      fetchImpl,
      timeoutMs
    })
    if (res.ok && res.json?.user?.id) {
      const m = res.json
      const u = m.user
      const roleMap = await getGuildRoleColors(gid, { token, fetchImpl, timeoutMs }).catch(() => new Map())
      const roleColor = resolveHighestRoleColor(m.roles, roleMap)
      const globalAvatarUrl = buildAvatarUrl({
        userId: u.id,
        userAvatar: u.avatar,
        discriminator: u.discriminator
      })
      const profile = {
        userId: String(u.id),
        guildId: gid,
        username: u.username || null,
        globalName: u.global_name || null,
        nick: m.nick || null,
        avatarUrl: buildAvatarUrl({
          userId: u.id,
          guildId: gid,
          userAvatar: u.avatar,
          memberAvatar: m.avatar,
          discriminator: u.discriminator
        }),
        bot: Boolean(u.bot),
        roleColor
      }
      setCached(memberCache, mKey, profile, HIT_TTL_MS)
      setCached(userCache, uid, {
        userId: String(u.id),
        guildId: null,
        username: u.username || null,
        globalName: u.global_name || null,
        nick: null,
        avatarUrl: globalAvatarUrl,
        bot: Boolean(u.bot),
        roleColor: null
      }, HIT_TTL_MS)
      return profile
    }

    if (res.status === 404 || res.status === 403) {
      const userProf = await fetchUserProfile(uid, { token, fetchImpl, timeoutMs })
      setCached(memberCache, mKey, userProf, userProf ? HIT_TTL_MS : MISS_TTL_MS)
      return userProf
    }

    setCached(memberCache, mKey, null, MISS_TTL_MS)
    return null
  })
}

async function getBotProfile ({
  token = process.env.BOT_TOKEN,
  fetchImpl = global.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS
} = {}) {
  if (!token) return null
  const now = Date.now()
  if (botProfileCache && botProfileCache.expiresAt > now) {
    return botProfileCache.value
  }
  return dedupeInflight('bot:@me', async () => {
    const res = await discordRestJson({
      method: 'GET',
      path: '/users/@me',
      token,
      fetchImpl,
      timeoutMs
    })
    if (!res.ok || !res.json?.id) {
      botProfileCache = { value: null, expiresAt: Date.now() + MISS_TTL_MS }
      return null
    }
    const u = res.json
    const profile = {
      id: String(u.id),
      username: u.username || null,
      globalName: u.global_name || null,
      avatarUrl: buildAvatarUrl({
        userId: u.id,
        userAvatar: u.avatar,
        discriminator: u.discriminator
      }),
      bot: true
    }
    botProfileCache = { value: profile, expiresAt: Date.now() + BOT_TTL_MS }
    return profile
  })
}

function fieldNamesFor (prefix, camelCase) {
  if (camelCase) {
    return {
      username: 'username',
      globalName: 'globalName',
      nick: 'nick',
      avatarUrl: 'avatarUrl',
      bot: 'bot',
      roleColor: 'roleColor'
    }
  }
  const p = prefix || ''
  return {
    username: `${p}username`,
    globalName: `${p}global_name`,
    nick: `${p}nick`,
    avatarUrl: `${p}avatar_url`,
    bot: `${p}bot`,
    roleColor: `${p}role_color`
  }
}

async function lookupCrossGuildDbProfiles (userIds, poolImpl) {
  const result = new Map()
  if (!userIds.length || typeof poolImpl?.query !== 'function') return result
  try {
    const { rows } = await poolImpl.query(
      `SELECT DISTINCT ON (user_id) user_id, username, global_name, avatar_url
       FROM member_activity_profiles
       WHERE user_id = ANY($1::text[])
         AND (username IS NOT NULL OR global_name IS NOT NULL OR avatar_url IS NOT NULL)
       ORDER BY user_id, (avatar_url IS NOT NULL) DESC, updated_at DESC`,
      [userIds]
    )
    for (const r of rows || []) {
      if (!r?.user_id) continue
      result.set(String(r.user_id), {
        userId: String(r.user_id),
        username: r.username || null,
        globalName: r.global_name || null,
        nick: null,
        avatarUrl: r.avatar_url || null,
        bot: false,
        roleColor: null
      })
    }
  } catch (_) {}
  return result
}

function applyProfileToRow (row, profile, fields, { preferFresh = false } = {}) {
  if (!profile) return
  if (preferFresh) {
    if (profile.username) row[fields.username] = profile.username
    if (profile.globalName !== undefined && profile.globalName !== null) row[fields.globalName] = profile.globalName
    if (profile.nick !== undefined && profile.nick !== null) row[fields.nick] = profile.nick
    if (profile.avatarUrl) row[fields.avatarUrl] = profile.avatarUrl
  } else {
    if (!row[fields.username] && profile.username) row[fields.username] = profile.username
    if (!row[fields.globalName] && profile.globalName) row[fields.globalName] = profile.globalName
    if (!row[fields.nick] && profile.nick) row[fields.nick] = profile.nick
    if (!row[fields.avatarUrl] && profile.avatarUrl) row[fields.avatarUrl] = profile.avatarUrl
  }
  if (profile.bot) row[fields.bot] = true
  if (profile.roleColor && !row[fields.roleColor]) row[fields.roleColor] = profile.roleColor
}

async function runWithConcurrencyAndBudget (tasks, concurrency, budgetMs) {
  if (!tasks.length) return
  const deadline = Date.now() + budgetMs
  let idx = 0
  const worker = async () => {
    while (idx < tasks.length) {
      const remaining = deadline - Date.now()
      if (remaining <= 50) return
      const myIdx = idx++
      await tasks[myIdx](Math.min(remaining, DEFAULT_TIMEOUT_MS)).catch(() => {})
    }
  }
  const workers = []
  const count = Math.min(concurrency, tasks.length)
  for (let i = 0; i < count; i++) workers.push(worker())
  await Promise.all(workers)
}

async function enrichRowsWithUsers (rows, {
  guildIdField = 'guild_id',
  guildIdValue = null,
  userIdField = 'author_id',
  prefix = 'author_',
  camelCase = false,
  poolImpl = defaultPool,
  token = process.env.BOT_TOKEN,
  fetchImpl = global.fetch,
  maxRemoteLookups = DEFAULT_MAX_REMOTE,
  concurrency = DEFAULT_CONCURRENCY,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  budgetMs = DEFAULT_BUDGET_MS
} = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return rows
  const fields = fieldNamesFor(prefix, camelCase)
  const enriched = rows.map(r => (r && typeof r === 'object' ? { ...r } : r))

  // Step 1: Collect unique user IDs missing username or avatar from DB for cross-guild fallback.
  const dbMissingUserIds = new Set()
  for (const row of enriched) {
    if (!row || typeof row !== 'object') continue
    const uid = String(row[userIdField] || '').trim()
    if (!SNOWFLAKE_RE.test(uid)) continue
    if (!row[fields.username] || !row[fields.avatarUrl]) {
      dbMissingUserIds.add(uid)
    }
  }

  if (dbMissingUserIds.size > 0) {
    const fallbackMap = await lookupCrossGuildDbProfiles([...dbMissingUserIds], poolImpl)
    for (const row of enriched) {
      if (!row || typeof row !== 'object') continue
      const uid = String(row[userIdField] || '').trim()
      const prof = fallbackMap.get(uid)
      if (prof) applyProfileToRow(row, prof, fields, { preferFresh: false })
    }
  }

  // Step 2: Apply already-cached Discord profiles and gather unique remote lookups needed.
  const priorityLookups = new Map()
  const secondaryLookups = new Map()
  for (const row of enriched) {
    if (!row || typeof row !== 'object') continue
    const uid = String(row[userIdField] || '').trim()
    if (!SNOWFLAKE_RE.test(uid)) continue
    const gidRaw = guildIdField ? row[guildIdField] : guildIdValue
    const gid = SNOWFLAKE_RE.test(String(gidRaw || '').trim()) ? String(gidRaw).trim() : null

    const mCached = gid ? getCached(memberCache, `${gid}:${uid}`) : { hit: false, value: null }
    const uCached = getCached(userCache, uid)
    if (mCached.hit) {
      applyProfileToRow(row, mCached.value, fields, { preferFresh: true })
      continue
    }
    if (!gid && uCached.hit) {
      applyProfileToRow(row, uCached.value, fields, { preferFresh: true })
      continue
    }
    if (uCached.hit && uCached.value) {
      applyProfileToRow(row, uCached.value, fields, { preferFresh: false })
    }

    if (token && typeof fetchImpl === 'function') {
      const key = gid ? `${gid}:${uid}` : `:${uid}`
      const missingBasics = !row[fields.username] || !row[fields.avatarUrl]
      if (missingBasics) {
        if (!priorityLookups.has(key)) priorityLookups.set(key, { gid, uid })
      } else if (!secondaryLookups.has(key)) {
        secondaryLookups.set(key, { gid, uid })
      }
    }
  }

  // Step 3: Bounded concurrent Discord REST enrichment (only when BOT_TOKEN is configured).
  if (token && typeof fetchImpl === 'function' && maxRemoteLookups > 0) {
    const queue = [
      ...priorityLookups.values(),
      ...secondaryLookups.values()
    ].slice(0, maxRemoteLookups)

    if (queue.length > 0) {
      const resolvedByKey = new Map()
      const tasks = queue.map(({ gid, uid }) => async remainingMs => {
        const effectiveTimeout = Math.min(timeoutMs, remainingMs)
        const prof = gid
          ? await fetchMemberProfile(gid, uid, { token, fetchImpl, timeoutMs: effectiveTimeout })
          : await fetchUserProfile(uid, { token, fetchImpl, timeoutMs: effectiveTimeout })
        if (prof) resolvedByKey.set(gid ? `${gid}:${uid}` : `:${uid}`, prof)
      })
      await runWithConcurrencyAndBudget(tasks, concurrency, budgetMs)

      if (resolvedByKey.size > 0) {
        for (const row of enriched) {
          if (!row || typeof row !== 'object') continue
          const uid = String(row[userIdField] || '').trim()
          if (!SNOWFLAKE_RE.test(uid)) continue
          const gidRaw = guildIdField ? row[guildIdField] : guildIdValue
          const gid = SNOWFLAKE_RE.test(String(gidRaw || '').trim()) ? String(gidRaw).trim() : null
          const prof = resolvedByKey.get(gid ? `${gid}:${uid}` : `:${uid}`) || resolvedByKey.get(`:${uid}`)
          if (prof) applyProfileToRow(row, prof, fields, { preferFresh: true })
        }
      }
    }
  }

  // Step 4: Guarantee official Discord default avatar URL for any remaining Snowflake user without avatar.
  for (const row of enriched) {
    if (!row || typeof row !== 'object') continue
    const uid = String(row[userIdField] || '').trim()
    if (!SNOWFLAKE_RE.test(uid)) continue
    if (!row[fields.avatarUrl]) {
      row[fields.avatarUrl] = defaultAvatarUrl(uid)
    }
  }

  return enriched
}

module.exports = {
  defaultAvatarUrl,
  buildAvatarUrl,
  formatRoleColor,
  resolveHighestRoleColor,
  getGuildRoleColors,
  fetchUserProfile,
  fetchMemberProfile,
  getBotProfile,
  enrichRowsWithUsers,
  clearCaches
}
