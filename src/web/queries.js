// PostgreSQL queries and mutations backing the RoboPolice Web console.
// Every query uses bound parameters ($1, $2, ...) and human-readable views / tables.
const pool = require('../db/clients/postgres')
const searchIndexes = require('../db/searchIndexes')
const replySettings = require('../db/interfaces/postgres/replySettings')
const altDB = require('../db/interfaces/postgres/altDetection')
const serverTagRules = require('../db/interfaces/postgres/serverTagRules')
const tokenBombSettings = require('../db/interfaces/postgres/tokenBombSettings')
const securityShieldSettings = require('../db/interfaces/postgres/securityShieldSettings')
const dbUpdate = require('../db/interfaces/postgres/update')
const youtubeDB = require('../db/interfaces/postgres/youtube')
const mentionLogsDB = require('../db/interfaces/postgres/mentionLogs')
const omikujiStore = require('../db/interfaces/postgres/omikuji')
const wordPurge = require('../bot/modules/wordPurge')
const zenoh = require('../miscellaneous/zenoh')
const discordSender = require('./discordSender')
const discordUsers = require('./discordUsers')
const { hasDangerousRolePermissions } = require('../bot/utils/moderationActions')
const { defaultTaskConfig, supportsMinimalThinking } = require('../bot/modules/eventDrafter')
const { formatWickSlashCommand } = require('../bot/modules/wickModeration')
const { usdOf } = require('../bot/utils/geminiPrices')
const {
  REPLY_MODELS,
  THINKING_LEVELS,
  SERVICE_TIERS,
  AI_TASKS,
  AI_TASK_LABELS,
  REPLY_LENGTH_CHOICES
} = require('../bot/utils/replyOptions')
const { ALL_EVENTS, EVENT_HELP, PRESET_EVENT_MAP } = require('../bot/utils/constants')

const REVIEW_STATUSES = Object.freeze(['open', 'confirmed', 'false_positive', 'resolved'])
const PROFILE_STATUSES = Object.freeze(['active', 'restricted', 'left', 'kicked', 'banned'])
const ALERT_VERDICTS = Object.freeze(['likely_alt', 'possible_alt', 'unlikely', 'insufficient'])
const ALERT_TRIGGERS = Object.freeze(['join', 'messages', 'manual'])
const DISCORD_ID_RE = /^\d{15,25}$/
const MAX_OFFSET = 10000
const MAX_MENTION_STATS_ROWS = 20000
const MAX_CONCURRENT_LIVE_OPS = 2

let activeLiveOps = 0
const liveOpWaiters = []

async function withLiveOpLimit (fn) {
  if (activeLiveOps >= MAX_CONCURRENT_LIVE_OPS) {
    await new Promise(resolve => liveOpWaiters.push(resolve))
  }
  activeLiveOps++
  try {
    return await fn()
  } finally {
    activeLiveOps--
    const next = liveOpWaiters.shift()
    if (next) next()
  }
}

function clampLimit (raw, fallback = 50, max = 200) {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(Math.floor(n), max)
}

function clampOffset (raw) {
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return 0
  return Math.min(Math.floor(n), MAX_OFFSET)
}

function cleanQueryText (raw, maxLen = 120) {
  const s = String(raw || '').trim()
  return s ? s.slice(0, maxLen) : ''
}

function escapeLike (text) {
  return String(text || '').replace(/[\\%_]/g, m => `\\${m}`)
}

// Parses a logged model display string such as "gemini-3.8-flash (flex)" or
// "gemini-3.8-flash → gemini-4-hydrogen" into { model, flex } for cost calculation.
function parseLoggedModel (rawModel) {
  const str = String(rawModel || '').trim()
  if (!str) return { model: '', flex: false }
  const segments = str.split(/\s*(?:→|->)\s*/).filter(Boolean)
  const last = segments[segments.length - 1] || str
  const flex = /\(flex\)/i.test(last)
  const model = last.replace(/\s*\([^)]*\)\s*/g, '').trim()
  return { model, flex }
}

function estimateMentionCostUsd (row) {
  if (!row) return 0
  const { model, flex } = parseLoggedModel(row.model)
  const promptTokenCount = Number(row.prompt_tokens) || 0
  const cachedContentTokenCount = Number(row.cached_tokens) || 0
  const candidatesTokenCount = Number(row.output_tokens) || 0
  const thoughtsTokenCount = Number(row.thinking_tokens) || 0
  if (!promptTokenCount && !candidatesTokenCount && !thoughtsTokenCount) return 0
  const now = row.created_at ? new Date(row.created_at) : new Date()
  return usdOf({
    promptTokenCount,
    cachedContentTokenCount,
    candidatesTokenCount,
    thoughtsTokenCount
  }, model, { flex, now })
}

function buildWickCommands (userID, { reason = '別垢・BAN回避の疑い' } = {}) {
  if (!userID) return []
  const safeReason = String(reason || 'ルール違反').slice(0, 140)
  return [
    { label: 'BAN', action: 'ban', command: formatWickSlashCommand('ban', { user: userID, reason: safeReason, purge_days: 1 }) },
    { label: '隔離 (Quarantine)', action: 'quarantine', command: formatWickSlashCommand('quarantine', { user: userID, reason: safeReason }) },
    { label: 'タイムアウト (24h)', action: 'timeout', command: formatWickSlashCommand('timeout', { user: userID, duration: '1d', reason: safeReason }) },
    { label: '警告 (Warn)', action: 'warn', command: formatWickSlashCommand('warn', { user: userID, reason: safeReason }) },
    { label: '処罰履歴を確認', action: 'cases', command: formatWickSlashCommand('cases', { user: userID }) }
  ]
}

function getMeta () {
  const defaultTasks = {}
  for (const task of AI_TASKS) {
    const def = defaultTaskConfig(task)
    defaultTasks[task] = {
      model: def.model,
      thinking: def.thinking,
      tier: def.tier,
      label: AI_TASK_LABELS[task]
    }
  }
  return {
    replyModels: REPLY_MODELS.map(id => ({
      id,
      supportsMinimal: supportsMinimalThinking(id),
      isGemini4: /^gemini-4(?:-|$)/i.test(id)
    })),
    thinkingLevels: [...THINKING_LEVELS],
    serviceTiers: [...SERVICE_TIERS],
    aiTasks: AI_TASKS.map(id => ({ id, label: AI_TASK_LABELS[id], defaults: defaultTasks[id] })),
    replyLengths: [...REPLY_LENGTH_CHOICES],
    reviewStatuses: [...REVIEW_STATUSES],
    profileStatuses: [...PROFILE_STATUSES],
    alertVerdicts: [...ALERT_VERDICTS],
    alertTriggers: [...ALERT_TRIGGERS],
    allEvents: [...ALL_EVENTS],
    eventHelp: { ...EVENT_HELP },
    presetEventMap: { ...PRESET_EVENT_MAP },
    botName: 'RoboPolice'
  }
}

async function listGuilds () {
  const { rows } = await pool.query(`
    SELECT
      v.*,
      (SELECT count(*)::int FROM alt_alerts a WHERE a.guild_id = v.id AND a.review_status = 'open') AS open_alert_count,
      (SELECT count(*)::int FROM member_activity_profiles m WHERE m.guild_id = v.id AND m.status = 'banned') AS banned_count,
      (SELECT count(*)::int FROM mention_logs ml WHERE ml.guild_id = v.id AND ml.created_at >= now() - INTERVAL '7 days') AS mentions_7d
    FROM v_guilds v
    ORDER BY COALESCE(v.member_count, 0) DESC, v.name ASC NULLS LAST, v.id ASC
  `)
  return rows
}

async function getOverview ({ guildID = null } = {}) {
  const guildFilter = guildID ? 'WHERE guild_id = $1' : ''
  const guildAnd = guildID ? 'AND guild_id = $1' : ''
  const params = guildID ? [guildID] : []

  const [
    guildSummary,
    alertSummary,
    banSummary,
    mentionSummary,
    dailyMentions,
    recentAlerts,
    recentIssues,
    knowledgeSummary
  ] = await Promise.all([
    pool.query(
      guildID
        ? 'SELECT count(*)::int AS guild_count, COALESCE(sum(member_count), 0)::int AS total_members FROM guilds WHERE id = $1'
        : 'SELECT count(*)::int AS guild_count, COALESCE(sum(member_count), 0)::int AS total_members FROM guilds',
      params
    ),
    pool.query(
      `SELECT
         count(*)::int AS total,
         count(*) FILTER (WHERE review_status = 'open')::int AS open_count,
         count(*) FILTER (WHERE review_status = 'confirmed')::int AS confirmed_count,
         count(*) FILTER (WHERE verdict = 'likely_alt' AND review_status = 'open')::int AS high_risk_open
       FROM alt_alerts ${guildFilter}`,
      params
    ),
    pool.query(
      `SELECT
         count(*) FILTER (WHERE status = 'banned')::int AS banned_count,
         count(*) FILTER (WHERE status IN ('banned', 'kicked', 'restricted'))::int AS flagged_count,
         count(DISTINCT user_id) FILTER (WHERE status = 'banned')::int AS unique_banned_users
       FROM member_activity_profiles ${guildFilter}`,
      params
    ),
    pool.query(
      `SELECT
         model,
         created_at,
         status,
         kind,
         prompt_tokens,
         cached_tokens,
         output_tokens,
         thinking_tokens
       FROM v_mention_logs
       WHERE created_at >= now() - INTERVAL '14 days' ${guildAnd}
       ORDER BY created_at DESC
       LIMIT ${MAX_MENTION_STATS_ROWS}`,
      params
    ),
    pool.query(
      `SELECT
         to_char(date_trunc('day', created_at AT TIME ZONE 'Asia/Tokyo'), 'YYYY-MM-DD') AS day,
         count(*)::int AS mentions,
         count(*) FILTER (WHERE status = 'failed' OR kind = 'error')::int AS failed,
         COALESCE(sum(prompt_tokens + output_tokens + thinking_tokens), 0)::bigint AS tokens
       FROM mention_logs
       WHERE created_at >= now() - INTERVAL '14 days' ${guildAnd}
       GROUP BY 1
       ORDER BY 1 ASC`,
      params
    ),
    pool.query(
      `SELECT
         a.id, a.guild_id, g.name AS guild_name,
         a.suspect_user_id, sp.username AS suspect_username, sp.global_name AS suspect_global_name, sp.nick AS suspect_nick, sp.avatar_url AS suspect_avatar_url,
         a.candidate_user_id, cp.username AS candidate_username, cp.global_name AS candidate_global_name, cp.nick AS candidate_nick, cp.avatar_url AS candidate_avatar_url, cp.status AS candidate_status,
         a.trigger, a.heuristic_score, a.ai_confidence, a.verdict, a.review_status, a.summary, a.created_at
       FROM alt_alerts a
       JOIN guilds g ON g.id = a.guild_id
       LEFT JOIN member_activity_profiles sp ON sp.guild_id = a.guild_id AND sp.user_id = a.suspect_user_id
       LEFT JOIN member_activity_profiles cp ON cp.guild_id = a.guild_id AND cp.user_id = a.candidate_user_id
       ${guildID ? 'WHERE a.guild_id = $1' : ''}
       ORDER BY CASE a.review_status WHEN 'open' THEN 0 ELSE 1 END, a.created_at DESC
       LIMIT 8`,
      params
    ),
    pool.query(
      `SELECT v.id, v.guild_id, v.guild_name, v.user_id, v.user_name,
              p.username, p.global_name, p.nick, p.avatar_url,
              v.status, v.kind, v.model, v.block_reason, v.request, v.created_at
       FROM v_mention_logs v
       LEFT JOIN member_activity_profiles p ON p.guild_id = v.guild_id AND p.user_id = v.user_id
       WHERE (v.status IN ('failed', 'interrupted') OR v.kind IN ('error', 'refused')) ${guildID ? 'AND v.guild_id = $1' : ''}
       ORDER BY v.created_at DESC
       LIMIT 6`,
      params
    ),
    pool.query(
      `SELECT
         (SELECT count(*)::int FROM knowledge_facts) AS fact_count,
         (SELECT count(*)::int FROM guild_lore_facts ${guildFilter}) AS lore_count,
         (SELECT count(*)::int FROM youtube_videos WHERE summary IS NOT NULL) AS video_summary_count,
         (SELECT count(*)::int FROM guild_emojis ${guildFilter}) AS emoji_count`,
      params
    )
  ])

  const nowMs = Date.now()
  const dayAgoMs = nowMs - 24 * 3600 * 1000
  let mentions14d = 0
  let mentions24h = 0
  let failed14d = 0
  let refused14d = 0
  let promptTokens = 0
  let cachedTokens = 0
  let outputTokens = 0
  let thinkingTokens = 0
  let usd14d = 0
  let usd24h = 0
  const modelMap = new Map()

  for (const r of mentionSummary.rows) {
    mentions14d++
    const createdMs = r.created_at ? new Date(r.created_at).getTime() : 0
    const cost = estimateMentionCostUsd(r)
    usd14d += cost
    if (createdMs >= dayAgoMs) {
      mentions24h++
      usd24h += cost
    }
    if (r.status === 'failed' || r.kind === 'error') failed14d++
    if (r.kind === 'refused') refused14d++
    promptTokens += Number(r.prompt_tokens) || 0
    cachedTokens += Number(r.cached_tokens) || 0
    outputTokens += Number(r.output_tokens) || 0
    thinkingTokens += Number(r.thinking_tokens) || 0
    const parsed = parseLoggedModel(r.model)
    const key = parsed.model || '不明'
    const entry = modelMap.get(key) || { model: key, count: 0, tokens: 0, usd: 0 }
    entry.count++
    entry.tokens += (Number(r.prompt_tokens) || 0) + (Number(r.output_tokens) || 0) + (Number(r.thinking_tokens) || 0)
    entry.usd += cost
    modelMap.set(key, entry)
  }

  const cacheHitRate = promptTokens > 0 ? Math.round((cachedTokens / promptTokens) * 1000) / 10 : 0
  const modelBreakdown = [...modelMap.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, 8)
    .map(m => ({ ...m, usd: Number(m.usd.toFixed(4)) }))

  const [enrichedAlertsStep1, enrichedIssues] = await Promise.all([
    discordUsers.enrichRowsWithUsers(recentAlerts.rows, {
      guildIdField: 'guild_id',
      userIdField: 'suspect_user_id',
      prefix: 'suspect_',
      maxRemoteLookups: 8
    }),
    discordUsers.enrichRowsWithUsers(recentIssues.rows, {
      guildIdField: 'guild_id',
      userIdField: 'user_id',
      prefix: '',
      maxRemoteLookups: 6
    })
  ])
  const enrichedAlerts = await discordUsers.enrichRowsWithUsers(enrichedAlertsStep1, {
    guildIdField: 'guild_id',
    userIdField: 'candidate_user_id',
    prefix: 'candidate_',
    maxRemoteLookups: 8
  })

  return {
    guilds: guildSummary.rows[0] || { guild_count: 0, total_members: 0 },
    alerts: alertSummary.rows[0] || { total: 0, open_count: 0, confirmed_count: 0, high_risk_open: 0 },
    bans: banSummary.rows[0] || { banned_count: 0, flagged_count: 0, unique_banned_users: 0 },
    mentions: {
      mentions24h,
      mentions14d,
      failed14d,
      refused14d,
      promptTokens,
      cachedTokens,
      outputTokens,
      thinkingTokens,
      totalTokens: promptTokens + outputTokens + thinkingTokens,
      cacheHitRate,
      usd24h: Number(usd24h.toFixed(4)),
      usd14d: Number(usd14d.toFixed(4))
    },
    knowledge: knowledgeSummary.rows[0] || { fact_count: 0, lore_count: 0, video_summary_count: 0, emoji_count: 0 },
    dailyMentions: dailyMentions.rows.map(r => ({
      day: r.day,
      mentions: Number(r.mentions) || 0,
      failed: Number(r.failed) || 0,
      tokens: Number(r.tokens) || 0
    })),
    modelBreakdown,
    recentAlerts: enrichedAlerts,
    recentIssues: enrichedIssues
  }
}

async function listAlerts ({ guildID = null, verdict = null, reviewStatus = null, trigger = null, q = '', limit = 50, offset = 0 } = {}) {
  const conds = []
  const params = []
  const add = (sql, val) => {
    params.push(val)
    conds.push(sql.replace('?', `$${params.length}`))
  }
  if (guildID) add('a.guild_id = ?', guildID)
  if (verdict && ALERT_VERDICTS.includes(verdict)) add('a.verdict = ?', verdict)
  if (reviewStatus && REVIEW_STATUSES.includes(reviewStatus)) add('a.review_status = ?', reviewStatus)
  if (trigger && ALERT_TRIGGERS.includes(trigger)) add('a.trigger = ?', trigger)
  const search = cleanQueryText(q)
  if (search) {
    params.push(`%${escapeLike(search)}%`)
    const p = `$${params.length}`
    conds.push(`(
      a.suspect_user_id ILIKE ${p} ESCAPE '\\' OR
      a.candidate_user_id ILIKE ${p} ESCAPE '\\' OR
      COALESCE(sp.username, '') ILIKE ${p} ESCAPE '\\' OR
      COALESCE(sp.global_name, '') ILIKE ${p} ESCAPE '\\' OR
      COALESCE(sp.nick, '') ILIKE ${p} ESCAPE '\\' OR
      COALESCE(cp.username, '') ILIKE ${p} ESCAPE '\\' OR
      COALESCE(cp.global_name, '') ILIKE ${p} ESCAPE '\\' OR
      COALESCE(a.summary, '') ILIKE ${p} ESCAPE '\\'
    )`)
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : ''
  const lim = clampLimit(limit, 50, 200)
  const off = clampOffset(offset)

  const [countRes, rowsRes] = await Promise.all([
    pool.query(
      `SELECT count(*)::int AS total
       FROM alt_alerts a
       LEFT JOIN member_activity_profiles sp ON sp.guild_id = a.guild_id AND sp.user_id = a.suspect_user_id
       LEFT JOIN member_activity_profiles cp ON cp.guild_id = a.guild_id AND cp.user_id = a.candidate_user_id
       ${where}`,
      params
    ),
    pool.query(
      `SELECT
         a.id, a.guild_id, g.name AS guild_name,
         a.suspect_user_id, sp.username AS suspect_username, sp.global_name AS suspect_global_name, sp.nick AS suspect_nick, sp.avatar_url AS suspect_avatar_url, sp.status AS suspect_status,
         a.candidate_user_id, cp.username AS candidate_username, cp.global_name AS candidate_global_name, cp.nick AS candidate_nick, cp.avatar_url AS candidate_avatar_url, cp.status AS candidate_status, cp.moderation_reason AS candidate_reason,
         (SELECT count(*)::int FROM member_activity_profiles xb WHERE xb.user_id = a.suspect_user_id AND xb.status = 'banned' AND xb.guild_id <> a.guild_id) AS suspect_other_bans,
         (SELECT count(*)::int FROM member_activity_profiles xb WHERE xb.user_id = a.candidate_user_id AND xb.status = 'banned' AND xb.guild_id <> a.guild_id) AS candidate_other_bans,
         a.trigger, a.heuristic_score, a.ai_confidence, a.verdict, a.summary, a.signals,
         a.review_status, a.review_note, a.reviewed_at, a.created_at
       FROM alt_alerts a
       JOIN guilds g ON g.id = a.guild_id
       LEFT JOIN member_activity_profiles sp ON sp.guild_id = a.guild_id AND sp.user_id = a.suspect_user_id
       LEFT JOIN member_activity_profiles cp ON cp.guild_id = a.guild_id AND cp.user_id = a.candidate_user_id
       ${where}
       ORDER BY a.created_at DESC, a.id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, lim, off]
    )
  ])

  return {
    total: countRes.rows[0]?.total || 0,
    limit: lim,
    offset: off,
    items: rowsRes.rows
  }
}

async function getAlertDetail (id) {
  const alertID = Number(id)
  if (!Number.isInteger(alertID) || alertID <= 0) return null
  const { rows } = await pool.query(
    `SELECT a.*, g.name AS guild_name
     FROM alt_alerts a
     JOIN guilds g ON g.id = a.guild_id
     WHERE a.id = $1`,
    [alertID]
  )
  const alert = rows[0]
  if (!alert) return null

  const [
    suspectProfile,
    candidateProfile,
    suspectCrossBans,
    candidateCrossBans,
    suspectMessages,
    candidateMessages,
    suspectSnapshots,
    candidateSnapshots,
    relatedAlerts
  ] = await Promise.all([
    pool.query('SELECT * FROM member_activity_profiles WHERE guild_id = $1 AND user_id = $2', [alert.guild_id, alert.suspect_user_id]),
    pool.query(
      `SELECT m.*, g.name AS guild_name FROM member_activity_profiles m
       LEFT JOIN guilds g ON g.id = m.guild_id
       WHERE m.user_id = $2
       ORDER BY (m.guild_id = $1) DESC, CASE m.status WHEN 'banned' THEN 0 WHEN 'kicked' THEN 1 WHEN 'restricted' THEN 2 ELSE 3 END, COALESCE(m.status_at, m.updated_at) DESC
       LIMIT 1`,
      [alert.guild_id, alert.candidate_user_id]
    ),
    pool.query(
      `SELECT m.guild_id, g.name AS guild_name, m.status, m.status_at, m.moderation_reason, m.username, m.global_name
       FROM member_activity_profiles m LEFT JOIN guilds g ON g.id = m.guild_id
       WHERE m.user_id = $1 AND m.status IN ('banned', 'kicked', 'restricted')
       ORDER BY COALESCE(m.status_at, m.updated_at) DESC`,
      [alert.suspect_user_id]
    ),
    pool.query(
      `SELECT m.guild_id, g.name AS guild_name, m.status, m.status_at, m.moderation_reason, m.username, m.global_name
       FROM member_activity_profiles m LEFT JOIN guilds g ON g.id = m.guild_id
       WHERE m.user_id = $1 AND m.status IN ('banned', 'kicked', 'restricted')
       ORDER BY COALESCE(m.status_at, m.updated_at) DESC`,
      [alert.candidate_user_id]
    ),
    pool.query(
      `SELECT id, channel_id, channel_name, content, attachment_urls, ts
       FROM v_messages WHERE guild_id = $1 AND author_id = $2
       ORDER BY ts DESC LIMIT 25`,
      [alert.guild_id, alert.suspect_user_id]
    ),
    pool.query(
      `SELECT id, guild_id, guild_name, channel_id, channel_name, content, attachment_urls, ts
       FROM v_messages WHERE author_id = $1
       ORDER BY (guild_id = $2) DESC, ts DESC LIMIT 25`,
      [alert.candidate_user_id, alert.guild_id]
    ),
    pool.query(
      `SELECT s.*, c.name AS channel_name
       FROM alt_message_snapshots s LEFT JOIN discord_channels c ON c.id = s.channel_id
       WHERE s.guild_id = $1 AND s.author_id = $2
       ORDER BY s.event_ts DESC LIMIT 20`,
      [alert.guild_id, alert.suspect_user_id]
    ),
    pool.query(
      `SELECT s.*, c.name AS channel_name, g.name AS guild_name
       FROM alt_message_snapshots s
       LEFT JOIN discord_channels c ON c.id = s.channel_id
       LEFT JOIN guilds g ON g.id = s.guild_id
       WHERE s.author_id = $1
       ORDER BY (s.guild_id = $2) DESC, s.event_ts DESC LIMIT 20`,
      [alert.candidate_user_id, alert.guild_id]
    ),
    pool.query(
      `SELECT id, suspect_user_id, candidate_user_id, verdict, review_status, heuristic_score, ai_confidence, created_at
       FROM alt_alerts
       WHERE guild_id = $1 AND id <> $2 AND (suspect_user_id = $3 OR candidate_user_id = $4)
       ORDER BY created_at DESC LIMIT 10`,
      [alert.guild_id, alert.id, alert.suspect_user_id, alert.candidate_user_id]
    )
  ])

  const candName = candidateProfile.rows[0]?.username || alert.candidate_user_id
  const reason = `別垢/BAN回避の疑い (候補: ${candName} / Alert #${alert.id})`

  const decodeList = rows => rows.map(r => ({ ...r, content: wordPurge.decodeStoredContent(r.content) }))

  return {
    alert,
    suspect: {
      userId: alert.suspect_user_id,
      profile: suspectProfile.rows[0] || null,
      moderationHistory: suspectCrossBans.rows,
      messages: decodeList(suspectMessages.rows),
      snapshots: decodeList(suspectSnapshots.rows)
    },
    candidate: {
      userId: alert.candidate_user_id,
      profile: candidateProfile.rows[0] || null,
      moderationHistory: candidateCrossBans.rows,
      messages: decodeList(candidateMessages.rows),
      snapshots: decodeList(candidateSnapshots.rows)
    },
    relatedAlerts: relatedAlerts.rows,
    wickCommands: buildWickCommands(alert.suspect_user_id, { reason })
  }
}

async function updateAlertReview (id, { reviewStatus, reviewNote = undefined } = {}) {
  const alertID = Number(id)
  if (!Number.isInteger(alertID) || alertID <= 0) return { error: 'Invalid alert ID', status: 400 }
  if (reviewStatus !== undefined && !REVIEW_STATUSES.includes(reviewStatus)) {
    return { error: `reviewStatus must be one of ${REVIEW_STATUSES.join(', ')}`, status: 400 }
  }
  const sets = []
  const params = [alertID]
  if (reviewStatus !== undefined) {
    params.push(reviewStatus)
    sets.push(`review_status = $${params.length}`)
    sets.push(reviewStatus === 'open' ? 'reviewed_at = NULL' : 'reviewed_at = now()')
  }
  if (reviewNote !== undefined) {
    const cleaned = reviewNote === null ? null : String(reviewNote).trim().slice(0, 1000)
    params.push(cleaned || null)
    sets.push(`review_note = $${params.length}`)
    if (reviewStatus === undefined) sets.push('reviewed_at = now()')
  }
  if (!sets.length) return { error: 'No review fields provided', status: 400 }

  const { rows } = await pool.query(
    `UPDATE alt_alerts SET ${sets.join(', ')} WHERE id = $1 RETURNING *`,
    params
  )
  if (!rows.length) return { error: 'Alert not found', status: 404 }
  return { alert: rows[0] }
}

async function listProfiles ({ guildID = null, status = null, onlyFlagged = false, q = '', limit = 50, offset = 0 } = {}) {
  const conds = []
  const params = []
  if (guildID) {
    params.push(guildID)
    conds.push(`m.guild_id = $${params.length}`)
  }
  if (status && PROFILE_STATUSES.includes(status)) {
    params.push(status)
    conds.push(`m.status = $${params.length}`)
  } else if (onlyFlagged) {
    conds.push("m.status IN ('banned', 'kicked', 'restricted')")
  }
  const search = cleanQueryText(q)
  if (search) {
    params.push(`%${escapeLike(search)}%`)
    const p = `$${params.length}`
    conds.push(`(
      m.user_id ILIKE ${p} ESCAPE '\\' OR
      COALESCE(m.username, '') ILIKE ${p} ESCAPE '\\' OR
      COALESCE(m.global_name, '') ILIKE ${p} ESCAPE '\\' OR
      COALESCE(m.nick, '') ILIKE ${p} ESCAPE '\\' OR
      COALESCE(m.invite_code, '') ILIKE ${p} ESCAPE '\\' OR
      COALESCE(m.moderation_reason, '') ILIKE ${p} ESCAPE '\\'
    )`)
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : ''
  const lim = clampLimit(limit, 50, 200)
  const off = clampOffset(offset)

  const [countRes, rowsRes] = await Promise.all([
    pool.query(`SELECT count(*)::int AS total FROM member_activity_profiles m ${where}`, params),
    pool.query(
      `SELECT
         m.*,
         g.name AS guild_name,
         (SELECT count(*)::int FROM member_activity_profiles o WHERE o.user_id = m.user_id AND o.guild_id <> m.guild_id AND o.status = 'banned') AS other_banned_guilds,
         (SELECT count(*)::int FROM member_activity_profiles o WHERE o.user_id = m.user_id AND o.guild_id <> m.guild_id AND o.status = 'active') AS other_active_guilds,
         (SELECT count(*)::int FROM alt_alerts a WHERE a.guild_id = m.guild_id AND (a.suspect_user_id = m.user_id OR a.candidate_user_id = m.user_id)) AS alert_count
       FROM member_activity_profiles m
       LEFT JOIN guilds g ON g.id = m.guild_id
       ${where}
       ORDER BY
         CASE m.status WHEN 'banned' THEN 0 WHEN 'kicked' THEN 1 WHEN 'restricted' THEN 2 WHEN 'left' THEN 3 ELSE 4 END,
         COALESCE(m.status_at, m.joined_at, m.updated_at) DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, lim, off]
    )
  ])

  return {
    total: countRes.rows[0]?.total || 0,
    limit: lim,
    offset: off,
    items: rowsRes.rows
  }
}

async function getProfileDetail (guildID, userID) {
  if (!guildID || !userID) return null
  const [currentRes, allGuildsRes, messagesRes, snapshotsRes, alertsRes] = await Promise.all([
    pool.query(
      `SELECT m.*, g.name AS guild_name
       FROM member_activity_profiles m
       LEFT JOIN guilds g ON g.id = m.guild_id
       WHERE m.guild_id = $1 AND m.user_id = $2`,
      [guildID, userID]
    ),
    pool.query(
      `SELECT m.*, g.name AS guild_name
       FROM member_activity_profiles m
       LEFT JOIN guilds g ON g.id = m.guild_id
       WHERE m.user_id = $1
       ORDER BY (m.guild_id = $2) DESC, CASE m.status WHEN 'banned' THEN 0 WHEN 'kicked' THEN 1 WHEN 'restricted' THEN 2 ELSE 3 END, COALESCE(m.status_at, m.updated_at) DESC`,
      [userID, guildID]
    ),
    pool.query(
      `SELECT id, guild_id, guild_name, channel_id, channel_name, content, attachment_urls, ts
       FROM v_messages
       WHERE guild_id = $1 AND author_id = $2
       ORDER BY ts DESC LIMIT 40`,
      [guildID, userID]
    ),
    pool.query(
      `SELECT s.*, c.name AS channel_name
       FROM alt_message_snapshots s
       LEFT JOIN discord_channels c ON c.id = s.channel_id
       WHERE s.guild_id = $1 AND s.author_id = $2
       ORDER BY s.event_ts DESC LIMIT 30`,
      [guildID, userID]
    ),
    pool.query(
      `SELECT a.id, a.guild_id, g.name AS guild_name, a.suspect_user_id, a.candidate_user_id,
              a.verdict, a.review_status, a.heuristic_score, a.ai_confidence, a.summary, a.created_at
       FROM alt_alerts a
       JOIN guilds g ON g.id = a.guild_id
       WHERE a.suspect_user_id = $1 OR a.candidate_user_id = $1
       ORDER BY a.created_at DESC LIMIT 20`,
      [userID]
    )
  ])

  const profile = currentRes.rows[0] || allGuildsRes.rows[0]
  if (!profile && !messagesRes.rows.length && !snapshotsRes.rows.length) return null

  const otherBans = allGuildsRes.rows.filter(r => r.guild_id !== guildID && r.status === 'banned')
  const reason = otherBans.length
    ? `他サーバー(${otherBans[0].guild_name || otherBans[0].guild_id})でBAN履歴あり`
    : (profile?.moderation_reason || 'ルール違反・要注意対応')

  const decodeList = rows => rows.map(r => ({ ...r, content: wordPurge.decodeStoredContent(r.content) }))
  const baseProfile = currentRes.rows[0] || (profile ? { ...profile } : { guild_id: guildID, user_id: userID })
  const [enrichedProfile] = await discordUsers.enrichRowsWithUsers([baseProfile], {
    guildIdField: 'guild_id',
    guildIdValue: guildID,
    userIdField: 'user_id',
    prefix: '',
    maxRemoteLookups: 1
  })

  return {
    guildId: guildID,
    userId: userID,
    profile: enrichedProfile || null,
    guildMemberships: allGuildsRes.rows,
    messages: decodeList(messagesRes.rows),
    snapshots: decodeList(snapshotsRes.rows),
    alerts: alertsRes.rows,
    wickCommands: buildWickCommands(userID, { reason })
  }
}

async function listChannels ({ guildID = null, live = false, fetchImpl = global.fetch, token = process.env.BOT_TOKEN } = {}) {
  if (!guildID) return []
  const cleanGuildID = String(guildID)
  const { rows } = await pool.query(
    `SELECT id, guild_id, name, ignored
     FROM discord_channels
     WHERE guild_id = $1
     ORDER BY ignored ASC, name ASC NULLS LAST, id ASC`,
    [cleanGuildID]
  )
  if (!live) return rows

  const ignoredById = new Map(rows.map(r => [String(r.id), Boolean(r.ignored)]))
  if (DISCORD_ID_RE.test(cleanGuildID) && token && typeof fetchImpl === 'function' && await ensureGuildExists(cleanGuildID)) {
    const liveRes = await withLiveOpLimit(() => discordSender.listPostableChannelsRest({
      guildID: cleanGuildID,
      token,
      fetchImpl
    }))
    if (!liveRes.error && Array.isArray(liveRes.items)) {
      return liveRes.items.map(ch => ({
        ...ch,
        ignored: Boolean(ignoredById.get(String(ch.id)))
      }))
    }
  }

  return rows.map(r => ({
    ...r,
    type: null,
    parent_id: null,
    category_name: null,
    parent_name: null,
    topic: null,
    nsfw: false,
    is_thread: false,
    source: 'db'
  }))
}

async function searchMessages ({ guildID = null, authorID = null, channelID = null, q = '', days = null, matchMode = 'contains', source = 'messages', includeLive = false, limit = 50, offset = 0, fetchImpl = global.fetch, token = process.env.BOT_TOKEN } = {}) {
  const lim = clampLimit(limit, 50, 200)
  const off = clampOffset(offset)
  const search = cleanQueryText(q, wordPurge.MAX_WORD_LEN)
  const mode = wordPurge.normalizeMatchMode(matchMode)
  let safeDays = wordPurge.parseDays(days)
  if (search && mode === 'contains' && [...search].length === 1 && !authorID && !channelID && (!safeDays || safeDays > 7)) {
    safeDays = 7
  }

  if (source === 'snapshots') {
    const conds = []
    const params = []
    if (guildID) { params.push(guildID); conds.push(`s.guild_id = $${params.length}`) }
    if (authorID) { params.push(authorID); conds.push(`s.author_id = $${params.length}`) }
    if (channelID) { params.push(channelID); conds.push(`s.channel_id = $${params.length}`) }
    if (safeDays) { params.push(safeDays); conds.push(`s.event_ts >= now() - ($${params.length}::int * INTERVAL '1 day')`) }
    if (search) {
      const indexMode = await searchIndexes.getTextIndexMode('alt_message_snapshots')
      conds.push(wordPurge.buildStoredContentPredicate('s.content', search, mode, params, { indexMode }))
    }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : ''
    const buildSnapQuery = limitOffsetClause => `
      WITH matched AS (
        SELECT s.id, s.guild_id, s.message_id, s.author_id, s.channel_id,
               s.event_type, s.deleted_by, s.moderator_id, s.content, s.original_ts, s.event_ts
        FROM alt_message_snapshots s
        ${where}
        ORDER BY s.event_ts DESC, s.id DESC
        ${limitOffsetClause}
      )
      SELECT s.id, s.guild_id, g.name AS guild_name, s.message_id, s.author_id,
             p.username AS author_username, p.global_name AS author_global_name,
             p.nick AS author_nick, p.avatar_url AS author_avatar_url,
             s.channel_id, c.name AS channel_name, s.event_type, s.deleted_by, s.moderator_id,
             s.content, s.original_ts, s.event_ts
      FROM matched s
      LEFT JOIN guilds g ON g.id = s.guild_id
      LEFT JOIN discord_channels c ON c.id = s.channel_id
      LEFT JOIN member_activity_profiles p ON p.guild_id = s.guild_id AND p.user_id = s.author_id
      ORDER BY s.event_ts DESC, s.id DESC`
    if (search && mode === 'word') {
      const cap = Math.min(Math.max((off + lim) * 6, 300), 2000)
      const { rows } = await pool.query(buildSnapQuery(`LIMIT $${params.length + 1}`), [...params, cap])
      const decoded = rows.map(r => ({ ...r, content: wordPurge.decodeStoredContent(r.content) }))
      const filtered = decoded.filter(r => wordPurge.matchesWord(r.content, search, 'word'))
      const hasMore = filtered.length > off + lim || rows.length >= cap
      const pageItems = await discordUsers.enrichRowsWithUsers(filtered.slice(off, off + lim), {
        guildIdField: 'guild_id',
        userIdField: 'author_id',
        prefix: 'author_',
        token,
        fetchImpl
      })
      return { total: filtered.length, hasMore, totalExact: rows.length < cap, limit: lim, offset: off, source: 'snapshots', matchMode: mode, items: pageItems }
    }
    const { rows } = await pool.query(
      buildSnapQuery(`LIMIT $${params.length + 1} OFFSET $${params.length + 2}`),
      [...params, lim + 1, off]
    )
    const hasMore = rows.length > lim
    const pageRows = hasMore ? rows.slice(0, lim) : rows
    const decodedItems = pageRows.map(r => ({ ...r, content: wordPurge.decodeStoredContent(r.content) }))
    const items = await discordUsers.enrichRowsWithUsers(decodedItems, {
      guildIdField: 'guild_id',
      userIdField: 'author_id',
      prefix: 'author_',
      token,
      fetchImpl
    })
    const totalExact = !hasMore && (items.length > 0 || off === 0)
    return { total: off + items.length, hasMore, totalExact, limit: lim, offset: off, source: 'snapshots', matchMode: mode, items }
  }

  const indexMode = search ? await searchIndexes.getTextIndexMode('messages') : 'none'
  const hasFastIndex = searchIndexes.hasFastTextIndexForTerm(indexMode, search)

  const executeMsgSearch = async (daysFilter, timeoutMs = null) => {
    const conds = []
    const params = []
    if (guildID) { params.push(guildID); conds.push(`m.guild_id = $${params.length}`) }
    if (authorID) { params.push(authorID); conds.push(`m.author_id = $${params.length}`) }
    if (channelID) { params.push(channelID); conds.push(`m.channel_id = $${params.length}`) }
    if (daysFilter) { params.push(daysFilter); conds.push(`m.ts >= now() - ($${params.length}::int * INTERVAL '1 day')`) }
    if (search) conds.push(wordPurge.buildStoredContentPredicate('m.content', search, mode, params, { indexMode }))
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : ''
    const buildMsgQuery = limitOffsetClause => `
      WITH matched AS (
        SELECT m.id, m.guild_id, m.channel_id, m.author_id, m.content, m.ts,
               COALESCE(m.attachment_urls, '{}') AS attachment_urls
        FROM messages m
        ${where}
        ORDER BY m.ts DESC
        ${limitOffsetClause}
      )
      SELECT m.id, m.guild_id, g.name AS guild_name, m.channel_id, c.name AS channel_name,
             m.author_id, p.username AS author_username, p.global_name AS author_global_name,
             p.nick AS author_nick, p.avatar_url AS author_avatar_url,
             m.content, m.ts, m.attachment_urls
      FROM matched m
      LEFT JOIN guilds g ON g.id = m.guild_id
      LEFT JOIN discord_channels c ON c.id = m.channel_id
      LEFT JOIN member_activity_profiles p ON p.guild_id = m.guild_id AND p.user_id = m.author_id
      ORDER BY m.ts DESC`

    const runQuery = (sql, queryParams) => {
      if (timeoutMs && typeof pool.inTransaction === 'function') {
        const safeTimeout = Math.max(1000, Math.floor(timeoutMs))
        return pool.inTransaction(async client => {
          await client.query(`SET LOCAL statement_timeout = ${safeTimeout}`)
          return client.query(sql, queryParams)
        })
      }
      return pool.query(sql, queryParams)
    }

    if (search && mode === 'word') {
      const cap = Math.min(Math.max((off + lim) * 6, 300), 2000)
      const { rows } = await runQuery(buildMsgQuery(`LIMIT $${params.length + 1}`), [...params, cap])
      const decoded = rows.map(r => ({ ...r, content: wordPurge.decodeStoredContent(r.content) }))
      const filtered = decoded.filter(r => wordPurge.matchesWord(r.content, search, 'word'))
      return {
        hasMore: filtered.length > off + lim || rows.length >= cap,
        totalExact: rows.length < cap,
        total: filtered.length,
        items: filtered.slice(off, off + lim)
      }
    }
    const { rows } = await runQuery(
      buildMsgQuery(`LIMIT $${params.length + 1} OFFSET $${params.length + 2}`),
      [...params, lim + 1, off]
    )
    const hasMore = rows.length > lim
    const pageRows = hasMore ? rows.slice(0, lim) : rows
    const items = pageRows.map(r => ({ ...r, content: wordPurge.decodeStoredContent(r.content) }))
    const totalExact = !hasMore && (items.length > 0 || off === 0)
    return { total: off + items.length, hasMore, totalExact, items }
  }

  const isPgTimeout = err => err?.code === '57014' || /statement timeout|query read timeout/i.test(String(err?.message || ''))
  let fallbackDays = null
  let queryResult
  // When no backing GIN index covers this query yet (e.g. still building in background or 1-char term)
  // and the user searched all-time history, cap the full scan at 8s and automatically fall back to
  // recent indexed time windows (90d -> 30d -> 7d) instead of failing with HTTP 504 after 30s.
  if (search && !safeDays && !hasFastIndex && off === 0 && typeof pool.inTransaction === 'function') {
    try {
      queryResult = await executeMsgSearch(null, 8000)
    } catch (err) {
      if (!isPgTimeout(err)) throw err
      let lastErr = err
      for (const winDays of [90, 30, 7]) {
        try {
          queryResult = await executeMsgSearch(winDays, 8000)
          fallbackDays = winDays
          lastErr = null
          break
        } catch (winErr) {
          if (!isPgTimeout(winErr)) throw winErr
          lastErr = winErr
        }
      }
      if (lastErr) throw lastErr
    }
  } else {
    queryResult = await executeMsgSearch(safeDays)
  }

  let { total, hasMore, totalExact, items } = queryResult

  let liveScanned = false
  if (includeLive && channelID && DISCORD_ID_RE.test(String(channelID)) && off === 0) {
    const chRes = await pool.query(
      `SELECT c.id, c.guild_id, c.name, g.name AS guild_name
       FROM discord_channels c
       LEFT JOIN guilds g ON g.id = c.guild_id
       WHERE c.id = $1`,
      [String(channelID)]
    )
    const chInfo = chRes.rows[0] || null
    const guildMatches = !guildID || !chInfo || chInfo.guild_id === String(guildID)
    const liveGuildID = chInfo?.guild_id || guildID || null
    if (guildMatches && (chInfo || (guildID && await ensureGuildExists(String(guildID))))) {
      liveScanned = true
      const liveMatches = await withLiveOpLimit(() => wordPurge.scanLiveChannelRest({
        channelID: String(channelID),
        guildID: liveGuildID,
        guildName: chInfo?.guild_name || null,
        channelName: chInfo?.name || null,
        word: search,
        authorID,
        days: safeDays,
        matchMode: mode,
        fetchImpl,
        token
      }))
      if (liveMatches.length > 0) {
        const byId = new Map()
        for (const r of items) byId.set(String(r.id), r)
        let added = 0
        for (const lm of liveMatches) {
          if (!byId.has(lm.id)) {
            byId.set(lm.id, lm)
            added++
          }
        }
        total = Math.max(total + added, byId.size)
        if (byId.size > lim) hasMore = true
        items = [...byId.values()]
          .sort((a, b) => Date.parse(b.ts || 0) - Date.parse(a.ts || 0))
          .slice(0, lim)
      }
    }
  }

  const [enrichedItems, searchIndex] = await Promise.all([
    discordUsers.enrichRowsWithUsers(items, {
      guildIdField: 'guild_id',
      userIdField: 'author_id',
      prefix: 'author_',
      token,
      fetchImpl
    }),
    searchIndexes.getSearchIndexStatus().catch(() => null)
  ])
  return {
    total,
    hasMore,
    totalExact,
    limit: lim,
    offset: off,
    source: 'messages',
    matchMode: mode,
    liveScanned,
    fallbackDays,
    searchIndex,
    items: enrichedItems
  }
}

function formatWebActorLabel (operator) {
  const op = String(operator || '').trim()
  return op && op !== 'web-console' ? `Web Console (${op})` : 'Web Console'
}

async function deleteMessagesByIds ({ guildID = null, messageIds = [], targets = [], reason = '', operator = 'web-console', fetchImpl = global.fetch, token = process.env.BOT_TOKEN } = {}) {
  if (!guildID || !DISCORD_ID_RE.test(String(guildID))) {
    return { error: 'Valid guildId is required', status: 400 }
  }
  const cleanGuildID = String(guildID)
  const rawIds = [
    ...(Array.isArray(messageIds) ? messageIds : []),
    ...(Array.isArray(targets) ? targets.map(t => t?.id) : [])
  ]
  const cleanIds = [...new Set(rawIds.map(id => String(id || '').trim()).filter(id => DISCORD_ID_RE.test(id)))]
  if (cleanIds.length === 0) {
    return { error: '削除対象の有効なメッセージIDを指定してください', status: 400 }
  }
  if (cleanIds.length > wordPurge.MAX_DELETE_PER_RUN) {
    return { error: `1回の操作で削除できる上限は最大 ${wordPurge.MAX_DELETE_PER_RUN} 件です`, status: 400 }
  }

  const { rows } = await pool.query(
    `SELECT m.id, m.guild_id, m.channel_id, c.name AS channel_name
     FROM messages m
     LEFT JOIN discord_channels c ON c.id = m.channel_id
     WHERE m.id = ANY($1::text[]) AND m.channel_id IS NOT NULL AND m.guild_id = $2`,
    [cleanIds, cleanGuildID]
  )

  const resolvedById = new Map()
  for (const r of rows) resolvedById.set(String(r.id), r)

  // Allow deleting live-scanned Discord messages not yet stored in `messages` only when their
  // channel belongs to a known `discord_channels` row of the requested guildID.
  const liveCandidates = (Array.isArray(targets) ? targets : [])
    .filter(t => t && DISCORD_ID_RE.test(String(t.id || '')) && DISCORD_ID_RE.test(String(t.channelId || t.channel_id || '')))
    .filter(t => !resolvedById.has(String(t.id)))

  if (liveCandidates.length > 0) {
    const chIds = [...new Set(liveCandidates.map(t => String(t.channelId || t.channel_id)))]
    const chRes = await pool.query(
      'SELECT id, guild_id, name FROM discord_channels WHERE id = ANY($1::text[]) AND guild_id = $2',
      [chIds, cleanGuildID]
    )
    const knownChannels = new Map(chRes.rows.map(c => [String(c.id), c]))
    for (const t of liveCandidates) {
      const chID = String(t.channelId || t.channel_id)
      const known = knownChannels.get(chID)
      if (!known) continue
      resolvedById.set(String(t.id), {
        id: String(t.id),
        guild_id: known.guild_id,
        channel_id: chID,
        channel_name: known.name || null
      })
    }
  }

  const finalTargets = [...resolvedById.values()]
  if (finalTargets.length === 0) {
    return { error: '削除可能な対象メッセージが見つかりませんでした（既に削除済みかチャンネルID不明です）', status: 404 }
  }

  const safeReason = String(reason || '').trim().slice(0, 300) || 'RoboPolice Web Console message delete'
  try {
    const result = await withLiveOpLimit(() => wordPurge.deleteMessagesFromDiscord({
      guildID: cleanGuildID,
      targets: finalTargets,
      reason: safeReason,
      actorLabel: formatWebActorLabel(operator),
      fetchImpl,
      token
    }))
    return { data: result }
  } catch (err) {
    return { error: err.message || 'Failed to delete messages', status: err.status || 500 }
  }
}

async function purgeMessagesByWord ({
  guildID = null,
  word = '',
  channelID = null,
  authorID = null,
  days = null,
  matchMode = 'contains',
  limit = 50,
  includeLive = false,
  dryRun = false,
  reason = '',
  operator = 'web-console',
  fetchImpl = global.fetch,
  token = process.env.BOT_TOKEN
} = {}) {
  if (!guildID || !DISCORD_ID_RE.test(String(guildID))) {
    return { error: 'Valid guildId is required', status: 400 }
  }
  const cleanGuildID = String(guildID)
  const clean = wordPurge.cleanWord(word)
  if (!clean) {
    return { error: '検索する単語（word）を指定してください', status: 400 }
  }
  if (channelID && !DISCORD_ID_RE.test(String(channelID))) {
    return { error: 'channelId must be a valid Discord channel ID (15-22 digits)', status: 400 }
  }
  if (authorID && !DISCORD_ID_RE.test(String(authorID))) {
    return { error: 'authorId must be a valid Discord user ID (15-22 digits)', status: 400 }
  }
  if (matchMode !== undefined && matchMode !== null && !wordPurge.MATCH_MODES.includes(String(matchMode))) {
    return { error: `matchMode must be one of ${wordPurge.MATCH_MODES.join(', ')}`, status: 400 }
  }
  if (!(await ensureGuildExists(cleanGuildID))) {
    return { error: 'Guild not found', status: 404 }
  }

  const mode = wordPurge.normalizeMatchMode(matchMode)
  const safeDays = wordPurge.parseDays(days)
  const lim = wordPurge.clampLimit(limit, wordPurge.DEFAULT_LIMIT, wordPurge.MAX_DELETE_PER_RUN)

  let allowLiveRest = false
  if (includeLive && channelID) {
    const chRes = await pool.query('SELECT id, guild_id FROM discord_channels WHERE id = $1 AND guild_id = $2', [String(channelID), cleanGuildID])
    allowLiveRest = chRes.rows.length > 0
  }

  const runSearch = () => wordPurge.searchMatchingMessages({
    guildID: cleanGuildID,
    word: clean,
    channelID: channelID ? String(channelID) : null,
    authorID: authorID ? String(authorID) : null,
    days: safeDays,
    matchMode: mode,
    limit: lim,
    includeLiveRest: allowLiveRest,
    fetchImpl,
    token
  })
  const search = allowLiveRest ? await withLiveOpLimit(runSearch) : await runSearch()

  if (dryRun) {
    const preview = await discordUsers.enrichRowsWithUsers(search.items.slice(0, 10), {
      guildIdField: 'guild_id',
      guildIdValue: cleanGuildID,
      userIdField: 'author_id',
      prefix: 'author_',
      token,
      fetchImpl,
      maxRemoteLookups: 10
    })
    return {
      data: {
        dryRun: true,
        guildId: cleanGuildID,
        word: clean,
        matchMode: mode,
        total: search.total,
        hasMore: Boolean(search.hasMore),
        totalExact: search.totalExact !== false,
        targetCount: search.items.length,
        truncated: search.truncated,
        liveScanned: search.liveScanned,
        guildBreakdown: search.guildBreakdown,
        channelBreakdown: search.channelBreakdown,
        bulkEligibleCount: search.bulkEligibleCount,
        oldMessageCount: search.oldMessageCount,
        preview
      }
    }
  }

  if (search.items.length === 0) {
    return {
      data: {
        dryRun: false,
        guildId: cleanGuildID,
        word: clean,
        matchMode: mode,
        totalMatched: 0,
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
  }

  const safeReason = String(reason || '').trim().slice(0, 300) || `RoboPolice Web Console word purge: "${clean}"`
  try {
    const result = await withLiveOpLimit(() => wordPurge.deleteMessagesFromDiscord({
      guildID: cleanGuildID,
      targets: search.items,
      word: clean,
      reason: safeReason,
      actorLabel: formatWebActorLabel(operator),
      fetchImpl,
      token
    }))
    return {
      data: {
        dryRun: false,
        guildId: cleanGuildID,
        word: clean,
        matchMode: mode,
        totalMatched: search.total,
        ...result
      }
    }
  } catch (err) {
    return { error: err.message || 'Failed to purge messages', status: err.status || 500 }
  }
}

async function sendChannelMessage ({
  guildID = null,
  channelID = null,
  content = '',
  embed = null,
  replyToMessageId = null,
  allowMentions = null,
  pingRepliedUser = false,
  suppressNotifications = false,
  suppressEmbeds = false,
  operator = 'web-console',
  fetchImpl = global.fetch,
  token = process.env.BOT_TOKEN
} = {}) {
  const validated = discordSender.validateSendInput({
    guildID,
    channelID,
    content,
    embed,
    replyToMessageId,
    allowMentions,
    pingRepliedUser,
    suppressNotifications,
    suppressEmbeds
  })
  if (validated.error) {
    return { error: validated.error, status: validated.status || 400 }
  }

  const { guildID: cleanGuildID, channelID: cleanChannelID, discordPayload } = validated.value
  if (!(await ensureGuildExists(cleanGuildID))) {
    return { error: 'Guild not found', status: 404 }
  }

  const res = await withLiveOpLimit(() => discordSender.sendChannelMessageRest({
    guildID: cleanGuildID,
    channelID: cleanChannelID,
    discordPayload,
    token,
    fetchImpl
  }))
  if (res.error) return res

  const sent = res.data
  if (!discordSender.THREAD_CHANNEL_TYPES.has(sent.channelType) && sent.channelName) {
    await pool.query(
      `INSERT INTO discord_channels (id, guild_id, name)
       VALUES ($1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET
         name = COALESCE(NULLIF(EXCLUDED.name, ''), discord_channels.name)
       WHERE discord_channels.guild_id = EXCLUDED.guild_id`,
      [sent.channelId, sent.guildId, sent.channelName]
    ).catch(() => {})
  }

  const actorLabel = formatWebActorLabel(operator)
  const preview = (sent.content || sent.embeds?.[0]?.title || sent.embeds?.[0]?.description || '').replace(/\s+/g, ' ').trim().slice(0, 120)
  global.logger?.info?.(`[WEB-SEND]: Sent message ${sent.id} to #${sent.channelName || sent.channelId} (${sent.channelId}) in guild ${sent.guildId} by ${actorLabel}`)

  if (zenoh.isEnabled()) {
    zenoh.publishEvent({
      guildId: sent.guildId,
      kind: 'security',
      severity: 'info',
      title: `Webコンソールからメッセージ送信 (#${sent.channelName || sent.channelId})`,
      summary: [preview || '（Embedのみ）', `実行: ${actorLabel}`].join(' / '),
      meta: {
        action: 'web_send_message',
        channelId: sent.channelId,
        channelName: sent.channelName,
        messageId: sent.id,
        replyToMessageId: sent.replyToMessageId,
        operator: operator || 'web-console'
      }
    })
  }

  return {
    data: {
      ...sent,
      operator: operator || 'web-console'
    }
  }
}

async function listMentions ({ guildID = null, status = null, kind = null, model = null, userID = null, q = '', limit = 50, offset = 0 } = {}) {
  const conds = []
  const params = []
  if (guildID) { params.push(guildID); conds.push(`v.guild_id = $${params.length}`) }
  if (status) { params.push(status); conds.push(`v.status = $${params.length}`) }
  if (kind) { params.push(kind); conds.push(`v.kind = $${params.length}`) }
  if (model) { params.push(`%${escapeLike(model)}%`); conds.push(`COALESCE(v.model, '') ILIKE $${params.length} ESCAPE '\\'`) }
  if (userID) { params.push(userID); conds.push(`v.user_id = $${params.length}`) }
  const search = cleanQueryText(q)
  if (search) {
    params.push(`%${escapeLike(search)}%`)
    const p = `$${params.length}`
    conds.push(`(
      COALESCE(v.user_name, '') ILIKE ${p} ESCAPE '\\' OR
      v.user_id ILIKE ${p} ESCAPE '\\' OR
      COALESCE(v.request, '') ILIKE ${p} ESCAPE '\\' OR
      COALESCE(v.response, '') ILIKE ${p} ESCAPE '\\'
    )`)
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : ''
  const lim = clampLimit(limit, 50, 200)
  const off = clampOffset(offset)

  const [countRes, rowsRes] = await Promise.all([
    pool.query(`SELECT count(*)::int AS total FROM v_mention_logs v ${where}`, params),
    pool.query(
      `SELECT v.id, v.guild_id, v.guild_name, v.channel_id, v.channel_name, v.message_id, v.reply_message_id,
              v.parent_id, v.user_id, v.user_name,
              p.username, p.global_name, p.nick, p.avatar_url,
              v.status, v.kind, v.model,
              left(COALESCE(v.request, ''), 240) AS request_preview,
              left(COALESCE(v.response, ''), 240) AS response_preview,
              v.block_reason, v.fallbacks, v.prompt_tokens, v.cached_tokens, v.output_tokens, v.thinking_tokens,
              v.total_tokens, v.gemini_calls, v.ai_calls, v.seconds, v.created_at, v.finished_at
       FROM v_mention_logs v
       LEFT JOIN member_activity_profiles p ON p.guild_id = v.guild_id AND p.user_id = v.user_id
       ${where}
       ORDER BY v.created_at DESC, v.id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, lim, off]
    )
  ])

  const baseItems = rowsRes.rows.map(r => ({
    ...r,
    estimated_usd: Number(estimateMentionCostUsd(r).toFixed(5))
  }))
  const items = await discordUsers.enrichRowsWithUsers(baseItems, {
    guildIdField: 'guild_id',
    userIdField: 'user_id',
    prefix: ''
  })
  return { total: countRes.rows[0]?.total || 0, limit: lim, offset: off, items }
}

async function getMentionStats ({ guildID = null, days = 14 } = {}) {
  const safeDays = Math.max(1, Math.min(90, Math.floor(Number(days) || 14)))
  const params = [safeDays]
  let guildClause = ''
  if (guildID) {
    params.push(guildID)
    guildClause = `AND guild_id = $${params.length}`
  }

  const { rows } = await pool.query(
    `SELECT id, user_id, user_name, status, kind, model,
            prompt_tokens, cached_tokens, output_tokens, thinking_tokens,
            gemini_calls, seconds, created_at
     FROM v_mention_logs
     WHERE created_at >= now() - ($1::int || ' days')::interval ${guildClause}
     ORDER BY created_at DESC
     LIMIT ${MAX_MENTION_STATS_ROWS}`,
    params
  )

  const byDay = new Map()
  const byModel = new Map()
  const byKind = new Map()
  const byUser = new Map()
  let promptTokens = 0
  let cachedTokens = 0
  let outputTokens = 0
  let thinkingTokens = 0
  let totalUsd = 0
  let failed = 0
  let refused = 0

  for (const r of rows) {
    const cost = estimateMentionCostUsd(r)
    const pt = Number(r.prompt_tokens) || 0
    const ct = Number(r.cached_tokens) || 0
    const ot = Number(r.output_tokens) || 0
    const tt = Number(r.thinking_tokens) || 0
    const tot = pt + ot + tt

    promptTokens += pt
    cachedTokens += ct
    outputTokens += ot
    thinkingTokens += tt
    totalUsd += cost
    if (r.status === 'failed' || r.kind === 'error') failed++
    if (r.kind === 'refused') refused++

    const jstDate = new Date(new Date(r.created_at).getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10)
    const dEntry = byDay.get(jstDate) || { day: jstDate, count: 0, failed: 0, tokens: 0, usd: 0 }
    dEntry.count++
    if (r.status === 'failed' || r.kind === 'error') dEntry.failed++
    dEntry.tokens += tot
    dEntry.usd += cost
    byDay.set(jstDate, dEntry)

    const { model } = parseLoggedModel(r.model)
    const mKey = model || '不明'
    const mEntry = byModel.get(mKey) || { model: mKey, count: 0, promptTokens: 0, cachedTokens: 0, outputTokens: 0, thinkingTokens: 0, usd: 0 }
    mEntry.count++
    mEntry.promptTokens += pt
    mEntry.cachedTokens += ct
    mEntry.outputTokens += ot
    mEntry.thinkingTokens += tt
    mEntry.usd += cost
    byModel.set(mKey, mEntry)

    const kKey = r.kind || r.status || 'unknown'
    byKind.set(kKey, (byKind.get(kKey) || 0) + 1)

    const uKey = r.user_id || 'unknown'
    const uEntry = byUser.get(uKey) || { userId: uKey, userName: r.user_name || uKey, count: 0, tokens: 0, usd: 0 }
    if (r.user_name) uEntry.userName = r.user_name
    uEntry.count++
    uEntry.tokens += tot
    uEntry.usd += cost
    byUser.set(uKey, uEntry)
  }

  const rawTopUsers = [...byUser.values()]
    .sort((a, b) => b.tokens - a.tokens)
    .slice(0, 10)
    .map(u => ({ ...u, usd: Number(u.usd.toFixed(4)) }))
  const topUsers = await discordUsers.enrichRowsWithUsers(rawTopUsers, {
    guildIdField: null,
    guildIdValue: guildID,
    userIdField: 'userId',
    camelCase: true,
    maxRemoteLookups: 10
  })

  return {
    days: safeDays,
    totals: {
      mentions: rows.length,
      failed,
      refused,
      promptTokens,
      cachedTokens,
      outputTokens,
      thinkingTokens,
      totalTokens: promptTokens + outputTokens + thinkingTokens,
      cacheHitRate: promptTokens > 0 ? Math.round((cachedTokens / promptTokens) * 1000) / 10 : 0,
      usd: Number(totalUsd.toFixed(4))
    },
    daily: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)).map(d => ({ ...d, usd: Number(d.usd.toFixed(4)) })),
    models: [...byModel.values()].sort((a, b) => b.usd - a.usd).map(m => ({ ...m, usd: Number(m.usd.toFixed(4)) })),
    kinds: [...byKind.entries()].map(([kind, count]) => ({ kind, count })).sort((a, b) => b.count - a.count),
    topUsers
  }
}

async function getMentionDetail (id) {
  const mentionID = Number(id)
  if (!Number.isInteger(mentionID) || mentionID <= 0) return null
  const [logRes, eventsRes, calls, thread] = await Promise.all([
    pool.query(
      `SELECT v.*, p.username, p.global_name, p.nick, p.avatar_url
       FROM v_mention_logs v
       LEFT JOIN member_activity_profiles p ON p.guild_id = v.guild_id AND p.user_id = v.user_id
       WHERE v.id = $1`,
      [mentionID]
    ),
    pool.query('SELECT event_id, at, event, detail, seconds FROM v_mention_log_events WHERE mention_log_id = $1 ORDER BY event_id ASC', [mentionID]),
    mentionLogsDB.getAiCalls(mentionID).catch(() => []),
    mentionLogsDB.getThread(mentionID).catch(() => [])
  ])
  const log = logRes.rows[0]
  if (!log) return null
  const [enrichedLog] = await discordUsers.enrichRowsWithUsers([log], {
    guildIdField: 'guild_id',
    userIdField: 'user_id',
    prefix: '',
    maxRemoteLookups: 1
  })
  const enrichedThread = await discordUsers.enrichRowsWithUsers(thread, {
    guildIdField: 'guild_id',
    userIdField: 'user_id',
    prefix: '',
    maxRemoteLookups: 10
  })
  return {
    log: {
      ...enrichedLog,
      estimated_usd: Number(estimateMentionCostUsd(enrichedLog).toFixed(5))
    },
    events: eventsRes.rows,
    aiCalls: calls,
    thread: enrichedThread
  }
}

async function listKnowledgeFacts ({ source = null, kind = null, q = '', limit = 50, offset = 0 } = {}) {
  const conds = []
  const params = []
  if (source) { params.push(source); conds.push(`source = $${params.length}`) }
  if (kind) { params.push(kind); conds.push(`kind = $${params.length}`) }
  const search = cleanQueryText(q)
  if (search) {
    params.push(`%${escapeLike(search)}%`)
    const p = `$${params.length}`
    conds.push(`(
      COALESCE(name, '') ILIKE ${p} ESCAPE '\\' OR
      COALESCE(content, '') ILIKE ${p} ESCAPE '\\' OR
      COALESCE(page_title, '') ILIKE ${p} ESCAPE '\\' OR
      array_to_string(aliases, ' ') ILIKE ${p} ESCAPE '\\'
    )`)
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : ''
  const lim = clampLimit(limit, 50, 200)
  const off = clampOffset(offset)
  const [countRes, rowsRes] = await Promise.all([
    pool.query(`SELECT count(*)::int AS total FROM v_knowledge_facts ${where}`, params),
    pool.query(
      `SELECT id, source, kind, name, aliases, content, url, page_title, heading, has_embedding
       FROM v_knowledge_facts ${where}
       ORDER BY id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, lim, off]
    )
  ])
  return { total: countRes.rows[0]?.total || 0, limit: lim, offset: off, items: rowsRes.rows }
}

async function listGuildLore ({ guildID = null, kind = null, q = '', limit = 50, offset = 0 } = {}) {
  const conds = []
  const params = []
  if (guildID) { params.push(guildID); conds.push(`guild_id = $${params.length}`) }
  if (kind) { params.push(kind); conds.push(`kind = $${params.length}`) }
  const search = cleanQueryText(q)
  if (search) {
    params.push(`%${escapeLike(search)}%`)
    const p = `$${params.length}`
    conds.push(`(COALESCE(name, '') ILIKE ${p} ESCAPE '\\' OR COALESCE(content, '') ILIKE ${p} ESCAPE '\\')`)
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : ''
  const lim = clampLimit(limit, 50, 200)
  const off = clampOffset(offset)

  const [countRes, rowsRes, stylesRes] = await Promise.all([
    pool.query(`SELECT count(*)::int AS total FROM v_guild_lore ${where}`, params),
    pool.query(
      `SELECT id, guild_id, guild_name, channel_id, channel_name, week, kind, name, content, has_embedding, extracted_at
       FROM v_guild_lore ${where}
       ORDER BY week DESC, id DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, lim, off]
    ),
    guildID
      ? pool.query('SELECT id, name, lore_style, lore_updated_at FROM guilds WHERE id = $1 AND lore_style IS NOT NULL', [guildID])
      : pool.query('SELECT id, name, lore_style, lore_updated_at FROM guilds WHERE lore_style IS NOT NULL ORDER BY lore_updated_at DESC NULLS LAST LIMIT 10')
  ])
  return {
    total: countRes.rows[0]?.total || 0,
    limit: lim,
    offset: off,
    styles: stylesRes.rows,
    items: rowsRes.rows
  }
}

async function listYoutubeVideos ({ hasSummary = null, q = '', limit = 50, offset = 0 } = {}) {
  const conds = []
  const params = []
  if (hasSummary === true || hasSummary === 'true') conds.push('has_summary = true')
  if (hasSummary === false || hasSummary === 'false') conds.push('has_summary = false')
  const search = cleanQueryText(q)
  if (search) {
    params.push(`%${escapeLike(search)}%`)
    const p = `$${params.length}`
    conds.push(`(
      video_id ILIKE ${p} ESCAPE '\\' OR
      COALESCE(title, '') ILIKE ${p} ESCAPE '\\' OR
      COALESCE(channel_title, '') ILIKE ${p} ESCAPE '\\' OR
      COALESCE(summary, '') ILIKE ${p} ESCAPE '\\'
    )`)
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : ''
  const lim = clampLimit(limit, 50, 200)
  const off = clampOffset(offset)
  const [countRes, rowsRes] = await Promise.all([
    pool.query(`SELECT count(*)::int AS total FROM v_youtube_videos ${where}`, params),
    pool.query(
      `SELECT video_id, url, channel_id, channel_title, channel_handle, is_external, title, live_status,
              published_at, scheduled_start, duration, view_count, like_count, comment_count,
              has_summary, summary, summary_created_at, has_embedding
       FROM v_youtube_videos ${where}
       ORDER BY COALESCE(published_at, scheduled_start, summary_created_at) DESC NULLS LAST
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, lim, off]
    )
  ])
  return { total: countRes.rows[0]?.total || 0, limit: lim, offset: off, items: rowsRes.rows }
}

async function listGuildEmojis ({ guildID = null, q = '', limit = 100, offset = 0 } = {}) {
  const conds = []
  const params = []
  if (guildID) { params.push(guildID); conds.push(`guild_id = $${params.length}`) }
  const search = cleanQueryText(q)
  if (search) {
    params.push(`%${escapeLike(search)}%`)
    const p = `$${params.length}`
    conds.push(`(COALESCE(name, '') ILIKE ${p} ESCAPE '\\' OR COALESCE(description, '') ILIKE ${p} ESCAPE '\\')`)
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : ''
  const lim = clampLimit(limit, 100, 200)
  const off = clampOffset(offset)
  const [countRes, rowsRes] = await Promise.all([
    pool.query(`SELECT count(*)::int AS total FROM v_guild_emojis ${where}`, params),
    pool.query(
      `SELECT emoji_id, guild_id, guild_name, name, animated, description, has_embedding, updated_at
       FROM v_guild_emojis ${where}
       ORDER BY updated_at DESC NULLS LAST, name ASC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, lim, off]
    )
  ])
  return { total: countRes.rows[0]?.total || 0, limit: lim, offset: off, items: rowsRes.rows }
}

async function getGuildSettingsDetail (guildID) {
  if (!guildID) return null
  const [guildRes, channelsRes, eventLogsRes, replyCfg, tagRules, tokenBombCfg, shieldCfg, omikujiDraws] = await Promise.all([
    pool.query('SELECT * FROM v_guilds WHERE id = $1', [guildID]),
    pool.query(
      `SELECT id, name, ignored, msg_done, msg_read_count, msg_backfill_at
       FROM discord_channels
       WHERE guild_id = $1
       ORDER BY ignored DESC, name ASC NULLS LAST, id ASC`,
      [guildID]
    ),
    pool.query('SELECT event, channel_id FROM guild_event_logs WHERE guild_id = $1 ORDER BY event ASC', [guildID]),
    replySettings.getReplySettings(guildID),
    serverTagRules.listRules(guildID),
    tokenBombSettings.getSettings(guildID),
    securityShieldSettings.getSettings(guildID),
    omikujiStore.listDraws(guildID)
  ])
  const guild = guildRes.rows[0]
  if (!guild) return null

  const eventLogs = Object.fromEntries(ALL_EVENTS.map(e => [e, '']))
  for (const r of eventLogsRes.rows) {
    if (ALL_EVENTS.includes(r.event)) eventLogs[r.event] = r.channel_id
  }

  const aiTasks = {}
  for (const task of AI_TASKS) {
    const def = defaultTaskConfig(task)
    const override = replyCfg.aiModels?.[task] || { model: null, thinking: null, tier: null }
    const effectiveModel = override.model || def.model
    aiTasks[task] = {
      task,
      label: AI_TASK_LABELS[task],
      override: {
        model: override.model || null,
        thinking: override.thinking || null,
        tier: override.tier || null
      },
      defaults: {
        model: def.model,
        thinking: def.thinking,
        tier: def.tier
      },
      effective: {
        model: effectiveModel,
        thinking: override.thinking || def.thinking,
        tier: override.tier || def.tier,
        supportsMinimal: supportsMinimalThinking(effectiveModel)
      }
    }
  }

  const enrichedOmikujiDraws = await discordUsers.enrichRowsWithUsers(omikujiDraws, {
    guildIdField: 'guild_id',
    guildIdValue: guildID,
    userIdField: 'user_id',
    prefix: ''
  })

  return {
    guild,
    settings: {
      replyLength: replyCfg.replyLength,
      streamerPersona: replyCfg.streamerPersona,
      debugFooter: replyCfg.debugFooter,
      congestionFastReply: replyCfg.congestionFastReply !== false,
      safety: replyCfg.safety,
      safetyFilterEffective: replyCfg.safetyFilter,
      uncensoredR18Effective: replyCfg.uncensoredR18,
      embeddings: replyCfg.embeddings,
      embedMessagesEffective: replyCfg.embedMessages,
      embedEmojisEffective: replyCfg.embedEmojis,
      tokenLimits: replyCfg.tokenLimits,
      logBots: !!guild.log_bots,
      youtubeLiveEvents: !!guild.youtube_live_events,
      altDetection: !!guild.alt_detection
    },
    aiTasks,
    channels: channelsRes.rows,
    eventLogs,
    serverTagRules: tagRules,
    tokenBombSettings: tokenBombCfg,
    securityShieldSettings: shieldCfg,
    omikujiDraws: enrichedOmikujiDraws
  }
}

async function ensureGuildExists (guildID) {
  const { rows } = await pool.query('SELECT id FROM guilds WHERE id = $1', [guildID])
  return rows.length > 0
}

async function updateGuildSettings (guildID, patch = {}) {
  if (!guildID || !(await ensureGuildExists(guildID))) {
    return { error: 'Guild not found', status: 404 }
  }
  if (!patch || typeof patch !== 'object') {
    return { error: 'Invalid settings payload', status: 400 }
  }

  if ('replyLength' in patch) {
    if (patch.replyLength !== null && !REPLY_LENGTH_CHOICES.includes(patch.replyLength)) {
      return { error: `replyLength must be null or one of ${REPLY_LENGTH_CHOICES.join(', ')}`, status: 400 }
    }
    await replySettings.setReplyLength(guildID, patch.replyLength)
  }
  if ('streamerPersona' in patch) {
    if (typeof patch.streamerPersona !== 'boolean') return { error: 'streamerPersona must be boolean', status: 400 }
    await replySettings.setStreamerPersona(guildID, patch.streamerPersona)
  }
  if ('debugFooter' in patch) {
    if (typeof patch.debugFooter !== 'boolean') return { error: 'debugFooter must be boolean', status: 400 }
    await replySettings.setDebugFooter(guildID, patch.debugFooter)
  }
  if ('congestionFastReply' in patch) {
    if (typeof patch.congestionFastReply !== 'boolean') return { error: 'congestionFastReply must be boolean', status: 400 }
    await replySettings.setCongestionFastReply(guildID, patch.congestionFastReply)
  }
  if ('safetyFilter' in patch) {
    if (patch.safetyFilter !== null && typeof patch.safetyFilter !== 'boolean') {
      return { error: 'safetyFilter must be boolean or null', status: 400 }
    }
    await replySettings.setSafety(guildID, 'filter', patch.safetyFilter)
  }
  if ('uncensoredR18' in patch) {
    if (patch.uncensoredR18 !== null && typeof patch.uncensoredR18 !== 'boolean') {
      return { error: 'uncensoredR18 must be boolean or null', status: 400 }
    }
    await replySettings.setSafety(guildID, 'uncensored', patch.uncensoredR18)
  }
  if ('embedMessages' in patch) {
    if (patch.embedMessages !== null && typeof patch.embedMessages !== 'boolean') {
      return { error: 'embedMessages must be boolean or null', status: 400 }
    }
    await replySettings.setEmbedding(guildID, 'messages', patch.embedMessages)
  }
  if ('embedEmojis' in patch) {
    if (patch.embedEmojis !== null && typeof patch.embedEmojis !== 'boolean') {
      return { error: 'embedEmojis must be boolean or null', status: 400 }
    }
    await replySettings.setEmbedding(guildID, 'emojis', patch.embedEmojis)
  }
  if ('logBots' in patch) {
    if (typeof patch.logBots !== 'boolean') return { error: 'logBots must be boolean', status: 400 }
    await pool.query('UPDATE guilds SET log_bots = $2 WHERE id = $1', [guildID, patch.logBots])
  }
  if ('youtubeLiveEvents' in patch) {
    if (typeof patch.youtubeLiveEvents !== 'boolean') return { error: 'youtubeLiveEvents must be boolean', status: 400 }
    await youtubeDB.setLiveEvents(guildID, patch.youtubeLiveEvents)
  }
  if ('altDetection' in patch) {
    if (typeof patch.altDetection !== 'boolean') return { error: 'altDetection must be boolean', status: 400 }
    await altDB.setAltDetection(guildID, patch.altDetection)
  }
  if (patch.tokenLimits && typeof patch.tokenLimits === 'object') {
    const tl = patch.tokenLimits
    if ('unlimited' in tl) {
      if (typeof tl.unlimited !== 'boolean') return { error: 'tokenLimits.unlimited must be boolean', status: 400 }
      await replySettings.setTokenLimit(guildID, 'unlimited', tl.unlimited)
    }
    for (const [key, min, max] of [['5h', 0, 1e9], ['week', 0, 1e9], ['flexAt', 0, 100]]) {
      if (!(key in tl)) continue
      const val = tl[key]
      if (val === null || val === '') {
        await replySettings.setTokenLimit(guildID, key, null)
      } else {
        const n = Number(val)
        if (!Number.isInteger(n) || n < min || n > max) {
          return { error: `tokenLimits.${key} must be an integer between ${min} and ${max} (or null)`, status: 400 }
        }
        await replySettings.setTokenLimit(guildID, key, n)
      }
    }
  }

  return { data: await getGuildSettingsDetail(guildID) }
}

async function updateGuildAiModel (guildID, task, patch = {}) {
  if (!guildID || !(await ensureGuildExists(guildID))) {
    return { error: 'Guild not found', status: 404 }
  }
  if (!AI_TASKS.includes(task)) {
    return { error: `task must be one of ${AI_TASKS.join(', ')}`, status: 400 }
  }
  if (patch.reset === true) {
    await replySettings.setTaskModel(guildID, task, 'all', null)
    return { data: await getGuildSettingsDetail(guildID) }
  }
  if ('model' in patch) {
    const val = patch.model || null
    if (val !== null && !REPLY_MODELS.includes(val)) {
      return { error: `model must be null or one of ${REPLY_MODELS.join(', ')}`, status: 400 }
    }
    await replySettings.setTaskModel(guildID, task, 'model', val)
  }
  if ('thinking' in patch) {
    const val = patch.thinking || null
    if (val !== null && !THINKING_LEVELS.includes(val)) {
      return { error: `thinking must be null or one of ${THINKING_LEVELS.join(', ')}`, status: 400 }
    }
    await replySettings.setTaskModel(guildID, task, 'thinking', val)
  }
  if ('tier' in patch) {
    const val = patch.tier || null
    if (val !== null && !SERVICE_TIERS.includes(val)) {
      return { error: `tier must be null or one of ${SERVICE_TIERS.join(', ')}`, status: 400 }
    }
    await replySettings.setTaskModel(guildID, task, 'tier', val)
  }
  return { data: await getGuildSettingsDetail(guildID) }
}

async function updateGuildEventLogs (guildID, payload = {}) {
  if (!guildID || !(await ensureGuildExists(guildID))) {
    return { error: 'Guild not found', status: 404 }
  }
  if (payload.clearAll === true) {
    await dbUpdate.clearEventLog(guildID)
    return { data: await getGuildSettingsDetail(guildID) }
  }
  const channelID = String(payload.channelId ?? '').trim()
  if (channelID !== '' && !DISCORD_ID_RE.test(channelID)) {
    return { error: 'channelId must be empty or a valid Discord channel ID (15-22 digits)', status: 400 }
  }
  let events = []
  if (payload.preset) {
    const presetEvents = PRESET_EVENT_MAP[payload.preset]
    if (!presetEvents) return { error: `Unknown preset: ${payload.preset}`, status: 400 }
    events = [...presetEvents]
  } else if (Array.isArray(payload.events)) {
    const invalid = payload.events.filter(e => !ALL_EVENTS.includes(e))
    if (invalid.length) return { error: `Unknown events: ${invalid.join(', ')}`, status: 400 }
    events = payload.events
  } else {
    return { error: 'Provide preset, events array, or clearAll: true', status: 400 }
  }
  await dbUpdate.setEventsLogId(guildID, channelID, events)
  return { data: await getGuildSettingsDetail(guildID) }
}

async function updateGuildIgnoredChannel (guildID, payload = {}) {
  if (!guildID || !(await ensureGuildExists(guildID))) {
    return { error: 'Guild not found', status: 404 }
  }
  if (payload.clearAll === true) {
    await dbUpdate.clearIgnoredChannels(guildID)
    return { data: await getGuildSettingsDetail(guildID) }
  }
  const channelID = String(payload.channelId || '').trim()
  if (!DISCORD_ID_RE.test(channelID)) {
    return { error: 'channelId must be a valid Discord channel ID (15-22 digits)', status: 400 }
  }
  const current = await pool.query('SELECT guild_id, ignored FROM discord_channels WHERE id = $1', [channelID])
  if (current.rows.length && current.rows[0].guild_id !== guildID) {
    return { error: 'Channel belongs to another server', status: 409 }
  }
  const currentlyIgnored = !!current.rows[0]?.ignored
  const desired = typeof payload.ignored === 'boolean' ? payload.ignored : !currentlyIgnored
  if (desired !== currentlyIgnored) {
    await dbUpdate.ignoreChannel(guildID, channelID)
  }
  return { data: await getGuildSettingsDetail(guildID) }
}

async function listGuildTagRules (guildID) {
  if (!guildID || !(await ensureGuildExists(guildID))) {
    return { error: 'Guild not found', status: 404 }
  }
  const items = await serverTagRules.listRules(guildID)
  return { items }
}

function stripClientAuditFields (input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {}
  const clean = { ...input }
  delete clean.updatedBy
  delete clean.updated_by
  delete clean.automodRuleId
  delete clean.automod_rule_id
  delete clean.token_automod_rule_id
  return clean
}

function validateWebPunishmentRole (guildID, roleID) {
  if (!roleID) return null
  const guild = global.bot?.guilds?.get?.(String(guildID))
  const role = guild?.roles?.get?.(String(roleID))
  if (!role) return null
  if (role.managed) {
    return '連携（Bot / インテグレーション管理）ロールは処罰ロールに設定できません'
  }
  if (hasDangerousRolePermissions(role)) {
    return '管理系権限（管理者・サーバー管理・ロール管理・BAN 等）を持つロールは自動処罰ロールに設定できません'
  }
  return null
}

async function createGuildTagRule (guildID, payload = {}, { operator = 'web-console' } = {}) {
  if (!guildID || !(await ensureGuildExists(guildID))) {
    return { error: 'Guild not found', status: 404 }
  }
  const cleanPayload = stripClientAuditFields(payload)
  const validated = serverTagRules.validateRuleInput({
    ...cleanPayload,
    updatedBy: operator || 'web-console'
  })
  if (validated.error) {
    return { error: validated.error, status: 400 }
  }
  if (validated.value.action === 'role' && validated.value.roleId) {
    const roleErr = validateWebPunishmentRole(guildID, validated.value.roleId)
    if (roleErr) return { error: roleErr, status: 400 }
  }
  try {
    const rule = await serverTagRules.upsertRule(guildID, validated.value)
    return { rule, data: await getGuildSettingsDetail(guildID) }
  } catch (err) {
    return { error: err.message || 'Failed to save rule', status: err.status || 400 }
  }
}

async function updateGuildTagRule (guildID, ruleId, patch = {}, { operator = 'web-console' } = {}) {
  if (!guildID || !(await ensureGuildExists(guildID))) {
    return { error: 'Guild not found', status: 404 }
  }
  const id = Number(ruleId)
  if (!Number.isInteger(id) || id <= 0) {
    return { error: 'Invalid rule ID', status: 400 }
  }
  const cleanPatch = stripClientAuditFields(patch)
  const rawRoleId = cleanPatch.roleId ?? cleanPatch.role_id
  if (rawRoleId) {
    const parsedRole = serverTagRules.parseRoleId(rawRoleId)
    const roleErr = parsedRole ? validateWebPunishmentRole(guildID, parsedRole) : null
    if (roleErr) return { error: roleErr, status: 400 }
  }
  try {
    const rule = await serverTagRules.updateRule(guildID, id, {
      ...cleanPatch,
      updatedBy: operator || 'web-console'
    })
    if (!rule) return { error: 'Rule not found', status: 404 }
    return { rule, data: await getGuildSettingsDetail(guildID) }
  } catch (err) {
    return { error: err.message || 'Failed to update rule', status: err.status || 400 }
  }
}

async function deleteGuildTagRule (guildID, ruleId) {
  if (!guildID || !(await ensureGuildExists(guildID))) {
    return { error: 'Guild not found', status: 404 }
  }
  const id = Number(ruleId)
  if (!Number.isInteger(id) || id <= 0) {
    return { error: 'Invalid rule ID', status: 400 }
  }
  const deleted = await serverTagRules.deleteRule(guildID, id)
  if (!deleted) return { error: 'Rule not found', status: 404 }
  return { deleted, data: await getGuildSettingsDetail(guildID) }
}

async function getGuildTokenBombSettings (guildID) {
  if (!guildID || !(await ensureGuildExists(guildID))) {
    return { error: 'Guild not found', status: 404 }
  }
  return { settings: await tokenBombSettings.getSettings(guildID) }
}

async function updateGuildTokenBombSettings (guildID, patch = {}, { operator = 'web-console' } = {}) {
  if (!guildID || !(await ensureGuildExists(guildID))) {
    return { error: 'Guild not found', status: 404 }
  }
  const cleanPatch = stripClientAuditFields(patch)
  const rawRoleId = cleanPatch.roleId ?? cleanPatch.role_id
  if (rawRoleId) {
    const parsedRole = tokenBombSettings.parseRoleId(rawRoleId)
    const roleErr = parsedRole ? validateWebPunishmentRole(guildID, parsedRole) : null
    if (roleErr) return { error: roleErr, status: 400 }
  }
  try {
    const settings = await tokenBombSettings.upsertSettings(guildID, {
      ...cleanPatch,
      updatedBy: operator || 'web-console'
    })
    return { settings, data: await getGuildSettingsDetail(guildID) }
  } catch (err) {
    return { error: err.message || 'Failed to save token bomb settings', status: err.status || 400 }
  }
}

async function getGuildSecurityShieldSettings (guildID) {
  if (!guildID || !(await ensureGuildExists(guildID))) {
    return { error: 'Guild not found', status: 404 }
  }
  return { settings: await securityShieldSettings.getSettings(guildID) }
}

async function updateGuildSecurityShieldSettings (guildID, patch = {}, { operator = 'web-console' } = {}) {
  if (!guildID || !(await ensureGuildExists(guildID))) {
    return { error: 'Guild not found', status: 404 }
  }
  const cleanPatch = stripClientAuditFields(patch)
  try {
    const settings = await securityShieldSettings.upsertSettings(guildID, {
      ...cleanPatch,
      updatedBy: operator || 'web-console'
    })
    return { settings, data: await getGuildSettingsDetail(guildID) }
  } catch (err) {
    return { error: err.message || 'Failed to save security shield settings', status: err.status || 400 }
  }
}

async function listGuildOmikujiDraws (guildID) {
  if (!guildID || !(await ensureGuildExists(guildID))) {
    return { error: 'Guild not found', status: 404 }
  }
  const rawItems = await omikujiStore.listDraws(guildID)
  const items = await discordUsers.enrichRowsWithUsers(rawItems, {
    guildIdField: 'guild_id',
    guildIdValue: guildID,
    userIdField: 'user_id',
    prefix: ''
  })
  return { items }
}

async function resetGuildOmikujiDraw (guildID, userID, { operator = 'web-console' } = {}) {
  if (!guildID || !(await ensureGuildExists(guildID))) {
    return { error: 'Guild not found', status: 404 }
  }
  const cleanUserID = String(userID || '').trim()
  if (!DISCORD_ID_RE.test(cleanUserID)) {
    return { error: '有効なユーザーID（15〜25桁の数字）を指定してください', status: 400 }
  }
  const deleted = await omikujiStore.deleteDraw(guildID, cleanUserID)
  if (!deleted) {
    return { error: '指定されたユーザーのおみくじ履歴が見つかりませんでした', status: 404 }
  }
  const actorLabel = formatWebActorLabel(operator)
  global.logger?.info?.(`[WEB-OMIKUJI]: Reset omikuji draw for user ${cleanUserID} in guild ${guildID} by ${actorLabel}`)
  if (zenoh.isEnabled()) {
    zenoh.publishEvent({
      guildId: String(guildID),
      kind: 'security',
      severity: 'info',
      title: `おみくじ履歴をリセット (ユーザー ${cleanUserID})`,
      summary: `実行: ${actorLabel}`,
      meta: { action: 'omikuji_reset_user', userId: cleanUserID, operator: operator || 'web-console' }
    })
  }
  const rawItems = await omikujiStore.listDraws(guildID)
  const items = await discordUsers.enrichRowsWithUsers(rawItems, {
    guildIdField: 'guild_id',
    guildIdValue: guildID,
    userIdField: 'user_id',
    prefix: ''
  })
  return { deleted, items }
}

async function resetGuildOmikujiDraws (guildID, { operator = 'web-console' } = {}) {
  if (!guildID || !(await ensureGuildExists(guildID))) {
    return { error: 'Guild not found', status: 404 }
  }
  const deletedCount = await omikujiStore.deleteGuildDraws(guildID)
  const actorLabel = formatWebActorLabel(operator)
  global.logger?.info?.(`[WEB-OMIKUJI]: Reset all (${deletedCount}) omikuji draws in guild ${guildID} by ${actorLabel}`)
  if (zenoh.isEnabled()) {
    zenoh.publishEvent({
      guildId: String(guildID),
      kind: 'security',
      severity: 'warn',
      title: `サーバー全員のおみくじ履歴をリセット (${deletedCount}件)`,
      summary: `実行: ${actorLabel}`,
      meta: { action: 'omikuji_reset_guild', deletedCount, operator: operator || 'web-console' }
    })
  }
  return { deletedCount, items: [] }
}

module.exports = {
  REVIEW_STATUSES,
  PROFILE_STATUSES,
  ALERT_VERDICTS,
  ALERT_TRIGGERS,
  parseLoggedModel,
  estimateMentionCostUsd,
  buildWickCommands,
  getMeta,
  listGuilds,
  getOverview,
  listAlerts,
  getAlertDetail,
  updateAlertReview,
  listProfiles,
  getProfileDetail,
  listChannels,
  searchMessages,
  sendChannelMessage,
  deleteMessagesByIds,
  purgeMessagesByWord,
  listMentions,
  getMentionStats,
  getMentionDetail,
  listKnowledgeFacts,
  listGuildLore,
  listYoutubeVideos,
  listGuildEmojis,
  getGuildSettingsDetail,
  updateGuildSettings,
  updateGuildAiModel,
  updateGuildEventLogs,
  updateGuildIgnoredChannel,
  listGuildTagRules,
  createGuildTagRule,
  updateGuildTagRule,
  deleteGuildTagRule,
  getGuildTokenBombSettings,
  updateGuildTokenBombSettings,
  getGuildSecurityShieldSettings,
  updateGuildSecurityShieldSettings,
  listGuildOmikujiDraws,
  resetGuildOmikujiDraw,
  resetGuildOmikujiDraws
}
