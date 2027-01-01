const { test, describe, before, after } = require('node:test')
const assert = require('node:assert/strict')
const database = require('./database')

const noop = () => {}
global.logger = global.logger || { info: noop, warn: noop, error: noop, startup: noop, debug: noop }
global.webhook = global.webhook || { warn: noop, error: noop, generic: noop, fatal: noop }

describe('webQueries (Postgres)', { skip: !database.available && 'needs PGHOST' }, () => {
  let pool
  let queries

  before(async () => {
    await database.create()
    pool = require('../../src/db/clients/postgres')
    await require('../../src/db/migrate').migrate()
    queries = require('../../src/web/queries')

    // Seed two guilds, channels, profiles, messages, snapshots, alerts, mention logs, and knowledge
    await pool.query(`
      INSERT INTO guilds (id, name, owner_id, member_count, log_bots, alt_detection, lore_style, lore_source_hash, lore_updated_at)
      VALUES
        ('100000000000000001', 'メインサーバー', '900000000000000001', 120, false, true, '穏やかでゲーム好きの雰囲気', 'hash-lore-1', now()),
        ('100000000000000002', '他サーバー', '900000000000000002', 80, false, false, NULL, NULL, NULL)
    `)
    await pool.query(`
      INSERT INTO discord_channels (id, guild_id, name, ignored, msg_read_count, msg_done)
      VALUES ('200000000000000001', '100000000000000001', 'general', false, 10, true)
    `)
    await pool.query(`
      INSERT INTO member_activity_profiles (guild_id, user_id, username, global_name, status, status_at, moderation_reason, joined_at)
      VALUES
        ('100000000000000001', '300000000000000001', 'suspect_user', '被疑者', 'active', now(), NULL, now()),
        ('100000000000000001', '300000000000000002', 'banned_user', '元荒らし', 'banned', now() - INTERVAL '1 day', 'スパム行為', now() - INTERVAL '10 days'),
        ('100000000000000002', '300000000000000001', 'suspect_user', '被疑者', 'banned', now() - INTERVAL '2 days', '他鯖での荒らし', now() - INTERVAL '20 days')
    `)
    await pool.query(`
      INSERT INTO messages (id, author_id, content, ts, channel_id, guild_id)
      VALUES ('400000000000000001', '300000000000000001', 'テスト発言です', now(), '200000000000000001', '100000000000000001')
    `)
    await pool.query(`
      INSERT INTO alt_message_snapshots (guild_id, message_id, author_id, channel_id, event_type, deleted_by, content, original_ts)
      VALUES ('100000000000000001', '400000000000000002', '300000000000000001', '200000000000000001', 'deleted', 'moderator', '削除された問題発言', now())
    `)
    await pool.query(`
      INSERT INTO alt_alerts (guild_id, suspect_user_id, candidate_user_id, trigger, heuristic_score, ai_confidence, verdict, summary, signals)
      VALUES ('100000000000000001', '300000000000000001', '300000000000000002', 'join', 78, 86, 'likely_alt', '文体とアイコンが酷似', '[{"label":"name","score":30}]'::jsonb)
    `)

    const mentionLogs = require('../../src/db/interfaces/postgres/mentionLogs')
    await mentionLogs.saveMentionLog({
      guildID: '100000000000000001',
      channelID: '200000000000000001',
      messageID: '500000000000000001',
      userID: '300000000000000001',
      userName: '被疑者',
      request: 'こんにちは',
      kind: 'chat',
      response: 'やあ！',
      model: 'gemini-3.8-flash',
      promptTokens: 2000,
      cachedTokens: 1000,
      outputTokens: 120,
      thinkingTokens: 80,
      geminiCalls: 1
    })

    await pool.query(`
      INSERT INTO knowledge_pages (source, url, title) VALUES ('wiki', 'https://example.com/wiki/1', '用語集')
    `)
    await pool.query(`
      INSERT INTO knowledge_sections (source, url, position, heading, text, text_hash) VALUES ('wiki', 'https://example.com/wiki/1', 0, '基本', '本文', 'h1')
    `)
    await pool.query(`
      INSERT INTO knowledge_facts (source, url, position, kind, name, content) VALUES ('wiki', 'https://example.com/wiki/1', 0, 'term', '名言', '有名なセリフ')
    `)
    await pool.query(`
      INSERT INTO guild_lore_chunks (guild_id, channel_id, week, text_hash, extracted_at) VALUES ('100000000000000001', '200000000000000001', '2026-11-30', 'chunk-hash-1', now())
    `)
    await pool.query(`
      INSERT INTO guild_lore_facts (guild_id, channel_id, week, kind, name, content) VALUES ('100000000000000001', '200000000000000001', '2026-11-30', 'joke', '草エピソード', '盛り上がった話題')
    `)
    await pool.query(`
      INSERT INTO youtube_channels (channel_id, channel_ref, title, position) VALUES ('UCaaaaaaaaaaaaaaaaaaaaaa', '@test', 'テストCh', 0)
    `)
    await pool.query(`
      INSERT INTO youtube_videos (video_id, channel_id, title, live_status, published_at, summary, summary_created_at)
      VALUES ('vid12345678', 'UCaaaaaaaaaaaaaaaaaaaaaa', 'テスト配信', 'none', now(), '- [0:00] 開始', now())
    `)
    await pool.query(`
      INSERT INTO guild_emojis (emoji_id, guild_id, name, animated, description)
      VALUES ('600000000000000001', '100000000000000001', 'wave', false, '手を振る絵文字')
    `)
  })

  after(() => database.drop())

  test('all read queries run cleanly against real PostgreSQL views and tables', async () => {
    const guilds = await queries.listGuilds()
    assert.equal(guilds.length, 2)
    assert.equal(guilds[0].open_alert_count, 1)

    const overview = await queries.getOverview({ guildID: '100000000000000001' })
    assert.equal(overview.alerts.open_count, 1)
    assert.equal(overview.mentions.mentions14d, 1)
    assert.equal(overview.knowledge.video_summary_count, 1)

    const alerts = await queries.listAlerts({ guildID: '100000000000000001', reviewStatus: 'open', q: '酷似' })
    assert.equal(alerts.total, 1)
    assert.equal(alerts.items[0].suspect_other_bans, 1)

    const alertDetail = await queries.getAlertDetail(alerts.items[0].id)
    assert.equal(alertDetail.suspect.snapshots.length, 1)
    assert.equal(alertDetail.suspect.messages.length, 1)
    assert.ok(alertDetail.wickCommands[0].command.includes('/ban add'))

    const bans = await queries.listProfiles({ status: 'banned', q: '荒らし' })
    assert.equal(bans.total, 2)

    const profileDetail = await queries.getProfileDetail('100000000000000001', '300000000000000001')
    assert.equal(profileDetail.guildMemberships.length, 2)
    assert.equal(profileDetail.snapshots.length, 1)

    const msgSearch = await queries.searchMessages({ guildID: '100000000000000001', q: 'テスト' })
    assert.equal(msgSearch.total, 1)
    assert.equal(msgSearch.hasMore, false)
    assert.equal(msgSearch.totalExact, true)
    assert.equal(msgSearch.items[0].author_username, 'suspect_user')
    assert.equal(msgSearch.items[0].author_global_name, '被疑者')
    assert.match(msgSearch.items[0].author_avatar_url, /^https:\/\/cdn\.discordapp\.com\/embed\/avatars\/[0-5]\.png$/)
    const snapSearch = await queries.searchMessages({ guildID: '100000000000000001', source: 'snapshots', q: '削除' })
    assert.equal(snapSearch.total, 1)
    assert.equal(snapSearch.hasMore, false)
    assert.equal(snapSearch.totalExact, true)
    assert.equal(snapSearch.items[0].author_username, 'suspect_user')
    assert.match(snapSearch.items[0].author_avatar_url, /^https:\/\/cdn\.discordapp\.com\/embed\/avatars\/[0-5]\.png$/)

    const mentions = await queries.listMentions({ guildID: '100000000000000001', q: 'こんにちは' })
    assert.equal(mentions.total, 1)
    assert.equal(mentions.items[0].username, 'suspect_user')
    assert.match(mentions.items[0].avatar_url, /^https:\/\/cdn\.discordapp\.com\/embed\/avatars\/[0-5]\.png$/)
    const mStats = await queries.getMentionStats({ guildID: '100000000000000001', days: 14 })
    assert.equal(mStats.totals.mentions, 1)
    assert.equal(mStats.topUsers[0].username, 'suspect_user')
    assert.match(mStats.topUsers[0].avatarUrl, /^https:\/\/cdn\.discordapp\.com\/embed\/avatars\/[0-5]\.png$/)
    const mDetail = await queries.getMentionDetail(mentions.items[0].id)
    assert.equal(mDetail.log.response, 'やあ！')
    assert.equal(mDetail.log.username, 'suspect_user')
    assert.match(mDetail.log.avatar_url, /^https:\/\/cdn\.discordapp\.com\/embed\/avatars\/[0-5]\.png$/)

    assert.equal((await queries.listKnowledgeFacts({ source: 'wiki', q: '名言' })).total, 1)
    assert.equal((await queries.listGuildLore({ guildID: '100000000000000001', q: '草' })).total, 1)
    assert.equal((await queries.listYoutubeVideos({ hasSummary: 'true', q: '配信' })).total, 1)
    assert.equal((await queries.listGuildEmojis({ guildID: '100000000000000001', q: 'wave' })).total, 1)
  })

  test('searchMessages supports 2-char CJK bigrams, markdown-escaped URLs, exact/word modes, and count-free pagination', async () => {
    const { toStoredContent } = require('../../src/db/interfaces/postgres/create')
    const gId = '100000000000000001'
    const chId = '200000000000000001'
    const uId = '300000000000000001'

    await pool.query(`
      INSERT INTO messages (id, author_id, content, ts, channel_id, guild_id)
      VALUES
        ('400000000000000011', $1, $2, now() - INTERVAL '3 minutes', $3, $4),
        ('400000000000000012', $1, $5, now() - INTERVAL '2 minutes', $3, $4),
        ('400000000000000013', $1, $6, now() - INTERVAL '1 minute', $3, $4)
    `, [
      uId,
      toStoredContent('ロリ'),
      chId,
      gId,
      toStoredContent('これはロリコン禁止の注意です'),
      toStoredContent('確認リンク https://example.com/foo_bar (詳細)')
    ])

    // 1. Works immediately after migrate() even before background GIN index finishes building
    const searchIndexes = require('../../src/db/searchIndexes')
    searchIndexes.resetCacheForTest()
    assert.equal(await searchIndexes.isBigramIndexReady('messages', { forceRefresh: true }), false)
    const preIndex = await queries.searchMessages({ guildID: gId, q: 'ロリ' })
    assert.equal(preIndex.items.length, 2)
    assert.equal(preIndex.searchIndex.ready, false)

    // 2. Build search indexes concurrently and verify bigram GIN path
    const built = await searchIndexes.ensureSearchIndexes()
    assert.equal(built.acquired, true)
    assert.equal(await searchIndexes.isBigramIndexReady('messages', { forceRefresh: true }), true)

    // 2-char Japanese contains & count-free pagination (limit=1 -> hasMore=true, totalExact=false)
    const page1 = await queries.searchMessages({ guildID: gId, q: 'ロリ', limit: 1, offset: 0 })
    assert.equal(page1.searchIndex.ready, true)
    assert.equal(page1.searchIndex.guildTsReady, true)
    assert.equal(page1.fallbackDays, null)
    assert.equal(page1.items.length, 1)
    assert.equal(page1.hasMore, true)
    assert.equal(page1.totalExact, false)
    assert.equal(page1.items[0].id, '400000000000000012')

    const page2 = await queries.searchMessages({ guildID: gId, q: 'ロリ', limit: 1, offset: 1 })
    assert.equal(page2.items.length, 1)
    assert.equal(page2.hasMore, false)
    assert.equal(page2.totalExact, true)
    assert.equal(page2.total, 2)
    assert.equal(page2.items[0].id, '400000000000000011')

    // Exact match on 2-char Japanese via bigram GIN prefilter
    const exactRes = await queries.searchMessages({ guildID: gId, q: 'ロリ', matchMode: 'exact' })
    assert.equal(exactRes.items.length, 1)
    assert.equal(exactRes.items[0].id, '400000000000000011')

    // Markdown-escaped URL search returns decoded plain content
    const urlRes = await queries.searchMessages({ guildID: gId, q: 'https://example.com/foo_bar' })
    assert.equal(urlRes.items.length, 1)
    assert.equal(urlRes.items[0].content, '確認リンク https://example.com/foo_bar (詳細)')

    // 1-char Japanese search (omits bigram predicate, still matches via ILIKE)
    const oneChar = await queries.searchMessages({ guildID: gId, q: '禁' })
    assert.equal(oneChar.items.length, 1)
    assert.equal(oneChar.items[0].id, '400000000000000012')

    // Verify robopolice_bigrams is safe under empty search_path (pg_dump restore compatibility)
    const bgRes = await pool.inTransaction(async client => {
      await client.query("SET LOCAL search_path = ''")
      return client.query("SELECT public.robopolice_bigrams('これはロリコン') AS bg")
    })
    assert.ok(bgRes.rows[0].bg.includes('ロリ'))
    assert.ok(bgRes.rows[0].bg.includes('リコ'))
  })

  test('write mutations persist alert reviews, guild settings, AI models, event logs, and ignored channels', async () => {
    const gId = '100000000000000001'
    const chId = '200000000000000001'
    const alerts = await queries.listAlerts({ guildID: gId })
    const alertId = alerts.items[0].id

    const reviewed = await queries.updateAlertReview(alertId, { reviewStatus: 'confirmed', reviewNote: 'BAN済みの別垢で確定' })
    assert.equal(reviewed.alert.review_status, 'confirmed')
    assert.equal(reviewed.alert.review_note, 'BAN済みの別垢で確定')
    assert.ok(reviewed.alert.reviewed_at)

    const updatedSettings = await queries.updateGuildSettings(gId, {
      replyLength: 'short',
      streamerPersona: false,
      debugFooter: true,
      congestionFastReply: false,
      safetyFilter: true,
      uncensoredR18: false,
      embedMessages: true,
      embedEmojis: false,
      logBots: true,
      youtubeLiveEvents: true,
      altDetection: false,
      tokenLimits: { unlimited: true, '5h': 50000, week: 200000, flexAt: 75 }
    })
    assert.equal(updatedSettings.data.settings.replyLength, 'short')
    assert.equal(updatedSettings.data.settings.streamerPersona, false)
    assert.equal(updatedSettings.data.settings.congestionFastReply, false)
    assert.equal(updatedSettings.data.settings.logBots, true)
    assert.equal(updatedSettings.data.settings.altDetection, false)
    assert.equal(updatedSettings.data.settings.tokenLimits.unlimited, true)
    assert.equal(updatedSettings.data.settings.tokenLimits['5h'], 50000)

    const updatedModel = await queries.updateGuildAiModel(gId, 'reply', { model: 'gemini-4-hydrogen', thinking: 'low', tier: 'flex' })
    assert.equal(updatedModel.data.aiTasks.reply.override.model, 'gemini-4-hydrogen')
    assert.equal(updatedModel.data.aiTasks.reply.override.tier, 'flex')

    const resetModel = await queries.updateGuildAiModel(gId, 'reply', { reset: true })
    assert.equal(resetModel.data.aiTasks.reply.override.model, null)

    const updatedEvents = await queries.updateGuildEventLogs(gId, { preset: 'moderation', channelId: chId })
    assert.equal(updatedEvents.data.eventLogs.guildBanAdd, chId)

    const ignored = await queries.updateGuildIgnoredChannel(gId, { channelId: chId, ignored: true })
    assert.equal(ignored.data.channels.find(c => c.id === chId).ignored, true)

    const unignored = await queries.updateGuildIgnoredChannel(gId, { channelId: chId, ignored: false })
    assert.equal(unignored.data.channels.find(c => c.id === chId).ignored, false)

    const createdRule = await queries.createGuildTagRule(gId, {
      matchType: 'guild_id',
      matchValue: '777777777777777777',
      action: 'role',
      roleId: '888888888888888888',
      delayMinSec: 45,
      delayMaxSec: 180,
      note: 'PGテストルール'
    })
    assert.equal(createdRule.rule.matchValue, '777777777777777777')
    assert.equal(createdRule.data.serverTagRules.length, 1)

    const listedRules = await queries.listGuildTagRules(gId)
    assert.equal(listedRules.items.length, 1)

    const toggledRule = await queries.updateGuildTagRule(gId, createdRule.rule.id, { enabled: false, note: '更新メモ' })
    assert.equal(toggledRule.rule.enabled, false)
    assert.equal(toggledRule.rule.note, '更新メモ')

    const deletedRule = await queries.deleteGuildTagRule(gId, createdRule.rule.id)
    assert.equal(deletedRule.deleted.id, createdRule.rule.id)
    assert.equal(deletedRule.data.serverTagRules.length, 0)

    const defaultTb = await queries.getGuildTokenBombSettings(gId)
    assert.equal(defaultTb.settings.enabled, true)
    assert.equal(defaultTb.settings.action, 'delete_timeout')

    const updatedTb = await queries.updateGuildTokenBombSettings(gId, {
      action: 'delete_role',
      roleId: '888888888888888888',
      burstThreshold: 4,
      burstAction: 'timeout',
      pauseInvitesOnBurst: true
    })
    assert.equal(updatedTb.settings.action, 'delete_role')
    assert.equal(updatedTb.settings.roleId, '888888888888888888')
    assert.equal(updatedTb.settings.burstThreshold, 4)
    assert.equal(updatedTb.data.tokenBombSettings.burstAction, 'timeout')

    const defaultShield = await queries.getGuildSecurityShieldSettings(gId)
    assert.equal(defaultShield.settings.dangerousAttachmentEnabled, true)
    assert.equal(defaultShield.settings.aiModEnabled, true)
    assert.equal(defaultShield.settings.aiModAction, 'alert_only')
    assert.equal(defaultShield.settings.aiModThreshold, 75)

    const updatedShield = await queries.updateGuildSecurityShieldSettings(gId, {
      aiModAction: 'delete_alert',
      aiModThreshold: 85,
      aiModScanImages: false,
      aiModDailyCap: 250,
      externalAppThreshold: 5
    })
    assert.equal(updatedShield.settings.aiModAction, 'delete_alert')
    assert.equal(updatedShield.settings.aiModThreshold, 85)
    assert.equal(updatedShield.settings.aiModScanImages, false)
    assert.equal(updatedShield.settings.aiModDailyCap, 250)
    assert.equal(updatedShield.data.securityShieldSettings.externalAppThreshold, 5)

    // 同一行を共有する2ストア: Shield 側の更新が token_* 列を上書きしないこと
    const tbAfterShield = await queries.getGuildTokenBombSettings(gId)
    assert.equal(tbAfterShield.settings.action, 'delete_role')
    assert.equal(tbAfterShield.settings.roleId, '888888888888888888')
    assert.equal(tbAfterShield.settings.burstThreshold, 4)
  })

  test('sendChannelMessage validates guild existence, posts via Discord REST, and upserts discord_channels', async () => {
    const gId = '100000000000000001'
    const newChId = '200000000000000099'
    const sentMsgId = '400000000000000099'

    const liveFallback = await queries.listChannels({ guildID: gId, live: true, token: '' })
    assert.equal(liveFallback.length, 1)
    assert.equal(liveFallback[0].source, 'db')

    const mockFetch = async (_url, init) => {
      if (init.method === 'GET') {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({ id: newChId, guild_id: gId, type: 0, name: 'web-announcements' })
        }
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({
          id: sentMsgId,
          channel_id: newChId,
          content: 'PostgreSQL 経由テスト',
          embeds: [],
          timestamp: '2026-12-31T12:00:00.000Z'
        })
      }
    }

    const unknownRes = await queries.sendChannelMessage({
      guildID: '999999999999999999',
      channelID: newChId,
      content: 'nope',
      fetchImpl: mockFetch,
      token: 'tok'
    })
    assert.equal(unknownRes.status, 404)

    const okRes = await queries.sendChannelMessage({
      guildID: gId,
      channelID: newChId,
      content: 'PostgreSQL 経由テスト',
      operator: 'cf:admin@wax100.io',
      fetchImpl: mockFetch,
      token: 'tok'
    })
    assert.equal(okRes.error, undefined)
    assert.equal(okRes.data.id, sentMsgId)
    assert.equal(okRes.data.channelName, 'web-announcements')

    const chRows = await queries.listChannels({ guildID: gId })
    assert.ok(chRows.some(c => c.id === newChId && c.name === 'web-announcements'))
  })

  test('omikuji management queries list draws with profiles and reset individual or all draws in a guild', async () => {
    const omikujiStore = require('../../src/db/interfaces/postgres/omikuji')
    const gId = '100000000000000001'
    const g2Id = '100000000000000002'
    const u1 = '300000000000000001'
    const u2 = '300000000000000002'

    await omikujiStore.saveDraw({
      guildID: gId,
      userID: u1,
      result: '**第29番末吉**\n\n立ち止まって考えよ。',
      messageUrl: `https://discord.com/channels/${gId}/200000000000000001/900000000000000001`
    })
    await omikujiStore.saveDraw({
      guildID: gId,
      userID: u2,
      result: '**第1番大吉**\n\n万事うまくいく。',
      messageUrl: `https://discord.com/channels/${gId}/200000000000000001/900000000000000002`
    })
    await omikujiStore.saveDraw({
      guildID: g2Id,
      userID: u1,
      result: '**第7番中吉**\n\n別サーバーの結果。',
      messageUrl: `https://discord.com/channels/${g2Id}/200000000000000002/900000000000000003`
    })

    const settings = await queries.getGuildSettingsDetail(gId)
    assert.equal(settings.omikujiDraws.length, 2)
    assert.ok(settings.omikujiDraws.some(d => d.user_id === u1 && d.global_name === '被疑者'))

    const listed = await queries.listGuildOmikujiDraws(gId)
    assert.equal(listed.items.length, 2)

    const badUid = await queries.resetGuildOmikujiDraw(gId, 'bad-id')
    assert.equal(badUid.status, 400)

    const resetOne = await queries.resetGuildOmikujiDraw(gId, u1, { operator: 'cf:admin@wax100.io' })
    assert.equal(resetOne.error, undefined)
    assert.equal(resetOne.deleted.user_id, u1)
    assert.equal(resetOne.items.length, 1)
    assert.equal(await omikujiStore.getDraw(gId, u1), null)
    // Other guild's draw for the same user must remain untouched
    assert.ok(await omikujiStore.getDraw(g2Id, u1))

    const resetMissing = await queries.resetGuildOmikujiDraw(gId, u1)
    assert.equal(resetMissing.status, 404)

    const resetAll = await queries.resetGuildOmikujiDraws(gId, { operator: 'cf:admin@wax100.io' })
    assert.equal(resetAll.deletedCount, 1)
    assert.deepEqual(resetAll.items, [])
    assert.equal((await queries.listGuildOmikujiDraws(gId)).items.length, 0)
    assert.ok(await omikujiStore.getDraw(g2Id, u1), 'guild reset must not touch other guilds')
  })
})
