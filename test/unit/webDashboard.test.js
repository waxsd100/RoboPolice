const { test, describe, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const http = require('http')
const fs = require('fs')
const path = require('path')
require('../helpers/fakes')

const webServer = require('../../src/web/server')
const { createApiHandler } = require('../../src/web/api')
const queries = require('../../src/web/queries')
const websub = require('../../src/miscellaneous/websub')

function listen (server) {
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      resolve(`http://127.0.0.1:${port}`)
    })
  })
}

function close (server) {
  return new Promise(resolve => server.close(resolve))
}

function rawRequest (baseUrl, reqPath, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(baseUrl)
    const req = http.request({
      hostname: target.hostname,
      port: target.port,
      path: reqPath,
      method,
      headers
    }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
    })
    req.on('error', reject)
    if (body !== null) req.write(body)
    req.end()
  })
}

describe('webDashboard helpers', () => {
  test('parseLoggedModel, estimateMentionCostUsd, buildWickCommands, and getMeta work cleanly', () => {
    assert.deepEqual(queries.parseLoggedModel('gemini-3.8-flash (flex)'), { model: 'gemini-3.8-flash', flex: true })
    assert.deepEqual(queries.parseLoggedModel('gemini-3.8-flash → gemini-4-hydrogen'), { model: 'gemini-4-hydrogen', flex: false })
    assert.deepEqual(queries.parseLoggedModel(''), { model: '', flex: false })

    const usd = queries.estimateMentionCostUsd({
      model: 'gemini-3.8-flash',
      prompt_tokens: 100000,
      cached_tokens: 50000,
      output_tokens: 1000,
      thinking_tokens: 500,
      created_at: '2026-11-15T00:00:00Z'
    })
    assert.ok(usd > 0 && usd < 1)
    assert.equal(queries.estimateMentionCostUsd({ model: 'gemini-3.8-flash', prompt_tokens: 0, output_tokens: 0 }), 0)

    const cmds = queries.buildWickCommands('123456789012345678', { reason: '別垢の疑い' })
    assert.equal(cmds.length, 5)
    assert.match(cmds[0].command, /^\/ban add user:123456789012345678 reason:別垢の疑い/)
    assert.match(cmds[4].command, /^\/cases view user:123456789012345678/)

    const meta = queries.getMeta()
    assert.ok(meta.replyModels.some(m => m.id === 'gemini-3.8-flash' && m.supportsMinimal === false))
    assert.ok(meta.replyModels.some(m => m.id === 'gemini-3.5-flash-lite' && m.supportsMinimal === true))
    assert.equal(meta.aiTasks.length, 4)
  })
})

describe('webDashboard HTTP server & API', () => {
  let server
  let baseUrl
  let broadcasted
  let calls
  let fakeQueries

  beforeEach(async () => {
    delete process.env.WEB_DASHBOARD
    delete process.env.YOUTUBE_WEBSUB_URL
    delete process.env.YOUTUBE_WEBSUB_SECRET
    delete process.env.YOUTUBE_API_KEY
    broadcasted = []
    calls = []

    fakeQueries = {
      getMeta: () => queries.getMeta(),
      getOverview: async opts => {
        calls.push(['getOverview', opts])
        return { guilds: { guild_count: 2, total_members: 150 }, alerts: { open_count: 1 } }
      },
      listGuilds: async () => [{ id: '100', name: 'テスト鯖', open_alert_count: 1 }],
      listAlerts: async opts => {
        calls.push(['listAlerts', opts])
        return { total: 1, limit: 50, offset: 0, items: [{ id: 7, guild_id: '100', verdict: 'likely_alt', review_status: 'open' }] }
      },
      getAlertDetail: async id => (id === 7
        ? { alert: { id: 7, guild_id: '100', review_status: 'open' }, suspect: { userId: '200' }, candidate: { userId: '300' }, wickCommands: [] }
        : null),
      updateAlertReview: async (id, body) => {
        calls.push(['updateAlertReview', id, body])
        if (id !== 7) return { error: 'Alert not found', status: 404 }
        if (body.reviewStatus && !queries.REVIEW_STATUSES.includes(body.reviewStatus)) return { error: 'Invalid status', status: 400 }
        return { alert: { id, review_status: body.reviewStatus || 'open', review_note: body.reviewNote ?? null } }
      },
      listProfiles: async opts => {
        calls.push(['listProfiles', opts])
        return { total: 1, limit: 50, offset: 0, items: [{ guild_id: '100', user_id: '200', status: 'banned' }] }
      },
      getProfileDetail: async (gId, uId) => (gId === '100' && uId === '200'
        ? { guildId: gId, userId: uId, profile: { user_id: uId, status: 'banned' }, guildMemberships: [], messages: [], snapshots: [], alerts: [], wickCommands: [] }
        : null),
      listChannels: async opts => {
        calls.push(['listChannels', opts])
        return opts.guildID === '100' ? [{ id: '500', guild_id: '100', name: 'general', ignored: false }] : []
      },
      searchMessages: async opts => {
        calls.push(['searchMessages', opts])
        return { total: 1, limit: 50, offset: 0, source: opts.source, matchMode: opts.matchMode, items: [{ id: 'm1', content: 'hello' }] }
      },
      sendChannelMessage: async opts => {
        calls.push(['sendChannelMessage', opts])
        if (!opts.content && !opts.embed) return { error: 'content or embed required', status: 400 }
        return {
          data: {
            id: '999900001111222233',
            guildId: opts.guildID,
            channelId: opts.channelID,
            channelName: 'general',
            channelType: 0,
            content: opts.content || '',
            embeds: opts.embed ? [opts.embed] : [],
            jumpUrl: `https://discord.com/channels/${opts.guildID}/${opts.channelID}/999900001111222233`,
            timestamp: '2026-12-31T12:00:00.000Z',
            replyToMessageId: opts.replyToMessageId || null,
            operator: opts.operator
          }
        }
      },
      deleteMessagesByIds: async opts => {
        calls.push(['deleteMessagesByIds', opts])
        if (!Array.isArray(opts.messageIds) || opts.messageIds.length === 0) return { error: 'messageIds required', status: 400 }
        return { data: { requested: opts.messageIds.length, deleted: opts.messageIds.length, alreadyDeleted: 0, missingPermission: 0, failed: 0, deletedIds: opts.messageIds, alreadyDeletedIds: [], channels: [] } }
      },
      purgeMessagesByWord: async opts => {
        calls.push(['purgeMessagesByWord', opts])
        if (!opts.word) return { error: 'word required', status: 400 }
        if (opts.dryRun) {
          return { data: { dryRun: true, guildId: opts.guildID, word: opts.word, matchMode: opts.matchMode, total: 2, targetCount: 2, truncated: false, liveScanned: Boolean(opts.includeLive), guildBreakdown: [{ guildID: '100', guildName: 'テスト鯖', count: 2 }], channelBreakdown: [{ channelID: '500', channelName: 'general', count: 2 }], bulkEligibleCount: 2, oldMessageCount: 0, preview: [] } }
        }
        return { data: { dryRun: false, guildId: opts.guildID, word: opts.word, matchMode: opts.matchMode, totalMatched: 2, requested: 2, deleted: 1, alreadyDeleted: 1, missingPermission: 0, failed: 0, deletedIds: ['1001'], alreadyDeletedIds: ['1002'], channels: [] } }
      },
      listMentions: async opts => {
        calls.push(['listMentions', opts])
        return { total: 1, limit: 50, offset: 0, items: [{ id: 42, model: 'gemini-3.8-flash', estimated_usd: 0.001 }] }
      },
      getMentionStats: async opts => {
        calls.push(['getMentionStats', opts])
        return { days: 14, totals: { mentions: 5, usd: 0.02 }, daily: [], models: [], kinds: [], topUsers: [] }
      },
      getMentionDetail: async id => (id === 42
        ? { log: { id: 42, request: 'やあ', response: 'どうも' }, events: [], aiCalls: [], thread: [] }
        : null),
      listKnowledgeFacts: async opts => ({ total: 1, limit: 50, offset: 0, items: [{ id: 1, source: opts.source || 'wiki', name: '用語' }] }),
      listGuildLore: async opts => ({ total: 1, limit: 50, offset: 0, styles: [], items: [{ id: 1, guild_id: opts.guildID || '100', name: '内輪ネタ' }] }),
      listYoutubeVideos: async () => ({ total: 1, limit: 50, offset: 0, items: [{ video_id: 'abc12345678', has_summary: true }] }),
      listGuildEmojis: async () => ({ total: 1, limit: 100, offset: 0, items: [{ emoji_id: 'e1', name: 'wave' }] }),
      getGuildSettingsDetail: async gId => (gId === '100'
        ? { guild: { id: '100', name: 'テスト鯖' }, settings: { altDetection: true }, aiTasks: {}, channels: [], eventLogs: {} }
        : null),
      updateGuildSettings: async (gId, body) => {
        calls.push(['updateGuildSettings', gId, body])
        if (gId !== '100') return { error: 'Guild not found', status: 404 }
        return { data: { guild: { id: '100' }, settings: { altDetection: !!body.altDetection } } }
      },
      updateGuildAiModel: async (gId, task, body) => {
        calls.push(['updateGuildAiModel', gId, task, body])
        if (!['reply', 'light', 'extract', 'summary'].includes(task)) return { error: 'Invalid task', status: 400 }
        return { data: { guild: { id: gId }, aiTasks: { [task]: body } } }
      },
      updateGuildEventLogs: async (gId, body) => {
        calls.push(['updateGuildEventLogs', gId, body])
        return { data: { guild: { id: gId }, eventLogs: body } }
      },
      updateGuildIgnoredChannel: async (gId, body) => {
        calls.push(['updateGuildIgnoredChannel', gId, body])
        return { data: { guild: { id: gId }, channels: [] } }
      },
      listGuildTagRules: async gId => {
        if (gId !== '100') return { error: 'Guild not found', status: 404 }
        return { items: [{ id: 1, guildID: '100', matchType: 'guild_id', matchValue: '222222222222222222', action: 'role', roleId: '888888888888888888', delayMinSec: 30, delayMaxSec: 300, enabled: true }] }
      },
      createGuildTagRule: async (gId, body) => {
        calls.push(['createGuildTagRule', gId, body])
        if (gId !== '100') return { error: 'Guild not found', status: 404 }
        if (!body.matchValue) return { error: 'matchValue is required', status: 400 }
        const rule = { id: 2, guildID: gId, matchType: body.matchType || 'guild_id', matchValue: body.matchValue, action: body.action || 'alert', roleId: body.roleId || null, enabled: true }
        return { rule, data: { guild: { id: gId }, serverTagRules: [rule] } }
      },
      updateGuildTagRule: async (gId, ruleId, body) => {
        calls.push(['updateGuildTagRule', gId, ruleId, body])
        if (ruleId !== 2) return { error: 'Rule not found', status: 404 }
        const rule = { id: ruleId, guildID: gId, enabled: Boolean(body.enabled) }
        return { rule, data: { guild: { id: gId }, serverTagRules: [rule] } }
      },
      deleteGuildTagRule: async (gId, ruleId) => {
        calls.push(['deleteGuildTagRule', gId, ruleId])
        if (ruleId !== 2) return { error: 'Rule not found', status: 404 }
        return { deleted: { id: ruleId }, data: { guild: { id: gId }, serverTagRules: [] } }
      },
      getGuildTokenBombSettings: async gId => {
        if (gId !== '100') return { error: 'Guild not found', status: 404 }
        return { settings: { guildID: '100', enabled: true, action: 'delete_timeout', timeoutSec: 86400 } }
      },
      updateGuildTokenBombSettings: async (gId, body) => {
        calls.push(['updateGuildTokenBombSettings', gId, body])
        if (gId !== '100') return { error: 'Guild not found', status: 404 }
        if (body.action === 'bogus') return { error: 'Invalid action', status: 400 }
        const settings = { guildID: gId, enabled: body.enabled !== false, action: body.action || 'delete_timeout' }
        return { settings, data: { guild: { id: gId }, tokenBombSettings: settings } }
      },
      async getGuildSecurityShieldSettings (gId) {
        calls.push(['getGuildSecurityShieldSettings', gId])
        return gId === '100'
          ? { settings: { guildID: '100', dangerousAttachmentEnabled: true, aiModEnabled: true, aiModAction: 'alert_only', aiModThreshold: 75 } }
          : { error: 'Guild not found', status: 404 }
      },
      async updateGuildSecurityShieldSettings (gId, body) {
        calls.push(['updateGuildSecurityShieldSettings', gId, body])
        if (gId !== '100') return { error: 'Guild not found', status: 404 }
        if (body.aiModAction === 'bogus') return { error: 'Invalid aiModAction', status: 400 }
        const settings = { guildID: gId, aiModEnabled: body.aiModEnabled !== false, aiModAction: body.aiModAction || 'alert_only', aiModThreshold: body.aiModThreshold || 75 }
        return { settings, data: { guild: { id: gId }, securityShieldSettings: settings } }
      },
      async listGuildOmikujiDraws (gId) {
        calls.push(['listGuildOmikujiDraws', gId])
        if (gId !== '100') return { error: 'Guild not found', status: 404 }
        return { items: [{ guild_id: '100', user_id: '200', result: '**第29番末吉**\n\n本文', message_url: 'https://discord.com/channels/100/500/900' }] }
      },
      async resetGuildOmikujiDraw (gId, uId, opts) {
        calls.push(['resetGuildOmikujiDraw', gId, uId, opts])
        if (gId !== '100') return { error: 'Guild not found', status: 404 }
        if (uId !== '200') return { error: 'Draw not found', status: 404 }
        return { deleted: { guild_id: gId, user_id: uId }, items: [] }
      },
      async resetGuildOmikujiDraws (gId, opts) {
        calls.push(['resetGuildOmikujiDraws', gId, opts])
        if (gId !== '100') return { error: 'Guild not found', status: 404 }
        return { deletedCount: 3, items: [] }
      }
    }

    const apiHandler = createApiHandler({
      queries: fakeQueries,
      broadcast: msg => broadcasted.push(msg)
    })
    server = webServer.createServer({
      apiHandler,
      websubStore: {
        isKnownChannel: async id => id === 'UC' + 'a'.repeat(22),
        saveWebsub: async () => {}
      }
    })
    baseUrl = await listen(server)
  })

  afterEach(async () => {
    await close(server)
    delete process.env.WEB_DASHBOARD
    delete process.env.YOUTUBE_WEBSUB_URL
    delete process.env.YOUTUBE_WEBSUB_SECRET
    delete process.env.YOUTUBE_API_KEY
  })

  test('serves healthz, static UI files, SPA fallback routes, and blocks path traversal', async () => {
    const health = await rawRequest(baseUrl, '/healthz')
    assert.equal(health.status, 200)
    assert.equal(health.json.ok, true)
    assert.equal(health.json.webDashboard, true)

    const root = await rawRequest(baseUrl, '/')
    assert.equal(root.status, 200)
    assert.match(root.headers['content-type'], /text\/html/)
    assert.equal(root.headers['x-frame-options'], 'DENY')
    assert.equal(root.headers['x-content-type-options'], 'nosniff')
    assert.match(root.text, /RoboPolice Operations Console/)

    const spa = await rawRequest(baseUrl, '/alerts')
    assert.equal(spa.status, 200)
    assert.match(spa.text, /RoboPolice Operations Console/)

    const css = await rawRequest(baseUrl, '/styles.css')
    assert.equal(css.status, 200)
    assert.match(css.headers['content-type'], /text\/css/)

    const js = await rawRequest(baseUrl, '/app.js')
    assert.equal(js.status, 200)
    assert.match(js.headers['content-type'], /javascript/)
    assert.match(js.text, /function escapeHtml/)

    const traversal = await rawRequest(baseUrl, '/%2e%2e/%2e%2e/package.json')
    assert.equal(traversal.status, 404)
  })

  test('serves all read API endpoints with query filtering and 404 handling', async () => {
    assert.equal((await rawRequest(baseUrl, '/api/meta')).status, 200)
    assert.equal((await rawRequest(baseUrl, '/api/overview?guildId=100')).status, 200)
    assert.equal((await rawRequest(baseUrl, '/api/guilds')).json.items[0].id, '100')

    const alerts = await rawRequest(baseUrl, '/api/alerts?guildId=100&verdict=likely_alt&reviewStatus=open&q=foo')
    assert.equal(alerts.status, 200)
    assert.equal(alerts.json.items[0].id, 7)

    assert.equal((await rawRequest(baseUrl, '/api/alerts/7')).status, 200)
    assert.equal((await rawRequest(baseUrl, '/api/alerts/999')).status, 404)

    const bans = await rawRequest(baseUrl, '/api/bans?status=flagged&q=abc')
    assert.equal(bans.status, 200)
    assert.equal(calls.at(-1)[0], 'listProfiles')
    assert.equal(calls.at(-1)[1].onlyFlagged, true)

    assert.equal((await rawRequest(baseUrl, '/api/profiles/100/200')).status, 200)
    assert.equal((await rawRequest(baseUrl, '/api/profiles/100/999')).status, 404)

    const chans = await rawRequest(baseUrl, '/api/channels?guildId=100')
    assert.equal(chans.status, 200)
    assert.equal(chans.json.items[0].id, '500')

    const msgs = await rawRequest(baseUrl, '/api/messages?source=snapshots&q=hello&days=7&matchMode=word')
    assert.equal(msgs.status, 200)
    assert.equal(msgs.json.source, 'snapshots')
    assert.equal(msgs.json.matchMode, 'word')
    assert.equal(calls.at(-1)[1].days, '7')
    assert.equal(calls.at(-1)[1].matchMode, 'word')

    assert.equal((await rawRequest(baseUrl, '/api/mentions?status=done&q=hi')).status, 200)
    assert.equal((await rawRequest(baseUrl, '/api/mentions/stats?days=30')).status, 200)
    assert.equal((await rawRequest(baseUrl, '/api/mentions/42')).status, 200)
    assert.equal((await rawRequest(baseUrl, '/api/mentions/999')).status, 404)

    assert.equal((await rawRequest(baseUrl, '/api/knowledge/facts?source=wiki')).status, 200)
    assert.equal((await rawRequest(baseUrl, '/api/knowledge/lore?guildId=100')).status, 200)
    assert.equal((await rawRequest(baseUrl, '/api/knowledge/youtube?hasSummary=true')).status, 200)
    assert.equal((await rawRequest(baseUrl, '/api/knowledge/emojis?guildId=100')).status, 200)
    assert.equal((await rawRequest(baseUrl, '/api/guilds/100/settings')).status, 200)
    assert.equal((await rawRequest(baseUrl, '/api/guilds/999/settings')).status, 404)
    assert.equal((await rawRequest(baseUrl, '/api/unknown')).status, 404)
  })

  test('message delete & word purge endpoints validate input, support dryRun preview, and broadcast messagesDeleted', async () => {
    const badDel = await rawRequest(baseUrl, '/api/messages/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageIds: [] })
    })
    assert.equal(badDel.status, 400)
    assert.equal(broadcasted.length, 0)

    const okDel = await rawRequest(baseUrl, '/api/messages/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guildId: '100', messageIds: ['9001', '9002'], targets: [{ id: '9001', channelId: '500' }], reason: 'spam' })
    })
    assert.equal(okDel.status, 200)
    assert.equal(okDel.json.deleted, 2)
    assert.deepEqual(broadcasted, [{ type: 'messagesDeleted', ids: ['9001', '9002'] }])
    assert.deepEqual(calls.at(-1)[1].targets, [{ id: '9001', channelId: '500' }])

    const badPurge = await rawRequest(baseUrl, '/api/messages/purge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guildId: '100', word: '' })
    })
    assert.equal(badPurge.status, 400)

    const missingGuildPurge = await rawRequest(baseUrl, '/api/messages/purge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ word: 'spam', matchMode: 'word', includeLive: true, dryRun: true })
    })
    assert.equal(missingGuildPurge.status, 400)

    const scopedDry = await rawRequest(baseUrl, '/api/messages/purge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guildId: '100', word: 'spam', matchMode: 'word', includeLive: true, dryRun: true })
    })
    assert.equal(scopedDry.status, 200)
    assert.equal(scopedDry.json.dryRun, true)
    assert.equal(scopedDry.json.guildId, '100')
    assert.equal(scopedDry.json.liveScanned, true)
    assert.equal(scopedDry.json.targetCount, 2)
    assert.equal(broadcasted.length, 1, 'dryRun must not broadcast messagesDeleted')

    const liveMsgs = await rawRequest(baseUrl, '/api/messages?channelId=500&includeLive=1&q=hello')
    assert.equal(liveMsgs.status, 200)
    assert.equal(calls.at(-1)[1].includeLive, true)

    const execPurge = await rawRequest(baseUrl, '/api/messages/purge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guildId: '100', word: 'spam', matchMode: 'word', dryRun: false, reason: 'cleanup' })
    })
    assert.equal(execPurge.status, 200)
    assert.equal(execPurge.json.dryRun, false)
    assert.equal(execPurge.json.deleted, 1)
    assert.equal(execPurge.json.alreadyDeleted, 1)
    assert.deepEqual(broadcasted[1], { type: 'messagesDeleted', ids: ['1001', '1002'] })

    const spaMessages = await rawRequest(baseUrl, '/messages')
    assert.equal(spaMessages.status, 200)
    assert.match(spaMessages.text, /nav-messages/)
  })

  test('channel message send endpoint validates input, forwards operator/options, supports live channel listing, and enforces CSRF', async () => {
    const liveChans = await rawRequest(baseUrl, '/api/channels?guildId=100&live=1')
    assert.equal(liveChans.status, 200)
    assert.equal(calls.at(-1)[0], 'listChannels')
    assert.deepEqual(calls.at(-1)[1], { guildID: '100', live: true })

    const badGuild = await rawRequest(baseUrl, '/api/messages/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channelId: '500', content: 'hi' })
    })
    assert.equal(badGuild.status, 400)

    const badChannel = await rawRequest(baseUrl, '/api/messages/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guildId: '100', content: 'hi' })
    })
    assert.equal(badChannel.status, 400)

    const emptyPayload = await rawRequest(baseUrl, '/api/messages/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guildId: '100', channelId: '500', content: '' })
    })
    assert.equal(emptyPayload.status, 400)

    const badOrigin = await rawRequest(baseUrl, '/api/messages/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ guildId: '100', channelId: '500', content: 'hi' })
    })
    assert.equal(badOrigin.status, 403)

    const okSend = await rawRequest(baseUrl, '/api/messages/send', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Access-Authenticated-User-Email': 'mod@wax100.io'
      },
      body: JSON.stringify({
        guildId: '100',
        channelId: '500',
        content: 'こんにちは！',
        embed: { title: '案内', description: 'テスト本文', color: '#14b8a6' },
        replyToMessageId: '123456789012345678',
        allowMentions: { users: true, roles: false, everyone: false },
        pingRepliedUser: true,
        suppressNotifications: true,
        suppressEmbeds: false
      })
    })
    assert.equal(okSend.status, 201)
    assert.equal(okSend.json.id, '999900001111222233')
    assert.equal(okSend.json.jumpUrl, 'https://discord.com/channels/100/500/999900001111222233')
    assert.equal(okSend.json.operator, 'cf:mod@wax100.io')
    assert.equal(calls.at(-1)[0], 'sendChannelMessage')
    assert.equal(calls.at(-1)[1].suppressNotifications, true)
    assert.equal(calls.at(-1)[1].pingRepliedUser, true)

    const spaSend = await rawRequest(baseUrl, '/send')
    assert.equal(spaSend.status, 200)
    assert.match(spaSend.text, /nav-send/)
  })

  test('omikuji endpoints list draws, reset single user or whole guild, and enforce CSRF', async () => {
    const listOk = await rawRequest(baseUrl, '/api/guilds/100/omikuji')
    assert.equal(listOk.status, 200)
    assert.equal(listOk.json.items.length, 1)
    assert.equal(listOk.json.items[0].user_id, '200')
    assert.equal((await rawRequest(baseUrl, '/api/guilds/999/omikuji')).status, 404)

    const csrfBlocked = await rawRequest(baseUrl, '/api/guilds/100/omikuji/200', {
      method: 'DELETE',
      headers: { Origin: 'https://evil.example' }
    })
    assert.equal(csrfBlocked.status, 403)

    const resetUser = await rawRequest(baseUrl, '/api/guilds/100/omikuji/200', {
      method: 'DELETE',
      headers: { 'CF-Access-Authenticated-User-Email': 'ops@wax100.io' }
    })
    assert.equal(resetUser.status, 200)
    assert.equal(resetUser.json.deleted.user_id, '200')
    assert.equal(calls.at(-1)[3].operator, 'cf:ops@wax100.io')

    assert.equal((await rawRequest(baseUrl, '/api/guilds/100/omikuji/999', { method: 'DELETE' })).status, 404)

    const resetAll = await rawRequest(baseUrl, '/api/guilds/100/omikuji', {
      method: 'DELETE',
      headers: { 'CF-Access-Authenticated-User-Email': 'ops@wax100.io' }
    })
    assert.equal(resetAll.status, 200)
    assert.equal(resetAll.json.deletedCount, 3)
    assert.equal(calls.at(-1)[2].operator, 'cf:ops@wax100.io')
  })

  test('write endpoints update alerts/settings and broadcast guildSettingsUpdated to workers', async () => {
    const revOk = await rawRequest(baseUrl, '/api/alerts/7', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reviewStatus: 'confirmed', reviewNote: '同一人物確認済み' })
    })
    assert.equal(revOk.status, 200)
    assert.equal(revOk.json.alert.review_status, 'confirmed')

    const revBad = await rawRequest(baseUrl, '/api/alerts/7', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reviewStatus: 'bogus' })
    })
    assert.equal(revBad.status, 400)

    const setRes = await rawRequest(baseUrl, '/api/guilds/100/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ altDetection: true, streamerPersona: false })
    })
    assert.equal(setRes.status, 200)

    const modelRes = await rawRequest(baseUrl, '/api/guilds/100/ai-models/reply', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-3.8-flash', thinking: 'low', tier: 'standard' })
    })
    assert.equal(modelRes.status, 200)

    const badTask = await rawRequest(baseUrl, '/api/guilds/100/ai-models/nope', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-3.8-flash' })
    })
    assert.equal(badTask.status, 400)

    const evRes = await rawRequest(baseUrl, '/api/guilds/100/event-logs', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ preset: 'moderation', channelId: '123456789012345678' })
    })
    assert.equal(evRes.status, 200)

    const ignRes = await rawRequest(baseUrl, '/api/guilds/100/ignored-channels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ channelId: '123456789012345678', ignored: true })
    })
    assert.equal(ignRes.status, 200)

    const listTagRes = await rawRequest(baseUrl, '/api/guilds/100/tag-rules')
    assert.equal(listTagRes.status, 200)
    assert.equal(listTagRes.json.items.length, 1)

    const addTagRes = await rawRequest(baseUrl, '/api/guilds/100/tag-rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ matchType: 'tag_text', matchValue: 'BAD', action: 'alert' })
    })
    assert.equal(addTagRes.status, 201)
    assert.equal(addTagRes.json.rule.id, 2)

    const badTagRes = await rawRequest(baseUrl, '/api/guilds/100/tag-rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ matchType: 'tag_text' })
    })
    assert.equal(badTagRes.status, 400)

    const patchTagRes = await rawRequest(baseUrl, '/api/guilds/100/tag-rules/2', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false })
    })
    assert.equal(patchTagRes.status, 200)
    assert.equal(patchTagRes.json.rule.enabled, false)

    const delTagRes = await rawRequest(baseUrl, '/api/guilds/100/tag-rules/2', { method: 'DELETE' })
    assert.equal(delTagRes.status, 200)
    assert.equal(delTagRes.json.deleted.id, 2)
    assert.equal((await rawRequest(baseUrl, '/api/guilds/100/tag-rules/999', { method: 'DELETE' })).status, 404)

    const getTbRes = await rawRequest(baseUrl, '/api/guilds/100/token-bomb-settings')
    assert.equal(getTbRes.status, 200)
    assert.equal(getTbRes.json.settings.action, 'delete_timeout')

    const patchTbRes = await rawRequest(baseUrl, '/api/guilds/100/token-bomb-settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true, action: 'delete_role', roleId: '888888888888888888', burstAction: 'timeout' })
    })
    assert.equal(patchTbRes.status, 200)
    assert.equal(patchTbRes.json.settings.action, 'delete_role')

    const badTbRes = await rawRequest(baseUrl, '/api/guilds/100/token-bomb-settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'bogus' })
    })
    assert.equal(badTbRes.status, 400)

    const getShieldRes = await rawRequest(baseUrl, '/api/guilds/100/security-shield')
    assert.equal(getShieldRes.status, 200)
    assert.equal(getShieldRes.json.settings.aiModEnabled, true)

    const patchShieldRes = await rawRequest(baseUrl, '/api/guilds/100/security-shield', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ aiModAction: 'delete_alert', aiModThreshold: 85 })
    })
    assert.equal(patchShieldRes.status, 200)
    assert.equal(patchShieldRes.json.settings.aiModAction, 'delete_alert')
    assert.equal(patchShieldRes.json.settings.aiModThreshold, 85)

    const badShieldRes = await rawRequest(baseUrl, '/api/guilds/100/security-shield', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ aiModAction: 'bogus' })
    })
    assert.equal(badShieldRes.status, 400)

    assert.deepEqual(broadcasted, [
      { type: 'guildSettingsUpdated', guildID: '100' },
      { type: 'guildSettingsUpdated', guildID: '100' },
      { type: 'guildSettingsUpdated', guildID: '100' },
      { type: 'guildSettingsUpdated', guildID: '100' },
      { type: 'guildSettingsUpdated', guildID: '100' },
      { type: 'guildSettingsUpdated', guildID: '100' },
      { type: 'guildSettingsUpdated', guildID: '100' },
      { type: 'guildSettingsUpdated', guildID: '100' },
      { type: 'guildSettingsUpdated', guildID: '100' }
    ])
  })

  test('rejects invalid JSON (400), oversized body (413), and unsupported methods (405)', async () => {
    const badJson = await rawRequest(baseUrl, '/api/alerts/7', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid'
    })
    assert.equal(badJson.status, 400)

    const huge = await rawRequest(baseUrl, '/api/alerts/7', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reviewNote: 'x'.repeat(600 * 1024) })
    })
    assert.equal(huge.status, 413)

    const badMethod = await rawRequest(baseUrl, '/api/guilds', { method: 'DELETE' })
    assert.equal(badMethod.status, 405)

    // SEC-02: reject text/plain simple-request CSRF, cross-site Sec-Fetch-Site, and mismatched Origin
    const textPlainCsrf = await rawRequest(baseUrl, '/api/messages/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ guildId: '100', messageIds: ['9001'] })
    })
    assert.equal(textPlainCsrf.status, 415)

    const siblingSiteCsrf = await rawRequest(baseUrl, '/api/messages/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'same-site' },
      body: JSON.stringify({ guildId: '100', messageIds: ['9001'] })
    })
    assert.equal(siblingSiteCsrf.status, 403)

    const badOriginCsrf = await rawRequest(baseUrl, '/api/messages/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.wax100.io' },
      body: JSON.stringify({ guildId: '100', messageIds: ['9001'] })
    })
    assert.equal(badOriginCsrf.status, 403)
  })

  test('coexists with /youtube/websub and respects WEB_DASHBOARD=false', async () => {
    const uc = 'UC' + 'a'.repeat(22)
    process.env.YOUTUBE_WEBSUB_URL = 'https://robo-police.wax100.io'
    process.env.YOUTUBE_WEBSUB_SECRET = 'secret'
    process.env.YOUTUBE_API_KEY = 'key'

    const topic = encodeURIComponent(websub.topicOf(uc))
    const vt = websub.verifyTokenOf(uc, 'secret')
    const unverified = await rawRequest(baseUrl, `/youtube/websub?hub.mode=subscribe&hub.topic=${topic}&hub.challenge=xyz`)
    assert.equal(unverified.status, 404)

    const challenge = await rawRequest(baseUrl, `/youtube/websub?hub.mode=subscribe&hub.topic=${topic}&hub.challenge=xyz&vt=${vt}`)
    assert.equal(challenge.status, 200)
    assert.equal(challenge.text, 'xyz')

    process.env.WEB_DASHBOARD = 'false'
    assert.equal((await rawRequest(baseUrl, '/')).status, 404)
    assert.equal((await rawRequest(baseUrl, '/api/guilds')).status, 404)
    assert.equal((await rawRequest(baseUrl, '/healthz')).status, 200)
    assert.equal((await rawRequest(baseUrl, `/youtube/websub?hub.mode=subscribe&hub.topic=${topic}&hub.challenge=still-ok&vt=${vt}`)).status, 200)
  })

  test('cacheGuild safely returns null when invoked in master process without global.bot', async () => {
    const origBot = global.bot
    global.bot = undefined
    try {
      const cacheGuild = require('../../src/bot/utils/cacheGuild')
      assert.equal(await cacheGuild('100'), null)
    } finally {
      global.bot = origBot
    }
  })

  test('migration 071_alt_alert_reviews.sql defines comments for all added columns and v_alt_alerts', () => {
    const sql = fs.readFileSync(path.resolve(__dirname, '../../src/db/migrations/071_alt_alert_reviews.sql'), 'utf8')
    for (const col of ['review_status', 'review_note', 'reviewed_at']) {
      assert.match(sql, new RegExp(`COMMENT ON COLUMN alt_alerts\\.${col}\\b`))
      assert.match(sql, new RegExp(`COMMENT ON COLUMN v_alt_alerts\\.${col}\\b`))
    }
  })
})

describe('webDashboard Zenoh SSE & realtime endpoints', () => {
  const zenoh = require('../../src/miscellaneous/zenoh')

  function openSseAndCollect (baseUrl, reqPath, stopWhen) {
    return new Promise((resolve, reject) => {
      const target = new URL(baseUrl)
      let req = null
      const timer = setTimeout(() => {
        if (req) req.destroy()
        reject(new Error(`Timed out waiting for SSE data on ${reqPath}`))
      }, 2000)

      req = http.request({
        hostname: target.hostname,
        port: target.port,
        path: reqPath,
        method: 'GET',
        headers: { Accept: 'text/event-stream' }
      }, res => {
        let raw = ''
        const finish = () => {
          clearTimeout(timer)
          req.destroy()
          resolve({ status: res.statusCode, headers: res.headers, raw })
        }
        res.on('data', chunk => {
          raw += chunk.toString('utf8')
          if (stopWhen(raw)) finish()
        })
        res.on('end', finish)
      })
      req.on('error', err => {
        clearTimeout(timer)
        reject(err)
      })
      req.end()
    })
  }

  test('serves SSE snapshot, filters live rp-event by guildId, and exposes /api/realtime/status & /healthz', async () => {
    const hub = zenoh.createEventHub({ restUrl: 'http://127.0.0.1:1', pingIntervalMs: 0 })
    const server = webServer.createServer({
      queries: { getMeta: () => queries.getMeta() },
      zenohHub: hub
    })
    const baseUrl = await listen(server)
    try {
      const health = await rawRequest(baseUrl, '/healthz')
      assert.equal(health.status, 200)
      assert.equal(health.json.ok, true)
      assert.equal(health.json.zenoh.enabled, true)

      const rt = await rawRequest(baseUrl, '/api/realtime/status')
      assert.equal(rt.status, 200)
      assert.equal(rt.json.enabled, true)

      const ssePromise = openSseAndCollect(baseUrl, '/api/events/stream?guildId=100', raw => raw.includes('ev-gl'))
      await new Promise(resolve => setTimeout(resolve, 30))

      hub._handleUpstreamSample(JSON.stringify({
        key: 'robopolice/events/200/cross-ban',
        value: { id: 'ev-200', guildId: '200', kind: 'cross-ban', severity: 'high', title: 'skip me' }
      }))
      hub._handleUpstreamSample(JSON.stringify({
        key: 'robopolice/events/100/alt-alert',
        value: { id: 'ev-100', guildId: '100', kind: 'alt-alert', severity: 'high', title: 'match 100' }
      }))
      hub._handleUpstreamSample(JSON.stringify({
        key: 'robopolice/events/global/live',
        value: { id: 'ev-gl', guildId: 'global', kind: 'live', severity: 'info', title: 'global live' }
      }))

      const sse = await ssePromise
      assert.equal(sse.status, 200)
      assert.match(sse.headers['content-type'], /text\/event-stream/)
      assert.equal(sse.headers['x-accel-buffering'], 'no')
      assert.ok(sse.raw.includes('event: snapshot\n'))
      assert.ok(sse.raw.includes('ev-100'))
      assert.ok(sse.raw.includes('ev-gl'))
      assert.equal(sse.raw.includes('ev-200'), false)
    } finally {
      hub.stop()
      await close(server)
    }
  })

  test('returns clean disabled payload when Zenoh hub is not configured', async () => {
    const server = webServer.createServer({
      queries: { getMeta: () => queries.getMeta() }
    })
    const baseUrl = await listen(server)
    try {
      const rt = await rawRequest(baseUrl, '/api/realtime/status')
      assert.equal(rt.status, 200)
      assert.equal(rt.json.enabled, false)

      const sse = await openSseAndCollect(baseUrl, '/api/events/stream', raw => raw.includes('"enabled":false') && raw.includes('\n\n'))
      assert.equal(sse.status, 200)
      assert.match(sse.headers['content-type'], /text\/event-stream/)
      assert.ok(sse.raw.includes('event: snapshot\n'))
      assert.ok(sse.raw.includes('"enabled":false'))
    } finally {
      await close(server)
    }
  })

  test('settings forms avoid multi-input <label> focus hijacking, define disabled/grid CSS, and support editing existing tag rules', () => {
    const html = fs.readFileSync(path.join(webServer.PUBLIC_DIR, 'index.html'), 'utf8')
    const appJs = fs.readFileSync(path.join(webServer.PUBLIC_DIR, 'app.js'), 'utf8')
    const css = fs.readFileSync(path.join(webServer.PUBLIC_DIR, 'styles.css'), 'utf8')

    assert.equal(appJs.includes('<label class="field-group">'), false, 'field-group wrappers must use <div> so multi-input pairs do not hijack focus')
    assert.ok(appJs.includes('data-edit-tagrule='), 'existing Server Tag rules must expose an Edit button')
    assert.ok(appJs.includes('tagrule-edit-banner'), 'editing a Server Tag rule must display edit-mode banner')
    assert.ok(css.includes('.text-input:disabled'), 'disabled inputs must have explicit visual styling')
    assert.ok(css.includes('.field-group') && css.includes('.range-inputs'), 'form grid and range inputs must be styled to avoid column overlap')

    // Message search & word purge UI assertions
    assert.ok(html.includes('id="nav-messages"') && html.includes('id="confirm-modal"'), 'index.html must expose messages nav item and confirm modal')
    assert.ok(appJs.includes('function highlightSnippet') && appJs.includes('/api/messages/delete') && appJs.includes('/api/messages/purge'), 'app.js must implement keyword highlighting and message delete/purge flows')
    assert.ok(appJs.includes('function bindClearableSearch') && appJs.includes('AbortController') && appJs.includes('msg-empty-reset-btn') && appJs.includes('msg-include-live'), 'app.js must auto-reset cleared searches, abort stale requests, and support live history search')
    assert.ok(appJs.includes('data-drawer-delete-msg=') && appJs.includes('data-profile-delete-msg='), 'alert and profile drawers must expose message delete buttons')
    assert.ok(css.includes('.confirm-modal') && css.includes('.search-hit') && css.includes('.msg-action-bar'), 'styles.css must style confirm modal, search hits, and action bar')
    assert.equal(css.includes('var(--radius);'), false, 'confirm-modal must not reference undefined --radius custom property')
    assert.equal(css.includes('var(--shadow);'), false, 'confirm-modal must not reference undefined --shadow custom property')

    // Channel message sender UI assertions
    assert.ok(html.includes('id="nav-send"'), 'index.html must expose send nav item')
    assert.ok(appJs.includes('async function renderSendPage') && appJs.includes('/api/messages/send') && appJs.includes('function parseDiscordMessageLink') && appJs.includes('data-reply-msg='), 'app.js must implement channel message sender view and reply handoff')
    assert.ok(css.includes('.discord-preview-card') && css.includes('.send-options-grid') && css.includes('.send-embed-box'), 'styles.css must style message sender form and Discord preview card')

    // Omikuji reset UI assertions
    assert.ok(appJs.includes('id="omikuji-panel"') && appJs.includes('data-reset-omikuji-user=') && appJs.includes('omikuji-reset-all-btn') && appJs.includes('/omikuji'), 'app.js must expose omikuji list and reset controls in settings')

    // Discord-style speaker & message UI assertions
    assert.ok(
      appJs.includes('function discordAuthorHtml') &&
      appJs.includes('function discordMessageCardHtml') &&
      appJs.includes('function initAvatarFallbackHandler') &&
      appJs.includes('discordDefaultAvatarUrl'),
      'app.js must implement Discord-style speaker cells, message cards, and CSP-safe avatar fallback'
    )
    assert.ok(
      css.includes('.discord-author') &&
      css.includes('.discord-msg-card') &&
      css.includes('.discord-preview-row') &&
      css.includes('.avatar-lg'),
      'styles.css must style Discord-style speaker cells, message cards, and avatar sizes'
    )
  })

  test('returns HTTP 504 with actionable message when a DB query hits statement_timeout (57014)', async () => {
    const server = webServer.createServer({
      apiHandler: createApiHandler({
        queries: {
          searchMessages: async () => {
            const err = new Error('canceling statement due to statement timeout')
            err.code = '57014'
            throw err
          }
        }
      })
    })
    const baseUrl = await listen(server)
    try {
      const res = await rawRequest(baseUrl, '/api/messages?q=%E3%83%AD%E3%83%AA')
      assert.equal(res.status, 504)
      assert.match(res.json.error, /タイムアウト/)
    } finally {
      await close(server)
    }
  })
})
