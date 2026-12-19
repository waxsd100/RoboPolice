const { test, describe } = require('node:test')
const assert = require('node:assert/strict')
require('../helpers/fakes')

const wordPurge = require('../../src/bot/modules/wordPurge')
const purgewordCmd = require('../../src/bot/slashcommands/purgeword')
const queries = require('../../src/web/queries')
const pool = require('../../src/db/clients/postgres')
const messageBatcher = require('../../src/db/messageBatcher')
const interactionEvents = require('../../src/bot/events/interactionCreate')

const DISCORD_EPOCH = 1420070400000n

function makeSnowflake (timestampMs, seq = 1n) {
  return (((BigInt(Math.floor(timestampMs)) - DISCORD_EPOCH) << 22n) | BigInt(seq)).toString()
}

function makeRes (status, body = null, headersObj = {}) {
  const lower = new Map(Object.entries(headersObj).map(([k, v]) => [k.toLowerCase(), String(v)]))
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: k => lower.get(String(k).toLowerCase()) ?? null },
    json: async () => body
  }
}

describe('wordPurge matching & helpers', () => {
  test('matchesWord handles contains, word (ASCII & Japanese), exact, and regex metacharacters', () => {
    assert.equal(wordPurge.matchesWord('Hello WORLD!', 'world', 'contains'), true)
    assert.equal(wordPurge.matchesWord('価格[100]+(税込)', '[100]+(税込)', 'contains'), true)
    assert.equal(wordPurge.matchesWord('hello', '', 'contains'), false)

    // Whole word: ASCII boundaries
    assert.equal(wordPurge.matchesWord('a cat sat here', 'cat', 'word'), true)
    assert.equal(wordPurge.matchesWord('Cat!', 'cat', 'word'), true)
    assert.equal(wordPurge.matchesWord('category catalog', 'cat', 'word'), false)
    assert.equal(wordPurge.matchesWord('wildcat_1', 'cat', 'word'), false)

    // Whole word: Japanese/Unicode boundaries
    assert.equal(wordPurge.matchesWord('これは「禁止」です', '禁止', 'word'), true)
    assert.equal(wordPurge.matchesWord('禁止 ワード', '禁止', 'word'), true)
    assert.equal(wordPurge.matchesWord('禁止事項を確認して', '禁止', 'word'), false)

    // Exact match
    assert.equal(wordPurge.matchesWord('  SpamLink  ', 'spamlink', 'exact'), true)
    assert.equal(wordPurge.matchesWord('SpamLink extra', 'spamlink', 'exact'), false)
  })

  test('isBulkDeleteEligible and summarizeTargets classify <14d vs >=14d snowflakes', () => {
    const now = Date.UTC(2026, 11, 17, 12, 0, 0)
    const recent1 = makeSnowflake(now - 60 * 1000, 1n)
    const recent2 = makeSnowflake(now - 2 * 24 * 60 * 60 * 1000, 2n)
    const old1 = makeSnowflake(now - 15 * 24 * 60 * 60 * 1000, 3n)

    assert.equal(wordPurge.isBulkDeleteEligible(recent1, now), true)
    assert.equal(wordPurge.isBulkDeleteEligible(old1, now), false)

    const summary = wordPurge.summarizeTargets([
      { id: recent1, channel_id: '100000000000000001', channel_name: 'general' },
      { id: recent2, channel_id: '100000000000000002', channel_name: 'chat' },
      { id: old1, channel_id: '100000000000000002', channel_name: 'chat' }
    ], now)
    assert.equal(summary.bulkEligibleCount, 2)
    assert.equal(summary.oldMessageCount, 1)
    assert.deepEqual(summary.channelBreakdown, [
      { channelID: '100000000000000002', channelName: 'chat', count: 2 },
      { channelID: '100000000000000001', channelName: 'general', count: 1 }
    ])
  })

  test('escapeLike escapes %, _, and \\ and encodeAuditReason URL-encodes safely', () => {
    assert.equal(wordPurge.escapeLike('100%_test\\x'), '100\\%\\_test\\\\x')
    const encoded = wordPurge.encodeAuditReason('禁止ワード削除\nテスト')
    assert.equal(encoded.includes('\n'), false)
    assert.equal(decodeURIComponent(encoded), '禁止ワード削除 テスト')
  })
})

describe('wordPurge.searchMatchingMessages', () => {
  test('escapes LIKE patterns, applies filters, and flushes batch when requested', async (t) => {
    const now = Date.UTC(2026, 11, 17, 12, 0, 0)
    const id1 = makeSnowflake(now - 1000, 1n)
    const sqlCalls = []
    let flushed = 0
    t.mock.method(messageBatcher, 'submitBatch', async () => { flushed++; return 0 })

    const fakePool = {
      async query (sql, params) {
        sqlCalls.push({ sql, params })
        if (sql.includes('SELECT count(*)')) return { rows: [{ total: 1 }] }
        return {
          rows: [{
            id: id1,
            guild_id: '111111111111111111',
            channel_id: '222222222222222222',
            channel_name: 'general',
            author_id: '333333333333333333',
            content: '50%_off deal',
            ts: new Date(now - 1000).toISOString()
          }]
        }
      }
    }

    const res = await wordPurge.searchMatchingMessages({
      guildID: '111111111111111111',
      word: '50%_off',
      channelID: '222222222222222222',
      authorID: '333333333333333333',
      days: 7,
      matchMode: 'contains',
      limit: 25,
      flushBatch: true,
      poolImpl: fakePool,
      now
    })

    assert.equal(flushed, 1)
    assert.equal(sqlCalls.length, 1, 'searchMatchingMessages must avoid separate full-table SELECT count(*)')
    assert.equal(sqlCalls[0].sql.includes('SELECT count(*)'), false)
    assert.ok(sqlCalls[0].sql.includes('WITH matched AS'), 'JOINs must be deferred after LIMIT via CTE')
    assert.ok(sqlCalls[0].sql.includes('robopolice_bigrams(m.content) @> robopolice_bigrams('))
    assert.equal(res.total, 1)
    assert.equal(res.hasMore, false)
    assert.equal(res.totalExact, true)
    assert.equal(res.truncated, false)
    assert.equal(res.items.length, 1)
    assert.ok(sqlCalls[0].params.includes('%50\\%\\_off%'))
    assert.ok(sqlCalls[0].params.includes(7))
    assert.equal(sqlCalls[0].params[sqlCalls[0].params.length - 2], 26, 'fetches limit + 1 rows to detect hasMore')
  })

  test('reports hasMore/totalExact=false when limit+1 rows return and omits bigram prefilter for 1-char terms', async () => {
    const now = Date.UTC(2026, 11, 17, 12, 0, 0)
    const sqlCalls = []
    const fakePool = {
      async query (sql, params) {
        sqlCalls.push({ sql, params })
        return {
          rows: [
            { id: makeSnowflake(now - 1000, 1n), guild_id: '111111111111111111', channel_id: '222222222222222222', content: '草1', ts: new Date(now - 1000).toISOString() },
            { id: makeSnowflake(now - 2000, 2n), guild_id: '111111111111111111', channel_id: '222222222222222222', content: '草2', ts: new Date(now - 2000).toISOString() },
            { id: makeSnowflake(now - 3000, 3n), guild_id: '111111111111111111', channel_id: '222222222222222222', content: '草3', ts: new Date(now - 3000).toISOString() }
          ]
        }
      }
    }

    const res = await wordPurge.searchMatchingMessages({
      guildID: '111111111111111111',
      word: '草',
      limit: 2,
      poolImpl: fakePool,
      now
    })
    assert.equal(sqlCalls.length, 1)
    assert.equal(sqlCalls[0].sql.includes('robopolice_bigrams'), false, '1-char query skips empty bigram array predicate')
    assert.equal(res.items.length, 2)
    assert.equal(res.total, 2)
    assert.equal(res.hasMore, true)
    assert.equal(res.totalExact, false)
    assert.equal(res.truncated, true)

    // Verify exact mode uses robopolice_bigrams for >=2-char queries (e.g. 2-char Japanese)
    const exactParams = []
    const exactSql = wordPurge.buildStoredContentPredicate('m.content', 'ロリ', 'exact', exactParams)
    assert.ok(exactSql.includes('robopolice_bigrams(m.content) @> robopolice_bigrams($1)'))
    assert.ok(exactSql.includes('lower(btrim(m.content)) = lower($1)'))
    assert.deepEqual(exactParams, ['ロリ'])

    // While the GIN index is still building in the background, useBigrams=false falls back cleanly
    const plainParams = []
    const plainSql = wordPurge.buildStoredContentPredicate('m.content', 'ロリ', 'contains', plainParams, { useBigrams: false })
    assert.equal(plainSql.includes('robopolice_bigrams'), false)
    assert.ok(plainSql.includes('ILIKE $1'))
    assert.deepEqual(plainParams, ['%ロリ%'])
  })

  test('searchIndexes prioritizes B-tree and C-speed GIN indexes (pg_bigm/pg_trgm), drops invalid indexes, and caches readiness', async () => {
    const searchIndexes = require('../../src/db/searchIndexes')
    searchIndexes.resetCacheForTest()

    const executed = []
    const fakeClient = {
      connectionParameters: { query_timeout: 45000 },
      async query (sql, params) {
        executed.push({ sql, params })
        if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: true }] }
        if (sql.includes('FROM pg_extension')) {
          // Simulate Cloud SQL where pg_trgm is available (trusted) and pg_bigm is unavailable
          return { rows: params[0] === 'pg_trgm' ? [{ '?column?': 1 }] : [] }
        }
        if (sql.includes('FROM pg_class c')) {
          const idx = params[0]
          if (idx === 'alt_message_snapshots_event_ts') return { rows: [{ indisvalid: true, indisready: true }] }
          if (idx === 'messages_content_bigrams') return { rows: [{ indisvalid: false, indisready: false }] }
          return { rows: [] }
        }
        return { rows: [] }
      },
      release () {}
    }
    const fakePool = {
      async getPostgresClient () { return fakeClient },
      async query () { return { rows: [] } }
    }

    const res = await searchIndexes.ensureSearchIndexes({ poolImpl: fakePool })
    assert.equal(res.acquired, true)
    assert.equal(res.hasPgBigm, false)
    assert.equal(res.hasPgTrgm, true)
    assert.deepEqual(res.skipped, ['alt_message_snapshots_event_ts'])
    assert.deepEqual(res.built, [
      'messages_guild_ts',
      'messages_content_trgm',
      'alt_message_snapshots_content_trgm',
      'alt_message_snapshots_content_bigrams',
      'messages_content_bigrams'
    ])
    assert.equal(executed.some(e => e.sql === 'BEGIN'), false, 'CONCURRENTLY must never run inside BEGIN/COMMIT')
    assert.ok(executed.some(e => e.sql.includes("maintenance_work_mem = '128MB'")))
    assert.ok(executed.some(e => e.sql.includes('DROP INDEX CONCURRENTLY IF EXISTS "messages_content_bigrams"')))
    assert.ok(executed.some(e => e.sql.includes('CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_content_trgm')))
    assert.ok(executed.some(e => e.sql === 'ANALYZE messages'))
    assert.equal(fakeClient.connectionParameters.query_timeout, 45000, 'restores query_timeout on release')

    // Readiness cache is now true without hitting DB again
    assert.equal(await searchIndexes.isBigramIndexReady('messages', { poolImpl: fakePool }), true)

    // Verify pg_bigm and trgm predicate generation
    const bigmParams = []
    const bigmSql = wordPurge.buildStoredContentPredicate('m.content', 'ロリ', 'contains', bigmParams, { indexMode: 'pg_bigm' })
    assert.equal(bigmSql, 'lower(m.content) LIKE lower($1)')
    assert.deepEqual(bigmParams, ['%ロリ%'])

    const trgmExactParams = []
    const trgmExactSql = wordPurge.buildStoredContentPredicate('m.content', 'スパム', 'exact', trgmExactParams, { indexMode: 'trgm' })
    assert.ok(trgmExactSql.includes('ILIKE $1') && trgmExactSql.includes('lower(btrim(m.content)) = lower($2)'))
    assert.deepEqual(trgmExactParams, ['%スパム%', 'スパム'])

    searchIndexes.resetCacheForTest()
  })

  test('queries.searchMessages falls back to recent indexed windows (90d) instead of 504 when unindexed full scan times out', async (t) => {
    const searchIndexes = require('../../src/db/searchIndexes')
    searchIndexes.resetCacheForTest()
    t.mock.method(searchIndexes, 'getTextIndexMode', async () => 'none')
    t.mock.method(searchIndexes, 'getSearchIndexStatus', async () => ({
      mode: 'none',
      ready: false,
      trgmReady: false,
      guildTsReady: true,
      building: true,
      buildingIndex: 'messages_content_trgm',
      phase: 'building index',
      progressPct: 42
    }))

    const attempts = []
    t.mock.method(pool, 'inTransaction', async work => {
      const fakeClient = {
        async query (sql, params) {
          if (sql.startsWith('SET LOCAL statement_timeout')) return { rows: [] }
          attempts.push({ sql, params })
          // First attempt (all-time, no INTERVAL '1 day') times out with 57014
          if (!sql.includes("INTERVAL '1 day'")) {
            const err = new Error('canceling statement due to statement timeout')
            err.code = '57014'
            throw err
          }
          return {
            rows: [{
              id: '400000000000000099',
              guild_id: '111111111111111111',
              guild_name: 'メイン',
              channel_id: '222222222222222222',
              channel_name: 'general',
              author_id: '333333333333333333',
              content: 'ロリ発言テスト',
              ts: new Date().toISOString(),
              attachment_urls: []
            }]
          }
        }
      }
      return work(fakeClient)
    })

    const res = await queries.searchMessages({ guildID: '111111111111111111', q: 'ロリ' })
    assert.equal(attempts.length, 2)
    assert.equal(res.fallbackDays, 90)
    assert.equal(res.items.length, 1)
    assert.equal(res.searchIndex.building, true)
    assert.equal(res.searchIndex.progressPct, 42)
    searchIndexes.resetCacheForTest()
  })

  test('post-filters whole-word matches and merges deduplicated liveChannel messages', async () => {
    const now = Date.UTC(2026, 11, 17, 12, 0, 0)
    const idDbMatch = makeSnowflake(now - 5000, 1n)
    const idDbNonWord = makeSnowflake(now - 4000, 2n)
    const idLiveNew = makeSnowflake(now - 1000, 3n)

    const fakePool = {
      async query () {
        return {
          rows: [
            { id: idDbMatch, guild_id: '111111111111111111', channel_id: '222222222222222222', content: 'this cat is cute', ts: new Date(now - 5000).toISOString() },
            { id: idDbNonWord, guild_id: '111111111111111111', channel_id: '222222222222222222', content: 'category list', ts: new Date(now - 4000).toISOString() }
          ]
        }
      }
    }

    const fakeLiveChannel = {
      id: '222222222222222222',
      name: 'general',
      async getMessages () {
        return [
          { id: idLiveNew, content: 'another cat!', timestamp: now - 1000, author: { id: '333333333333333333', username: 'alice' } },
          { id: idDbMatch, content: 'this cat is cute', timestamp: now - 5000, author: { id: '333333333333333333', username: 'alice' } },
          { id: makeSnowflake(now - 2000, 4n), content: 'catalog only', timestamp: now - 2000, author: { id: '333333333333333333', username: 'alice' } }
        ]
      }
    }

    const res = await wordPurge.searchMatchingMessages({
      guildID: '111111111111111111',
      word: 'cat',
      channelID: '222222222222222222',
      matchMode: 'word',
      liveChannel: fakeLiveChannel,
      poolImpl: fakePool,
      now
    })

    assert.equal(res.liveScanned, true)
    assert.equal(res.total, 2)
    assert.deepEqual(res.items.map(i => i.id), [idLiveNew, idDbMatch])
  })
})

describe('wordPurge.deleteMessagesFromDiscord', () => {
  test('uses bulk-delete for >=2 recent messages, single-delete for >=14d messages, snapshots before DB cleanup', async () => {
    const now = Date.UTC(2026, 11, 17, 12, 0, 0)
    const chA = '100000000000000001'
    const chB = '100000000000000002'
    const r1 = makeSnowflake(now - 60000, 1n)
    const r2 = makeSnowflake(now - 120000, 2n)
    const old1 = makeSnowflake(now - 20 * 24 * 60 * 60 * 1000, 3n)
    const singleRecent = makeSnowflake(now - 30000, 4n)

    const requests = []
    const order = []
    const fetchImpl = async (url, opts) => {
      requests.push({ url, method: opts.method, headers: opts.headers, body: opts.body ? JSON.parse(opts.body) : null })
      return makeRes(204)
    }
    const altDBImpl = {
      async snapshotMessagesBeforeDelete (ids, meta) {
        order.push(['snapshot', ids, meta])
      }
    }
    const deleteDBImpl = {
      async deleteMessages (ids) {
        order.push(['deleteDB', ids])
      }
    }

    const res = await wordPurge.deleteMessagesFromDiscord({
      guildID: '900000000000000001',
      targets: [
        { id: r1, channel_id: chA },
        { id: r2, channel_id: chA },
        { id: old1, channel_id: chA },
        { id: singleRecent, channel_id: chB }
      ],
      word: 'spam',
      reason: 'purge spam',
      moderatorID: '700000000000000001',
      token: 'fake-bot-token',
      fetchImpl,
      wait: async () => {},
      altDBImpl,
      deleteDBImpl,
      now
    })

    assert.equal(res.deleted, 4)
    assert.equal(res.alreadyDeleted, 0)
    assert.equal(res.missingPermission, 0)
    assert.equal(res.failed, 0)

    // 1 bulk-delete for [r1, r2] on chA, 1 single delete for old1 on chA, 1 single delete for singleRecent on chB
    assert.equal(requests.length, 3)
    assert.equal(requests[0].method, 'POST')
    assert.ok(requests[0].url.endsWith(`/channels/${chA}/messages/bulk-delete`))
    assert.deepEqual(requests[0].body, { messages: [r1, r2] })
    assert.equal(requests[0].headers['X-Audit-Log-Reason'], 'purge%20spam')
    assert.equal(requests[1].method, 'DELETE')
    assert.ok(requests[1].url.endsWith(`/channels/${chA}/messages/${old1}`))
    assert.equal(requests[2].method, 'DELETE')
    assert.ok(requests[2].url.endsWith(`/channels/${chB}/messages/${singleRecent}`))

    // Snapshot must run strictly before deleteMessages
    assert.equal(order.length, 2)
    assert.equal(order[0][0], 'snapshot')
    assert.deepEqual(order[0][1], [r1, r2, old1, singleRecent])
    assert.deepEqual(order[0][2], { deletedBy: 'purge', moderatorID: '700000000000000001' })
    assert.equal(order[1][0], 'deleteDB')
    assert.deepEqual(order[1][1], [r1, r2, old1, singleRecent])
  })

  test('falls back to individual delete on bulk 400 (50034), handles 404 alreadyDeleted, 403 short-circuit, and 429 retry', async () => {
    const now = Date.UTC(2026, 11, 17, 12, 0, 0)
    const chFallback = '100000000000000011'
    const chForbidden = '100000000000000022'
    const m1 = makeSnowflake(now - 1000, 1n)
    const m2 = makeSnowflake(now - 2000, 2n)
    const f1 = makeSnowflake(now - 15 * 24 * 60 * 60 * 1000, 3n)
    const f2 = makeSnowflake(now - 16 * 24 * 60 * 60 * 1000, 4n)

    let m1Attempts = 0
    const waited = []
    const urls = []
    const fetchImpl = async (url, opts) => {
      urls.push(`${opts.method} ${url}`)
      if (url.endsWith(`/channels/${chFallback}/messages/bulk-delete`)) {
        return makeRes(400, { code: 50034, message: 'Message too old for bulk delete' })
      }
      if (url.endsWith(`/channels/${chFallback}/messages/${m1}`)) {
        m1Attempts++
        if (m1Attempts === 1) return makeRes(429, { retry_after: 0.5 })
        return makeRes(204)
      }
      if (url.endsWith(`/channels/${chFallback}/messages/${m2}`)) {
        return makeRes(404, { code: 10008, message: 'Unknown Message' })
      }
      if (url.endsWith(`/channels/${chForbidden}/messages/${f1}`)) {
        return makeRes(403, { code: 50013, message: 'Missing Permissions' })
      }
      throw new Error(`Unexpected request: ${opts.method} ${url}`)
    }

    const snapIds = []
    const cleanedIds = []
    const res = await wordPurge.deleteMessagesFromDiscord({
      guildID: '900000000000000001',
      targets: [
        { id: m1, channel_id: chFallback },
        { id: m2, channel_id: chFallback },
        { id: f1, channel_id: chForbidden },
        { id: f2, channel_id: chForbidden }
      ],
      token: 'fake-bot-token',
      fetchImpl,
      wait: async ms => { waited.push(ms) },
      altDBImpl: { async snapshotMessagesBeforeDelete (ids) { snapIds.push(...ids) } },
      deleteDBImpl: { async deleteMessages (ids) { cleanedIds.push(...ids) } },
      now
    })

    assert.equal(res.deleted, 1)
    assert.equal(res.alreadyDeleted, 1)
    assert.equal(res.missingPermission, 2)
    assert.equal(res.failed, 0)
    assert.deepEqual(waited, [500])
    // f2 must NOT have been requested after f1 returned 403
    assert.equal(urls.some(u => u.includes(f2)), false)
    // Only newly deleted message is snapshotted, while both deleted + alreadyDeleted are cleaned from messages table
    assert.deepEqual(snapIds, [m1])
    assert.deepEqual(cleanedIds, [m1, m2])
    // Targets that failed with 403 must be unmarked from botDeleteRegistry so future self-deletes aren't misattributed
    const botDeleteRegistry = require('../../src/bot/utils/botDeleteRegistry')
    assert.equal(botDeleteRegistry.isBotDeleted(f1), false)
    assert.equal(botDeleteRegistry.isBotDeleted(f2), false)
    botDeleteRegistry.reset()
  })

  test('throws 503 when neither BOT_TOKEN nor bot transport is available', async () => {
    const now = Date.UTC(2026, 11, 17, 12, 0, 0)
    await assert.rejects(
      () => wordPurge.deleteMessagesFromDiscord({
        targets: [{ id: makeSnowflake(now - 1000, 1n), channel_id: '100000000000000001' }],
        token: '',
        bot: null
      }),
      err => err.status === 503
    )
  })
})

describe('/purgeword slash command handler', () => {
  function makeGuildAndInteraction ({ locale = 'ja', options = [], memberPerms = { manageMessages: true }, chPermsById = {} } = {}) {
    const channels = new Map()
    for (const [id, cfg] of Object.entries(chPermsById)) {
      channels.set(id, {
        id,
        name: cfg.name || `ch-${id}`,
        permissionsOf: target => {
          const targetId = typeof target === 'string' ? target : (target?.user?.id || target?.id)
          const map = targetId === 'BOT' ? (cfg.botPerms || { manageMessages: true, viewChannel: true }) : (cfg.userPerms || { manageMessages: true, viewChannel: true })
          return { json: map, has: k => Boolean(map[k]) }
        },
        getMessages: cfg.getMessages || (async () => [])
      })
    }
    const guild = { id: '900000000000000001', ownerID: '999999999999999999', channels, threads: new Map(), roles: new Map() }
    global.bot = {
      user: { id: 'BOT', username: 'RoboPolice', discriminator: '0', avatarURL: 'https://example.com/a.png', dynamicAvatarURL: () => 'https://example.com/a.png' },
      guilds: new Map([[guild.id, guild]]),
      getChannel: id => channels.get(id)
    }

    const replies = []
    let deferred = false
    const interaction = {
      locale,
      guildID: guild.id,
      channel: { id: Object.keys(chPermsById)[0] || '100000000000000001' },
      member: {
        id: '500000000000000001',
        user: { id: '500000000000000001', username: 'moduser' },
        roles: [],
        permissions: { json: memberPerms, has: k => Boolean(memberPerms[k]) }
      },
      data: { options },
      defer: async () => { deferred = true },
      createMessage: async payload => { replies.push({ type: 'create', payload }) },
      editOriginalMessage: async payload => { replies.push({ type: 'edit', payload }) }
    }
    return { guild, interaction, replies, getDeferred: () => deferred }
  }

  test('rejects empty word and blocks unauthorized channel access', async () => {
    const { interaction, replies } = makeGuildAndInteraction({
      options: [{ name: 'word', value: '   ' }]
    })
    await purgewordCmd.func(interaction)
    assert.equal(replies.length, 1)
    assert.match(replies[0].payload.content, /1〜100 文字/)

    const blocked = makeGuildAndInteraction({
      locale: 'en-US',
      options: [
        { name: 'word', value: 'badword' },
        { name: 'channel', value: '100000000000000099' }
      ],
      chPermsById: {
        '100000000000000099': { userPerms: { viewChannel: true, manageMessages: false } }
      }
    })
    await purgewordCmd.func(blocked.interaction)
    assert.equal(blocked.replies.length, 1)
    assert.match(blocked.replies[0].payload.content, /do not have permission/i)
  })

  test('dry_run shows preview without buttons and filters out channels user cannot moderate', async (t) => {
    const now = Date.UTC(2026, 11, 17, 12, 0, 0)
    const chAllowed = '100000000000000001'
    const chDenied = '100000000000000002'

    t.mock.method(pool, 'query', async () => ({ rows: [{ '?column?': 1 }] }))
    let deleteCalled = false
    t.mock.method(wordPurge, 'searchMatchingMessages', async () => ({
      word: 'spoiler',
      matchMode: 'contains',
      total: 2,
      items: [
        { id: makeSnowflake(now - 5000, 1n), channel_id: chAllowed, author_id: '300000000000000001', content: 'spoiler alert!', ts: new Date(now - 5000).toISOString() },
        { id: makeSnowflake(now - 4000, 2n), channel_id: chDenied, author_id: '300000000000000002', content: 'secret spoiler', ts: new Date(now - 4000).toISOString() }
      ],
      truncated: false,
      channelBreakdown: [],
      bulkEligibleCount: 2,
      oldMessageCount: 0,
      liveScanned: false
    }))
    t.mock.method(wordPurge, 'deleteMessagesFromDiscord', async () => { deleteCalled = true })

    const { interaction, replies } = makeGuildAndInteraction({
      options: [
        { name: 'word', value: 'spoiler' },
        { name: 'dry_run', value: true }
      ],
      chPermsById: {
        [chAllowed]: { name: 'public', userPerms: { viewChannel: true, manageMessages: true } },
        [chDenied]: { name: 'staff-secret', userPerms: { viewChannel: false, manageMessages: false } }
      }
    })

    await purgewordCmd.func(interaction)
    assert.equal(deleteCalled, false)
    assert.equal(replies.length, 1)
    assert.deepEqual(replies[0].payload.components, [])
    const embed = replies[0].payload.embeds[0]
    assert.match(embed.title, /確認のみ/)
    assert.match(embed.description, /1 件/)
    assert.ok(embed.fields.some(f => f.value.includes('1 チャンネル分は除外')))
  })

  test('confirm button runs deletion and cancel button aborts without deleting', async (t) => {
    const now = Date.UTC(2026, 11, 17, 12, 0, 0)
    const chId = '100000000000000001'
    const msgId = makeSnowflake(now - 1000, 1n)

    t.mock.method(pool, 'query', async () => ({ rows: [{ '?column?': 1 }] }))
    t.mock.method(wordPurge, 'searchMatchingMessages', async () => ({
      word: 'badword',
      matchMode: 'word',
      total: 1,
      items: [{ id: msgId, channel_id: chId, author_id: '300000000000000001', content: 'this is badword', ts: new Date(now - 1000).toISOString() }],
      truncated: false,
      channelBreakdown: [{ channelID: chId, channelName: 'general', count: 1 }],
      bulkEligibleCount: 1,
      oldMessageCount: 0,
      liveScanned: false
    }))

    // 1. Cancel flow
    let deletedTargets = null
    t.mock.method(wordPurge, 'deleteMessagesFromDiscord', async opts => {
      deletedTargets = opts.targets
      return { requested: 1, deleted: 1, alreadyDeleted: 0, missingPermission: 0, failed: 0, deletedIds: [msgId], alreadyDeletedIds: [], channels: [{ channelID: chId, deleted: 1, alreadyDeleted: 0, missingPermission: 0, failed: 0 }] }
    })
    t.mock.method(interactionEvents, 'awaitCustomID', async id => {
      if (id.endsWith(':cancel')) return {}
      return new Promise(() => {})
    })
    t.mock.method(interactionEvents, 'cancelCustomID', () => {})

    const cancelRun = makeGuildAndInteraction({
      options: [{ name: 'word', value: 'badword' }, { name: 'match', value: 'word' }],
      chPermsById: { [chId]: { name: 'general' } }
    })
    await purgewordCmd.func(cancelRun.interaction)
    assert.equal(deletedTargets, null)
    assert.match(cancelRun.replies.at(-1).payload.embeds[0].title, /キャンセル/)

    // 2. Confirm flow
    t.mock.method(interactionEvents, 'awaitCustomID', async id => {
      if (id.endsWith(':confirm')) return {}
      return new Promise(() => {})
    })
    const confirmRun = makeGuildAndInteraction({
      locale: 'en-US',
      options: [{ name: 'word', value: 'badword' }, { name: 'match', value: 'word' }],
      chPermsById: { [chId]: { name: 'general' } }
    })
    await purgewordCmd.func(confirmRun.interaction)
    assert.equal(deletedTargets.length, 1)
    assert.equal(deletedTargets[0].id, msgId)
    assert.match(confirmRun.replies.at(-1).payload.embeds[0].title, /Word Purge Complete/)
  })
})

describe('stored content decoding, REST live scan, and web query validations', () => {
  test('buildStoredContentPredicate matches both raw and markdown-escaped stored messages and decodes returned text', async () => {
    const now = Date.UTC(2026, 11, 17, 12, 0, 0)
    const id1 = makeSnowflake(now - 1000, 1n)
    const sqlCalls = []
    const fakePool = {
      async query (sql, params) {
        sqlCalls.push({ sql, params })
        if (sql.includes('SELECT count(*)')) return { rows: [{ total: 1 }] }
        return {
          rows: [{
            id: id1,
            guild_id: '111111111111111111',
            guild_name: 'メイン鯖',
            channel_id: '222222222222222222',
            channel_name: 'general',
            author_id: '333333333333333333',
            content: 'check https:\\/\\/example.com\\/foo\\_bar \\(test\\)',
            ts: new Date(now - 1000).toISOString()
          }]
        }
      }
    }

    const res = await wordPurge.searchMatchingMessages({
      guildID: null,
      word: 'https://example.com/foo_bar',
      matchMode: 'contains',
      poolImpl: fakePool,
      now
    })
    assert.equal(res.total, 1)
    assert.equal(res.items[0].content, 'check https://example.com/foo_bar (test)')
    assert.deepEqual(res.guildBreakdown, [{ guildID: '111111111111111111', guildName: 'メイン鯖', count: 1 }])
    assert.ok(sqlCalls[0].sql.includes(' OR '), 'predicate must match both raw and stored escaped form')
  })

  test('scanLiveChannelRest paginates, handles 429 retry, and filters by word/author/days', async () => {
    const now = Date.UTC(2026, 11, 17, 12, 0, 0)
    const recentMatch = makeSnowflake(now - 60000, 1n)
    const recentOther = makeSnowflake(now - 120000, 2n)
    const oldMatch = makeSnowflake(now - 10 * 24 * 60 * 60 * 1000, 3n)

    let attempts = 0
    const waited = []
    const fetchImpl = async () => {
      attempts++
      if (attempts === 1) return makeRes(429, { retry_after: 0.3 })
      return makeRes(200, [
        { id: recentMatch, content: 'forbidden word here', timestamp: new Date(now - 60000).toISOString(), author: { id: '333333333333333333', username: 'alice' }, attachments: [] },
        { id: recentOther, content: 'clean message', timestamp: new Date(now - 120000).toISOString(), author: { id: '333333333333333333', username: 'alice' }, attachments: [] },
        { id: oldMatch, content: 'forbidden word old', timestamp: new Date(now - 10 * 24 * 60 * 60 * 1000).toISOString(), author: { id: '333333333333333333', username: 'alice' }, attachments: [] }
      ])
    }

    const matches = await wordPurge.scanLiveChannelRest({
      channelID: '222222222222222222',
      guildID: '111111111111111111',
      word: 'forbidden',
      days: 7,
      token: 'fake-bot-token',
      fetchImpl,
      wait: async ms => { waited.push(ms) },
      now
    })

    assert.equal(attempts, 2)
    assert.deepEqual(waited, [300])
    assert.equal(matches.length, 1)
    assert.equal(matches[0].id, recentMatch)
    assert.equal(matches[0].from_live_scan, true)
  })

  test('validates messageIds, mandatory guildId, word, and matchMode, and runs guild-scoped dryRun purge', async (t) => {
    const gId = '111111111111111111'
    const missingGuildDel = await queries.deleteMessagesByIds({ messageIds: ['900000000000000001'] })
    assert.equal(missingGuildDel.status, 400)

    const emptyIds = await queries.deleteMessagesByIds({ guildID: gId, messageIds: [] })
    assert.equal(emptyIds.status, 400)

    const badIds = await queries.deleteMessagesByIds({ guildID: gId, messageIds: ['not-a-snowflake'] })
    assert.equal(badIds.status, 400)

    const tooMany = await queries.deleteMessagesByIds({
      guildID: gId,
      messageIds: Array.from({ length: 101 }, (_, i) => String(100000000000000000n + BigInt(i)))
    })
    assert.equal(tooMany.status, 400)

    const missingGuildPurge = await queries.purgeMessagesByWord({ guildID: null, word: 'spam', dryRun: true })
    assert.equal(missingGuildPurge.status, 400)

    const noWord = await queries.purgeMessagesByWord({ guildID: gId, word: '   ' })
    assert.equal(noWord.status, 400)

    const badGuild = await queries.purgeMessagesByWord({ guildID: 'abc', word: 'spam' })
    assert.equal(badGuild.status, 400)

    const badMode = await queries.purgeMessagesByWord({ guildID: gId, word: 'spam', matchMode: 'regex' })
    assert.equal(badMode.status, 400)

    const pool = require('../../src/db/clients/postgres')
    t.mock.method(pool, 'query', async () => ({ rows: [{ id: gId }] }))
    t.mock.method(wordPurge, 'searchMatchingMessages', async opts => {
      assert.equal(opts.guildID, gId)
      return {
        word: 'spam',
        matchMode: 'contains',
        total: 1,
        items: [{ id: '900000000000000001', guild_id: gId, guild_name: 'メイン鯖', channel_id: '222222222222222222', channel_name: 'general', content: 'spam', ts: new Date().toISOString() }],
        truncated: false,
        guildBreakdown: [{ guildID: gId, guildName: 'メイン鯖', count: 1 }],
        channelBreakdown: [{ channelID: '222222222222222222', channelName: 'general', count: 1 }],
        bulkEligibleCount: 1,
        oldMessageCount: 0,
        liveScanned: false
      }
    })
    const scopedDry = await queries.purgeMessagesByWord({ guildID: gId, word: 'spam', dryRun: true })
    assert.equal(scopedDry.data.dryRun, true)
    assert.equal(scopedDry.data.guildId, gId)
    assert.equal(scopedDry.data.targetCount, 1)
    assert.equal(scopedDry.data.guildBreakdown.length, 1)
  })
})
