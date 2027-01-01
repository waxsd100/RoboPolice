// JSON API router for the RoboPolice Web console.
// Authentication is intentionally delegated to Cloudflare Access in front of the host.
const defaultQueries = require('./queries')
const discordUsers = require('./discordUsers')
const workerListener = require('../miscellaneous/workerlistener')
const zenoh = require('../miscellaneous/zenoh')

const MAX_JSON_BODY = 512 * 1024
const STATE_CHANGING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const JSON_CONTENT_TYPE_RE = /^\s*application\/json(?:\s*;|$)/i
const GUILD_ID_PARAM_RE = /^\d{1,25}$/
const CF_EMAIL_RE = /^[^@\s]{1,64}@[^@\s]{1,190}$/

const JSON_SECURITY_HEADERS = Object.freeze({
  'Content-Type': 'application/json; charset=utf-8',
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains'
})

function sendJson (res, status, data) {
  const payload = JSON.stringify(data)
  res.writeHead(status, JSON_SECURITY_HEADERS)
  res.end(payload)
}

function deriveOperator (req) {
  const raw = String(req?.headers?.['cf-access-authenticated-user-email'] || '').trim()
  if (raw && CF_EMAIL_RE.test(raw)) {
    return `cf:${raw}`.slice(0, 64)
  }
  return 'web-console'
}

function validateCsrfRequest (req, method) {
  if (!STATE_CHANGING_METHODS.has(method)) return null

  const secFetchSite = req.headers?.['sec-fetch-site']
  if (secFetchSite !== undefined) {
    const sfs = String(secFetchSite).trim().toLowerCase()
    if (sfs !== 'same-origin' && sfs !== 'none') {
      return { status: 403, error: 'Cross-origin request blocked' }
    }
  }

  const originHeader = req.headers?.origin
  if (originHeader !== undefined) {
    let originHost = null
    try {
      originHost = new URL(String(originHeader)).host.toLowerCase()
    } catch (_) {}
    const expectedHost = String(req.headers?.['x-forwarded-host'] || req.headers?.host || '')
      .split(',')[0]
      .trim()
      .toLowerCase()
    if (!originHost || !expectedHost || originHost !== expectedHost) {
      return { status: 403, error: 'Origin mismatch' }
    }
  }

  const rawContentType = req.headers?.['content-type']
  if (method !== 'DELETE' || rawContentType !== undefined) {
    if (!JSON_CONTENT_TYPE_RE.test(String(rawContentType || ''))) {
      return { status: 415, error: 'Content-Type must be application/json' }
    }
  }

  return null
}

async function readJsonBody (req, maxBytes = MAX_JSON_BODY) {
  const chunks = []
  let size = 0
  let oversized = false
  let hardCapExceeded = false
  const hardDrainCap = maxBytes * 4
  try {
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buf.length
      if (size > maxBytes) {
        oversized = true
        if (size > hardDrainCap) {
          hardCapExceeded = true
          break
        }
        continue
      }
      chunks.push(buf)
    }
  } catch (e) {
    if (!oversized) throw e
  }
  if (hardCapExceeded) {
    req.destroy?.()
  }
  if (oversized) {
    const err = new Error('Payload too large')
    err.status = 413
    throw err
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const err = new Error('JSON body must be an object')
      err.status = 400
      throw err
    }
    return parsed
  } catch (e) {
    if (e.status) throw e
    const err = new Error('Invalid JSON body')
    err.status = 400
    throw err
  }
}

function decodeSegment (seg) {
  try {
    return decodeURIComponent(seg)
  } catch (_) {
    return null
  }
}

function createApiHandler ({ queries = defaultQueries, broadcast = msg => workerListener.broadcast(msg) } = {}) {
  return async function handleApi (req, res, url) {
    const method = req.method || 'GET'
    const pathname = url.pathname.replace(/\/+$/, '') || '/'
    const sp = url.searchParams
    const guildID = sp.get('guildId') || null

    try {
      const csrfErr = validateCsrfRequest(req, method)
      if (csrfErr) return sendJson(res, csrfErr.status, { error: csrfErr.error })

      const operator = deriveOperator(req)

      // GET /api/meta
      if (pathname === '/api/meta') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' })
        const meta = queries.getMeta()
        const botProfile = process.env.BOT_TOKEN
          ? await discordUsers.getBotProfile().catch(() => null)
          : null
        return sendJson(res, 200, botProfile
          ? {
              ...meta,
              botName: botProfile.globalName || botProfile.username || meta.botName,
              botUsername: botProfile.username || null,
              botId: botProfile.id || null,
              botAvatarUrl: botProfile.avatarUrl || null
            }
          : meta)
      }

      // GET /api/overview
      if (pathname === '/api/overview') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' })
        return sendJson(res, 200, await queries.getOverview({ guildID }))
      }

      // GET /api/guilds
      if (pathname === '/api/guilds') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' })
        return sendJson(res, 200, { items: await queries.listGuilds() })
      }

      // GET /api/alerts
      if (pathname === '/api/alerts') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' })
        return sendJson(res, 200, await queries.listAlerts({
          guildID,
          verdict: sp.get('verdict') || null,
          reviewStatus: sp.get('reviewStatus') || null,
          trigger: sp.get('trigger') || null,
          q: sp.get('q') || '',
          limit: sp.get('limit'),
          offset: sp.get('offset')
        }))
      }

      // GET|PATCH /api/alerts/:id
      const alertMatch = pathname.match(/^\/api\/alerts\/(\d+)$/)
      if (alertMatch) {
        const alertId = Number(alertMatch[1])
        if (method === 'GET') {
          const detail = await queries.getAlertDetail(alertId)
          if (!detail) return sendJson(res, 404, { error: 'Alert not found' })
          return sendJson(res, 200, detail)
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req)
          const result = await queries.updateAlertReview(alertId, {
            reviewStatus: body.reviewStatus,
            reviewNote: body.reviewNote
          })
          if (result.error) return sendJson(res, result.status || 400, { error: result.error })
          if (zenoh.isEnabled()) {
            const alertObj = result.alert || result
            const nextStatus = body.reviewStatus || alertObj.review_status || 'updated'
            zenoh.publishEvent({
              guildId: alertObj.guild_id || alertObj.guildID || 'global',
              kind: 'alt-alert',
              severity: 'info',
              title: `アラート #${alertId} のレビュー更新: ${nextStatus}`,
              summary: body.reviewNote ? String(body.reviewNote).slice(0, 200) : '',
              meta: {
                action: 'review_updated',
                alertId,
                reviewStatus: nextStatus,
                reviewNote: body.reviewNote ?? alertObj.review_note ?? null
              }
            })
          }
          return sendJson(res, 200, result)
        }
        return sendJson(res, 405, { error: 'Method not allowed' })
      }

      // GET /api/bans (convenience alias over flagged/banned profiles)
      if (pathname === '/api/bans') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' })
        const rawStatus = sp.get('status') || 'banned'
        return sendJson(res, 200, await queries.listProfiles({
          guildID,
          status: rawStatus === 'flagged' || rawStatus === 'all' ? null : rawStatus,
          onlyFlagged: rawStatus === 'flagged',
          q: sp.get('q') || '',
          limit: sp.get('limit'),
          offset: sp.get('offset')
        }))
      }

      // GET /api/profiles/:guildId/:userId
      const profileMatch = pathname.match(/^\/api\/profiles\/([^/]+)\/([^/]+)$/)
      if (profileMatch) {
        if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' })
        const gId = decodeSegment(profileMatch[1])
        const uId = decodeSegment(profileMatch[2])
        if (!gId || !uId) return sendJson(res, 400, { error: 'Invalid identifier' })
        const detail = await queries.getProfileDetail(gId, uId)
        if (!detail) return sendJson(res, 404, { error: 'Profile not found' })
        return sendJson(res, 200, detail)
      }

      // GET /api/channels
      if (pathname === '/api/channels') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' })
        const rawLive = sp.get('live')
        const live = rawLive === 'true' || rawLive === '1'
        const opts = live ? { guildID, live: true } : { guildID }
        return sendJson(res, 200, { items: await queries.listChannels(opts) })
      }

      // GET /api/messages
      if (pathname === '/api/messages') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' })
        const rawLive = sp.get('includeLive')
        return sendJson(res, 200, await queries.searchMessages({
          guildID,
          authorID: sp.get('authorId') || null,
          channelID: sp.get('channelId') || null,
          q: sp.get('q') || '',
          days: sp.get('days') || null,
          matchMode: sp.get('matchMode') || 'contains',
          source: sp.get('source') === 'snapshots' ? 'snapshots' : 'messages',
          includeLive: rawLive === 'true' || rawLive === '1',
          limit: sp.get('limit'),
          offset: sp.get('offset')
        }))
      }

      // POST /api/messages/send
      if (pathname === '/api/messages/send') {
        if (method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' })
        const body = await readJsonBody(req)
        const targetGuildID = String(body.guildId || '').trim()
        if (!GUILD_ID_PARAM_RE.test(targetGuildID)) {
          return sendJson(res, 400, { error: 'guildId is required' })
        }
        const targetChannelID = String(body.channelId || '').trim()
        if (!GUILD_ID_PARAM_RE.test(targetChannelID)) {
          return sendJson(res, 400, { error: 'channelId is required' })
        }
        const result = await queries.sendChannelMessage({
          guildID: targetGuildID,
          channelID: targetChannelID,
          content: body.content,
          embed: body.embed,
          replyToMessageId: body.replyToMessageId || null,
          allowMentions: body.allowMentions || null,
          pingRepliedUser: Boolean(body.pingRepliedUser),
          suppressNotifications: Boolean(body.suppressNotifications),
          suppressEmbeds: Boolean(body.suppressEmbeds),
          operator
        })
        if (result.error) return sendJson(res, result.status || 400, { error: result.error })
        return sendJson(res, 201, result.data)
      }

      // POST /api/messages/delete
      if (pathname === '/api/messages/delete') {
        if (method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' })
        const body = await readJsonBody(req)
        const targetGuildID = String(body.guildId || '').trim()
        if (!GUILD_ID_PARAM_RE.test(targetGuildID)) {
          return sendJson(res, 400, { error: 'guildId is required' })
        }
        const result = await queries.deleteMessagesByIds({
          guildID: targetGuildID,
          messageIds: body.messageIds,
          targets: body.targets,
          reason: body.reason || '',
          operator
        })
        if (result.error) return sendJson(res, result.status || 400, { error: result.error })
        const cleaned = [...(result.data.deletedIds || []), ...(result.data.alreadyDeletedIds || [])]
        if (cleaned.length > 0) broadcast({ type: 'messagesDeleted', ids: cleaned })
        return sendJson(res, 200, result.data)
      }

      // POST /api/messages/purge
      if (pathname === '/api/messages/purge') {
        if (method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' })
        const body = await readJsonBody(req)
        const targetGuildID = String(body.guildId || '').trim()
        if (!GUILD_ID_PARAM_RE.test(targetGuildID)) {
          return sendJson(res, 400, { error: 'guildId is required' })
        }
        const result = await queries.purgeMessagesByWord({
          guildID: targetGuildID,
          word: body.word,
          channelID: body.channelId || null,
          authorID: body.authorId || null,
          days: body.days ?? null,
          matchMode: body.matchMode ?? 'contains',
          limit: body.limit ?? 50,
          includeLive: Boolean(body.includeLive),
          dryRun: Boolean(body.dryRun),
          reason: body.reason || '',
          operator
        })
        if (result.error) return sendJson(res, result.status || 400, { error: result.error })
        if (!result.data.dryRun) {
          const cleaned = [...(result.data.deletedIds || []), ...(result.data.alreadyDeletedIds || [])]
          if (cleaned.length > 0) broadcast({ type: 'messagesDeleted', ids: cleaned })
        }
        return sendJson(res, 200, result.data)
      }

      // GET /api/mentions/stats
      if (pathname === '/api/mentions/stats') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' })
        return sendJson(res, 200, await queries.getMentionStats({ guildID, days: sp.get('days') }))
      }

      // GET /api/mentions
      if (pathname === '/api/mentions') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' })
        return sendJson(res, 200, await queries.listMentions({
          guildID,
          status: sp.get('status') || null,
          kind: sp.get('kind') || null,
          model: sp.get('model') || null,
          userID: sp.get('userId') || null,
          q: sp.get('q') || '',
          limit: sp.get('limit'),
          offset: sp.get('offset')
        }))
      }

      // GET /api/mentions/:id
      const mentionMatch = pathname.match(/^\/api\/mentions\/(\d+)$/)
      if (mentionMatch) {
        if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' })
        const detail = await queries.getMentionDetail(Number(mentionMatch[1]))
        if (!detail) return sendJson(res, 404, { error: 'Mention log not found' })
        return sendJson(res, 200, detail)
      }

      // GET /api/knowledge/facts
      if (pathname === '/api/knowledge/facts') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' })
        return sendJson(res, 200, await queries.listKnowledgeFacts({
          source: sp.get('source') || null,
          kind: sp.get('kind') || null,
          q: sp.get('q') || '',
          limit: sp.get('limit'),
          offset: sp.get('offset')
        }))
      }

      // GET /api/knowledge/lore
      if (pathname === '/api/knowledge/lore') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' })
        return sendJson(res, 200, await queries.listGuildLore({
          guildID,
          kind: sp.get('kind') || null,
          q: sp.get('q') || '',
          limit: sp.get('limit'),
          offset: sp.get('offset')
        }))
      }

      // GET /api/knowledge/youtube
      if (pathname === '/api/knowledge/youtube') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' })
        return sendJson(res, 200, await queries.listYoutubeVideos({
          hasSummary: sp.get('hasSummary'),
          q: sp.get('q') || '',
          limit: sp.get('limit'),
          offset: sp.get('offset')
        }))
      }

      // GET /api/knowledge/emojis
      if (pathname === '/api/knowledge/emojis') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' })
        return sendJson(res, 200, await queries.listGuildEmojis({
          guildID,
          q: sp.get('q') || '',
          limit: sp.get('limit'),
          offset: sp.get('offset')
        }))
      }

      // GET|PATCH /api/guilds/:guildId/settings
      const settingsMatch = pathname.match(/^\/api\/guilds\/([^/]+)\/settings$/)
      if (settingsMatch) {
        const gId = decodeSegment(settingsMatch[1])
        if (!gId) return sendJson(res, 400, { error: 'Invalid guild ID' })
        if (method === 'GET') {
          const detail = await queries.getGuildSettingsDetail(gId)
          if (!detail) return sendJson(res, 404, { error: 'Guild not found' })
          return sendJson(res, 200, detail)
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req)
          const result = await queries.updateGuildSettings(gId, body)
          if (result.error) return sendJson(res, result.status || 400, { error: result.error })
          broadcast({ type: 'guildSettingsUpdated', guildID: gId })
          return sendJson(res, 200, result.data)
        }
        return sendJson(res, 405, { error: 'Method not allowed' })
      }

      // PUT /api/guilds/:guildId/ai-models/:task
      const modelMatch = pathname.match(/^\/api\/guilds\/([^/]+)\/ai-models\/([^/]+)$/)
      if (modelMatch) {
        if (method !== 'PUT') return sendJson(res, 405, { error: 'Method not allowed' })
        const gId = decodeSegment(modelMatch[1])
        const task = decodeSegment(modelMatch[2])
        if (!gId || !task) return sendJson(res, 400, { error: 'Invalid parameters' })
        const body = await readJsonBody(req)
        const result = await queries.updateGuildAiModel(gId, task, body)
        if (result.error) return sendJson(res, result.status || 400, { error: result.error })
        broadcast({ type: 'guildSettingsUpdated', guildID: gId })
        return sendJson(res, 200, result.data)
      }

      // PUT /api/guilds/:guildId/event-logs
      const eventLogsMatch = pathname.match(/^\/api\/guilds\/([^/]+)\/event-logs$/)
      if (eventLogsMatch) {
        if (method !== 'PUT') return sendJson(res, 405, { error: 'Method not allowed' })
        const gId = decodeSegment(eventLogsMatch[1])
        if (!gId) return sendJson(res, 400, { error: 'Invalid guild ID' })
        const body = await readJsonBody(req)
        const result = await queries.updateGuildEventLogs(gId, body)
        if (result.error) return sendJson(res, result.status || 400, { error: result.error })
        broadcast({ type: 'guildSettingsUpdated', guildID: gId })
        return sendJson(res, 200, result.data)
      }

      // POST /api/guilds/:guildId/ignored-channels
      const ignoredMatch = pathname.match(/^\/api\/guilds\/([^/]+)\/ignored-channels$/)
      if (ignoredMatch) {
        if (method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed' })
        const gId = decodeSegment(ignoredMatch[1])
        if (!gId) return sendJson(res, 400, { error: 'Invalid guild ID' })
        const body = await readJsonBody(req)
        const result = await queries.updateGuildIgnoredChannel(gId, body)
        if (result.error) return sendJson(res, result.status || 400, { error: result.error })
        broadcast({ type: 'guildSettingsUpdated', guildID: gId })
        return sendJson(res, 200, result.data)
      }

      // GET|POST /api/guilds/:guildId/tag-rules
      const tagRulesMatch = pathname.match(/^\/api\/guilds\/([^/]+)\/tag-rules$/)
      if (tagRulesMatch) {
        const gId = decodeSegment(tagRulesMatch[1])
        if (!gId) return sendJson(res, 400, { error: 'Invalid guild ID' })
        if (method === 'GET') {
          const result = await queries.listGuildTagRules(gId)
          if (result.error) return sendJson(res, result.status || 400, { error: result.error })
          return sendJson(res, 200, result)
        }
        if (method === 'POST') {
          const body = await readJsonBody(req)
          const result = await queries.createGuildTagRule(gId, body, { operator })
          if (result.error) return sendJson(res, result.status || 400, { error: result.error })
          broadcast({ type: 'guildSettingsUpdated', guildID: gId })
          return sendJson(res, 201, { rule: result.rule, ...result.data })
        }
        return sendJson(res, 405, { error: 'Method not allowed' })
      }

      // PATCH|DELETE /api/guilds/:guildId/tag-rules/:ruleId
      const tagRuleItemMatch = pathname.match(/^\/api\/guilds\/([^/]+)\/tag-rules\/(\d+)$/)
      if (tagRuleItemMatch) {
        const gId = decodeSegment(tagRuleItemMatch[1])
        const ruleId = Number(tagRuleItemMatch[2])
        if (!gId || !Number.isInteger(ruleId) || ruleId <= 0) {
          return sendJson(res, 400, { error: 'Invalid parameters' })
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req)
          const result = await queries.updateGuildTagRule(gId, ruleId, body, { operator })
          if (result.error) return sendJson(res, result.status || 400, { error: result.error })
          broadcast({ type: 'guildSettingsUpdated', guildID: gId })
          return sendJson(res, 200, { rule: result.rule, ...result.data })
        }
        if (method === 'DELETE') {
          const result = await queries.deleteGuildTagRule(gId, ruleId)
          if (result.error) return sendJson(res, result.status || 400, { error: result.error })
          broadcast({ type: 'guildSettingsUpdated', guildID: gId })
          return sendJson(res, 200, { deleted: result.deleted, ...result.data })
        }
        return sendJson(res, 405, { error: 'Method not allowed' })
      }

      // GET|PATCH /api/guilds/:guildId/token-bomb-settings
      const tokenBombMatch = pathname.match(/^\/api\/guilds\/([^/]+)\/token-bomb-settings$/)
      if (tokenBombMatch) {
        const gId = decodeSegment(tokenBombMatch[1])
        if (!gId) return sendJson(res, 400, { error: 'Invalid guild ID' })
        if (method === 'GET') {
          const result = await queries.getGuildTokenBombSettings(gId)
          if (result.error) return sendJson(res, result.status || 400, { error: result.error })
          return sendJson(res, 200, result)
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req)
          const result = await queries.updateGuildTokenBombSettings(gId, body, { operator })
          if (result.error) return sendJson(res, result.status || 400, { error: result.error })
          broadcast({ type: 'guildSettingsUpdated', guildID: gId })
          return sendJson(res, 200, { settings: result.settings, ...result.data })
        }
        return sendJson(res, 405, { error: 'Method not allowed' })
      }

      // GET|PATCH /api/guilds/:guildId/security-shield
      const shieldMatch = pathname.match(/^\/api\/guilds\/([^/]+)\/security-shield$/)
      if (shieldMatch) {
        const gId = decodeSegment(shieldMatch[1])
        if (!gId) return sendJson(res, 400, { error: 'Invalid guild ID' })
        if (method === 'GET') {
          const result = await queries.getGuildSecurityShieldSettings(gId)
          if (result.error) return sendJson(res, result.status || 400, { error: result.error })
          return sendJson(res, 200, result)
        }
        if (method === 'PATCH') {
          const body = await readJsonBody(req)
          const result = await queries.updateGuildSecurityShieldSettings(gId, body, { operator })
          if (result.error) return sendJson(res, result.status || 400, { error: result.error })
          broadcast({ type: 'guildSettingsUpdated', guildID: gId })
          return sendJson(res, 200, { settings: result.settings, ...result.data })
        }
        return sendJson(res, 405, { error: 'Method not allowed' })
      }

      // GET|DELETE /api/guilds/:guildId/omikuji
      const omikujiGuildMatch = pathname.match(/^\/api\/guilds\/([^/]+)\/omikuji$/)
      if (omikujiGuildMatch) {
        const gId = decodeSegment(omikujiGuildMatch[1])
        if (!gId) return sendJson(res, 400, { error: 'Invalid guild ID' })
        if (method === 'GET') {
          const result = await queries.listGuildOmikujiDraws(gId)
          if (result.error) return sendJson(res, result.status || 400, { error: result.error })
          return sendJson(res, 200, result)
        }
        if (method === 'DELETE') {
          const result = await queries.resetGuildOmikujiDraws(gId, { operator })
          if (result.error) return sendJson(res, result.status || 400, { error: result.error })
          return sendJson(res, 200, result)
        }
        return sendJson(res, 405, { error: 'Method not allowed' })
      }

      // DELETE /api/guilds/:guildId/omikuji/:userId
      const omikujiUserMatch = pathname.match(/^\/api\/guilds\/([^/]+)\/omikuji\/([^/]+)$/)
      if (omikujiUserMatch) {
        const gId = decodeSegment(omikujiUserMatch[1])
        const uId = decodeSegment(omikujiUserMatch[2])
        if (!gId || !uId) return sendJson(res, 400, { error: 'Invalid parameters' })
        if (method === 'DELETE') {
          const result = await queries.resetGuildOmikujiDraw(gId, uId, { operator })
          if (result.error) return sendJson(res, result.status || 400, { error: result.error })
          return sendJson(res, 200, result)
        }
        return sendJson(res, 405, { error: 'Method not allowed' })
      }

      return sendJson(res, 404, { error: 'API route not found' })
    } catch (e) {
      if (e.status) return sendJson(res, e.status, { error: e.message })
      if (e.code === '57014' || /statement timeout|query read timeout/i.test(String(e.message || ''))) {
        global.logger?.warn?.(`[WEB-API]: ${method} ${pathname} timed out: ${e.message}`)
        return sendJson(res, 504, { error: '検索がタイムアウトしました。期間・チャンネル・2文字以上のキーワードで絞り込んで再度お試しください。' })
      }
      global.logger?.warn?.(`[WEB-API]: ${method} ${pathname} failed: ${e.message}`)
      return sendJson(res, 500, { error: 'Internal server error' })
    }
  }
}

module.exports = { createApiHandler, sendJson, readJsonBody, deriveOperator, MAX_JSON_BODY }
