const { test, describe } = require('node:test')
const assert = require('node:assert/strict')
require('../helpers/fakes')

const discordSender = require('../../src/web/discordSender')
const queries = require('../../src/web/queries')
const pool = require('../../src/db/clients/postgres')

const G1 = '100000000000000001'
const G2 = '100000000000000002'
const CH1 = '200000000000000001'
const CH2 = '200000000000000002'
const MSG1 = '300000000000000001'
const MSG2 = '300000000000000002'

function mockResponse (status, jsonData, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: name => headers[String(name).toLowerCase()] ?? null
    },
    json: async () => jsonData
  }
}

describe('discordSender validation & payload building', () => {
  test('parseEmbedColor accepts #RRGGBB, RRGGBB, integers, and rejects invalid inputs', () => {
    assert.deepEqual(discordSender.parseEmbedColor('#14b8a6'), { value: 0x14b8a6 })
    assert.deepEqual(discordSender.parseEmbedColor('ff00aa'), { value: 0xff00aa })
    assert.deepEqual(discordSender.parseEmbedColor(0x00ff00), { value: 0x00ff00 })
    assert.deepEqual(discordSender.parseEmbedColor(''), { value: null })
    assert.ok(discordSender.parseEmbedColor('#xyz123').error)
    assert.ok(discordSender.parseEmbedColor(0x1000000).error)
  })

  test('validateSendInput enforces Discord limits, URL safety, and safe-by-default allowed_mentions', () => {
    assert.equal(discordSender.validateSendInput({ guildID: 'bad', channelID: CH1, content: 'hi' }).status, 400)
    assert.equal(discordSender.validateSendInput({ guildID: G1, channelID: 'bad', content: 'hi' }).status, 400)
    assert.equal(discordSender.validateSendInput({ guildID: G1, channelID: CH1, content: '   ' }).status, 400)
    assert.equal(discordSender.validateSendInput({ guildID: G1, channelID: CH1, content: 'a'.repeat(2001) }).status, 400)
    assert.equal(discordSender.validateSendInput({ guildID: G1, channelID: CH1, content: 'hi', replyToMessageId: 'not-an-id' }).status, 400)
    assert.equal(discordSender.validateSendInput({
      guildID: G1,
      channelID: CH1,
      embed: { title: 'x', url: 'javascript:alert(1)' }
    }).status, 400)
    assert.equal(discordSender.validateSendInput({
      guildID: G1,
      channelID: CH1,
      embed: { footer: 'footer only' }
    }).status, 400)

    const basic = discordSender.validateSendInput({
      guildID: G1,
      channelID: CH1,
      content: '@everyone テスト送信'
    })
    assert.equal(basic.error, undefined)
    assert.deepEqual(basic.value.discordPayload, {
      allowed_mentions: { parse: [] },
      content: '@everyone テスト送信'
    })

    const full = discordSender.validateSendInput({
      guildID: G1,
      channelID: CH1,
      content: '',
      embed: {
        title: 'お知らせ',
        description: 'メンテナンス案内',
        color: '#14b8a6',
        url: 'https://example.com/notice',
        footer: '運営'
      },
      replyToMessageId: MSG1,
      allowMentions: { users: true, roles: true, everyone: true },
      pingRepliedUser: true,
      suppressNotifications: true,
      suppressEmbeds: true
    })
    assert.equal(full.error, undefined)
    assert.deepEqual(full.value.discordPayload, {
      allowed_mentions: { parse: ['users', 'roles', 'everyone'], replied_user: true },
      embeds: [{
        title: 'お知らせ',
        description: 'メンテナンス案内',
        url: 'https://example.com/notice',
        color: 0x14b8a6,
        footer: { text: '運営' }
      }],
      message_reference: {
        message_id: MSG1,
        channel_id: CH1,
        guild_id: G1,
        fail_if_not_exists: true
      },
      flags: discordSender.FLAG_SUPPRESS_EMBEDS | discordSender.FLAG_SUPPRESS_NOTIFICATIONS
    })
  })
})

describe('discordSender REST channel listing & message delivery', () => {
  test('listPostableChannelsRest groups categories, filters non-postable types, and includes active non-archived threads', async () => {
    const requests = []
    const fetchImpl = async url => {
      requests.push(url)
      if (url.endsWith(`/guilds/${G1}/channels`)) {
        return mockResponse(200, [
          { id: 'cat2', type: 4, name: '雑談', position: 2 },
          { id: 'cat1', type: 4, name: '運営', position: 0 },
          { id: 'ch_forum', type: 15, name: 'forum', parent_id: 'cat1', position: 0 },
          { id: 'ch_chat', type: 0, name: 'general', parent_id: 'cat2', position: 1, topic: '雑談チャンネル' },
          { id: 'ch_news', type: 5, name: 'announcements', parent_id: 'cat1', position: 0 },
          { id: 'ch_voice', type: 2, name: 'vc-1', parent_id: 'cat2', position: 0 },
          { id: 'ch_nocat', type: 0, name: 'welcome', parent_id: null, position: 0 }
        ])
      }
      if (url.endsWith(`/guilds/${G1}/threads/active`)) {
        return mockResponse(200, {
          threads: [
            { id: 'th_open', type: 11, name: 'イベント相談', parent_id: 'ch_chat', thread_metadata: { archived: false } },
            { id: 'th_arch', type: 11, name: '終了スレッド', parent_id: 'ch_chat', thread_metadata: { archived: true } }
          ]
        })
      }
      return mockResponse(404, {})
    }

    const res = await discordSender.listPostableChannelsRest({ guildID: G1, token: 'tok', fetchImpl })
    assert.equal(res.error, undefined)
    assert.equal(requests.length, 2)
    assert.deepEqual(res.items.map(c => c.id), ['ch_nocat', 'ch_news', 'ch_chat', 'ch_voice', 'th_open'])
    assert.equal(res.items[1].category_name, '運営')
    assert.equal(res.items[2].topic, '雑談チャンネル')
    assert.equal(res.items[4].is_thread, true)
    assert.equal(res.items[4].parent_name, 'general')
  })

  test('sendChannelMessageRest verifies guild ownership and channel type before posting, and retries 429', async () => {
    const valid = discordSender.validateSendInput({ guildID: G1, channelID: CH1, content: 'hello' }).value

    // Cross-guild channel must be rejected with 409 and never call POST
    let postCalled = false
    const crossGuildRes = await discordSender.sendChannelMessageRest({
      guildID: G1,
      channelID: CH1,
      discordPayload: valid.discordPayload,
      token: 'tok',
      fetchImpl: async (url, init) => {
        if (init.method === 'POST') postCalled = true
        return mockResponse(200, { id: CH1, guild_id: G2, type: 0, name: 'other-guild' })
      }
    })
    assert.equal(crossGuildRes.status, 409)
    assert.equal(postCalled, false)

    // Non-postable forum/category channel must be rejected with 400 and never call POST
    const forumRes = await discordSender.sendChannelMessageRest({
      guildID: G1,
      channelID: CH1,
      discordPayload: valid.discordPayload,
      token: 'tok',
      fetchImpl: async (url, init) => {
        if (init.method === 'POST') postCalled = true
        return mockResponse(200, { id: CH1, guild_id: G1, type: 15, name: 'my-forum' })
      }
    })
    assert.equal(forumRes.status, 400)
    assert.equal(postCalled, false)

    // Missing permission on POST returns 403
    const forbiddenRes = await discordSender.sendChannelMessageRest({
      guildID: G1,
      channelID: CH1,
      discordPayload: valid.discordPayload,
      token: 'tok',
      fetchImpl: async (_url, init) => init.method === 'GET'
        ? mockResponse(200, { id: CH1, guild_id: G1, type: 0, name: 'locked' })
        : mockResponse(403, { code: 50013, message: 'Missing Permissions' })
    })
    assert.equal(forbiddenRes.status, 403)
    assert.match(forbiddenRes.error, /権限がありません/)

    // HTTP 429 retries and succeeds
    let postAttempts = 0
    const waits = []
    const okRes = await discordSender.sendChannelMessageRest({
      guildID: G1,
      channelID: CH1,
      discordPayload: valid.discordPayload,
      token: 'tok',
      wait: async ms => { waits.push(ms) },
      fetchImpl: async (url, init) => {
        if (init.method === 'GET') {
          assert.match(url, new RegExp(`/channels/${CH1}$`))
          return mockResponse(200, { id: CH1, guild_id: G1, type: 0, name: 'announcements' })
        }
        postAttempts++
        if (postAttempts === 1) return mockResponse(429, { retry_after: 0.5 })
        const sentBody = JSON.parse(init.body)
        assert.deepEqual(sentBody.allowed_mentions, { parse: [] })
        return mockResponse(200, {
          id: MSG2,
          channel_id: CH1,
          content: sentBody.content,
          embeds: [],
          timestamp: '2026-12-31T12:00:00.000Z'
        })
      }
    })
    assert.equal(okRes.error, undefined)
    assert.equal(postAttempts, 2)
    assert.deepEqual(waits, [500])
    assert.equal(okRes.data.id, MSG2)
    assert.equal(okRes.data.channelName, 'announcements')
    assert.equal(okRes.data.jumpUrl, `https://discord.com/channels/${G1}/${CH1}/${MSG2}`)
  })
})

describe('queries.sendChannelMessage & live listChannels integration', () => {
  test('queries.sendChannelMessage rejects unknown guilds, sends for known guilds, and upserts channel', async t => {
    const sqlCalls = []
    t.mock.method(pool, 'query', async (sql, params) => {
      sqlCalls.push([sql, params])
      if (/SELECT id FROM guilds/.test(sql)) {
        return { rows: params[0] === G1 ? [{ id: G1 }] : [] }
      }
      return { rows: [] }
    })

    const fetchImpl = async (_url, init) => init.method === 'GET'
      ? mockResponse(200, { id: CH2, guild_id: G1, type: 0, name: 'notices' })
      : mockResponse(200, { id: MSG2, channel_id: CH2, content: 'テスト通知', embeds: [], timestamp: '2026-12-31T12:00:00.000Z' })

    const unknownGuild = await queries.sendChannelMessage({
      guildID: G2,
      channelID: CH2,
      content: 'テスト通知',
      fetchImpl,
      token: 'tok'
    })
    assert.equal(unknownGuild.status, 404)

    const ok = await queries.sendChannelMessage({
      guildID: G1,
      channelID: CH2,
      content: 'テスト通知',
      operator: 'cf:ops@wax100.io',
      fetchImpl,
      token: 'tok'
    })
    assert.equal(ok.error, undefined)
    assert.equal(ok.data.id, MSG2)
    assert.equal(ok.data.channelName, 'notices')
    assert.equal(ok.data.operator, 'cf:ops@wax100.io')
    assert.ok(sqlCalls.some(([sql]) => /INSERT INTO discord_channels/.test(sql)))
  })

  test('queries.listChannels with live=true merges DB ignored flags and falls back to DB on REST failure', async t => {
    t.mock.method(pool, 'query', async sql => {
      if (/SELECT id, guild_id, name, ignored/.test(sql)) {
        return { rows: [{ id: CH1, guild_id: G1, name: 'general', ignored: true }] }
      }
      if (/SELECT id FROM guilds/.test(sql)) {
        return { rows: [{ id: G1 }] }
      }
      return { rows: [] }
    })

    const liveItems = await queries.listChannels({
      guildID: G1,
      live: true,
      token: 'tok',
      fetchImpl: async url => url.endsWith('/channels')
        ? mockResponse(200, [
          { id: CH1, type: 0, name: 'general-renamed', position: 0 },
          { id: CH2, type: 5, name: 'news', position: 1 }
        ])
        : mockResponse(200, { threads: [] })
    })
    assert.equal(liveItems.length, 2)
    assert.equal(liveItems[0].id, CH1)
    assert.equal(liveItems[0].name, 'general-renamed')
    assert.equal(liveItems[0].ignored, true)
    assert.equal(liveItems[0].source, 'discord')
    assert.equal(liveItems[1].ignored, false)

    // Graceful DB fallback when Discord REST fails
    const fallbackItems = await queries.listChannels({
      guildID: G1,
      live: true,
      token: 'tok',
      fetchImpl: async () => mockResponse(500, { message: 'Discord down' })
    })
    assert.equal(fallbackItems.length, 1)
    assert.equal(fallbackItems[0].id, CH1)
    assert.equal(fallbackItems[0].source, 'db')
  })
})
