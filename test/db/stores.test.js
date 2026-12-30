// The stores on the migrated schema.
const { test, describe, before, after } = require('node:test')
const assert = require('node:assert/strict')
const database = require('./database')
const { installBot, createGuild } = require('../helpers/fakes')

describe('stores', { skip: !database.available && 'needs PGHOST' }, () => {
  let pool
  const q = async (sql, args) => (await pool.query(sql, args)).rows

  before(async () => {
    await database.create()
    pool = require('../../src/db/clients/postgres')
    await require('../../src/db/migrate').migrate()
    const guilds = [createGuild({ id: 'g1', ownerID: 'o1' }), createGuild({ id: 'g2', ownerID: 'o2' })]
    installBot({ guilds })
    global.bot.guilds = new Map(guilds.map(g => [g.id, g]))
    global.bot.guildSettingsCache = {}
  })
  after(() => database.drop())

  describe('server settings', () => {
    const create = () => require('../../src/db/interfaces/postgres/create')
    const read = () => require('../../src/db/interfaces/postgres/read')
    const update = () => require('../../src/db/interfaces/postgres/update')

    test('a new server logs nothing, and every event is listed', async () => {
      await create().createGuild({ id: 'g1', ownerID: 'o1' })
      const doc = await read().getGuild('g1')
      assert.equal(doc.owner_id, 'o1')
      assert.equal(doc.log_bots, false)
      assert.deepEqual(doc.ignored_channels, [])
      assert.equal(doc.event_logs.messageDelete, '')
      assert.equal(Object.keys(doc.event_logs).length, require('../../src/bot/utils/constants').ALL_EVENTS.length)
      assert.equal(global.bot.guildSettingsCache.g1.getEventByName('messageDelete'), '')
    })

    test('the server\'s name, icon, member count and join time are kept with it', async () => {
      await create().createGuild(global.bot.guilds.get('g1'))
      const [row] = await q("SELECT name, member_count, details_updated_at IS NOT NULL AS updated FROM guilds WHERE id = 'g1'")
      assert.deepEqual(row, { name: 'テストサーバー', member_count: 42, updated: true })
      await update().saveGuildDetails({ id: 'g1', name: '新しい名前', iconURL: 'https://cdn/icon.png', ownerID: 'o9', memberCount: 50, joinedAt: Date.parse('2026-01-01T00:00:00Z') })
      const [after] = await q("SELECT name, icon_url, owner_id, member_count, joined_at FROM guilds WHERE id = 'g1'")
      assert.deepEqual(after, { name: '新しい名前', icon_url: 'https://cdn/icon.png', owner_id: 'o9', member_count: 50, joined_at: new Date('2026-01-01T00:00:00Z') })
      // Something Discord left out does not erase what is known.
      await update().saveGuildDetails({ id: 'g1', name: '新しい名前', memberCount: 51 })
      const [kept] = await q("SELECT owner_id, member_count, joined_at FROM guilds WHERE id = 'g1'")
      assert.deepEqual(kept, { owner_id: 'o9', member_count: 51, joined_at: new Date('2026-01-01T00:00:00Z') })
    })

    test('event log channels are set, moved, cleared by channel and cleared all', async () => {
      await update().setEventsLogId('g1', 'c1', ['messageDelete', 'messageUpdate'])
      await update().setEventsLogId('g1', 'c2', ['messageUpdate', 'channelCreate'])
      assert.deepEqual(global.bot.guildSettingsCache.g1.eventLogByNames('c2').sort(), ['channelCreate', 'messageUpdate'])
      await update().setEventsLogId('g1', '', ['channelCreate'])
      assert.deepEqual(await q('SELECT event, channel_id FROM guild_event_logs ORDER BY event'), [
        { event: 'messageDelete', channel_id: 'c1' }, { event: 'messageUpdate', channel_id: 'c2' }
      ])
      await update().clearEventByID('g1', 'c1')
      assert.deepEqual((await q('SELECT event FROM guild_event_logs')).map(r => r.event), ['messageUpdate'])
      await update().setEventsLogId('g1', 'c3', require('../../src/bot/utils/constants').ALL_EVENTS)
      assert.ok(Object.values((await read().getGuild('g1')).event_logs).every(c => c === 'c3'))
      await update().clearEventLog('g1')
      assert.deepEqual(await q('SELECT * FROM guild_event_logs'), [])
    })

    test('ignoring a channel toggles, refuses cross-guild channel IDs, and bots can be logged', async () => {
      assert.equal(await update().ignoreChannel('g1', 'c5'), true)
      assert.equal(global.bot.guildSettingsCache.g1.isChannelIgnored('c5'), true)
      assert.equal(await update().ignoreChannel('g2', 'c5'), null, 'another server cannot toggle g1\'s channel')
      assert.equal(global.bot.guildSettingsCache.g1.isChannelIgnored('c5'), true)
      assert.equal(await update().ignoreChannel('g1', 'c5'), false)
      await update().ignoreChannel('g1', 'c6')
      await update().clearIgnoredChannels('g1')
      assert.deepEqual((await read().getGuild('g1')).ignored_channels, [])
      assert.equal(await update().toggleLogBots('g1'), true)
      assert.equal(global.bot.guildSettingsCache.g1.isLogBots(), true)
    })

    test('a server\'s own token limits: set, read back, and back to the default', async () => {
      // fakes.js puts an in-memory store in place of this one: a fresh copy is the real one.
      const path = require.resolve('../../src/db/interfaces/postgres/replySettings')
      delete require.cache[path]
      const settings = require(path)
      assert.deepEqual((await settings.getReplySettings('g2')).tokenLimits, { '5h': null, week: null, flexAt: null, unlimited: false })
      await settings.setTokenLimit('g2', '5h', 300000)
      await settings.setTokenLimit('g2', 'week', 0)
      await settings.setTokenLimit('g2', 'flexAt', 70)
      assert.deepEqual((await settings.getReplySettings('g2')).tokenLimits, { '5h': 300000, week: 0, flexAt: 70, unlimited: false })
      await settings.setTokenLimit('g2', 'unlimited', true)
      assert.equal((await settings.getReplySettings('g2')).tokenLimits.unlimited, true)
      await settings.setTokenLimit('g2', '5h', null)
      assert.equal((await settings.getReplySettings('g2')).tokenLimits['5h'], null)
      await assert.rejects(settings.setTokenLimit('g2', 'flexAt', 101), /check constraint/)
      await assert.rejects(settings.setTokenLimit('g2', 'day', 1), /No token limit day/)
    })

    test('a server\'s own reply model and thinking level', async () => {
      delete require.cache[require.resolve('../../src/db/interfaces/postgres/replySettings')]
      const settings = require('../../src/db/interfaces/postgres/replySettings')
      assert.equal((await settings.getReplySettings('g2')).replyModel, null)
      await settings.setReplyModel('g2', 'model', 'gemini-4-argon')
      await settings.setReplyModel('g2', 'thinking', 'low')
      const got = await settings.getReplySettings('g2')
      assert.deepEqual([got.replyModel, got.replyThinking], ['gemini-4-argon', 'low'])
      await settings.setTaskModel('g2', 'extract', 'model', 'gemini-3.5-flash-lite')
      await settings.setTaskModel('g2', 'extract', 'thinking', 'low')
      await settings.setTaskModel('g2', 'extract', 'tier', 'standard')
      assert.deepEqual(await settings.getTaskModel('g2', 'extract'), { model: 'gemini-3.5-flash-lite', thinking: 'low', tier: 'standard' })
      await settings.setTaskModel('g2', 'extract', 'all', null)
      assert.equal(await settings.getTaskModel('g2', 'extract'), null)
      await assert.rejects(settings.setReplyModel('g2', 'thinking', 'extreme'), /invalid input value for enum thinking_level/)
      await assert.rejects(settings.setReplyModel('g2', 'model', 'gemini-9-unknown'), /invalid input value for enum reply_model/)
      await assert.rejects(settings.setReplyLength('g2', 'huge'), /invalid input value for enum reply_length/)
      await settings.setReplyModel('g2', 'model', null)
      assert.equal((await settings.getReplySettings('g2')).replyModel, null)
      const defSafety = await settings.getReplySettings('g2')
      assert.deepEqual([defSafety.safetyFilter, defSafety.uncensoredR18], [true, false], 'non-owner server has safety filter on and R18 handover off by default')
      await settings.setSafety('g2', 'filter', false)
      await settings.setSafety('g2', 'uncensored', true)
      const relaxed = await settings.getReplySettings('g2')
      assert.deepEqual([relaxed.safetyFilter, relaxed.uncensoredR18], [false, true])
      await settings.setSafety('g2', 'all', null)
      const resetSafety = await settings.getReplySettings('g2')
      assert.deepEqual([resetSafety.safety.filter, resetSafety.safety.uncensored, resetSafety.safetyFilter, resetSafety.uncensoredR18], [null, null, true, false])
    })

    test('a server made on first use, and its settings go with it', async () => {
      await update().setEventsLogId('g2', 'c1', ['messageDelete'])
      assert.equal((await read().getGuild('g2')).event_logs.messageDelete, 'c1')
      await require('../../src/db/interfaces/postgres/delete').deleteGuild('g2')
      assert.deepEqual(await q("SELECT * FROM guild_event_logs WHERE guild_id = 'g2'"), [])
    })
  })

  describe('messages', () => {
    const batcher = () => require('../../src/db/messageBatcher')

    test('a batch is stored with its images; edits and deletes reach them', async () => {
      for (let i = 0; i < 10; i++) await batcher().addItem([`m${i}`, 'u1', `text ${i}`, i === 0 ? ['https://cdn/a.png', 'https://cdn/b.png'] : [], `2026-10-0${i % 9 + 1}T00:00:00Z`, 'c1', 'g1'])
      const read = require('../../src/db/interfaces/postgres/read')
      const m0 = await read.getMessageById('m0')
      assert.equal(m0.content, 'text 0')
      assert.deepEqual(m0.attachment_urls, ['https://cdn/a.png', 'https://cdn/b.png'])

      const update = require('../../src/db/interfaces/postgres/update')
      await update.updateMessageByID('m0', { content: 'edited', imageUrls: ['https://cdn/b.png'] })
      const edited = await read.getMessageById('m0')
      assert.equal(edited.content, 'edited')
      assert.deepEqual(edited.attachment_urls, ['https://cdn/b.png'])

      assert.deepEqual((await read.getChannelHistory('c1', 2)).map(r => r.id), ['m8', 'm7'])

      await require('../../src/db/interfaces/postgres/delete').deleteMessage('m0')
      assert.deepEqual(await q("SELECT id FROM messages WHERE id = 'm0'"), [])
    })

    test('an embedding batch keeps where it stands: its state, when last looked at, and the last error', async () => {
      const store = require('../../src/db/interfaces/postgres/embeddings')
      await store.saveEmbeddingBatch('batches/s1', 'gemini-embedding-001', [])
      let [batch] = (await store.runningEmbeddingBatches()).filter(b => b.name === 'batches/s1')
      assert.ok(batch.created_at instanceof Date)
      assert.equal(batch.model, 'gemini-embedding-001')
      await store.noteEmbeddingBatch('batches/s1', { state: 'BATCH_STATE_RUNNING' })
      await store.noteEmbeddingBatch('batches/s1', { error: 'HTTP 500' })
      const [row] = await q("SELECT state, last_error, checked_at IS NOT NULL AS checked FROM gemini_batches WHERE name = 'batches/s1' AND kind = 'embedding'")
      assert.deepEqual(row, { state: 'BATCH_STATE_RUNNING', last_error: 'HTTP 500', checked: true }, 'a failed look keeps the state')
      await store.deleteEmbeddingBatch('batches/s1')
      ;[batch] = (await store.runningEmbeddingBatches()).filter(b => b.name === 'batches/s1')
      assert.equal(batch, undefined)
    })

    test('message embeddings are searched through their message', async () => {
      const store = require('../../src/db/interfaces/postgres/embeddings')
      delete require.cache[require.resolve('../../src/db/interfaces/postgres/replySettings')]
      const replySettings = require('../../src/db/interfaces/postgres/replySettings')
      assert.equal(await replySettings.isEmbedMessagesEnabled('g1'), false, 'non-owner server is off by default')
      assert.deepEqual(await store.pendingMessages(3), [])
      await replySettings.setEmbedding('g1', 'messages', true)
      assert.equal(await replySettings.isEmbedMessagesEnabled('g1'), true)
      const pending = await store.pendingMessages(3)
      assert.deepEqual(pending.map(m => [m.id, m.content]), [['m8', 'text 8'], ['m7', 'text 7'], ['m6', 'text 6']])
      // Unit vectors along different axes: m8 matches the query exactly, m6 is orthogonal to it.
      const axis = (i, sign = 1) => { const v = new Int8Array(512); v[i] = 127 * sign; return v }
      const modelA = 'gemini-embedding-001'
      const modelB = 'gemini-embedding-2'
      await store.saveMessageEmbeddings([
        { id: 'm8', embedding: axis(0), model: modelA },
        { id: 'm6', embedding: axis(1), model: modelA },
        { id: 'm7', embedding: axis(0), model: modelB },
        { id: 'deleted', embedding: axis(0), model: modelA }
      ], ['m8', 'm7', 'm6'])
      const nearest = await store.nearestMessages('g1', ['c1'], axis(0), { model: modelA, limit: 5 })
      assert.deepEqual(nearest.map(r => [r.message_id, Math.round(r.score * 100) / 100]), [['m8', 1], ['m6', 0]], 'nearest first, only model A, only stored messages')
      assert.deepEqual(await store.nearestMessages('g1', ['c2'], axis(0), { model: modelA }), [], 'only the asked channels')
      assert.deepEqual((await store.nearestMessages('g1', ['c1'], axis(0), { model: modelA, limit: 1 })).map(r => r.message_id), ['m8'])
      // What was said around a message: the ones just before and after it, in its channel, within the time asked.
      const day = 24 * 60 * 60
      assert.deepEqual((await store.messagesAround('c1', '2026-10-07T00:00:00Z', { before: 1, after: 1, withinSeconds: 2 * day })).map(m => m.id), ['m5', 'm7'])
      assert.deepEqual((await store.messagesAround('c1', '2026-10-07T00:00:00Z', { before: 2, after: 2, withinSeconds: 60 * 60 })).map(m => m.id), [], 'not what was said hours apart')
      // Keyword matches, the vectors as stored, and the reply links.
      assert.deepEqual((await store.keywordMessages('g1', ['c1'], ['TEXT 7'])).map(r => r.message_id), ['m7'], 'case aside')
      assert.deepEqual(await store.keywordMessages('g1', ['c1'], ['%']), [], '% is not a wildcard')
      const vectors = await store.messageVectors(['m8', 'm6', 'm7'], modelA)
      assert.deepEqual([...vectors.keys()].sort(), ['m6', 'm8'], 'only those made by the model asked')
      assert.equal(vectors.get('m8')[0], 127)
      await q("UPDATE messages SET reply_to = 'm6' WHERE id = 'm7'")
      assert.deepEqual((await store.replyLinks(['m6'])).map(r => [r.message_id, r.reply_to]), [['m7', 'm6']])
      await assert.rejects(store.saveEmbeddingBatch('batches/bad', 'unknown-model', []), /invalid input value for enum embedding_model/)
      const indexes = (await q("SELECT indexname FROM pg_indexes WHERE indexdef LIKE '%hnsw%' ORDER BY indexname")).map(r => r.indexname)
      assert.deepEqual(indexes, ['messages_embedding_hnsw'])
      // Handled with nothing to embed: not pending, not found.
      await store.saveMessageEmbeddings([], ['m5'], modelA)
      assert.ok(!(await store.pendingMessages(10)).some(m => m.id === 'm5'))
      assert.deepEqual(await q("SELECT embedding FROM messages WHERE id = 'm5'"), [{ embedding: null }])
      // An edit sends it back.
      await store.invalidateMessage('m8')
      assert.ok((await store.pendingMessages(10)).some(m => m.id === 'm8'))
      await store.saveMessageEmbeddings([{ id: 'm8', embedding: axis(0), model: modelA }], ['m8'])
      assert.equal(await store.resetStaleMessageEmbeddings(modelA, 10), 1)
      assert.deepEqual((await store.pendingMessages(10)).map(m => m.id).slice(0, 1), ['m7'])
    })
  })

  test('clearing event logs and ignored channels keeps stored messages', async () => {
    const update = require('../../src/db/interfaces/postgres/update')
    await update.setEventsLogId('g1', 'c1', ['messageDelete'])
    await update.ignoreChannel('g1', 'c1')
    await update.clearEventLog('g1')
    await update.clearIgnoredChannels('g1')
    assert.deepEqual(await q("SELECT * FROM guild_event_logs WHERE guild_id = 'g1'"), [])
    assert.deepEqual((await require('../../src/db/interfaces/postgres/read').getGuild('g1')).ignored_channels, [])
    assert.ok((await q("SELECT count(*)::int AS n FROM messages WHERE guild_id = 'g1'"))[0].n > 0)
  })

  test('server emojis: kept in step, described once per name, embedded and searched by meaning', async () => {
    require('../helpers/fakes').restoreEmojiStore()
    const emojis = require('../../src/db/interfaces/postgres/emojis')
    const axis = i => { const v = new Int8Array(512); v[i] = 127; return v }
    const modelA = 'gemini-embedding-001'
    const modelB = 'gemini-embedding-2'
    await emojis.syncEmojis('g1', [{ id: 'e1', name: 'kusa' }, { id: 'e2', name: 'naki', animated: true }])
    assert.deepEqual((await emojis.emojisToDescribe('g1', 10)).map(e => e.emoji_id), ['e1', 'e2'])
    await emojis.saveDescription('e1', 'kusa', '笑ったとき')
    await emojis.saveDescription('e2', 'naki', '悲しいとき')
    assert.deepEqual(await emojis.emojisToDescribe('g1', 10), [])
    assert.deepEqual((await emojis.emojisToEmbed('g1', modelA, 10)).map(e => e.emoji_id), ['e1', 'e2'])
    await emojis.saveEmbedding('e1', axis(0), modelA)
    await emojis.saveEmbedding('e2', axis(1), modelA)
    assert.deepEqual(await emojis.emojisToEmbed('g1', modelA, 10), [])
    assert.deepEqual((await emojis.emojisToEmbed('g1', modelB, 10)).length, 2, 'another model embeds them again')
    assert.deepEqual(await emojis.nearestEmojis('g1', axis(1), modelA, 5), ['e2', 'e1'])
    assert.deepEqual(await emojis.descriptions('g1'), { e1: '笑ったとき', e2: '悲しいとき' })

    // Cross-server queries (listEmojis, descriptions, nearestEmojis across multiple guild IDs).
    await q("INSERT INTO guilds (id, owner_id) VALUES ('g_owner', 'o_owner')")
    await emojis.syncEmojis('g_owner', [{ id: 'e3', name: 'nobaman_wave', animated: false }])
    await emojis.saveDescription('e3', 'nobaman_wave', '挨拶するとき')
    await emojis.saveEmbedding('e3', axis(2), modelA)
    assert.deepEqual(await emojis.listEmojis(['g1', 'g_owner']), [
      { id: 'e1', guild_id: 'g1', name: 'kusa', animated: false },
      { id: 'e2', guild_id: 'g1', name: 'naki', animated: true },
      { id: 'e3', guild_id: 'g_owner', name: 'nobaman_wave', animated: false }
    ])
    assert.deepEqual(await emojis.descriptions(['g1', 'g_owner']), {
      e1: '笑ったとき',
      e2: '悲しいとき',
      e3: '挨拶するとき'
    })
    assert.deepEqual(await emojis.nearestEmojis(['g1', 'g_owner'], axis(2), modelA, 5), ['e3', 'e1', 'e2'])
    await q("DELETE FROM guilds WHERE id = 'g_owner'")
    assert.deepEqual(await emojis.listEmojis('g_owner'), [])

    // Renamed: described again. Gone from Discord: deleted.
    await emojis.syncEmojis('g1', [{ id: 'e1', name: 'www' }])
    assert.deepEqual((await emojis.emojisToDescribe('g1', 10)).map(e => e.name), ['www'])
    assert.deepEqual(await emojis.descriptions('g1'), { e1: '笑ったとき' })
  })

  test('the wiki: pages split in parts, unchanged parts keep their embedding, searched by meaning', async () => {
    const wiki = require('../../src/db/interfaces/postgres/wiki')
    const axis = i => { const v = new Int8Array(512); v[i] = 127; return v }
    const modelA = 'gemini-embedding-001'
    const root = 'https://w.example'
    await wiki.savePage(`${root}/d/chars`, 'のばまんのキャラクター', [
      { heading: 'のばまんのキャラクター', text: 'はじめに', images: [] },
      { heading: 'よつろん', text: '四葉の笑顔', images: ['https://image01.seesaawiki.jp/a.png'] },
      { heading: 'クリーム', text: '謎の生物', images: [] }
    ])
    await wiki.savePage(`${root}/d/quotes`, '名言集', [{ heading: '名言', text: '有名な台詞', images: [] }])
    assert.equal((await wiki.sectionsToEmbed(modelA, 10)).length, 4)
    for (const [i, s] of (await wiki.sectionsToEmbed(modelA, 10)).entries()) await wiki.saveSectionEmbedding(s.url, s.position, axis(i), modelA)
    assert.deepEqual(await wiki.sectionsToEmbed(modelA, 10), [])
    assert.deepEqual((await wiki.nearestSections(axis(3), modelA, 2)).map(s => [s.title, s.heading]), [['名言集', '名言'], ['のばまんのキャラクター', 'のばまんのキャラクター']])
    assert.deepEqual(await wiki.characters(), [{ heading: 'よつろん', text: '四葉の笑顔' }, { heading: 'クリーム', text: '謎の生物' }])
    assert.deepEqual(await wiki.characterImages(), [{ heading: 'よつろん', image: 'https://image01.seesaawiki.jp/a.png' }])

    // Knowledge taken out of each part, once per version of the part.
    const pending = await wiki.sectionsToExtract(10)
    assert.equal(pending.length, 4)
    const yotsu = pending.find(p => p.heading === 'よつろん')
    await wiki.saveFacts(yotsu.url, yotsu.position, yotsu.text_hash, [{ kind: 'character', name: 'よつろん', aliases: ['yotsuron'], content: '四葉の笑顔' }])
    for (const p of pending.filter(p => p !== yotsu)) await wiki.saveFacts(p.url, p.position, p.text_hash, [])
    assert.deepEqual(await wiki.sectionsToExtract(10), [])
    const [fact] = await wiki.factsToEmbed(modelA, 10)
    await wiki.saveFactEmbedding(fact.id, axis(7), modelA)
    assert.deepEqual((await wiki.nearestFacts(axis(7), modelA, 1)).map(f => [f.kind, f.name, f.aliases, f.heading]), [['character', 'よつろん', ['yotsuron'], 'よつろん']])
    assert.deepEqual(await wiki.characterFacts(), [{ name: 'よつろん', aliases: ['yotsuron'], content: '四葉の笑顔' }])
    // The X posts have tables of their own, of the same shape: their characters are not the wiki's.
    const xKnowledge = require('../../src/db/interfaces/postgres/xKnowledge')
    const xPage = 'https://x.com/someone#2026-10'
    await xKnowledge.savePage(xPage, '@someone のポスト（2026年10月）', [{ heading: '2026年10月 1', text: '新キャラ登場', images: [] }])
    const [xPart] = await xKnowledge.sectionsToExtract(10)
    await xKnowledge.saveFacts(xPage, xPart.position, xPart.text_hash, [{ kind: 'character', name: '新キャラ', content: 'X に出てきた' }])
    assert.deepEqual((await wiki.characterFacts()).map(c => c.name), ['よつろん'])
    assert.deepEqual((await xKnowledge.characterFacts()).map(c => c.name), ['新キャラ'])
    assert.deepEqual(await wiki.sectionsToExtract(10), [], 'the wiki does not see the X posts')
    assert.deepEqual((await q("SELECT url FROM knowledge_sections WHERE source = 'x'")).map(r => r.url), [xPage])
    assert.deepEqual((await q("SELECT url FROM knowledge_pages WHERE source = 'wiki' AND url LIKE 'https://x.com/%'")), [])
    await xKnowledge.deletePagesExcept('https://x.com', [])
    assert.deepEqual(await q("SELECT name FROM knowledge_facts WHERE source = 'x'"), [], 'knowledge goes with its page')

    // Read again with one part changed and one gone: only the changed one is embedded again.
    await wiki.savePage(`${root}/d/chars`, 'のばまんのキャラクター', [
      { heading: 'のばまんのキャラクター', text: 'はじめに', images: [] },
      { heading: 'よつろん', text: '四葉の笑顔（更新）', images: [] }
    ])
    assert.deepEqual((await wiki.sectionsToEmbed(modelA, 10)).map(s => s.heading), ['よつろん'])
    assert.deepEqual((await wiki.sectionsToExtract(10)).map(s => s.heading), ['よつろん'], 'a changed part is read again')
    assert.equal((await q("SELECT count(*)::int AS n FROM knowledge_sections WHERE source = 'wiki' AND url = $1", [`${root}/d/chars`]))[0].n, 2)
    assert.ok(await wiki.lastRead(root))
    assert.equal(await wiki.deletePagesExcept(root, [`${root}/d/chars`]), 1)
    assert.deepEqual((await q("SELECT url FROM knowledge_sections WHERE source = 'wiki' GROUP BY url")).map(r => r.url), [`${root}/d/chars`])
    assert.deepEqual((await q("SELECT name FROM knowledge_facts WHERE source = 'wiki'")).map(r => r.name), ['よつろん'], 'knowledge goes with its page')
  })

  test('X posts: stored once each, read back by month in Japan time', async () => {
    const xPosts = require('../../src/db/interfaces/postgres/xPosts')
    const post = (id, at) => ({ id, account: 'nobamangames', url: `https://x.com/nobamangames/status/${id}`, text: `ポスト${id}`, createdAt: new Date(at) })
    const added = await xPosts.savePosts([post('1', '2026-09-30T16:00:00Z'), post('2', '2026-10-15T00:00:00Z')])
    assert.equal(added.length, 2)
    assert.deepEqual((await xPosts.savePosts([post('2', '2026-10-15T00:00:00Z'), post('3', '2026-10-31T14:59:00Z')])).map(p => p.id), ['3'])
    assert.deepEqual([...await xPosts.knownIds('nobamangames')].sort(), ['1', '2', '3'])
    // 2026-09-30T16:00Z is already October 1st in Japan.
    assert.deepEqual((await xPosts.postsOfMonth('nobamangames', '2026-10')).map(p => p.id), ['1', '2', '3'])
    assert.deepEqual(await xPosts.postsOfMonth('nobamangames', '2026-09'), [])
  })

  test('Discord messages: stored once (an edit replaces the text), by month in Japan time, deleted; history progress kept', async () => {
    const posts = require('../../src/db/interfaces/postgres/discordPosts')
    const tables = require('../../src/db/interfaces/postgres/discordKnowledge')
    const post = (id, content, at) => ({ id, guildID: 'g1', channelID: 'c1', channelName: '雑談', authorID: 'u1', content, createdAt: new Date(at) })
    assert.equal((await posts.savePosts([post('d1', '告知', '2026-09-30T16:00:00Z'), post('d2', 'やあ', '2026-10-15T00:00:00Z')])).length, 2)
    assert.deepEqual((await posts.savePosts([post('d2', 'やあ', '2026-10-15T00:00:00Z')])), [], 'unchanged: not new')
    assert.equal((await posts.savePosts([post('d2', 'やあ（編集）', '2026-10-15T00:00:00Z')])).length, 1, 'edited')
    assert.deepEqual((await posts.postsOfMonth('g1', 'u1', '2026-10')).map(p => [p.id, p.content]), [['d1', '告知'], ['d2', 'やあ（編集）']])
    assert.equal((await posts.deletePost('d1')).author_id, 'u1')
    assert.equal(await posts.deletePost('d1'), null)
    assert.equal(await posts.backfillState('c1'), null)
    await posts.saveBackfill('g1', 'c1', '700', false)
    await posts.saveBackfill('g1', 'c1', '500', true)
    assert.deepEqual(await posts.backfillState('c1'), { before_id: '500', done: true })
    // Their knowledge tables are their own.
    await tables.savePage('https://discord.com/channels/g1#u1-2026-10', 'のばまん の Discord の発言（2026年10月）', [{ heading: '2026年10月 1', text: 'やあ', images: [] }])
    assert.deepEqual((await q("SELECT url FROM knowledge_sections WHERE source = 'discord'")).map(r => r.url), ['https://discord.com/channels/g1#u1-2026-10'])
    assert.equal(await tables.deletePagesExcept('https://discord.com/channels/g1#u1-2026-10', []), 1)
  })

  test('topics looked up on the web: their own tables, pages of topics no longer named dropped', async () => {
    const web = require('../../src/db/interfaces/postgres/webKnowledge')
    await web.savePage('topic:ぽみそしる', '「ぽみそしる」について', [{ heading: 'ぽみそしる 1', text: 'メンバー: ポッキー、のばまん', images: [] }])
    await web.savePage('topic:昔のテーマ', '「昔のテーマ」について', [{ heading: '昔のテーマ 1', text: '古い', images: [] }])
    assert.ok(await web.lastRead('topic:ぽみそしる'))
    assert.equal(await web.deletePagesExcept('topic:', ['topic:ぽみそしる']), 1)
    assert.deepEqual((await q("SELECT url FROM knowledge_sections WHERE source = 'web'")).map(r => r.url), ['topic:ぽみそしる'])
  })

  test('YouTube video knowledge: source = youtube, pageSectionHashes, and cleanup', async () => {
    const ytKnowledge = require('../../src/db/interfaces/postgres/youtubeKnowledge')
    const url = 'https://www.youtube.com/watch?v=vidKnow0001'
    await ytKnowledge.savePage(url, '検証動画（YouTube 動画）', [{ heading: '動画の内容', text: '- [0:00] 円形都市の検証', images: [] }])
    const hashes = await ytKnowledge.pageSectionHashes()
    assert.equal(hashes.get(url)?.length, 1)
    assert.deepEqual((await q("SELECT url FROM knowledge_sections WHERE source = 'youtube'")).map(r => r.url), [url])
    assert.equal(await ytKnowledge.deletePagesExcept('https://www.youtube.com/watch?v=', []), 1)
    assert.deepEqual(await q("SELECT url FROM knowledge_pages WHERE source = 'youtube'"), [])
  })

  test('past messages read back: stored with their own time and images, a message stored live is left as it is; progress kept', async () => {
    const history = require('../../src/db/interfaces/postgres/messageHistory')
    await require('../../src/db/interfaces/postgres/create').createGuild({ id: 'g1', ownerID: 'o1' })
    await q("INSERT INTO messages (id, author_id, content, ts, channel_id, guild_id) VALUES ('hb1', 'u1', '編集後', '2026-10-01T00:00:00Z', 'hc1', 'g1')")
    const row = (id, extra = {}) => ({ id, authorID: 'u1', content: `古い ${id}`, imageUrls: [], ts: '2026-09-01T00:00:00.000Z', channelID: 'hc1', guildID: 'g1', ...extra })
    assert.equal(await history.saveHistory([row('hb1'), row('hb2', { imageUrls: ['https://cdn/a.png', 'https://cdn/b.png'] }), row('hb3', { guildID: 'gone' })]), 1)
    assert.deepEqual(await q("SELECT id, content, ts, embedding_model FROM messages WHERE id LIKE 'hb%' ORDER BY id"), [
      { id: 'hb1', content: '編集後', ts: new Date('2026-10-01T00:00:00Z'), embedding_model: null },
      { id: 'hb2', content: '古い hb2', ts: new Date('2026-09-01T00:00:00Z'), embedding_model: null }
    ])
    assert.deepEqual((await q("SELECT attachment_urls FROM messages WHERE id = 'hb2'"))[0].attachment_urls, ['https://cdn/a.png', 'https://cdn/b.png'])
    assert.equal(await history.saveHistory([]), 0)

    assert.equal(await history.backfillState('hc1'), null)
    await history.saveBackfill('g1', 'hc1', { beforeID: '700' })
    await history.saveBackfill('g1', 'hc1', { beforeID: '500', done: true, readCount: 200, limitStart: new Date('2026-08-01T00:00:00Z'), limitMax: 200 })
    assert.deepEqual(await history.backfillState('hc1'), { before_id: '500', read_count: 200, done: true, reached_start: false, limit_start: new Date('2026-08-01T00:00:00Z'), limit_max: 200 })
    await q("DELETE FROM messages WHERE id LIKE 'hb%'")
  })

  test('what a server is like: chunks replaced when they change, kept to the window, knowledge searched by meaning; a member\'s messages read back', async () => {
    require('../helpers/fakes').restoreLoreStore()
    const lore = require('../../src/db/interfaces/postgres/serverLore')
    await require('../../src/db/interfaces/postgres/create').createGuild({ id: 'g1', ownerID: 'o1' })
    await lore.saveChunk('g1', 'c1', '2026-11-02', 'h1', [{ kind: 'joke', name: '寝坊ネタ', content: '誰かが寝坊する' }, { kind: 'term', name: 'ねむ', content: '眠いの意' }])
    await lore.saveChunk('g1', 'c1', '2026-10-26', 'h0', [{ kind: 'event', name: '大会', content: '先週の大会' }])
    assert.deepEqual(await lore.chunkHashes('g1'), { 'c1|2026-11-02': 'h1', 'c1|2026-10-26': 'h0' })
    await lore.saveChunk('g1', 'c1', '2026-11-02', 'h2', [{ kind: 'joke', name: '寝坊ネタ', content: '今週も寝坊' }])
    assert.deepEqual((await q("SELECT name, content FROM guild_lore_facts WHERE week = '2026-11-02'")), [{ name: '寝坊ネタ', content: '今週も寝坊' }])
    assert.equal(await lore.deleteChunksExcept('g1', ['c1|2026-11-02']), 1)
    assert.deepEqual((await q('SELECT name FROM guild_lore_facts')).map(r => r.name), ['寝坊ネタ'], 'the old week\'s knowledge went with it')

    const axis = i => { const v = new Int8Array(512); v[i] = 127; return v }
    const modelA = 'gemini-embedding-001'
    assert.equal(await lore.hasFacts('g1'), false)
    const [pending] = await lore.factsToEmbed(modelA, 10)
    await lore.saveFactEmbedding(pending.id, axis(0), modelA)
    assert.equal(await lore.hasFacts('g1'), true)
    assert.deepEqual((await lore.nearestFacts('g1', axis(0), modelA, 3)).map(f => [f.name, f.week, Math.round(f.score)]), [['寝坊ネタ', '2026-11-02', 1]])
    assert.deepEqual(await lore.nearestFacts('g2', axis(0), modelA, 3), [])

    await lore.saveStyle('g1', 'ゆるい', 's1')
    assert.equal((await lore.getStyle('g1')).style, 'ゆるい')
    await lore.deleteStyle('g1')
    assert.equal(await lore.getStyle('g1'), null)

    await q(`INSERT INTO messages (id, author_id, content, ts, channel_id, guild_id) VALUES
      ('lm1', 'lore-u1', 'おはよう', '2026-11-01T01:00:00Z', 'lore-c1', 'g1'), ('lm2', 'lore-u1', 'ねむ', '2026-11-02T01:00:00Z', 'lore-c1', 'g1'),
      ('lm3', 'lore-u1', '秘密', '2026-11-02T02:00:00Z', 'lore-c9', 'g1'), ('lm4', 'lore-u2', 'やあ', '2026-11-02T03:00:00Z', 'lore-c1', 'g1')`)
    assert.deepEqual((await lore.memberMessages('g1', 'lore-u1', ['lore-c1'], 10)).map(m => m.content), ['ねむ', 'おはよう'])
    assert.deepEqual((await lore.channelMessages('g1', 'lore-c1', new Date('2026-11-01T12:00:00Z'))).map(m => m.content), ['ねむ', 'やあ'])
    await q("DELETE FROM messages WHERE id LIKE 'lm%'")
    await lore.saveChunk('g1', 'c1', '2026-11-02', 'h3', [])
    await q("DELETE FROM guild_lore_chunks WHERE guild_id = 'g1'")
  })

  describe('YouTube', () => {
    const store = () => require('../../src/db/interfaces/postgres/youtube')
    const video = (id, extra = {}) => ({ id, title: `動画 ${id}`, description: '', publishedAt: `2026-10-0${id.slice(1)}T00:00:00Z`, liveStatus: 'none', scheduledStart: null, duration: 'PT1H', ...extra })
    const channel = { id: 'UC1', title: 'チャンネル', description: '説明', handle: '@chan', url: 'https://www.youtube.com/@chan' }

    test('the bot\'s channels are every server\'s: their videos and statistics are found from any server', async () => {
      await store().setBotChannels([{ ref: '@chan', id: 'UC1' }])
      await store().saveSync({
        channel: { ...channel, subscriberCount: 625000, viewCount: 245000000 },
        videos: [
          video('v1', { viewCount: 152300, likeCount: 8420, commentCount: 512, actualStart: '2026-10-01T10:00:00Z' }),
          video('v2', { liveStatus: 'upcoming' }),
          video('v1', { viewCount: 152300, likeCount: 8420, commentCount: 512, actualStart: '2026-10-01T10:00:00Z' })
        ]
      })
      assert.deepEqual([...await store().getVideoIds()].sort(), ['v1', 'v2'])
      assert.deepEqual([...await store().getVideoIds('UC1')].sort(), ['v1', 'v2'])
      for (const guild of ['g1', 'g2']) {
        const knowledge = await store().getKnowledge(guild)
        assert.equal(knowledge.channel.title, 'チャンネル')
        assert.equal(knowledge.channel.subscriber_count, 625000)
        assert.equal(knowledge.channel.view_count, 245000000)
        assert.equal(knowledge.channels[0].channel_ref, '@chan')
        assert.deepEqual(knowledge.videos.map(v => [v.video_id, v.url]), [['v2', 'https://www.youtube.com/watch?v=v2'], ['v1', 'https://www.youtube.com/watch?v=v1']])
      }
      const v1 = await store().getVideo('v1')
      assert.equal(v1.view_count, 152300)
      assert.equal(v1.like_count, 8420)
      assert.equal(v1.comment_count, 512)
      assert.equal(v1.channel_title, 'チャンネル')
      assert.deepEqual(await store().videoIdsMissingStats('UC1'), ['v2'])
      await store().markStatsChecked(['v2'])
      assert.deepEqual(await store().videoIdsMissingStats('UC1'), [])
      assert.deepEqual(await store().getLiveVideoIds('UC1'), ['v2'])
      assert.deepEqual(await store().recentVideoIds('UC1', new Date('2026-10-01T12:00:00Z')), ['v2'])
      assert.deepEqual((await q('SELECT count(*)::int AS n FROM youtube_videos'))[0].n, 2)
    })

    test('a summary is made once and shared across all servers, including other channels\' summaries', async () => {
      await store().saveSummary('g1', 'v1', '要約1')
      assert.equal(await store().getSummary('v1'), '要約1')
      await store().saveSummary('g2', 'v1')
      await store().saveSummary('g1', 'x9', '他の動画')
      assert.deepEqual(await store().getOtherSummaries('g1'), [{ video_id: 'x9', summary: '他の動画' }])
      assert.deepEqual(await store().getOtherSummaries('g2'), [{ video_id: 'x9', summary: '他の動画' }])
      assert.deepEqual((await store().videoCards(['v1', 'x9'])).map(v => v.video_id), ['v1'])
      const overview = await store().getOverview('g2')
      assert.deepEqual([overview.video_count, overview.summary_count, overview.live_count], [2, 1, 1])
      assert.deepEqual(overview.channels.map(c => [c.channel_id, c.video_count]), [['UC1', 2]])
    })

    test('a stream\'s archive is due for a summary a while after it ends, a few times at most', async () => {
      await store().saveLiveEvent('g1', 'v2', { eventID: 'ev9', status: 'active', scheduledStart: null, scheduledEnd: null })
      assert.equal((await q("SELECT stream_ended_at FROM youtube_videos WHERE video_id = 'v2'"))[0].stream_ended_at, null)
      await store().saveLiveEvent('g1', 'v2', { eventID: 'ev9', status: 'completed', scheduledStart: null, scheduledEnd: null })
      assert.deepEqual(await store().archivesToSummarize('g1'), [], 'not right after it ends')
      assert.deepEqual(await store().archivesToSummarize('g1', { waitMinutes: 0 }), [{ video_id: 'v2', url: 'https://www.youtube.com/watch?v=v2' }])
      await store().recordArchiveAttempt('v2')
      assert.deepEqual(await store().archivesToSummarize('g1', { waitMinutes: 0 }), [], 'not again within the hour')
      assert.deepEqual((await store().archivesToSummarize('g1', { waitMinutes: 0, retryMinutes: 0 })).length, 1)
      assert.deepEqual(await store().archivesToSummarize('g1', { waitMinutes: 0, retryMinutes: 0, maxAttempts: 1 }), [])
      // Tried once in any server, it counts for every server with an event for it.
      await store().saveLiveEvent('g2', 'v2', { eventID: 'ev8', status: 'completed', scheduledStart: null, scheduledEnd: null })
      assert.deepEqual(await store().archivesToSummarize('g2', { waitMinutes: 0 }), [], 'g1 tried it within the hour')
      assert.deepEqual(await store().archivesToSummarize('g2', { waitMinutes: 0, retryMinutes: 0, maxAttempts: 1 }), [])
      await q("DELETE FROM youtube_live_events WHERE guild_id = 'g2'")
      const [first] = await q("SELECT stream_ended_at FROM youtube_videos WHERE video_id = 'v2'")
      await store().saveLiveEvent('g1', 'v2', { eventID: 'ev9', status: 'completed', scheduledStart: null, scheduledEnd: null })
      const [again] = await q("SELECT stream_ended_at FROM youtube_videos WHERE video_id = 'v2'")
      assert.deepEqual(again.stream_ended_at, first.stream_ended_at, 'the first end is kept')
      await q("UPDATE youtube_videos SET archive_attempts = 0, archive_tried_at = NULL WHERE video_id = 'v2'")
      await store().saveSummary('g1', 'v2', '配信の要約')
      assert.deepEqual(await store().archivesToSummarize('g1', { waitMinutes: 0 }), [], 'not once summarized')
      await q("UPDATE youtube_videos SET summary = NULL, summary_created_at = NULL WHERE video_id = 'v2'")
      // An upload's event is not a stream: its video is never summarized as an archive.
      await q("DELETE FROM youtube_live_events WHERE video_id = 'v2'")
      await q("UPDATE youtube_videos SET stream_ended_at = NULL WHERE video_id = 'v2'")
      await store().saveLiveEvent('g1', 'v2', { eventID: 'ev9', status: 'completed', kind: 'upload' })
      assert.equal((await store().getLiveEvents('g1')).v2.kind, 'upload')
      assert.deepEqual(await store().archivesToSummarize('g1', { waitMinutes: -1 }), [])
      assert.equal((await q("SELECT stream_ended_at FROM youtube_videos WHERE video_id = 'v2'"))[0].stream_ended_at, null)
      await q("DELETE FROM youtube_live_events WHERE video_id = 'v2'")
    })

    test('stream events, settings and push subscriptions', async () => {
      await store().setLiveEvents('g1', true)
      await store().setLiveEvents('g2', false)
      await store().saveLiveEvent('g1', 'v2', { eventID: 'ev1', status: 'scheduled', scheduledStart: null, scheduledEnd: null })
      assert.equal((await store().getLiveEvents('g1')).v2.event_id, 'ev1')
      assert.equal((await store().getLiveEvents('g1', 'UC1')).v2.event_id, 'ev1')
      assert.deepEqual(await store().getLiveEvents('g1', 'UCother'), {})
      assert.deepEqual(await store().listLiveEventGuilds(), ['g1'])
      assert.equal((await store().getKnowledge('g1')).live_events, true)
      assert.equal((await store().getKnowledge('g2')).live_events, false)
      assert.deepEqual((await store().listChannels()).map(c => c.channel_id), ['UC1'])
      assert.equal(await store().isKnownChannel('UC1'), true)
      assert.deepEqual(await store().websubDue(new Date()), ['UC1'])
      await store().saveWebsub('UC1', new Date(Date.now() + 86400000))
      assert.deepEqual(await store().websubDue(new Date()), [])
    })

    test('video embeddings and summary batches', async () => {
      const embeddings = require('../../src/db/interfaces/postgres/embeddings')
      const batches = require('../../src/db/interfaces/postgres/summaryBatches')
      await batches.saveBatch({ name: 'batches/ys1', guildID: 'g1', channelID: 'c1', requesterID: 'u1', videoIDs: ['v2', 'extBatchVid'], model: 'gemini-3.8-flash' })
      await batches.saveBatch({ name: 'batches/ys2', guildID: 'g2', channelID: 'c2', requesterID: 'u2', videoIDs: ['v2'], model: 'gemini-3.8-flash' })
      const [ys] = await batches.runningBatches('g1')
      assert.deepEqual([ys.name, ys.guild_id, ys.channel_id, ys.requester_id, ys.model, ys.video_ids], ['batches/ys1', 'g1', 'c1', 'u1', 'gemini-3.8-flash', ['v2', 'extBatchVid']])
      const [ys2] = await batches.runningBatches('g2')
      assert.deepEqual(ys2.video_ids, [], 'v2 stays owned by batches/ys1 while running')
      await batches.deleteBatch('batches/ys2')
      assert.deepEqual([...(await store().videosInSummaryBatch(['v1', 'v2', 'extBatchVid']))].sort(), ['extBatchVid', 'v2'])
      assert.deepEqual([...await store().getVideoIds()].sort(), ['v1', 'v2'], 'external batch placeholder is not treated as a followed channel video')
      await batches.noteBatch('batches/ys1', { state: 'BATCH_STATE_RUNNING' })
      await batches.noteBatch('batches/ys1', { error: 'HTTP 503' })
      const [ysRow] = await q("SELECT state, last_error, checked_at IS NOT NULL AS checked FROM gemini_batches WHERE name = 'batches/ys1' AND kind = 'youtube_summary'")
      assert.deepEqual(ysRow, { state: 'BATCH_STATE_RUNNING', last_error: 'HTTP 503', checked: true })
      await batches.deleteBatch('batches/ys1')
      assert.deepEqual(await batches.runningBatches('g1'), [])
      assert.deepEqual(await q("SELECT video_id FROM youtube_videos WHERE video_id = 'extBatchVid'"), [], 'unsummarized external placeholder is cleaned up when batch ends')

      assert.deepEqual((await embeddings.videosForEmbedding()).map(v => [v.video_id, v.summary, v.text_hash]).sort(), [['v1', '要約1', null], ['v2', null, null]])
      const axis = i => { const v = new Int8Array(512); v[i] = 127; return v }
      const modelA = 'gemini-embedding-001'
      const modelB = 'gemini-embedding-2'
      assert.equal(await embeddings.hasVideoEmbeddings('g2', modelA), false)
      await embeddings.saveVideoEmbedding('v1', axis(0), 'h1', modelA)
      await embeddings.saveVideoEmbedding('v2', axis(1), 'h2', modelA)
      await embeddings.saveVideoEmbedding('nope', axis(0), 'h', modelA)
      assert.equal(await embeddings.hasVideoEmbeddings('g2', modelA), true)
      const scores = await embeddings.videoScores('g2', axis(0), modelA)
      assert.deepEqual(Object.fromEntries(Object.entries(scores).map(([id, s]) => [id, Math.round(s * 100) / 100])), { v1: 1, v2: 0 })
      assert.deepEqual(await embeddings.videoScores('g2', axis(0), modelB), {})
    })

    test('a channel the bot stops following goes with its videos; external summaries stay shared across servers', async () => {
      await store().deleteGuildYouTube('nobody')
      assert.equal(await store().getSummary('v1'), '要約1')

      // Another channel added: the first keeps everything accumulated.
      await store().setBotChannels([{ ref: '@chan', id: 'UC1' }, { ref: '@other', id: 'UC2' }])
      assert.deepEqual((await store().listChannels()).map(c => [c.channel_id, c.channel_ref]), [['UC1', '@chan'], ['UC2', '@other']])
      assert.deepEqual([...await store().getVideoIds('UC1')].sort(), ['v1', 'v2'])
      assert.equal(await store().isKnownChannel('UC2'), true)

      // The first dropped: its videos, embeddings and stream events go, while external summary x9 stays.
      await store().setBotChannels([{ ref: '@other', id: 'UC2' }])
      assert.deepEqual(await q('SELECT channel_id FROM youtube_channels'), [{ channel_id: 'UC2' }])
      assert.deepEqual(await q('SELECT video_id, channel_id, summary FROM youtube_videos'), [{ video_id: 'x9', channel_id: null, summary: '他の動画' }])
      assert.deepEqual(await store().getLiveEvents('g1'), {})
      assert.equal(await store().isKnownChannel('UC1'), false)

      await store().deleteGuildYouTube('g2')
      await store().deleteGuildYouTube('g1')
      assert.equal(await store().getSummary('x9'), '他の動画')
      assert.deepEqual(await q("SELECT id FROM guilds WHERE id IN ('g1', 'g2') AND youtube_live_events"), [])
      await q("DELETE FROM youtube_videos WHERE video_id = 'x9'")
      await store().setBotChannels([])
      assert.deepEqual(await q('SELECT * FROM youtube_channels'), [])
      // A sync that ends after its channel was dropped stores nothing.
      await store().saveSync({ channel, videos: [video('v1')] })
      assert.deepEqual(await q('SELECT * FROM youtube_videos'), [])
      assert.equal(await store().getKnowledge('g1'), null)
    })
  })

  describe('twitch', () => {
    test('the channels followed and their archives; ones Twitch dropped go with a complete read', async () => {
      // The fakes replace this store for the other tests: the real one, freshly loaded.
      delete require.cache[require.resolve('../../src/db/interfaces/postgres/twitch')]
      const store = require('../../src/db/interfaces/postgres/twitch')
      await store.setChannels([{ id: '1', login: 'nobaman', displayName: 'のばまん', description: '配信' }, { id: '2', login: 'other' }])
      const vod = (id, day) => ({ id, title: `配信 ${id}`, url: `https://www.twitch.tv/videos/${id}`, publishedAt: `2026-11-0${day}T00:00:00Z`, duration: '1h', viewCount: 3 })
      assert.equal(await store.saveArchives('1', [vod('a', 3), vod('b', 2)]), 2)
      assert.equal(await store.saveArchives('1', [vod('c', 4), vod('a', 3)], { complete: true }), 1)
      assert.deepEqual((await store.getArchives()).map(v => [v.video_id, v.login]), [['c', 'nobaman'], ['a', 'nobaman']])
      const overview = await store.getOverview()
      assert.deepEqual(overview.map(c => [c.login, c.video_count, !!c.synced_at]), [['nobaman', 2, true], ['other', 0, false]])
      // A channel no longer followed goes with its archives; a login that moved to another account moves.
      await store.setChannels([{ id: '3', login: 'nobaman' }])
      assert.deepEqual((await store.listChannels()).map(c => [c.user_id, c.login]), [['3', 'nobaman']])
      assert.deepEqual(await q('SELECT * FROM twitch_videos'), [])
    })
  })

  describe('steam', () => {
    test('the accounts followed, their games, reviews, wishlist and cached app names', async () => {
      delete require.cache[require.resolve('../../src/db/interfaces/postgres/steam')]
      const store = require('../../src/db/interfaces/postgres/steam')
      await store.setProfiles([
        { steamId: '76561198995446647', accountRef: 'nobaman', personaName: 'Nobaman', customUrl: 'nobaman', level: 70, gameCount: 752 },
        { steamId: '76561198000000000', accountRef: 'other' }
      ])

      const res1 = await store.saveAccountData('76561198995446647', {
        profile: { personaName: 'Nobaman', wishlistCount: 1 },
        games: [
          { appId: 570, name: 'Dota 2', nameEn: 'Dota 2', playtimeHours: 1000, recentHours: 2 },
          { appId: 255710, name: 'Cities: Skylines', nameEn: 'Cities: Skylines', playtimeHours: 50 }
        ],
        reviews: [
          { appId: 570, name: 'Dota 2', recommended: true, hoursOnRecord: 1000, posted: '2023年5月', content: '神ゲー', url: 'https://steamcommunity.com/id/nobaman/recommended/570/' }
        ],
        wishlist: [
          { appId: 1091500, name: 'サイバーパンク2077', nameEn: 'Cyberpunk 2077', priority: 1, addedAt: new Date('2026-01-01T00:00:00Z') }
        ]
      })
      assert.deepEqual(res1, { newGames: 2, newReviews: 1 })
      const known = await store.knownApps([570, 999999])
      assert.deepEqual(known.get(570), { name: 'Dota 2', nameEn: 'Dota 2' })
      assert.equal(known.has(999999), false)

      await store.saveApps([{ appId: 255710, name: 'シティーズ: スカイライン', nameEn: 'Cities: Skylines' }])
      assert.deepEqual((await store.knownApps([255710])).get(255710), { name: 'シティーズ: スカイライン', nameEn: 'Cities: Skylines' })
      await store.saveApps([{ appId: 255710, name: 'Cities: Skylines', nameEn: 'Cities: Skylines' }])

      // Playtime only grows on re-sync; games accumulate.
      const res2 = await store.saveAccountData('76561198995446647', {
        games: [{ appId: 570, name: 'Dota 2', playtimeHours: 800, recentHours: null }],
        reviews: [{ appId: 570, name: 'Dota 2', recommended: true, hoursOnRecord: 1000, posted: '2023年5月', content: '神ゲー', url: 'https://steamcommunity.com/id/nobaman/recommended/570/' }]
      })
      assert.deepEqual(res2, { newGames: 0, newReviews: 0 })
      const games = await store.getGames()
      assert.deepEqual(games.map(g => [g.app_id, g.name, g.playtime_hours]), [[570, 'Dota 2', 1000], [255710, 'Cities: Skylines', 50]])
      const reviews = await store.getReviews()
      assert.deepEqual(reviews.map(r => [r.app_id, r.name, r.recommended, r.content]), [[570, 'Dota 2', true, '神ゲー']])
      const wishlist = await store.getWishlist()
      assert.deepEqual(wishlist.map(w => [w.app_id, w.name, w.name_en, w.priority]), [[1091500, 'サイバーパンク2077', 'Cyberpunk 2077', 1]])
      const overview = await store.getOverview()
      assert.deepEqual(overview.map(p => [p.account_ref, p.stored_game_count, p.review_count, p.stored_wishlist_count]), [
        ['nobaman', 2, 1, 1],
        ['other', 0, 0, 0]
      ])

      // Replacing wishlist deletes unowned/unreviewed wishlist-only rows and updates owned rows cleanly.
      await store.saveAccountData('76561198995446647', { wishlist: [{ appId: 570, name: 'Dota 2', priority: 2 }] })
      assert.deepEqual((await store.getWishlist()).map(w => [w.app_id, w.priority]), [[570, 2]])
      assert.deepEqual((await q('SELECT app_id FROM steam_games ORDER BY app_id')).map(r => r.app_id), [570, 255710])
      await store.saveAccountData('76561198995446647', { wishlist: [{ appId: 255710, name: 'Cities: Skylines', priority: 1 }] })
      assert.deepEqual((await store.getWishlist()).map(w => [w.app_id, w.priority]), [[255710, 1]])
      assert.deepEqual(await q('SELECT wishlisted, wishlist_priority FROM steam_games WHERE app_id = 570'), [{ wishlisted: false, wishlist_priority: null }])

      // Dropping an account cascades to its games, reviews and wishlist.
      await store.setProfiles([{ steamId: '76561198000000000', accountRef: 'other' }])
      assert.deepEqual(await q('SELECT * FROM steam_games'), [])
    })
  })

  describe('mentionLogs', () => {
    test('records mention requests and bot responses per server and cascades on guild delete', async () => {
      delete require.cache[require.resolve('../../src/db/interfaces/postgres/mentionLogs')]
      const store = require('../../src/db/interfaces/postgres/mentionLogs')
      await require('../../src/db/interfaces/postgres/create').createGuild({ id: 'g1', ownerID: 'o1' })

      const id1 = await store.saveMentionLog({
        guildID: 'g1',
        channelID: 'c1',
        messageID: 'm101',
        replyMessageID: 'r101',
        userID: 'u1',
        userName: 'alice',
        kind: 'chat',
        request: 'こんにちは',
        prompt: null,
        response: 'やあ、元気？',
        model: 'gemini-3.8-flash',
        promptTokens: 120,
        cachedTokens: 80,
        outputTokens: 15,
        thinkingTokens: 30,
        geminiCalls: 1
      })
      assert.ok(id1)

      const id2 = await store.saveMentionLog({
        guildID: 'g1',
        channelID: 'c1',
        messageID: 'm102',
        replyMessageID: 'r102',
        userID: 'u2',
        userName: 'bob',
        kind: 'event',
        request: '11/3 19時から交流会',
        prompt: '告知本文',
        response: 'イベントを登録しました: https://discord.com/events/g1/ev1',
        model: 'gemini-3.8-flash',
        promptTokens: 200,
        cachedTokens: 100,
        outputTokens: 40,
        thinkingTokens: 50,
        geminiCalls: 2
      })
      assert.ok(id2)

      const refusedID = await store.saveMentionLog({
        guildID: 'g1',
        channelID: 'c1',
        messageID: 'm100',
        userID: 'u3',
        kind: 'refused',
        request: '30分睡眠配信はどう思いますか？',
        response: 'ごめん',
        blockReason: 'PROHIBITED_CONTENT',
        fallbacks: 'gemini-3.8-flash refused (PROHIBITED_CONTENT) → without server',
        context: 'sent: server, members',
        aiTranscript: {
          systems: { h1: 'SYS' },
          calls: [
            { at: '2026-11-18T05:09:40Z', model: 'm', purpose: 'mention', system: 'h1', tools: ['list_channels'], safetySettings: [{ category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_LOW_AND_ABOVE' }], fromTurn: 0, turns: [{ role: 'user', parts: [{ text: '依頼の本文' }, { picture: { mimeType: 'image/png', bytes: 30 } }] }], response: { finishReason: 'STOP', parts: [{ functionCall: { name: 'list_channels', args: {} } }] } },
            { at: '2026-11-18T05:09:45Z', model: 'm', purpose: 'mention', attempts: 3, system: 'h1', fromTurn: 1, turns: [{ role: 'model', parts: [{ functionCall: { name: 'list_channels', args: {} } }] }, { role: 'user', parts: [{ functionResponse: { name: 'list_channels', response: { result: '#general' } } }] }], response: { finishReason: 'SAFETY', safetyRatings: [{ category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', probability: 'LOW', blocked: true }, { category: 'HARM_CATEGORY_HATE_SPEECH', probability: 'NEGLIGIBLE' }], parts: [] } }
          ]
        }
      })
      const [refused] = (await store.getMentionLogs('g1', { userID: 'u3' }))
      assert.equal(refused.id, refusedID)
      assert.deepEqual([refused.block_reason, refused.fallbacks, refused.context], ['PROHIBITED_CONTENT', 'gemini-3.8-flash refused (PROHIBITED_CONTENT) → without server', 'sent: server, members'])
      const calls = await store.getAiCalls(refusedID)
      assert.deepEqual(calls.map(c => [c.seq, c.finish_reason, c.blocked_by, c.tool_count, Number(c.sent_messages)]), [[0, 'STOP', null, 1, 2], [1, 'SAFETY', 'HARM_CATEGORY_SEXUALLY_EXPLICIT:LOW', null, 2]])
      assert.deepEqual(calls.map(c => c.attempts), [1, 3], 'how many times each call was sent')
      assert.equal(calls[0].system_head, 'SYS')
      assert.equal(calls[0].received, 'function_call(list_channels): {}')
      assert.deepEqual(calls[0].messages.map(m => [m.direction, m.turn, m.role, m.kind, m.name, m.content]), [
        ['sent', 0, 'user', 'text', null, '依頼の本文'],
        ['sent', 0, 'user', 'picture', null, 'image/png 30 bytes'],
        ['received', null, 'model', 'function_call', 'list_channels', '{}']
      ])
      assert.deepEqual(calls[1].messages.map(m => [m.turn, m.kind, m.content]), [[1, 'function_call', '{}'], [2, 'function_response', '{"result":"#general"}']])
      const [logRow] = (await pool.query('SELECT ai_calls FROM v_mention_logs WHERE id = $1', [refusedID])).rows
      assert.equal(Number(logRow.ai_calls), 2)
      // Saving the same system instructions again keeps one row.
      await store.saveMentionLog({ guildID: 'g1', channelID: 'c1', messageID: 'm099', userID: 'u3', kind: 'chat', request: 'x', response: 'y', aiTranscript: { systems: { h1: 'SYS' }, calls: [{ model: 'm', system: 'h1', turns: [] }] } })
      assert.equal(Number((await pool.query("SELECT count(*) FROM mention_ai_systems WHERE hash = 'h1'")).rows[0].count), 1)
      await require('../../src/db/interfaces/postgres/delete').deleteMessage('m099')
      await require('../../src/db/interfaces/postgres/delete').deleteMessage('m100')

      const all = await store.getMentionLogs('g1')
      assert.equal(all.length, 2)
      assert.equal(all[0].message_id, 'm102')
      assert.equal(all[0].kind, 'event')
      assert.equal(all[0].request, '11/3 19時から交流会')
      assert.equal(all[0].prompt, '告知本文')
      assert.equal(all[1].message_id, 'm101')
      assert.equal(all[1].response, 'やあ、元気？')

      const byUser = await store.getMentionLogs('g1', { userID: 'u1' })
      assert.equal(byUser.length, 1)
      assert.equal(byUser[0].user_name, 'alice')

      await store.saveMentionLog({
        guildID: 'g1',
        channelID: 'c1',
        messageID: 'm103',
        replyMessageID: 'r103',
        userID: 'u1',
        userName: 'alice',
        kind: 'forum',
        request: '募集スレッド立てて',
        response: 'フォーラムに投稿しました: https://discord.com/channels/g1/7001'
      })
      assert.equal(await store.findPostCreator('g1', '7001'), 'u1')
      assert.equal(await store.findPostCreator('g1', '9999'), null)

      // Replies continue a conversation: a tree of any depth, which branches.
      const save = (messageID, replyID, repliedTo, followUps = null) => store.saveMentionLog({ guildID: 'g1', channelID: 'c1', messageID, replyMessageID: replyID, followUpMessageIDs: followUps, userID: 'u4', kind: 'chat', request: messageID, response: replyID, repliedToMessageID: repliedTo })
      const root = await save('t1', 'tr1', null, ['tr1b', 'tr1c'])
      const a = await save('t2', 'tr2', 'tr1') // replies to the bot's answer to t1
      const b = await save('t3', 'tr3', 'tr1c') // another member replies to the last part of the same, split answer
      const c = await save('t4', 'tr4', 'tr2') // and the conversation goes on under t2
      const other = await save('t5', 'tr5', 'nothing-logged')
      const thread = await store.getThread(c)
      assert.deepEqual(thread.map(r => [Number(r.mention_log_id), r.depth, r.parent_id === null ? null : Number(r.parent_id)]), [
        [Number(root), 0, null], [Number(a), 1, Number(root)], [Number(b), 1, Number(root)], [Number(c), 2, Number(a)]
      ])
      assert.ok(thread.every(r => Number(r.thread_id) === Number(root)))
      assert.deepEqual((await store.getMentionLogs('g1', { userID: 'u4' })).find(r => r.message_id === 't1').follow_up_message_ids, ['tr1b', 'tr1c'])
      const below = (await pool.query('SELECT id FROM mention_logs WHERE parent_id = $1 ORDER BY id', [a])).rows
      assert.deepEqual(below.map(r => Number(r.id)), [Number(c)])
      assert.deepEqual((await store.getThread(other)).map(r => [r.depth, r.parent_id]), [[0, null]], 'a reply to something not logged starts its own thread')
      const purge = require('../../src/db/interfaces/postgres/delete')
      for (const id of ['t1', 't2', 't3', 't4', 't5']) await purge.deleteMessage(id)

      // A mention is logged when it arrives, and brought up to date as it is handled.
      const live = await store.startMentionLog({ guildID: 'g1', channelID: 'c1', messageID: 's1', userID: 'u5', userName: 'eve', request: '児童' })
      const status = async () => (await pool.query('SELECT status, kind, response, finished_at, gemini_calls FROM v_mention_logs WHERE id = $1', [live])).rows[0]
      assert.deepEqual(await status(), { status: 'received', kind: null, response: null, finished_at: null, gemini_calls: 0 })
      const transcript = { systems: { h9: 'SYS9' }, calls: [{ model: 'm', purpose: 'mention', system: 'h9', turns: [{ role: 'user', parts: [{ text: '依頼' }] }] }] }
      await store.updateMentionLog(live, { status: 'generating', replyMessageID: 'sr1', aiTranscript: transcript })
      transcript.calls.push({ model: 'm', purpose: 'mention', system: 'h9', fromTurn: 1, turns: [{ role: 'model', parts: [{ text: '答え' }] }] })
      await store.updateMentionLog(live, { status: 'waiting', geminiCalls: 2, aiTranscript: transcript })
      assert.equal((await status()).status, 'waiting')
      await store.updateMentionLog(live, { status: 'done', kind: 'chat', response: 'やあ', aiTranscript: transcript })
      const done = await status()
      assert.deepEqual([done.status, done.kind, done.response, done.gemini_calls, done.finished_at !== null], ['done', 'chat', 'やあ', 2, true])
      assert.deepEqual((await store.getAiCalls(live)).map(c => [c.seq, c.messages.length]), [[0, 1], [1, 1]], 'each call saved once, though the transcript was given three times')
      // One left unfinished with nothing recorded for 30 minutes reads as interrupted.
      const stuck = await store.startMentionLog({ guildID: 'g1', channelID: 'c1', messageID: 's2', userID: 'u5' })
      await pool.query("UPDATE mention_logs SET status = 'generating', created_at = now() - INTERVAL '40 minutes', updated_at = now() - INTERVAL '40 minutes' WHERE id = $1", [stuck])
      assert.equal((await pool.query('SELECT status FROM v_mention_logs WHERE id = $1', [stuck])).rows[0].status, 'interrupted')
      // Its history, and one that ended in an error.
      assert.deepEqual((await store.getEvents(live)).map(e => [e.event, e.detail]), [['status', 'received'], ['status', 'generating'], ['status', 'waiting'], ['status', 'done']])
      const failed = await store.saveMentionLog({ guildID: 'g1', channelID: 'c1', messageID: 's4', userID: 'u5', kind: 'error', request: 'x', response: '⚠️', fallbacks: 'a → b; b → c', blockReason: 'SAFETY' })
      const [f] = (await pool.query('SELECT status, kind, block_reason, fallbacks, follow_up_message_ids, parent_id FROM v_mention_logs WHERE id = $1', [failed])).rows
      assert.deepEqual(f, { status: 'failed', kind: 'error', block_reason: 'SAFETY', fallbacks: 'a → b; b → c', follow_up_message_ids: null, parent_id: null })
      assert.deepEqual((await store.getEvents(failed)).map(e => e.event), ['status', 'status', 'fallback', 'fallback', 'refused'])
      for (const id of ['s4']) await purge.deleteMessage(id)
      // Deleting the second part of a split answer deletes its log, as deleting the first does.
      const split = await store.saveMentionLog({ guildID: 'g1', channelID: 'c1', messageID: 's3', replyMessageID: 'sr3', followUpMessageIDs: ['sr3b'], userID: 'u5', kind: 'chat', request: 'x', response: 'y' })
      assert.equal(await store.isReplyMessage('g1', 'sr3'), true, 'primary reply message is recognized')
      assert.equal(await store.isReplyMessage('g1', 'sr3b'), true, 'follow-up reply message is recognized via follow_up_message_ids')
      assert.equal(await store.isReplyMessage('g1', 'not-a-reply'), false)
      assert.equal(await store.isReplyMessage('g2', 'sr3b'), false, 'scoped by guild_id')
      await purge.deleteMessage('sr3b')
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM mention_logs WHERE id = $1', [split])).rows[0].n, 0)
      for (const id of ['s1', 's2']) await purge.deleteMessage(id)

      const del = require('../../src/db/interfaces/postgres/delete')
      await del.deleteMessage('m101')
      await del.deleteMessages(['r102', 'm103'])
      assert.deepEqual(await store.getMentionLogs('g1'), [], 'deleting request or reply messages purges mention_logs')
    })
  })

  describe('streamer style store, Discord 2-turn reply pairs, and YouTube style videos', () => {
    test('persists and reads back streamer_style profile, exemplars, and dialogue pairs', async (t) => {
      const { restoreStreamerStyleStore, installStreamerStyleStore } = require('../helpers/fakes')
      restoreStreamerStyleStore()
      t.after(() => installStreamerStyleStore())
      const store = require('../../src/db/interfaces/postgres/streamerStyle')
      assert.equal(await store.getStyle(), null)
      await store.saveStyle({
        profile: '- 一人称は俺',
        quantitative: '- 句点 0%',
        exemplars: ['いや草w', 'それな'],
        dialoguePairs: [{ partner: 'おすすめある？', reply: 'これマジで面白いよ' }],
        sourceHash: 'abc12345:deadbeef',
        updatedAt: Date.parse('2026-11-18T12:00:00Z')
      })
      const loaded = await store.getStyle()
      assert.equal(loaded.profile, '- 一人称は俺')
      assert.equal(loaded.quantitative, '- 句点 0%')
      assert.deepEqual(loaded.exemplars, ['いや草w', 'それな'])
      assert.deepEqual(loaded.dialoguePairs, [{ partner: 'おすすめある？', reply: 'これマジで面白いよ' }])
      assert.equal(loaded.sourceHash, 'abc12345:deadbeef')
      assert.equal(loaded.updatedAt, Date.parse('2026-11-18T12:00:00Z'))
      await store.deleteStyle()
      assert.equal(await store.getStyle(), null)
    })

    test('discordPosts.recentReplyPairs returns explicit replies first and falls back to adjacent non-streamer turns within 90s', async () => {
      const discordPosts = require('../../src/db/interfaces/postgres/discordPosts')
      const { toStoredContent } = require('../../src/db/interfaces/postgres/create')
      await q(`INSERT INTO messages (id, author_id, content, ts, channel_id, guild_id, reply_to) VALUES
        ('rp_p1', 'u_fan', $1, '2026-11-18T10:00:00Z', 'c1', 'g1', NULL),
        ('rp_r1', 'u_streamer', $2, '2026-11-18T10:05:00Z', 'c1', 'g1', 'rp_p1'),
        ('rp_p2', 'u_fan2', $3, '2026-11-18T10:10:00Z', 'c1', 'g1', NULL),
        ('rp_r2', 'u_streamer', $4, '2026-11-18T10:10:30Z', 'c1', 'g1', NULL),
        ('rp_r3', 'u_streamer', $5, '2026-11-18T10:10:45Z', 'c1', 'g1', NULL)
        ON CONFLICT (id) DO NOTHING`, [
        toStoredContent('おすすめの(ゲーム)教えて！'),
        toStoredContent('いや普通にこれ面白いよw'),
        toStoredContent('今日めっちゃ寒くない？'),
        toStoredContent('わかる布団から出られん'),
        toStoredContent('あとコーヒーも飲みたい')
      ])
      await discordPosts.savePosts([
        { id: 'rp_r1', guildID: 'g1', channelID: 'c1', channelName: '雑談', authorID: 'u_streamer', content: 'いや普通にこれ面白いよw', createdAt: new Date('2026-11-18T10:05:00Z') },
        { id: 'rp_r2', guildID: 'g1', channelID: 'c1', channelName: '雑談', authorID: 'u_streamer', content: 'わかる布団から出られん', createdAt: new Date('2026-11-18T10:10:30Z') },
        { id: 'rp_r3', guildID: 'g1', channelID: 'c1', channelName: '雑談', authorID: 'u_streamer', content: 'あとコーヒーも飲みたい', createdAt: new Date('2026-11-18T10:10:45Z') }
      ])

      const pairs = await discordPosts.recentReplyPairs(['g1'], ['u_streamer'], 10)
      assert.equal(pairs.length, 2, 'consecutive self-message rp_r3 is excluded while explicit and adjacent pairs are kept')
      assert.equal(pairs[0].id, 'rp_r1')
      assert.equal(pairs[0].explicit, true)
      assert.equal(pairs[0].partner_content, 'おすすめの(ゲーム)教えて！', 'escaped markdown in messages.content is decoded')
      assert.equal(pairs[0].reply_content, 'いや普通にこれ面白いよw')
      assert.equal(pairs[1].id, 'rp_r2')
      assert.equal(pairs[1].explicit, false)
      assert.equal(pairs[1].partner_content, '今日めっちゃ寒くない？')
    })

    test('youtube.recentVideosForStyle returns recent non-live/non-upcoming videos of followed channels', async () => {
      const youtubeDB = require('../../src/db/interfaces/postgres/youtube')
      await q("INSERT INTO youtube_channels (channel_id, channel_ref, title, position) VALUES ('UCstyle1', '@style', 'スタイルch', 99) ON CONFLICT DO NOTHING")
      await q(`INSERT INTO youtube_videos (video_id, channel_id, title, duration, published_at, live_status, summary, summary_created_at) VALUES
        ('styleVid001', 'UCstyle1', '完了動画', 'PT12M30S', '2026-11-18T09:00:00Z', 'none', '「ご安心を」と発言', now()),
        ('styleVid002', 'UCstyle1', '予定配信', NULL, '2026-11-19T09:00:00Z', 'upcoming', NULL, NULL)
        ON CONFLICT (video_id) DO NOTHING`)
      const list = await youtubeDB.recentVideosForStyle(50)
      assert.ok(list.some(v => v.video_id === 'styleVid001' && v.summary === '「ご安心を」と発言'))
      assert.ok(!list.some(v => v.video_id === 'styleVid002'))
    })
  })

  describe('altDetection', () => {
    test('stores per-guild flag, member snapshots, message/embedding lookups, and alert cooldown history', async () => {
      require('../helpers/fakes').restoreAltDetectionStore()
      const altDB = require('../../src/db/interfaces/postgres/altDetection')
      const { toStoredContent } = require('../../src/db/interfaces/postgres/create')
      await require('../../src/db/interfaces/postgres/create').createGuild({ id: 'g_alt', ownerID: 'o1' })
      altDB.resetCache()

      assert.equal(await altDB.isAltDetectionEnabled('g_alt'), false)
      assert.equal(await altDB.setAltDetection('g_alt', true), true)
      assert.equal(await altDB.isAltDetectionEnabled('g_alt'), true)
      altDB.resetCache('g_alt')
      assert.equal(await altDB.isAltDetectionEnabled('g_alt'), true)

      const banTime = new Date(Date.now() - 2 * 86400 * 1000)
      await altDB.upsertMemberProfile('g_alt', {
        userID: 'u_banned',
        username: 'troll_main',
        globalName: 'トロール',
        avatarHash: 'hash_abc',
        inviteCode: 'INV01',
        joinedAt: new Date(banTime.getTime() - 19 * 86400 * 1000),
        status: 'active'
      })
      await altDB.markMemberStatus('g_alt', 'u_banned', 'banned', { reason: '荒らし', at: banTime })
      await altDB.markMemberStatus('g_alt', 'u_restricted', 'restricted', {
        reason: '違反者ロール付与',
        at: banTime,
        profile: { username: 'muted_user' }
      })
      await altDB.upsertMemberProfile('g_alt', {
        userID: 'u_suspect',
        username: 'troll_sub2',
        inviteCode: 'INV01',
        joinedAt: new Date(banTime.getTime() + 20 * 60 * 1000),
        status: 'active'
      })

      const bannedProf = await altDB.getMemberProfile('g_alt', 'u_banned')
      assert.equal(bannedProf.status, 'banned')
      assert.equal(bannedProf.moderationReason, '荒らし')
      assert.equal(bannedProf.inviteCode, 'INV01', 'upsert preserves existing invite_code')

      const candidates = await altDB.getCandidateProfiles('g_alt', 'u_suspect')
      assert.equal(candidates[0].userID, 'u_banned')
      assert.equal(candidates[1].userID, 'u_restricted')
      assert.equal(candidates[1].status, 'restricted')

      const unitVec = `[${['1', ...Array(511).fill('0')].join(',')}]`
      await q(`INSERT INTO messages (id, author_id, content, ts, channel_id, guild_id, embedding, embedding_model) VALUES
        ('alt_m1', 'u_banned', $1, now() - interval '2 days', 'c1', 'g_alt', $4::halfvec, 'gemini-embedding-001'),
        ('alt_m2', 'u_banned', $2, now() - interval '1 day', 'c1', 'g_alt', $4::halfvec, 'gemini-embedding-001'),
        ('alt_m3', 'u_banned', $3, now() - interval '12 hours', 'c1', 'g_alt', $4::halfvec, 'gemini-embedding-001')`, [
        toStoredContent('それマジ草なんだが'),
        toStoredContent('いや普通に草でしょ'),
        toStoredContent('今日も寝不足で草'),
        unitVec
      ])
      const msgs = await altDB.getMemberMessages('g_alt', 'u_banned')
      assert.equal(msgs.length, 3)
      assert.equal(msgs[0].content, '今日も寝不足で草')

      const centroid = await altDB.getAuthorEmbeddingCentroid('g_alt', 'u_banned')
      assert.equal(centroid.length, 512)
      assert.ok(Math.abs(centroid[0] - 1) < 0.01)

      // Semantic search discovers disguised accounts by author embedding centroid
      const orthVec = `[${['0', '1', ...Array(510).fill('0')].join(',')}]`
      await q(`INSERT INTO messages (id, author_id, content, ts, channel_id, guild_id, embedding, embedding_model) VALUES
        ('alt_o1', 'u_other', $1, now() - interval '2 days', 'c1', 'g_alt', $2::halfvec, 'gemini-embedding-001'),
        ('alt_o2', 'u_other', $1, now() - interval '1 day', 'c1', 'g_alt', $2::halfvec, 'gemini-embedding-001'),
        ('alt_o3', 'u_other', $1, now() - interval '6 hours', 'c1', 'g_alt', $2::halfvec, 'gemini-embedding-001')`, [
        toStoredContent('全く別トピックの発言'),
        orthVec
      ])
      const similarAuthors = await altDB.findSimilarAuthorsByEmbedding('g_alt', 'u_suspect', centroid, { limit: 5 })
      assert.equal(similarAuthors.length, 2)
      assert.equal(similarAuthors[0].authorID, 'u_banned')
      assert.ok(similarAuthors[0].similarity > 0.99)
      assert.equal(similarAuthors[1].authorID, 'u_other')
      assert.ok(similarAuthors[1].similarity < 0.1)

      assert.equal(await altDB.hasRecentOffender('g_alt', { days: 30 }), true)
      assert.equal(await altDB.hasRecentOffender('g_no_offender', { days: 30 }), false)
      assert.equal(await altDB.hasRecentOffender('g_no_offender', { days: 30, includeCrossGuild: true }), true)

      const xBans = await altDB.getCrossGuildBans('u_banned', 'g_no_offender')
      assert.equal(xBans.length, 1)
      assert.equal(xBans[0].guildID, 'g_alt')
      assert.equal(xBans[0].reason, '荒らし')

      const xBanMap = await altDB.getCrossGuildBansForUsers(['u_banned', 'u_suspect'], 'g_no_offender')
      assert.equal(xBanMap.size, 1)
      assert.equal(xBanMap.get('u_banned')[0].guildID, 'g_alt')

      const otherBannedProfiles = await altDB.getOtherGuildBannedProfiles('g_no_offender')
      assert.equal(otherBannedProfiles.length, 1)
      assert.equal(otherBannedProfiles[0].userID, 'u_banned')
      assert.equal(otherBannedProfiles[0].crossGuild, true)

      const xSemBanned = await altDB.findSimilarBannedAuthorsAcrossGuilds('g_no_offender', 'u_suspect', centroid, { limit: 5 })
      assert.equal(xSemBanned.length, 1)
      assert.equal(xSemBanned[0].guildID, 'g_alt')
      assert.equal(xSemBanned[0].authorID, 'u_banned')
      assert.ok(xSemBanned[0].similarity > 0.99)

      // Snapshot before bulk delete preserves deleted messages even after hard deletion from `messages`
      const snapshotted = await altDB.snapshotMessagesBeforeDelete(['alt_m1'], { deletedBy: 'moderator', moderatorID: 'mod_1' })
      assert.equal(snapshotted.length, 1)
      assert.equal(snapshotted[0].content, 'それマジ草なんだが')
      assert.equal(snapshotted[0].deletedBy, 'moderator')
      assert.equal(snapshotted[0].moderatorID, 'mod_1')
      await q("DELETE FROM messages WHERE id = 'alt_m1'")
      await altDB.recordMessageSnapshot('g_alt', {
        messageID: 'alt_m_self',
        authorID: 'u_banned',
        channelID: 'c1',
        eventType: 'deleted',
        deletedBy: 'unknown',
        content: '自己削除のテスト発言',
        originalTs: new Date()
      })
      assert.equal(await altDB.updateSnapshotDeletionActor('g_alt', 'alt_m_self', { deletedBy: 'self' }), true)
      await altDB.recordMessageSnapshot('g_alt', {
        messageID: 'alt_m_edit',
        authorID: 'u_banned',
        channelID: 'c1',
        eventType: 'edited',
        content: '編集前の危険な発言',
        originalTs: new Date()
      })
      // Never downgrade an already-confirmed moderator deletion back to self/unknown (e.g. delayed audit-log race)
      assert.equal(await altDB.updateSnapshotDeletionActor('g_alt', 'alt_m1', { deletedBy: 'self' }), true)
      // And snapshotMessagesBeforeDelete('purge') upgrades an already-inserted self/bulk snapshot row (and never downgrades to bulk/self)
      await altDB.recordMessageSnapshot('g_alt', {
        messageID: 'alt_m_race',
        authorID: 'u_banned',
        channelID: 'c1',
        eventType: 'deleted',
        deletedBy: 'self',
        content: '検索削除と競合した発言',
        originalTs: new Date()
      })
      await altDB.snapshotMessagesBeforeDelete(['alt_m_race'], { deletedBy: 'purge', moderatorID: 'bot_mod_1' })
      assert.equal(await altDB.updateSnapshotDeletionActor('g_alt', 'alt_m_race', { deletedBy: 'bulk' }), true)
      await altDB.recordMessageSnapshot('g_alt', {
        messageID: 'alt_m_bot',
        authorID: 'u_banned',
        channelID: 'c1',
        eventType: 'deleted',
        deletedBy: 'bot',
        moderatorID: 'bot_auto_1',
        content: 'Bot自動削除された発言',
        originalTs: new Date()
      })

      const withDeleted = await altDB.getMemberMessages('g_alt', 'u_banned')
      assert.ok(withDeleted.some(m => m.deleted && m.deletedBy === 'moderator' && m.moderatorID === 'mod_1' && m.content === 'それマジ草なんだが'), 'mod-deleted message still returned with actor and never downgraded to self')
      assert.ok(withDeleted.some(m => m.deleted && m.deletedBy === 'purge' && m.moderatorID === 'bot_mod_1' && m.content === '検索削除と競合した発言'), 'raced snapshot upgraded to purge and not downgraded to bulk')
      assert.ok(withDeleted.some(m => m.deleted && m.deletedBy === 'bot' && m.moderatorID === 'bot_auto_1' && m.content === 'Bot自動削除された発言'), 'bot-deleted snapshot persisted')
      assert.ok(withDeleted.some(m => m.deleted && m.deletedBy === 'self' && m.content === '自己削除のテスト発言'), 'self-deleted message updated with actor')
      assert.ok(withDeleted.some(m => m.editedBefore && m.content === '編集前の危険な発言'), 'pre-edit snapshot returned')
      const withoutDeleted = await altDB.getMemberMessages('g_alt', 'u_banned', { includeDeleted: false })
      assert.ok(!withoutDeleted.some(m => m.deleted))

      const recentMap = await altDB.getRecentAuthorsMessages('g_alt', 'u_suspect')
      assert.ok(recentMap.get('u_banned')?.some(m => m.deleted && m.content === 'それマジ草なんだが'))

      // syncGuildBannedProfiles batch-upserts historical bans, never downgrades rejoined active members,
      // and reconciles explicit unbans + authoritative ban lists
      const syncRes = await altDB.syncGuildBannedProfiles('g_alt', [
        { userID: 'u_banned', username: 'troll_main', globalName: 'トロール改', avatarHash: 'hash_abc', moderationReason: '荒らし' },
        { userID: 'u_synced_zero_msg', username: 'silent_raider', globalName: '無言荒らし', statusAt: new Date(banTime.getTime() + 60 * 1000), moderationReason: 'スパム' },
        // Old audit-log ban predating u_suspect's joinedAt -> must NOT overwrite active u_suspect
        { userID: 'u_suspect', username: 'troll_sub2', statusAt: new Date(banTime.getTime() - 86400 * 1000), moderationReason: '過去の誤BAN' }
      ])
      assert.equal(syncRes.upserted, 3)
      assert.equal((await altDB.getMemberProfile('g_alt', 'u_suspect')).status, 'active', 'rejoined active member stays active')
      assert.equal((await altDB.getMemberProfile('g_alt', 'u_synced_zero_msg')).status, 'banned')

      // getOtherGuildBannedMessages loads only banned authors who actually have stored/deleted messages
      const xMsgs = await altDB.getOtherGuildBannedMessages('g_no_offender', 'u_suspect')
      assert.equal(xMsgs.has('u_synced_zero_msg'), false, '0-message banned user does not occupy a slot')
      assert.ok(xMsgs.get('u_banned')?.some(m => m.deleted && m.deletedBy === 'moderator' && m.content === 'それマジ草なんだが'))
      assert.ok(xMsgs.get('u_banned')?.some(m => !m.deleted && m.content === '今日も寝不足で草'))

      // Explicit unban newer than ban timestamp clears banned status
      const unbanRes = await altDB.syncGuildBannedProfiles('g_alt', [], {
        unbanned: [{ userID: 'u_synced_zero_msg', at: new Date(banTime.getTime() + 5 * 60 * 1000) }]
      })
      assert.equal(unbanRes.unbanned, 1)
      assert.equal((await altDB.getMemberProfile('g_alt', 'u_synced_zero_msg')).status, 'left')

      assert.equal(await altDB.hasRecentAlert('g_alt', 'u_suspect', 'u_banned', 24), false)
      const recorded = await altDB.recordAlert('g_alt', {
        suspectUserID: 'u_suspect',
        candidateUserID: 'u_banned',
        trigger: 'join',
        heuristicScore: 82,
        aiConfidence: 91,
        verdict: 'likely_alt',
        summary: 'BAN直後に同一招待コードで参加',
        signals: ['BANから20分後']
      })
      assert.ok(recorded.id)
      const recordedMsg = await altDB.recordAlert('g_alt', {
        suspectUserID: 'u_suspect',
        candidateUserID: 'u_restricted',
        trigger: 'messages',
        heuristicScore: 74,
        aiConfidence: 80,
        verdict: 'possible_alt',
        summary: '違反者ロール持ちと文体一致',
        signals: ['文体一致']
      })
      assert.ok(recordedMsg.id)
      assert.equal(await altDB.hasRecentAlert('g_alt', 'u_suspect', 'u_banned', 24), true)
      const history = await altDB.getRecentAlerts('g_alt')
      assert.equal(history.length, 2)
      assert.equal(history[0].trigger, 'messages')
      assert.equal(history[1].suspectUsername, 'troll_sub2')
      assert.equal(history[1].candidateUsername, 'troll_main')
      assert.equal(history[1].aiConfidence, 91)
      assert.deepEqual(history[1].signals, ['BANから20分後'])

      await q("DELETE FROM guilds WHERE id = 'g_alt'")
      assert.deepEqual(await altDB.getRecentAlerts('g_alt'), [], 'deleting guild cascades alt_alerts')
      assert.deepEqual(await q("SELECT id FROM alt_message_snapshots WHERE guild_id = 'g_alt'"), [], 'deleting guild cascades alt_message_snapshots')
    })
  })

  describe('omikuji draws', () => {
    test('stores one draw per guild and user, keeping the original on duplicate save', async () => {
      const storePath = require.resolve('../../src/db/interfaces/postgres/omikuji')
      delete require.cache[storePath]
      const omikujiStore = require(storePath)
      const { createGuild } = require('../../src/db/interfaces/postgres/create')
      await createGuild({ id: 'g_omi_1', ownerID: 'o1' })
      await createGuild({ id: 'g_omi_2', ownerID: 'o1' })

      assert.equal(await omikujiStore.getDraw('g_omi_1', 'u1'), null)
      const first = await omikujiStore.saveDraw({
        guildID: 'g_omi_1',
        userID: 'u1',
        result: '**第1番大吉**\n\n最高の一日。',
        messageUrl: 'https://discord.com/channels/g_omi_1/c1/m1'
      })
      assert.equal(first.saved, true)
      assert.equal(first.draw.result, '**第1番大吉**\n\n最高の一日。')
      assert.equal(first.draw.message_url, 'https://discord.com/channels/g_omi_1/c1/m1')

      const dup = await omikujiStore.saveDraw({
        guildID: 'g_omi_1',
        userID: 'u1',
        result: '**第2番凶**',
        messageUrl: 'https://discord.com/channels/g_omi_1/c1/m2'
      })
      assert.equal(dup.saved, false)
      assert.equal(dup.draw.result, '**第1番大吉**\n\n最高の一日。')
      assert.equal(dup.draw.message_url, 'https://discord.com/channels/g_omi_1/c1/m1')

      const otherUser = await omikujiStore.saveDraw({
        guildID: 'g_omi_1',
        userID: 'u2',
        result: '**第3番中吉**',
        messageUrl: 'https://discord.com/channels/g_omi_1/c1/m3'
      })
      assert.equal(otherUser.saved, true)

      const otherGuild = await omikujiStore.saveDraw({
        guildID: 'g_omi_2',
        userID: 'u1',
        result: '**第4番小吉**',
        messageUrl: 'https://discord.com/channels/g_omi_2/c1/m4'
      })
      assert.equal(otherGuild.saved, true)

      await q("DELETE FROM guilds WHERE id IN ('g_omi_1', 'g_omi_2')")
    })
  })
})
