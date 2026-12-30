// Postgres storage for AI alt-account detection (migrations/068_alt_detection.sql):
// per-guild opt-in flag (guilds.alt_detection), member join/leave/kick/ban profile snapshots
// (member_activity_profiles), stored message & embedding lookups (messages), and alert history
// (alt_alerts).
const pool = require('../../clients/postgres')
const { fromStoredContent, toStoredContent } = require('./create')

const ENABLED_CACHE_TTL_MS = 60 * 1000
const OFFENDER_CACHE_TTL_MS = 5 * 60 * 1000
const enabledCache = new Map() // guildID -> { value, expiresAt }
const recentOffenderCache = new Map() // `${guildID}:${days}` -> { value, expiresAt }

async function ensureGuild (guildID) {
  await require('./read').ensureGuild(guildID)
}

function resetCache (guildID = null) {
  if (guildID) {
    enabledCache.delete(guildID)
    for (const key of recentOffenderCache.keys()) {
      if (key.startsWith(`${guildID}:`)) recentOffenderCache.delete(key)
    }
  } else {
    enabledCache.clear()
    recentOffenderCache.clear()
  }
}

async function isAltDetectionEnabled (guildID) {
  if (!guildID) return false
  const cached = enabledCache.get(guildID)
  if (cached && cached.expiresAt > Date.now()) return cached.value
  const { rows } = await pool.query('SELECT alt_detection FROM guilds WHERE id = $1', [guildID])
  const value = rows[0]?.alt_detection === true
  enabledCache.set(guildID, { value, expiresAt: Date.now() + ENABLED_CACHE_TTL_MS })
  return value
}

async function setAltDetection (guildID, enabled) {
  await ensureGuild(guildID)
  const value = Boolean(enabled)
  await pool.query('UPDATE guilds SET alt_detection = $2 WHERE id = $1', [guildID, value])
  enabledCache.set(guildID, { value, expiresAt: Date.now() + ENABLED_CACHE_TTL_MS })
  return value
}

async function upsertMemberProfile (guildID, profile) {
  if (!guildID || !profile?.userID) return
  await ensureGuild(guildID)
  await pool.query(
    `INSERT INTO member_activity_profiles
       (guild_id, user_id, username, global_name, nick, avatar_hash, avatar_url, account_created_at, joined_at, invite_code, status, status_at, moderation_reason, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, now())
     ON CONFLICT (guild_id, user_id) DO UPDATE SET
       username = COALESCE(EXCLUDED.username, member_activity_profiles.username),
       global_name = COALESCE(EXCLUDED.global_name, member_activity_profiles.global_name),
       nick = COALESCE(EXCLUDED.nick, member_activity_profiles.nick),
       avatar_hash = COALESCE(EXCLUDED.avatar_hash, member_activity_profiles.avatar_hash),
       avatar_url = COALESCE(EXCLUDED.avatar_url, member_activity_profiles.avatar_url),
       account_created_at = COALESCE(EXCLUDED.account_created_at, member_activity_profiles.account_created_at),
       joined_at = COALESCE(EXCLUDED.joined_at, member_activity_profiles.joined_at),
       invite_code = COALESCE(EXCLUDED.invite_code, member_activity_profiles.invite_code),
       status = EXCLUDED.status,
       status_at = COALESCE(EXCLUDED.status_at, member_activity_profiles.status_at),
       moderation_reason = COALESCE(EXCLUDED.moderation_reason, member_activity_profiles.moderation_reason),
       updated_at = now()`,
    [
      guildID,
      profile.userID,
      profile.username ?? null,
      profile.globalName ?? null,
      profile.nick ?? null,
      profile.avatarHash ?? null,
      profile.avatarURL ?? null,
      profile.accountCreatedAt ? new Date(profile.accountCreatedAt) : null,
      profile.joinedAt ? new Date(profile.joinedAt) : null,
      profile.inviteCode ?? null,
      profile.status || 'active',
      profile.statusAt ? new Date(profile.statusAt) : null,
      profile.moderationReason ?? null
    ]
  )
}

async function markMemberStatus (guildID, userID, status, { reason = null, at = new Date(), profile = {} } = {}) {
  for (const key of recentOffenderCache.keys()) {
    if (key.startsWith(`${guildID}:`) || key.endsWith(':x')) recentOffenderCache.delete(key)
  }
  return upsertMemberProfile(guildID, {
    ...profile,
    userID,
    status,
    statusAt: at,
    moderationReason: reason
  })
}

// Records `restricted` for an automated guard (server tag / token bomb / security shield) in ONE
// statement, never downgrading a member already recorded as kicked or banned. Returns true when
// the row was written. Replaces the racy read-then-write (getMemberProfile + markMemberStatus).
async function markRestrictedUnlessEscalated (guildID, userID, { reason = null, at = new Date(), profile = {} } = {}) {
  if (!guildID || !userID) return false
  for (const key of recentOffenderCache.keys()) {
    if (key.startsWith(`${guildID}:`)) recentOffenderCache.delete(key)
  }
  await ensureGuild(guildID)
  const { rowCount } = await pool.query(
    `INSERT INTO member_activity_profiles
       (guild_id, user_id, username, global_name, nick, avatar_hash, avatar_url, account_created_at, joined_at, status, status_at, moderation_reason, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'restricted', $10, $11, now())
     ON CONFLICT (guild_id, user_id) DO UPDATE SET
       username = COALESCE(EXCLUDED.username, member_activity_profiles.username),
       global_name = COALESCE(EXCLUDED.global_name, member_activity_profiles.global_name),
       nick = COALESCE(EXCLUDED.nick, member_activity_profiles.nick),
       avatar_hash = COALESCE(EXCLUDED.avatar_hash, member_activity_profiles.avatar_hash),
       avatar_url = COALESCE(EXCLUDED.avatar_url, member_activity_profiles.avatar_url),
       account_created_at = COALESCE(EXCLUDED.account_created_at, member_activity_profiles.account_created_at),
       joined_at = COALESCE(EXCLUDED.joined_at, member_activity_profiles.joined_at),
       status = 'restricted',
       status_at = EXCLUDED.status_at,
       moderation_reason = COALESCE(EXCLUDED.moderation_reason, member_activity_profiles.moderation_reason),
       updated_at = now()
     WHERE member_activity_profiles.status NOT IN ('kicked', 'banned')`,
    [
      String(guildID),
      String(userID),
      profile.username ?? null,
      profile.globalName ?? null,
      profile.nick ?? null,
      profile.avatarHash ?? null,
      profile.avatarURL ?? null,
      profile.accountCreatedAt ? new Date(profile.accountCreatedAt) : null,
      profile.joinedAt ? new Date(profile.joinedAt) : null,
      at ? new Date(at) : new Date(),
      reason
    ]
  )
  return rowCount > 0
}

function rowToProfile (r) {
  if (!r) return null
  return {
    guildID: r.guild_id,
    userID: r.user_id,
    username: r.username || null,
    globalName: r.global_name || null,
    nick: r.nick || null,
    avatarHash: r.avatar_hash || null,
    avatarURL: r.avatar_url || null,
    accountCreatedAt: r.account_created_at ? new Date(r.account_created_at) : null,
    joinedAt: r.joined_at ? new Date(r.joined_at) : null,
    inviteCode: r.invite_code || null,
    status: r.status || 'active',
    statusAt: r.status_at ? new Date(r.status_at) : null,
    moderationReason: r.moderation_reason || null,
    updatedAt: r.updated_at ? new Date(r.updated_at) : null
  }
}

async function getMemberProfile (guildID, userID) {
  const { rows } = await pool.query(
    'SELECT * FROM member_activity_profiles WHERE guild_id = $1 AND user_id = $2',
    [guildID, userID]
  )
  return rowToProfile(rows[0])
}

// Prioritizes banned/kicked/restricted/left accounts first, then recently updated active accounts.
async function getCandidateProfiles (guildID, excludeUserID, { limit = 200 } = {}) {
  const { rows } = await pool.query(
    `SELECT * FROM member_activity_profiles
     WHERE guild_id = $1 AND user_id <> $2
     ORDER BY
       CASE status WHEN 'banned' THEN 0 WHEN 'kicked' THEN 1 WHEN 'restricted' THEN 2 WHEN 'left' THEN 3 ELSE 4 END,
       COALESCE(status_at, joined_at, updated_at) DESC
     LIMIT $3`,
    [guildID, excludeUserID, limit]
  )
  return rows.map(rowToProfile)
}

async function getCrossGuildBans (userID, excludeGuildID = '') {
  if (!userID) return []
  const grouped = await getCrossGuildBansForUsers([userID], excludeGuildID)
  return grouped.get(userID) || []
}

async function getCrossGuildBansForUsers (userIDs, excludeGuildID = '') {
  const ids = [...new Set((Array.isArray(userIDs) ? userIDs : []).filter(Boolean))]
  if (!ids.length) return new Map()
  const { rows } = await pool.query(
    `SELECT m.guild_id, g.name AS guild_name, m.user_id, m.username, m.status_at, m.moderation_reason, m.updated_at
     FROM member_activity_profiles m
     LEFT JOIN guilds g ON g.id = m.guild_id
     WHERE m.user_id = ANY($1::text[]) AND m.guild_id <> $2 AND m.status = 'banned'
     ORDER BY COALESCE(m.status_at, m.updated_at) DESC`,
    [ids, excludeGuildID || '']
  )
  const grouped = new Map()
  for (const r of rows) {
    if (!grouped.has(r.user_id)) grouped.set(r.user_id, [])
    grouped.get(r.user_id).push({
      guildID: r.guild_id,
      guildName: r.guild_name || null,
      userID: r.user_id,
      username: r.username || null,
      bannedAt: r.status_at ? new Date(r.status_at) : (r.updated_at ? new Date(r.updated_at) : null),
      reason: r.moderation_reason || null,
      source: 'db'
    })
  }
  return grouped
}

async function getOtherGuildBannedProfiles (excludeGuildID = '', { limit = 1000 } = {}) {
  const { rows } = await pool.query(
    `SELECT m.*, g.name AS guild_name
     FROM member_activity_profiles m
     LEFT JOIN guilds g ON g.id = m.guild_id
     WHERE m.guild_id <> $1 AND m.status = 'banned'
     ORDER BY COALESCE(m.status_at, m.updated_at) DESC
     LIMIT $2`,
    [excludeGuildID || '', limit]
  )
  return rows.map(r => ({
    ...rowToProfile(r),
    guildName: r.guild_name || null,
    crossGuild: true
  }))
}

// Batch-syncs banned user profiles discovered from Discord REST (/bans and/or Audit Log
// action_type=22/23) into member_activity_profiles so every shard worker and pgvector search
// shares historical and recent cross-server BAN records.
async function syncGuildBannedProfiles (guildID, profiles = [], { unbanned = [], authoritative = false } = {}) {
  if (!guildID) return { upserted: 0, unbanned: 0 }
  const deduped = new Map()
  for (const p of Array.isArray(profiles) ? profiles : []) {
    if (!p?.userID) continue
    deduped.set(String(p.userID), p)
  }
  const cleanProfiles = [...deduped.values()]
  const cleanUnbanned = []
  const seenUnbanned = new Set()
  for (const u of Array.isArray(unbanned) ? unbanned : []) {
    const uid = typeof u === 'string' ? u : u?.userID
    if (!uid || deduped.has(String(uid)) || seenUnbanned.has(String(uid))) continue
    seenUnbanned.add(String(uid))
    const atRaw = typeof u === 'object' && u?.at ? new Date(u.at) : null
    cleanUnbanned.push({
      userID: String(uid),
      at: atRaw && !Number.isNaN(atRaw.getTime()) ? atRaw : null
    })
  }

  if (cleanProfiles.length === 0 && cleanUnbanned.length === 0 && !authoritative) {
    return { upserted: 0, unbanned: 0 }
  }

  await ensureGuild(guildID)

  let upserted = 0
  const CHUNK_SIZE = 200
  for (let i = 0; i < cleanProfiles.length; i += CHUNK_SIZE) {
    const chunk = cleanProfiles.slice(i, i + CHUNK_SIZE)
    const userIds = chunk.map(p => String(p.userID))
    const usernames = chunk.map(p => p.username ?? null)
    const globalNames = chunk.map(p => p.globalName ?? null)
    const avatarHashes = chunk.map(p => p.avatarHash ?? null)
    const avatarUrls = chunk.map(p => p.avatarURL ?? null)
    const createdAts = chunk.map(p => (p.accountCreatedAt ? new Date(p.accountCreatedAt) : null))
    const statusAts = chunk.map(p => (p.statusAt ? new Date(p.statusAt) : null))
    const reasons = chunk.map(p => p.moderationReason ?? null)

    const { rowCount } = await pool.query(
      `INSERT INTO member_activity_profiles
         (guild_id, user_id, username, global_name, avatar_hash, avatar_url, account_created_at, status, status_at, moderation_reason, updated_at)
       SELECT $1, u.user_id, u.username, u.global_name, u.avatar_hash, u.avatar_url, u.account_created_at, 'banned', u.status_at, u.moderation_reason, now()
       FROM UNNEST(
         $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::timestamptz[], $8::timestamptz[], $9::text[]
       ) AS u(user_id, username, global_name, avatar_hash, avatar_url, account_created_at, status_at, moderation_reason)
       ON CONFLICT (guild_id, user_id) DO UPDATE SET
         username = COALESCE(EXCLUDED.username, member_activity_profiles.username),
         global_name = COALESCE(EXCLUDED.global_name, member_activity_profiles.global_name),
         avatar_hash = COALESCE(EXCLUDED.avatar_hash, member_activity_profiles.avatar_hash),
         avatar_url = COALESCE(EXCLUDED.avatar_url, member_activity_profiles.avatar_url),
         account_created_at = COALESCE(EXCLUDED.account_created_at, member_activity_profiles.account_created_at),
         status = CASE
           WHEN member_activity_profiles.status = 'active'
                AND member_activity_profiles.joined_at IS NOT NULL
                AND EXCLUDED.status_at IS NOT NULL
                AND member_activity_profiles.joined_at > EXCLUDED.status_at
           THEN member_activity_profiles.status
           ELSE 'banned'
         END,
         status_at = COALESCE(EXCLUDED.status_at, member_activity_profiles.status_at),
         moderation_reason = COALESCE(EXCLUDED.moderation_reason, member_activity_profiles.moderation_reason),
         updated_at = now()`,
      [guildID, userIds, usernames, globalNames, avatarHashes, avatarUrls, createdAts, statusAts, reasons]
    )
    upserted += rowCount || 0
  }

  let unbannedCount = 0
  if (cleanUnbanned.length > 0) {
    const uids = cleanUnbanned.map(u => u.userID)
    const ats = cleanUnbanned.map(u => u.at)
    const { rowCount } = await pool.query(
      `UPDATE member_activity_profiles m
       SET status = 'left',
           status_at = COALESCE(u.unban_at, now()),
           moderation_reason = COALESCE(m.moderation_reason, 'BAN解除（自動同期）'),
           updated_at = now()
       FROM UNNEST($2::text[], $3::timestamptz[]) AS u(user_id, unban_at)
       WHERE m.guild_id = $1
         AND m.user_id = u.user_id
         AND m.status = 'banned'
         AND (u.unban_at IS NULL OR m.status_at IS NULL OR m.status_at < u.unban_at)`,
      [guildID, uids, ats]
    )
    unbannedCount += rowCount || 0
  }

  if (authoritative) {
    const activeBanIds = cleanProfiles.map(p => String(p.userID))
    const { rowCount } = await pool.query(
      `UPDATE member_activity_profiles
       SET status = 'left',
           status_at = now(),
           moderation_reason = COALESCE(moderation_reason, 'BAN解除（自動同期）'),
           updated_at = now()
       WHERE guild_id = $1
         AND status = 'banned'
         AND (cardinality($2::text[]) = 0 OR NOT (user_id = ANY($2::text[])))`,
      [guildID, activeBanIds]
    )
    unbannedCount += rowCount || 0
  }

  if (upserted > 0 || unbannedCount > 0) {
    for (const key of recentOffenderCache.keys()) {
      if (key.startsWith(`${guildID}:`) || key.endsWith(':x')) recentOffenderCache.delete(key)
    }
  }

  return { upserted, unbanned: unbannedCount }
}

const VALID_DELETED_BY = Object.freeze(['self', 'moderator', 'bot', 'purge', 'bulk', 'unknown'])
const DELETED_BY_RANK = Object.freeze({
  unknown: 0,
  self: 1,
  bulk: 2,
  moderator: 2,
  bot: 3,
  purge: 4
})

function normalizeDeletedBy (raw) {
  return VALID_DELETED_BY.includes(raw) ? raw : 'unknown'
}

function deletedByRank (raw) {
  return DELETED_BY_RANK[normalizeDeletedBy(raw)] ?? 0
}

const SQL_DELETED_BY_RANK = col => `(CASE ${col}
  WHEN 'purge' THEN 4
  WHEN 'bot' THEN 3
  WHEN 'moderator' THEN 2
  WHEN 'bulk' THEN 2
  WHEN 'self' THEN 1
  ELSE 0
END)`

async function recordMessageSnapshot (guildID, {
  messageID,
  authorID,
  channelID = null,
  eventType = 'deleted',
  deletedBy = 'unknown',
  moderatorID = null,
  content,
  originalTs = null,
  eventTs = new Date()
}) {
  const clean = String(content || '').trim()
  if (!guildID || !messageID || !authorID || !clean) return false
  await ensureGuild(guildID)
  const validDeletedBy = normalizeDeletedBy(deletedBy)
  if (eventType === 'deleted') {
    const { rows } = await pool.query(
      'SELECT deleted_by, moderator_id FROM alt_message_snapshots WHERE guild_id = $1 AND message_id = $2 AND event_type = \'deleted\' LIMIT 1',
      [guildID, messageID]
    )
    if (rows.length > 0) {
      const existingRank = deletedByRank(rows[0].deleted_by)
      const incomingRank = deletedByRank(validDeletedBy)
      if (incomingRank > existingRank || (!rows[0].moderator_id && moderatorID)) {
        await updateSnapshotDeletionActor(guildID, messageID, { deletedBy: validDeletedBy, moderatorID })
      }
      return false
    }
  }
  await pool.query(
    `INSERT INTO alt_message_snapshots
       (guild_id, message_id, author_id, channel_id, event_type, deleted_by, moderator_id, content, original_ts, event_ts)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [
      guildID,
      messageID,
      authorID,
      channelID || null,
      eventType === 'edited' ? 'edited' : 'deleted',
      eventType === 'edited' ? 'unknown' : validDeletedBy,
      moderatorID || null,
      toStoredContent(clean),
      originalTs ? new Date(originalTs) : null,
      eventTs ? new Date(eventTs) : new Date()
    ]
  )
  return true
}

async function updateSnapshotDeletionActor (guildID, messageID, { deletedBy = 'unknown', moderatorID = null } = {}) {
  if (!guildID || !messageID) return false
  const validDeletedBy = normalizeDeletedBy(deletedBy)
  // Never downgrade an already-confirmed actor to a less specific one
  // (e.g. `purge` -> `bulk`/`self`, `bot` -> `self`, `moderator` -> `self`).
  const { rowCount } = await pool.query(
    `UPDATE alt_message_snapshots
     SET deleted_by = CASE
           WHEN ${SQL_DELETED_BY_RANK('$3::text')} > ${SQL_DELETED_BY_RANK('deleted_by')} THEN $3::text
           ELSE deleted_by
         END,
         moderator_id = COALESCE($4::text, moderator_id)
     WHERE guild_id = $1 AND message_id = $2 AND event_type = 'deleted'`,
    [guildID, messageID, validDeletedBy, moderatorID || null]
  )
  return rowCount > 0
}

// Copies messages that are about to be deleted from `messages` into `alt_message_snapshots`
// in a single SQL query (preserves moderator/bot/purge/bulk-deleted messages for alt detection).
// For non-self authoritative actors, also upgrades any less-specific snapshot row already
// inserted by a racing gateway `messageDelete`/`messageDeleteBulk` event.
async function snapshotMessagesBeforeDelete (messageIDs, { deletedBy = 'unknown', moderatorID = null, eventTs = new Date() } = {}) {
  const ids = Array.isArray(messageIDs) ? messageIDs.filter(Boolean) : []
  if (!ids.length) return []
  const validDeletedBy = normalizeDeletedBy(deletedBy)
  const { rows } = await pool.query(
    `INSERT INTO alt_message_snapshots
       (guild_id, message_id, author_id, channel_id, event_type, deleted_by, moderator_id, content, original_ts, event_ts)
     SELECT m.guild_id, m.id, m.author_id, m.channel_id, 'deleted', $2, $3, m.content, m.ts, $4
     FROM messages m
     WHERE m.id = ANY($1::text[])
       AND m.guild_id IS NOT NULL
       AND m.content IS NOT NULL
       AND m.content <> ''
       AND NOT EXISTS (
         SELECT 1 FROM alt_message_snapshots s
         WHERE s.guild_id = m.guild_id AND s.message_id = m.id AND s.event_type = 'deleted'
       )
     RETURNING guild_id, message_id, author_id, channel_id, deleted_by, moderator_id, content, original_ts, event_ts`,
    [ids, validDeletedBy, moderatorID || null, eventTs ? new Date(eventTs) : new Date()]
  )
  if (deletedByRank(validDeletedBy) >= 2) {
    await pool.query(
      `UPDATE alt_message_snapshots
       SET deleted_by = CASE
             WHEN ${SQL_DELETED_BY_RANK('$2::text')} > ${SQL_DELETED_BY_RANK('deleted_by')} THEN $2::text
             ELSE deleted_by
           END,
           moderator_id = COALESCE($3::text, moderator_id)
       WHERE message_id = ANY($1::text[])
         AND event_type = 'deleted'
         AND (${SQL_DELETED_BY_RANK('$2::text')} > ${SQL_DELETED_BY_RANK('deleted_by')} OR (moderator_id IS NULL AND $3::text IS NOT NULL))`,
      [ids, validDeletedBy, moderatorID || null]
    )
  }
  return rows.map(r => ({
    guildID: r.guild_id,
    id: r.message_id,
    authorID: r.author_id,
    channelID: r.channel_id,
    content: fromStoredContent(r.content),
    ts: r.original_ts ? new Date(r.original_ts) : (r.event_ts ? new Date(r.event_ts) : new Date(0)),
    eventTs: r.event_ts ? new Date(r.event_ts) : null,
    deleted: true,
    deletedBy: r.deleted_by || 'unknown',
    moderatorID: r.moderator_id || null,
    editedBefore: false
  })).filter(m => m.content)
}

function rowToMemberMessage (r, { includeGuildID = false } = {}) {
  const content = fromStoredContent(r.content)
  if (!content) return null
  const msg = {
    id: r.event_type ? `${r.id}:${r.event_type}` : r.id,
    messageID: r.id,
    authorID: r.author_id,
    channelID: r.channel_id,
    content,
    ts: r.ts ? new Date(r.ts) : new Date(0),
    deleted: r.event_type === 'deleted',
    deletedBy: r.event_type === 'deleted' ? (r.deleted_by || 'unknown') : null,
    moderatorID: r.moderator_id || null,
    editedBefore: r.event_type === 'edited',
    eventTs: r.event_ts ? new Date(r.event_ts) : null
  }
  if (includeGuildID) msg.guildID = r.guild_id
  return msg
}

async function getMemberMessages (guildID, userID, { limit = 60, includeDeleted = true } = {}) {
  if (!includeDeleted) {
    const { rows } = await pool.query(
      `SELECT id, author_id, channel_id, content, ts
       FROM messages
       WHERE guild_id = $1 AND author_id = $2 AND content IS NOT NULL AND content <> ''
       ORDER BY ts DESC
       LIMIT $3`,
      [guildID, userID, limit]
    )
    return rows.map(r => rowToMemberMessage(r)).filter(Boolean)
  }

  const { rows } = await pool.query(
    `SELECT id, author_id, channel_id, content, ts, event_type, deleted_by, moderator_id, event_ts
     FROM (
       SELECT id, author_id, channel_id, content, ts, NULL::text AS event_type, NULL::text AS deleted_by, NULL::text AS moderator_id, NULL::timestamptz AS event_ts
       FROM messages
       WHERE guild_id = $1 AND author_id = $2 AND content IS NOT NULL AND content <> ''
       UNION ALL
       SELECT message_id AS id, author_id, channel_id, content, COALESCE(original_ts, event_ts) AS ts, event_type, deleted_by, moderator_id, event_ts
       FROM alt_message_snapshots
       WHERE guild_id = $1 AND author_id = $2 AND content IS NOT NULL AND content <> ''
     ) combined
     ORDER BY ts DESC
     LIMIT $3`,
    [guildID, userID, limit]
  )
  return rows.map(r => rowToMemberMessage(r)).filter(Boolean)
}

// Returns recent messages (including deleted & pre-edit snapshots) grouped by author_id.
async function getRecentAuthorsMessages (guildID, excludeUserID, { authorLimit = 30, perAuthor = 30, days = 30, includeDeleted = true, now = null } = {}) {
  const nowMs = now ? new Date(now).getTime() : Date.now()
  const since = new Date((Number.isFinite(nowMs) ? nowMs : Date.now()) - days * 86400 * 1000)
  const sourceSql = includeDeleted
    ? `SELECT id, author_id, channel_id, content, ts, NULL::text AS event_type, NULL::text AS deleted_by, NULL::text AS moderator_id, NULL::timestamptz AS event_ts
       FROM messages
       WHERE guild_id = $1 AND author_id <> $2 AND ts >= $3 AND content IS NOT NULL AND content <> ''
       UNION ALL
       SELECT message_id AS id, author_id, channel_id, content, COALESCE(original_ts, event_ts) AS ts, event_type, deleted_by, moderator_id, event_ts
       FROM alt_message_snapshots
       WHERE guild_id = $1 AND author_id <> $2 AND event_ts >= $3 AND content IS NOT NULL AND content <> ''`
    : `SELECT id, author_id, channel_id, content, ts, NULL::text AS event_type, NULL::text AS deleted_by, NULL::text AS moderator_id, NULL::timestamptz AS event_ts
       FROM messages
       WHERE guild_id = $1 AND author_id <> $2 AND ts >= $3 AND content IS NOT NULL AND content <> ''`

  const { rows } = await pool.query(
    `WITH all_msgs AS (
       ${sourceSql}
     ),
     ranked_authors AS (
       SELECT author_id, max(ts) AS last_ts, count(*) AS cnt
       FROM all_msgs
       GROUP BY author_id
       HAVING count(*) >= 3 OR bool_or(event_type = 'deleted')
       ORDER BY last_ts DESC
       LIMIT $4
     ),
     ranked_msgs AS (
       SELECT m.id, m.author_id, m.channel_id, m.content, m.ts, m.event_type, m.deleted_by, m.moderator_id, m.event_ts,
              row_number() OVER (PARTITION BY m.author_id ORDER BY m.ts DESC) AS rn
       FROM all_msgs m
       JOIN ranked_authors a ON a.author_id = m.author_id
     )
     SELECT id, author_id, channel_id, content, ts, event_type, deleted_by, moderator_id, event_ts
     FROM ranked_msgs
     WHERE rn <= $5
     ORDER BY author_id, ts DESC`,
    [guildID, excludeUserID, since, authorLimit, perAuthor]
  )
  const grouped = new Map()
  for (const r of rows) {
    const msg = rowToMemberMessage(r)
    if (!msg) continue
    if (!grouped.has(r.author_id)) grouped.set(r.author_id, [])
    grouped.get(r.author_id).push(msg)
  }
  return grouped
}

// Loads stored & deleted messages in a single query ONLY for banned users in OTHER servers who
// actually have messages/snapshots in Postgres (avoids wasting slots on 0-message spammers).
async function getOtherGuildBannedMessages (excludeGuildID = '', excludeUserID = '', { authorLimit = 40, perAuthor = 30, includeDeleted = true } = {}) {
  const { rows } = await pool.query(
    `WITH banned_profiles AS (
       SELECT guild_id, user_id, COALESCE(status_at, updated_at) AS ref_ts
       FROM member_activity_profiles
       WHERE guild_id <> $1 AND user_id <> $2 AND status = 'banned'
       ORDER BY COALESCE(status_at, updated_at) DESC
       LIMIT 500
     ),
     active_banned AS (
       SELECT b.guild_id, b.user_id, b.ref_ts
       FROM banned_profiles b
       WHERE EXISTS (
         SELECT 1 FROM messages m
         WHERE m.guild_id = b.guild_id AND m.author_id = b.user_id AND m.content IS NOT NULL AND m.content <> ''
       ) OR (
         $5::boolean AND EXISTS (
           SELECT 1 FROM alt_message_snapshots s
           WHERE s.guild_id = b.guild_id AND s.author_id = b.user_id AND s.content IS NOT NULL AND s.content <> ''
         )
       )
       ORDER BY b.ref_ts DESC
       LIMIT $3
     )
     SELECT ab.guild_id, l.id, l.author_id, l.channel_id, l.content, l.ts, l.event_type, l.deleted_by, l.moderator_id, l.event_ts
     FROM active_banned ab
     JOIN LATERAL (
       SELECT id, author_id, channel_id, content, ts, event_type, deleted_by, moderator_id, event_ts
       FROM (
         SELECT id, author_id, channel_id, content, ts, NULL::text AS event_type, NULL::text AS deleted_by, NULL::text AS moderator_id, NULL::timestamptz AS event_ts
         FROM messages
         WHERE guild_id = ab.guild_id AND author_id = ab.user_id AND content IS NOT NULL AND content <> ''
         UNION ALL
         SELECT message_id AS id, author_id, channel_id, content, COALESCE(original_ts, event_ts) AS ts, event_type, deleted_by, moderator_id, event_ts
         FROM alt_message_snapshots
         WHERE $5::boolean AND guild_id = ab.guild_id AND author_id = ab.user_id AND content IS NOT NULL AND content <> ''
       ) combined
       ORDER BY ts DESC
       LIMIT $4
     ) l ON true
     ORDER BY ab.user_id, l.ts DESC`,
    [excludeGuildID || '', excludeUserID || '', authorLimit, perAuthor, Boolean(includeDeleted)]
  )
  const grouped = new Map()
  for (const r of rows) {
    const msg = rowToMemberMessage(r, { includeGuildID: true })
    if (!msg) continue
    if (!grouped.has(r.author_id)) grouped.set(r.author_id, [])
    const list = grouped.get(r.author_id)
    if (list.length >= perAuthor) continue
    list.push(msg)
  }
  return grouped
}

function parseVectorText (text) {
  if (!text || typeof text !== 'string') return null
  const trimmed = text.trim()
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null
  const nums = trimmed.slice(1, -1).split(',').map(Number)
  return nums.length && nums.every(Number.isFinite) ? nums : null
}

async function getAuthorEmbeddingCentroid (guildID, userID, { limit = 40 } = {}) {
  try {
    const { rows } = await pool.query(
      `SELECT avg(embedding)::text AS centroid, count(*)::int AS cnt
       FROM (
         SELECT embedding
         FROM messages
         WHERE guild_id = $1 AND author_id = $2 AND embedding IS NOT NULL
         ORDER BY ts DESC
         LIMIT $3
       ) sub`,
      [guildID, userID, limit]
    )
    if (!rows[0]?.centroid || (rows[0].cnt || 0) < 3) return null
    return parseVectorText(rows[0].centroid)
  } catch (_) {
    return null
  }
}

// Semantic candidate discovery across all guild authors (including banned/kicked/restricted
// accounts whose usernames, avatars, and IDs were completely changed on an alt).
async function findSimilarAuthorsByEmbedding (guildID, excludeUserID, centroid, { limit = 10, minMessages = 3, perAuthor = 40 } = {}) {
  if (!guildID || !Array.isArray(centroid) || centroid.length === 0) return []
  if (!centroid.every(Number.isFinite)) return []
  const literal = `[${centroid.join(',')}]`
  try {
    const { rows } = await pool.query(
      `WITH per_author_msgs AS (
         SELECT author_id, embedding,
                row_number() OVER (PARTITION BY author_id ORDER BY ts DESC) AS rn
         FROM messages
         WHERE guild_id = $1 AND author_id <> $2 AND embedding IS NOT NULL
       ),
       centroids AS (
         SELECT author_id, avg(embedding) AS centroid, count(*)::int AS cnt
         FROM per_author_msgs
         WHERE rn <= $4
         GROUP BY author_id
         HAVING count(*) >= $5
       )
       SELECT author_id,
              1 - (centroid <=> $3::halfvec) AS similarity,
              cnt,
              centroid::text AS centroid_text
       FROM centroids
       ORDER BY centroid <=> $3::halfvec
       LIMIT $6`,
      [guildID, excludeUserID || '', literal, perAuthor, minMessages, limit]
    )
    return rows.map(r => ({
      authorID: r.author_id,
      similarity: Number(r.similarity),
      messageCount: r.cnt,
      centroid: parseVectorText(r.centroid_text)
    })).filter(r => Number.isFinite(r.similarity))
  } catch (_) {
    return []
  }
}

async function findSimilarBannedAuthorsAcrossGuilds (excludeGuildID, excludeUserID, centroid, { limit = 8, minMessages = 3, perAuthor = 40 } = {}) {
  if (!Array.isArray(centroid) || centroid.length === 0) return []
  if (!centroid.every(Number.isFinite)) return []
  const literal = `[${centroid.join(',')}]`
  try {
    const { rows } = await pool.query(
      `WITH banned_profiles AS (
         SELECT guild_id, user_id
         FROM member_activity_profiles
         WHERE guild_id <> $1 AND user_id <> $2 AND status = 'banned'
         ORDER BY COALESCE(status_at, updated_at) DESC
         LIMIT 500
       ),
       centroids AS (
         SELECT b.guild_id,
                b.user_id AS author_id,
                avg(m.embedding) AS centroid,
                count(*)::int AS cnt
         FROM banned_profiles b
         JOIN LATERAL (
           SELECT embedding
           FROM messages
           WHERE guild_id = b.guild_id AND author_id = b.user_id AND embedding IS NOT NULL
           ORDER BY ts DESC
           LIMIT $4
         ) m ON true
         GROUP BY b.guild_id, b.user_id
         HAVING count(*) >= $5
       )
       SELECT guild_id,
              author_id,
              1 - (centroid <=> $3::halfvec) AS similarity,
              cnt,
              centroid::text AS centroid_text
       FROM centroids
       ORDER BY centroid <=> $3::halfvec
       LIMIT $6`,
      [excludeGuildID || '', excludeUserID || '', literal, perAuthor, minMessages, limit]
    )
    return rows.map(r => ({
      guildID: r.guild_id,
      authorID: r.author_id,
      similarity: Number(r.similarity),
      messageCount: r.cnt,
      centroid: parseVectorText(r.centroid_text)
    })).filter(r => Number.isFinite(r.similarity))
  } catch (_) {
    return []
  }
}

async function hasRecentOffender (guildID, { days = 30, includeCrossGuild = false, now = null } = {}) {
  if (!guildID) return false
  const hasCustomNow = now != null
  const nowMs = hasCustomNow ? new Date(now).getTime() : Date.now()
  const cacheKey = `${guildID}:${days}:${includeCrossGuild ? 'x' : 'l'}`
  if (!hasCustomNow) {
    const cached = recentOffenderCache.get(cacheKey)
    if (cached && cached.expiresAt > nowMs) return cached.value
  }
  const since = new Date(nowMs - days * 86400 * 1000)
  const { rows } = includeCrossGuild
    ? await pool.query(
      `SELECT 1 FROM member_activity_profiles
       WHERE (
         guild_id = $1
         AND status IN ('banned', 'kicked', 'restricted')
         AND (status = 'restricted' OR COALESCE(status_at, updated_at) >= $2)
       ) OR (
         guild_id <> $1
         AND status = 'banned'
         AND COALESCE(status_at, updated_at) >= $2
       )
       LIMIT 1`,
      [guildID, since]
    )
    : await pool.query(
      `SELECT 1 FROM member_activity_profiles
       WHERE guild_id = $1
         AND status IN ('banned', 'kicked', 'restricted')
         AND (status = 'restricted' OR COALESCE(status_at, updated_at) >= $2)
       LIMIT 1`,
      [guildID, since]
    )
  const value = rows.length > 0
  if (!hasCustomNow) {
    recentOffenderCache.set(cacheKey, { value, expiresAt: nowMs + OFFENDER_CACHE_TTL_MS })
  }
  return value
}

async function hasRecentAlert (guildID, suspectUserID, candidateUserID, cooldownHours = 24) {
  const since = new Date(Date.now() - cooldownHours * 3600 * 1000)
  const { rows } = await pool.query(
    `SELECT 1 FROM alt_alerts
     WHERE guild_id = $1 AND suspect_user_id = $2 AND candidate_user_id = $3 AND created_at >= $4
     LIMIT 1`,
    [guildID, suspectUserID, candidateUserID, since]
  )
  return rows.length > 0
}

async function recordAlert (guildID, { suspectUserID, candidateUserID, trigger, heuristicScore, aiConfidence = null, verdict, summary = null, signals = [] }) {
  await ensureGuild(guildID)
  const { rows } = await pool.query(
    `INSERT INTO alt_alerts
       (guild_id, suspect_user_id, candidate_user_id, trigger, heuristic_score, ai_confidence, verdict, summary, signals)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
     RETURNING id, created_at`,
    [
      guildID,
      suspectUserID,
      candidateUserID,
      trigger,
      Math.max(0, Math.min(100, Math.round(heuristicScore || 0))),
      aiConfidence == null ? null : Math.max(0, Math.min(100, Math.round(aiConfidence))),
      verdict,
      summary || null,
      JSON.stringify(Array.isArray(signals) ? signals : [])
    ]
  )
  return rows[0]
}

async function getRecentAlerts (guildID, { limit = 10 } = {}) {
  const { rows } = await pool.query(
    `SELECT a.*, sp.username AS suspect_username, cp.username AS candidate_username, cp.status AS candidate_status
     FROM alt_alerts a
     LEFT JOIN member_activity_profiles sp ON sp.guild_id = a.guild_id AND sp.user_id = a.suspect_user_id
     LEFT JOIN member_activity_profiles cp ON cp.guild_id = a.guild_id AND cp.user_id = a.candidate_user_id
     WHERE a.guild_id = $1
     ORDER BY a.created_at DESC
     LIMIT $2`,
    [guildID, limit]
  )
  return rows.map(r => ({
    id: r.id,
    guildID: r.guild_id,
    suspectUserID: r.suspect_user_id,
    suspectUsername: r.suspect_username || null,
    candidateUserID: r.candidate_user_id,
    candidateUsername: r.candidate_username || null,
    candidateStatus: r.candidate_status || null,
    trigger: r.trigger,
    heuristicScore: r.heuristic_score,
    aiConfidence: r.ai_confidence,
    verdict: r.verdict,
    summary: r.summary || null,
    signals: Array.isArray(r.signals) ? r.signals : [],
    createdAt: r.created_at ? new Date(r.created_at) : null
  }))
}

module.exports = {
  isAltDetectionEnabled,
  setAltDetection,
  resetCache,
  upsertMemberProfile,
  markMemberStatus,
  markRestrictedUnlessEscalated,
  getMemberProfile,
  getCandidateProfiles,
  getCrossGuildBans,
  getCrossGuildBansForUsers,
  getOtherGuildBannedProfiles,
  syncGuildBannedProfiles,
  recordMessageSnapshot,
  updateSnapshotDeletionActor,
  snapshotMessagesBeforeDelete,
  getMemberMessages,
  getRecentAuthorsMessages,
  getOtherGuildBannedMessages,
  getAuthorEmbeddingCentroid,
  findSimilarAuthorsByEmbedding,
  findSimilarBannedAuthorsAcrossGuilds,
  hasRecentOffender,
  hasRecentAlert,
  recordAlert,
  getRecentAlerts
}
