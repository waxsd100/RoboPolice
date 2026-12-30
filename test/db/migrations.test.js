// The migrations on a database in the shape it had before them, with data in every old table.
const { test, describe, before, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const database = require('./database')
require('../helpers/fakes')

describe('migrations', { skip: !database.available && 'needs PGHOST' }, () => {
  let pool, aes, migrate
  // An embedding as stored before pgvector: 512 signed bytes, base64.
  const legacyBytes = new Int8Array(512)
  legacyBytes[0] = 127
  const legacyVector = Buffer.from(legacyBytes.buffer).toString('base64')
  const q = async (sql, args) => (await pool.query(sql, args)).rows

  before(async () => {
    await database.create()
    pool = require('../../src/db/clients/postgres')
    aes = require('../../src/db/aes')
    migrate = require('../../src/db/migrate').migrate
    // Only the baseline: the schema as deployments had it.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrations-'))
    fs.copyFileSync(path.join(__dirname, '../../src/db/migrations/001_baseline.sql'), path.join(dir, '001_baseline.sql'))
    await migrate({ dir })

    await q(`INSERT INTO guilds (id, owner_id, ignored_channels, disabled_events, event_logs, log_bots, custom_settings) VALUES
      ('g1', 'o1', '{c9,c8}', '{presenceUpdate}', '{"messageDelete": "c1", "messageUpdate": "c1", "presenceUpdate": "c1", "channelCreate": ""}', true, '{}'),
      ('g2', 'o2', NULL, NULL, NULL, NULL, NULL)`)
    const piece = url => aes.encrypt(Buffer.from(url).toString('base64url'))
    await q(`INSERT INTO messages (id, author_id, content, attachment_b64, ts, channel_id, guild_id, embedded) VALUES
      ('m1', 'u1', $1, $2, '2026-10-01', 'c1', 'g1', true),
      ('m2', 'u1', $1, '', '2026-10-02', 'c1', 'g1', true),
      ('m3', 'u1', $1, '', '2026-10-03', 'c7', 'left-server', false),
      ('m4', 'u1', $1, '', '2026-09-01', NULL, NULL, false)`,
    [aes.encrypt('hi'), [piece('https://cdn/a.png'), piece('https://cdn/b.png')].join('|')])
    await q("INSERT INTO message_embeddings (message_id, guild_id, channel_id, ts, embedding, model) VALUES ('m1', 'g1', 'c1', '2026-10-01', $1, 'gemini-embedding-001')", [aes.encrypt(legacyVector)])
    // Not 512 components: dropped, and the message embedded again.
    await q("INSERT INTO message_embeddings (message_id, guild_id, channel_id, ts, embedding, model) VALUES ('m2', 'g1', 'c1', '2026-10-02', $1, 'gemini-embedding-001')", [aes.encrypt('AAAA')])
    // Two servers with the same channel, so every video is stored twice; one legacy row without an ID.
    await q(`INSERT INTO youtube_channels (guild_id, channel_ref, channel_id, title, synced_at, backfill_token, live_events) VALUES
      ('g1', '@chan', 'UC1', 'チャンネル', '2026-10-01', NULL, true),
      ('g2', 'https://youtube.com/@chan', 'UC1', 'チャンネル（古い）', '2026-09-01', 'tok', false),
      ('g3', '@legacy', NULL, NULL, NULL, NULL, false)`)
    for (const guild of ['g1', 'g2']) {
      await q(`INSERT INTO youtube_videos (guild_id, video_id, title, published_at, live_status, url, embedding, embedding_hash, embedding_model) VALUES
        ($1, 'v1', '動画1', '2026-09-01', 'none', 'https://www.youtube.com/watch?v=v1', $2, 'h1', 'gemini-embedding-001'),
        ($1, 'v2', '配信', '2026-09-02', 'upcoming', 'https://www.youtube.com/watch?v=v2', NULL, NULL, NULL)`, [guild, legacyVector])
    }
    await q(`INSERT INTO youtube_summaries (guild_id, video_id, summary, created_at) VALUES
      ('g1', 'v1', '古い要約', '2026-09-01'), ('g2', 'v1', '新しい要約', '2026-09-05'), ('g1', 'x9', '他チャンネルの要約', '2026-09-03')`)
    await q(`INSERT INTO youtube_live_events (guild_id, video_id, event_id, status) VALUES
      ('g1', 'v2', 'ev1', 'scheduled'), ('g1', 'gone-video', 'ev2', 'completed')`)
    await q("INSERT INTO youtube_websub (channel_id, expires_at) VALUES ('UC1', '2026-11-01')")

    // Up to 014: X posts stored in the wiki's tables, as they were before 015.
    await migrateTo(14)
    await q(`INSERT INTO wiki_pages (url, title) VALUES
      ('https://w.example/d/chars', 'キャラクター'), ('https://x.com/nobamangames#2026-10', '@nobamangames のポスト（2026年10月）')`)
    await q(`INSERT INTO wiki_sections (url, position, heading, text, text_hash, facts_hash) VALUES
      ('https://w.example/d/chars', 0, 'よつろん', '四葉', 'h1', 'h1'),
      ('https://x.com/nobamangames#2026-10', 0, '2026年10月 1', '告知', 'h2', 'h2')`)
    await q(`INSERT INTO wiki_facts (url, position, kind, name, content) VALUES
      ('https://w.example/d/chars', 0, 'character', 'よつろん', '四葉の笑顔'),
      ('https://x.com/nobamangames#2026-10', 0, 'term', '告知', 'お知らせ')`)
    await q("INSERT INTO social_posts (id, account, url, text, created_at) VALUES ('1', 'nobamangames', 'https://x.com/nobamangames/status/1', '告知', '2026-10-01')")

    // Up to 020: a stream's end and archive tries kept on its event, as they were before 021.
    await migrateTo(20)
    await q("UPDATE youtube_live_events SET status = 'completed', ended_at = '2026-10-05', archive_attempts = 2, archive_tried_at = '2026-10-06' WHERE video_id = 'v2'")
    // Handled with nothing to embed (it has no channel), before 024.
    await q("UPDATE messages SET embedded = true WHERE id = 'm4'")

    // Up to 029: lists in columns, names on every post, a batch's model by name, as before 030.
    await migrateTo(29)
    await q("UPDATE wiki_sections SET images = '{https://w.example/a.png,https://w.example/b.png}' WHERE url = 'https://w.example/d/chars'")
    await q("UPDATE wiki_facts SET aliases = '{よつ,yotsuron}' WHERE name = 'よつろん'")
    await q("UPDATE x_posts SET media_urls = '{https://pbs.example/1.jpg,https://pbs.example/2.mp4}'")
    await q(`INSERT INTO discord_posts (id, guild_id, channel_id, channel_name, author_id, author_name, content, created_at) VALUES
      ('d1', 'g1', 'c1', '雑談（旧）', 'u1', 'のばまん（旧）', 'やあ', '2026-10-01'),
      ('d2', 'g1', 'c1', '雑談', 'u1', 'のばまん', 'どうも', '2026-10-02')`)
    await q("INSERT INTO youtube_summary_batches (name, guild_id, channel_id, requester_id, video_ids, model) VALUES ('batches/s1', 'g1', 'c1', 'u1', '{v2,v1}', 'gemini-x')")
    await q("INSERT INTO embedding_batches (name, model) VALUES ('batches/e1', 'gemini-embedding-001'), ('batches/stale', 'deprecated-model')")
    await q("INSERT INTO embedding_batch_messages (message_id, batch_name) VALUES ('m1', 'batches/e1'), ('gone', 'batches/e1')")

    // Up to 051: backfill progress, server lore style, Steam wishlist/reviews, and legacy reply_model columns before 052.
    await migrateTo(51)
    await q(`INSERT INTO message_backfill (channel_id, guild_id, before_id, read_count, done, reached_start, limit_start, limit_max) VALUES
      ('c1', 'g1', '800', 42, true, false, '2026-08-01T00:00:00Z', 100),
      ('c2', 'g1', '900', 10, false, false, NULL, NULL)`)
    await q("INSERT INTO discord_backfill (channel_id, guild_id, before_id, done) VALUES ('c1', 'g1', '750', true)")
    await q("INSERT INTO guild_lore_style (guild_id, style, source_hash) VALUES ('g1', 'フランクな雰囲気', 'lh1')")
    await q("DELETE FROM guild_ai_models WHERE guild_id = 'g2' AND task = 'reply'")
    await q("UPDATE guilds SET reply_model = 'gemini-4-argon', reply_thinking = 'medium' WHERE id = 'g2'")
    await q("INSERT INTO steam_profiles (steam_id, account_ref) VALUES ('s1', 'nobaman')")
    await q("INSERT INTO steam_games (steam_id, app_id, name, name_en, playtime_hours) VALUES ('s1', 570, 'Dota 2', 'Dota 2', 120)")
    await q("INSERT INTO steam_wishlist (steam_id, app_id, name, name_en, priority, added_at) VALUES ('s1', 1091500, 'サイバーパンク2077', 'Cyberpunk 2077', 1, '2026-01-01T00:00:00Z')")
    await q(`INSERT INTO steam_reviews (steam_id, app_id, name, recommended, hours_on_record, posted, content, url, position) VALUES
      ('s1', 570, 'Dota 2', true, 100, '2025年5月', '面白い', 'https://steamcommunity.com/id/nobaman/recommended/570/', 0),
      ('s1', 620, NULL, true, 12, '2024年1月', '名作パズル', 'https://steamcommunity.com/id/nobaman/recommended/620/', 1)`)

    // Up to 071: satellite tables before 072 consolidates them into parent tables.
    await migrateTo(71)
    await q("INSERT INTO message_replies (message_id, reply_to) VALUES ('m2', 'm1')")
    const [ml1] = await q("INSERT INTO mention_logs (guild_id, channel_id, message_id, reply_message_id, user_id, user_name, status, kind, request, response) VALUES ('g1', 'c1', 'm1', 'r1', 'u1', 'alice', 'done', 'chat', 'やあ', 'こんにちは') RETURNING id")
    const [ml2] = await q("INSERT INTO mention_logs (guild_id, channel_id, message_id, reply_message_id, user_id, user_name, status, kind, request, response) VALUES ('g1', 'c1', 'm2', 'r2', 'u1', 'alice', 'failed', 'error', '続き', 'エラー') RETURNING id")
    await q("INSERT INTO mention_log_follow_ups (message_id, mention_log_id, seq) VALUES ('r1b', $1, 1), ('r1c', $1, 2)", [ml1.id])
    await q('INSERT INTO mention_log_tree (ancestor_id, descendant_id, depth) VALUES ($1, $1, 0), ($2, $2, 0), ($1, $2, 1)', [ml1.id, ml2.id])
    await q("INSERT INTO mention_log_events (mention_log_id, event, detail) VALUES ($1, 'status', 'received'), ($1, 'status', 'done'), ($2, 'status', 'received'), ($2, 'fallback', 'm1 → m2'), ($2, 'refused', 'SAFETY'), ($2, 'status', 'failed')", [ml1.id, ml2.id])
    await q("INSERT INTO mention_ai_systems (hash, text) VALUES ('sys1', 'SYSTEM')")
    const [call1] = await q("INSERT INTO mention_ai_calls (mention_log_id, seq, called_at, model, purpose, system_hash, finish_reason) VALUES ($1, 0, now(), 'gemini-3.8-flash', 'mention', 'sys1', 'STOP') RETURNING id", [ml1.id])
    await q("INSERT INTO mention_ai_messages (call_id, seq, direction, turn, role, kind, name, content) VALUES ($1, 0, 'sent', 0, 'user', 'text', NULL, 'やあ'), ($1, 1, 'received', NULL, 'model', 'text', NULL, 'こんにちは')", [call1.id])

    await migrate()
  })
  // Applies the migrations up to `version`.
  async function migrateTo (version) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrations-'))
    for (const m of require('../../src/db/migrate').migrationFiles().filter(m => m.version <= version)) {
      // A .js migration requires files next to it: it is loaded from where it is.
      if (m.kind === 'js') fs.writeFileSync(path.join(dir, path.basename(m.file)), `module.exports = require(${JSON.stringify(m.file)})\n`)
      else fs.copyFileSync(m.file, path.join(dir, path.basename(m.file)))
    }
    await migrate({ dir })
  }
  after(() => database.drop())

  test('records every migration, and a second run does nothing', async () => {
    const versions = (await q('SELECT version FROM schema_migrations ORDER BY version')).map(r => r.version)
    assert.deepEqual(versions, require('../../src/db/migrate').migrationFiles().map(m => m.version))
    assert.deepEqual(await migrate(), [])
  })

  test('the X posts move to their own pages, with their knowledge; every source\'s knowledge is in one set of tables', async () => {
    assert.deepEqual(await q('SELECT source, url, title FROM knowledge_pages ORDER BY source, url'), [
      { source: 'wiki', url: 'https://w.example/d/chars', title: 'キャラクター' },
      { source: 'x', url: 'https://x.com/nobamangames#2026-10', title: '@nobamangames のポスト（2026年10月）' }
    ])
    assert.deepEqual(await q("SELECT heading, text, facts_hash FROM knowledge_sections WHERE source = 'x'"), [{ heading: '2026年10月 1', text: '告知', facts_hash: 'h2' }])
    assert.deepEqual(await q('SELECT source, kind, name, content FROM knowledge_facts ORDER BY source'), [
      { source: 'wiki', kind: 'character', name: 'よつろん', content: '四葉の笑顔' },
      { source: 'x', kind: 'term', name: '告知', content: 'お知らせ' }
    ])
    assert.deepEqual((await q('SELECT id, account FROM x_posts')), [{ id: '1', account: 'nobamangames' }])
    const retired = [
      'social_posts', 'wiki_pages', 'wiki_sections', 'wiki_facts', 'x_pages', 'x_sections', 'x_facts',
      'discord_pages', 'discord_sections', 'discord_facts', 'web_pages', 'web_sections', 'web_facts',
      'embedding_models', 'youtube_summaries', 'guild_youtube_summaries', 'embedding_batches',
      'embedding_batch_messages', 'youtube_summary_batches', 'youtube_summary_batch_videos',
      'discord_users', 'discord_backfill', 'message_backfill', 'guild_ignored_channels',
      'guild_lore_style', 'guild_disabled_events', 'steam_reviews', 'steam_wishlist',
      'knowledge_section_images', 'x_post_media',
      'message_replies', 'message_attachments', 'knowledge_fact_aliases', 'steam_apps',
      'mention_log_events', 'mention_log_follow_ups', 'mention_log_tree', 'mention_ai_messages'
    ]
    for (const old of retired) {
      assert.equal((await q('SELECT to_regclass($1) AS t', [old]))[0].t, null, old)
    }
    const tableCount = (await q("SELECT count(*)::int AS n FROM pg_tables WHERE schemaname = 'public'"))[0].n
    assert.equal(tableCount, 31)
  })

  test('lists in columns stay ordered on their parent rows; names are kept once; IDs refer to their rows', async () => {
    assert.deepEqual(await q("SELECT image_url FROM knowledge_sections WHERE url = 'https://w.example/d/chars'"), [
      { image_url: 'https://w.example/a.png' }
    ])
    assert.deepEqual(await q("SELECT aliases FROM knowledge_facts WHERE name = 'よつろん'"), [{ aliases: ['よつ', 'yotsuron'] }])
    assert.deepEqual(await q('SELECT id, guild_id, name, ignored, msg_before_id, msg_read_count, msg_done, post_before_id, post_done FROM discord_channels ORDER BY id'), [
      { id: 'c1', guild_id: 'g1', name: '雑談', ignored: false, msg_before_id: '800', msg_read_count: 42, msg_done: true, post_before_id: '750', post_done: true },
      { id: 'c2', guild_id: 'g1', name: null, ignored: false, msg_before_id: '900', msg_read_count: 10, msg_done: false, post_before_id: null, post_done: false },
      { id: 'c8', guild_id: 'g1', name: null, ignored: true, msg_before_id: null, msg_read_count: 0, msg_done: false, post_before_id: null, post_done: false },
      { id: 'c9', guild_id: 'g1', name: null, ignored: true, msg_before_id: null, msg_read_count: 0, msg_done: false, post_before_id: null, post_done: false }
    ], 'the newest channel name, ignored flags, and both backfill states')
    assert.deepEqual(await q('SELECT id, channel_id, author_id, content FROM discord_posts ORDER BY id'), [
      { id: 'd1', channel_id: 'c1', author_id: 'u1', content: 'やあ' }, { id: 'd2', channel_id: 'c1', author_id: 'u1', content: 'どうも' }
    ])
    assert.deepEqual(await q('SELECT name, kind, model, guild_id FROM gemini_batches ORDER BY name'), [
      { name: 'batches/e1', kind: 'embedding', model: 'gemini-embedding-001', guild_id: null },
      { name: 'batches/s1', kind: 'youtube_summary', model: 'gemini-x', guild_id: 'g1' }
    ])
    assert.deepEqual(await q('SELECT summary_batch_position AS position, video_id FROM youtube_videos WHERE summary_batch IS NOT NULL ORDER BY summary_batch_position'), [
      { position: 0, video_id: 'v2' }, { position: 1, video_id: 'v1' }
    ])
    assert.deepEqual(await q('SELECT id AS message_id FROM messages WHERE embedding_batch IS NOT NULL'), [{ message_id: 'm1' }], 'a message that is gone leaves the batch')
    await assert.rejects(q("UPDATE messages SET embedding_batch = 'batches/nowhere' WHERE id = 'm2'"), /foreign key/)
    await assert.rejects(q("INSERT INTO discord_posts (id, channel_id, author_id, content, created_at) VALUES ('d9', 'nowhere', 'u1', 'x', now())"), /foreign key/)
    // Every foreign key has an index that starts with its columns.
    const unindexed = await q(`
      SELECT c.conrelid::regclass::text AS tbl, c.conname FROM pg_constraint c
      WHERE c.contype = 'f' AND NOT EXISTS (
        SELECT 1 FROM pg_index i WHERE i.indrelid = c.conrelid AND (i.indkey::int2[])[0:cardinality(c.conkey) - 1] @> c.conkey AND (i.indkey::int2[])[0:cardinality(c.conkey) - 1] <@ c.conkey)
      ORDER BY 1, 2`)
    assert.deepEqual(unindexed, [])
  })

  test('the reply options and embedding models are enum types with the same values as replyOptions.js', async () => {
    const { REPLY_MODELS, EMBEDDING_MODELS, THINKING_LEVELS, REPLY_LENGTH_CHOICES, SERVICE_TIERS, AI_TASKS } = require('../../src/bot/utils/replyOptions')
    const values = async type => (await q(`SELECT unnest(enum_range(NULL::${type}))::text AS v`)).map(r => r.v)
    assert.deepEqual(await values('reply_model'), REPLY_MODELS)
    assert.deepEqual(await values('embedding_model'), EMBEDDING_MODELS)
    assert.deepEqual(await values('thinking_level'), THINKING_LEVELS)
    assert.deepEqual(await values('reply_length'), REPLY_LENGTH_CHOICES)
    assert.deepEqual(await values('service_tier'), SERVICE_TIERS)
    assert.deepEqual(await values('ai_task'), AI_TASKS)
    assert.deepEqual(await values('batch_kind'), ['embedding', 'youtube_summary'])
    const types = await q("SELECT column_name, udt_name FROM information_schema.columns WHERE table_name = 'guilds' AND column_name = 'reply_length'")
    assert.deepEqual(types.map(r => [r.column_name, r.udt_name]), [['reply_length', 'reply_length']])
    const embTypes = await q("SELECT table_name, column_name, udt_name FROM information_schema.columns WHERE udt_name = 'embedding_model' ORDER BY table_name, column_name")
    assert.deepEqual(embTypes.map(r => [r.table_name, r.column_name]), [
      ['guild_emojis', 'embedding_model'],
      ['guild_lore_facts', 'embedding_model'],
      ['knowledge_facts', 'embedding_model'],
      ['knowledge_sections', 'embedding_model'],
      ['messages', 'embedding_model'],
      ['youtube_videos', 'embedding_model']
    ])
  })

  test('server settings become rows, lore style lives on guilds, and Steam titles live directly on steam_games', async () => {
    assert.deepEqual(await q('SELECT guild_id, event, channel_id FROM guild_event_logs ORDER BY event'), [
      { guild_id: 'g1', event: 'messageDelete', channel_id: 'c1' },
      { guild_id: 'g1', event: 'messageUpdate', channel_id: 'c1' }
    ], 'legacy disabled_events removed matching guild_event_logs before guild_disabled_events was dropped')
    assert.deepEqual(await q('SELECT guild_id, id AS channel_id FROM discord_channels WHERE ignored ORDER BY id'), [
      { guild_id: 'g1', channel_id: 'c8' }, { guild_id: 'g1', channel_id: 'c9' }
    ])
    assert.deepEqual(await q('SELECT id, log_bots, lore_style, lore_source_hash FROM guilds ORDER BY id'), [
      { id: 'g1', log_bots: true, lore_style: 'フランクな雰囲気', lore_source_hash: 'lh1' },
      { id: 'g2', log_bots: false, lore_style: null, lore_source_hash: null }
    ])
    const columns = (await q("SELECT column_name FROM information_schema.columns WHERE table_name = 'guilds' ORDER BY column_name")).map(r => r.column_name)
    assert.deepEqual(columns, ['alt_detection', 'congestion_fast_reply', 'debug_footer', 'details_updated_at', 'embed_emojis', 'embed_messages', 'icon_url', 'id', 'joined_at', 'log_bots', 'lore_source_hash', 'lore_style', 'lore_updated_at', 'member_count', 'name', 'owner_id', 'reply_length', 'safety_filter', 'streamer_persona', 'token_flex_at', 'token_limit_5h', 'token_limit_week', 'token_unlimited', 'uncensored_r18', 'youtube_live_events'])
    assert.deepEqual(await q("SELECT task, model, thinking, tier FROM guild_ai_models WHERE guild_id = 'g1' ORDER BY task"), [
      { task: 'reply', model: 'gemini-3.8-flash', thinking: 'high', tier: 'standard' },
      { task: 'light', model: 'gemini-3.5-flash-lite', thinking: 'low', tier: 'flex' },
      { task: 'extract', model: 'gemini-3.1-flash-lite', thinking: 'minimal', tier: 'flex' },
      { task: 'summary', model: 'gemini-3.8-flash', thinking: 'low', tier: 'flex' }
    ])
    assert.deepEqual(await q("SELECT model, thinking, tier FROM guild_ai_models WHERE guild_id = 'g2' AND task = 'reply'"), [
      { model: 'gemini-4-argon', thinking: 'medium', tier: null }
    ])
    assert.deepEqual(await q('SELECT app_id, name, name_en, owned, wishlisted, wishlist_priority, review_recommended, review_content FROM steam_games ORDER BY app_id'), [
      { app_id: 570, name: 'Dota 2', name_en: 'Dota 2', owned: true, wishlisted: false, wishlist_priority: null, review_recommended: true, review_content: '面白い' },
      { app_id: 620, name: 'App 620', name_en: null, owned: false, wishlisted: false, wishlist_priority: null, review_recommended: true, review_content: '名作パズル' },
      { app_id: 1091500, name: 'サイバーパンク2077', name_en: 'Cyberpunk 2077', owned: false, wishlisted: true, wishlist_priority: 1, review_recommended: null, review_content: null }
    ])
  })

  test('image URLs are stored in order directly on messages.attachment_urls', async () => {
    const rows = await q("SELECT id, attachment_urls FROM messages WHERE id IN ('m1', 'm2') ORDER BY id")
    assert.deepEqual(rows, [
      { id: 'm1', attachment_urls: ['https://cdn/a.png', 'https://cdn/b.png'] },
      { id: 'm2', attachment_urls: null }
    ])
    const read = require('../../src/db/interfaces/postgres/read')
    assert.deepEqual((await read.getMessageById('m1')).attachment_urls, ['https://cdn/a.png', 'https://cdn/b.png'])
    assert.deepEqual((await read.getMessageById('m2')).attachment_urls, [])
  })

  test('a message\'s embedding is on its row: embedded, handled with nothing to embed, or still to do', async () => {
    const tables = (await q("SELECT tablename FROM pg_tables WHERE schemaname = 'public'")).map(r => r.tablename)
    assert.ok(!tables.includes('message_embeddings') && !tables.includes('youtube_video_embeddings'))
    const columns = (await q("SELECT column_name FROM information_schema.columns WHERE table_name = 'messages' AND column_name LIKE 'embed%' ORDER BY column_name")).map(r => r.column_name)
    assert.deepEqual(columns, ['embedding', 'embedding_batch', 'embedding_model'])
    assert.deepEqual(await q("SELECT id, embedding IS NOT NULL AS embedded, embedding_model AS model FROM messages WHERE id IN ('m1', 'm2', 'm4') ORDER BY id"), [
      { id: 'm1', embedded: true, model: 'gemini-embedding-001' },
      { id: 'm2', embedded: false, model: null },
      { id: 'm4', embedded: false, model: 'gemini-embedding-001' }
    ])
  })

  test('message content, image URLs and embeddings are no longer encrypted in the app', async () => {
    assert.deepEqual(await q("SELECT id, content FROM messages WHERE id IN ('m1', 'm2') ORDER BY id"), [{ id: 'm1', content: 'hi' }, { id: 'm2', content: 'hi' }])
    assert.deepEqual((await q("SELECT attachment_urls FROM messages WHERE id = 'm1'"))[0].attachment_urls, ['https://cdn/a.png', 'https://cdn/b.png'])
    assert.deepEqual(await q('SELECT id FROM messages WHERE embedding IS NOT NULL'), [{ id: 'm1' }])
  })

  test('channels and videos are stored once; the channels servers had set become the bot\'s', async () => {
    assert.deepEqual(await q('SELECT channel_id, title, backfill_token, websub_expires_at IS NOT NULL AS websub FROM youtube_channels'), [
      { channel_id: 'UC1', title: 'チャンネル', backfill_token: null, websub: true }
    ])
    assert.deepEqual(await q('SELECT channel_id, channel_ref, position FROM youtube_channels'), [{ channel_id: 'UC1', channel_ref: '@chan', position: 0 }])
    assert.deepEqual(await q('SELECT id, youtube_live_events FROM guilds ORDER BY id'), [
      { id: 'g1', youtube_live_events: true },
      { id: 'g2', youtube_live_events: false }
    ])
    const tables = (await q("SELECT tablename FROM pg_tables WHERE schemaname = 'public'")).map(r => r.tablename)
    assert.ok(!tables.includes('youtube_bot_channels') && !tables.includes('guild_youtube'))
    assert.deepEqual(await q('SELECT video_id, channel_id FROM youtube_videos ORDER BY video_id'), [
      { video_id: 'v1', channel_id: 'UC1' }, { video_id: 'v2', channel_id: 'UC1' }, { video_id: 'x9', channel_id: null }
    ])
    assert.deepEqual(await q('SELECT video_id, embedding_hash, embedding_model AS model FROM youtube_videos WHERE embedding_model IS NOT NULL'), [{ video_id: 'v1', embedding_hash: 'h1', model: 'gemini-embedding-001' }])
  })

  test('summaries are kept once (the newest) directly on youtube_videos and shared across servers', async () => {
    assert.deepEqual(await q('SELECT video_id, channel_id, title, summary FROM youtube_videos WHERE summary IS NOT NULL ORDER BY video_id'), [
      { video_id: 'v1', channel_id: 'UC1', title: '動画1', summary: '新しい要約' },
      { video_id: 'x9', channel_id: null, title: null, summary: '他チャンネルの要約' }
    ])
    const fmtCols = await q("SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'summary_format_version'")
    assert.deepEqual(fmtCols, [])
  })

  test('stream events whose video is gone are dropped; a stream\'s end and archive tries move to its video', async () => {
    assert.deepEqual(await q('SELECT guild_id, video_id, event_id FROM youtube_live_events'), [{ guild_id: 'g1', video_id: 'v2', event_id: 'ev1' }])
    assert.deepEqual(await q('SELECT video_id, stream_ended_at IS NOT NULL AS ended, archive_attempts, archive_tried_at IS NOT NULL AS tried FROM youtube_videos WHERE channel_id IS NOT NULL ORDER BY video_id'), [
      { video_id: 'v1', ended: false, archive_attempts: 0, tried: false },
      { video_id: 'v2', ended: true, archive_attempts: 2, tried: true }
    ])
    const columns = (await q("SELECT column_name FROM information_schema.columns WHERE table_name = 'youtube_live_events' ORDER BY column_name")).map(r => r.column_name)
    assert.deepEqual(columns, ['event_id', 'guild_id', 'kind', 'scheduled_end', 'scheduled_start', 'status', 'video_id'])
    const tables = (await q("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename")).map(r => r.tablename)
    assert.ok(!tables.includes('youtube_websub') && !tables.some(t => t.startsWith('old_')))
  })

  test('embeddings are pgvector halfvecs with an HNSW index; broken ones are made again', async () => {
    const [row] = await q("SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid = 'messages'::regclass AND attname = 'embedding'")
    assert.equal(row.type, 'halfvec(512)')
    const [m1] = await q("SELECT 1 - (embedding <=> $1::halfvec) AS score FROM messages WHERE id = 'm1'", [`[${['1', ...Array(511).fill('0')].join(',')}]`])
    assert.ok(Math.abs(Number(m1.score) - 1) < 0.001, 'the vector survived the conversion')
    assert.deepEqual((await q("SELECT embedding_model FROM messages WHERE id = 'm2'")), [{ embedding_model: null }])
    assert.deepEqual((await q('SELECT video_id FROM youtube_videos WHERE embedding IS NOT NULL')), [{ video_id: 'v1' }])
    const indexes = (await q("SELECT indexname FROM pg_indexes WHERE indexdef LIKE '%hnsw%' ORDER BY indexname")).map(r => r.indexname)
    assert.deepEqual(indexes, ['messages_embedding_hnsw'])
  })

  test('every table, view, and column has a schema comment', async () => {
    const uncommentedRelations = await q(`
      SELECT c.relname AS tbl FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'v') AND coalesce(obj_description(c.oid, 'pg_class'), '') = ''
      ORDER BY 1`)
    assert.deepEqual(uncommentedRelations, [])
    const uncommentedCols = await q(`
      SELECT c.relname AS tbl, a.attname AS col FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'v') AND a.attnum > 0 AND NOT a.attisdropped
        AND coalesce(col_description(c.oid, a.attnum), '') = ''
      ORDER BY 1, 2`)
    assert.deepEqual(uncommentedCols, [])
  })

  test('human-readable views are uniformly prefixed with v_ and expose joined data without raw vectors', async () => {
    const views = (await q("SELECT viewname FROM pg_views WHERE schemaname = 'public' ORDER BY viewname")).map(r => r.viewname)
    assert.ok(views.every(v => v.startsWith('v_')))
    assert.deepEqual(views, [
      'v_guild_emojis', 'v_guild_lore', 'v_guilds', 'v_knowledge_facts',
      'v_mention_ai_calls', 'v_mention_log_events', 'v_mention_logs', 'v_mention_threads',
      'v_messages', 'v_youtube_videos'
    ])
    for (const view of views) {
      await q(`SELECT * FROM ${view}`)
    }
    const vectorViewCols = await q(`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name LIKE 'v\\_%' ESCAPE '\\' AND column_name = 'embedding'`)
    assert.deepEqual(vectorViewCols, [])
    assert.deepEqual(await q('SELECT id, icon_url, event_log_count, ignored_channel_count, has_lore_style FROM v_guilds ORDER BY id'), [
      { id: 'g1', icon_url: null, event_log_count: 2, ignored_channel_count: 2, has_lore_style: true },
      { id: 'g2', icon_url: null, event_log_count: 0, ignored_channel_count: 0, has_lore_style: false }
    ])
    assert.deepEqual(await q("SELECT id, attachment_urls, reply_to, has_embedding FROM v_messages WHERE id IN ('m1', 'm2') ORDER BY id"), [
      { id: 'm1', attachment_urls: ['https://cdn/a.png', 'https://cdn/b.png'], reply_to: null, has_embedding: true },
      { id: 'm2', attachment_urls: [], reply_to: 'm1', has_embedding: false }
    ])
    assert.deepEqual(await q("SELECT name, aliases, page_title FROM v_knowledge_facts WHERE source = 'wiki'"), [
      { name: 'よつろん', aliases: ['よつ', 'yotsuron'], page_title: 'キャラクター' }
    ])
    assert.deepEqual(await q('SELECT message_id, follow_up_message_ids, parent_id IS NOT NULL AS has_parent, block_reason, fallbacks, ai_calls::int FROM v_mention_logs ORDER BY id'), [
      { message_id: 'm1', follow_up_message_ids: ['r1b', 'r1c'], has_parent: false, block_reason: null, fallbacks: null, ai_calls: 1 },
      { message_id: 'm2', follow_up_message_ids: null, has_parent: true, block_reason: 'SAFETY', fallbacks: 'm1 → m2', ai_calls: 0 }
    ])
    assert.deepEqual(await q('SELECT depth, request FROM v_mention_threads ORDER BY depth, mention_log_id'), [
      { depth: 0, request: 'やあ' },
      { depth: 1, request: '続き' }
    ])
    assert.deepEqual(await q('SELECT event, detail FROM v_mention_log_events ORDER BY mention_log_id, event_id'), [
      { event: 'status', detail: 'received' },
      { event: 'status', detail: 'done' },
      { event: 'status', detail: 'received' },
      { event: 'fallback', detail: 'm1 → m2' },
      { event: 'refused', detail: 'SAFETY' },
      { event: 'status', detail: 'failed' }
    ])
    assert.deepEqual(await q('SELECT video_id, channel_title, is_external, has_summary, has_embedding FROM v_youtube_videos ORDER BY video_id'), [
      { video_id: 'v1', channel_title: 'チャンネル', is_external: false, has_summary: true, has_embedding: true },
      { video_id: 'v2', channel_title: 'チャンネル', is_external: false, has_summary: false, has_embedding: false },
      { video_id: 'x9', channel_title: null, is_external: true, has_summary: true, has_embedding: false }
    ])
  })

  test('indexes match query patterns without dead indexes, and high-churn tables tune autovacuum', async () => {
    const searchIndexes = require('../../src/db/searchIndexes')
    searchIndexes.resetCacheForTest()
    const fnRows = await q("SELECT proname FROM pg_proc WHERE proname = 'robopolice_bigrams'")
    assert.equal(fnRows.length, 1, 'migration 076 defines robopolice_bigrams without blocking startup')
    const built = await searchIndexes.ensureSearchIndexes()
    assert.equal(built.acquired, true)
    assert.equal(await searchIndexes.isBigramIndexReady('messages', { forceRefresh: true }), true)
    assert.equal(await searchIndexes.isBigramIndexReady('alt_message_snapshots', { forceRefresh: true }), true)
    const idxStatus = await searchIndexes.getSearchIndexStatus({ forceRefresh: true })
    assert.equal(idxStatus.ready, true)
    assert.equal(idxStatus.trgmReady, true)
    assert.equal(idxStatus.guildTsReady, true)

    const indexes = new Set((await q("SELECT indexname FROM pg_indexes WHERE schemaname = 'public'")).map(r => r.indexname))
    assert.ok(!indexes.has('youtube_videos_channel_views'), 'unused view_count index is dropped so stats syncs use HOT updates')
    assert.ok(!indexes.has('mention_logs_user_created'), 'standalone user_id index replaced by composite guild+user index')
    assert.ok(!indexes.has('messages_guild'), 'redundant single-column guild_id index superseded by messages_guild_author_ts')
    assert.ok(!indexes.has('member_activity_profiles_guild_joined'), 'unused joined_at index is dropped')
    assert.ok(!indexes.has('mention_logs_unfinished'), 'unused unfinished mention_logs index is dropped')
    for (const expected of [
      'youtube_videos_channel_published',
      'youtube_videos_live',
      'youtube_videos_pending_archives',
      'youtube_videos_orphan_external',
      'messages_unembedded',
      'messages_guild_ts',
      'messages_content_trgm',
      'messages_content_bigrams',
      'alt_message_snapshots_event_ts',
      'alt_message_snapshots_content_trgm',
      'alt_message_snapshots_content_bigrams',
      'mention_logs_guild_created',
      'mention_logs_guild_user_created',
      'mention_logs_message_id',
      'mention_logs_reply_message_id',
      'guild_emojis_guild',
      'knowledge_facts_kind',
      'knowledge_sections_unextracted',
      'knowledge_sections_with_image',
      'x_posts_account_created',
      'twitch_videos_user_published',
      'steam_games_playtime',
      'steam_games_reviews',
      'steam_games_wishlist'
    ]) {
      assert.ok(indexes.has(expected), `expected index ${expected}`)
    }
    const [unembeddedDef] = await q("SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'messages_unembedded'")
    assert.match(unembeddedDef.indexdef, /\(guild_id,\s*ts DESC\)/)
    assert.match(unembeddedDef.indexdef, /embedding_model IS NULL/)
    assert.match(unembeddedDef.indexdef, /embedding_batch IS NULL/)

    const tuned = (await q(`
      SELECT c.relname FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind = 'r'
        AND EXISTS (SELECT 1 FROM unnest(c.reloptions) opt WHERE opt LIKE 'autovacuum_vacuum_scale_factor=%')
      ORDER BY c.relname`)).map(r => r.relname)
    assert.deepEqual(tuned, [
      'discord_channels', 'guild_emojis', 'guild_lore_facts',
      'knowledge_facts', 'knowledge_sections', 'messages',
      'steam_games', 'twitch_videos', 'youtube_videos'
    ])
  })

  test('what a server stores refers to it; rows of servers the bot left are dropped', async () => {
    await q("INSERT INTO guild_server_tag_rules (guild_id, match_type, match_value, action, role_id, delay_min_sec, delay_max_sec) VALUES ('g1', 'guild_id', '999999999999999999', 'role', '888888888888888888', 30, 300)")
    await q("INSERT INTO omikuji_draws (guild_id, user_id, result, message_url) VALUES ('g1', 'u1', '**第1番大吉**', 'https://discord.com/channels/g1/c1/m1')")
    await assert.rejects(q("INSERT INTO guild_server_tag_rules (guild_id, match_type, match_value, action, role_id) VALUES ('g1', 'guild_id', '111111111111111111', 'role', NULL)"), /check/)
    await assert.rejects(q("INSERT INTO guild_server_tag_rules (guild_id, match_type, match_value, action, delay_min_sec, delay_max_sec) VALUES ('g1', 'tag_text', 'bad', 'alert', 100, 50)"), /check/)
    await assert.rejects(q("INSERT INTO guild_server_tag_rules (guild_id, match_type, match_value, action, role_id) VALUES ('g1', 'tag_text', 'abc', 'alert', '888888888888888888')"), /check/, 'alert rules never carry a role')
    await assert.rejects(q("INSERT INTO guild_server_tag_rules (guild_id, match_type, match_value, action) VALUES ('g1', 'guild_id', 'not-a-snowflake', 'alert')"), /check/)
    await assert.rejects(q("INSERT INTO guild_server_tag_rules (guild_id, match_type, match_value, action) VALUES ('g1', 'tag_text', 'UPPER', 'alert')"), /check/, 'tag_text is stored lowercased')
    await assert.rejects(q("INSERT INTO guild_server_tag_rules (guild_id, match_type, match_value, action) VALUES ('g1', 'tag_text', 'a b', 'alert')"), /check/)
    await assert.rejects(q("INSERT INTO guild_server_tag_rules (guild_id, match_type, match_value, action, role_id) VALUES ('g1', 'guild_id', '999999999999999999', 'role', '777777777777777777')"), /unique|duplicate/)
    await q("INSERT INTO guild_security_settings (guild_id, token_guard_enabled, token_action, token_timeout_sec) VALUES ('g1', true, 'delete_timeout', 86400)")
    await assert.rejects(q("INSERT INTO guild_security_settings (guild_id, token_action, token_role_id) VALUES ('g2', 'delete_role', NULL)"), /check/)
    await assert.rejects(q("INSERT INTO guild_security_settings (guild_id, token_role_id) VALUES ('g2', 'abc')"), /check/)
    await q("UPDATE guild_security_settings SET ai_mod_enabled = true, ai_mod_action = 'delete_alert', ai_mod_threshold = 80 WHERE guild_id = 'g1'")
    await assert.rejects(q("INSERT INTO guild_security_settings (guild_id, ai_mod_action) VALUES ('g2', 'ban')"), /check/)
    assert.deepEqual((await q('SELECT id FROM messages ORDER BY id')).map(r => r.id), ['m1', 'm2', 'm4'], 'm3 was of a server with no settings; m4 has no server recorded')
    await q("DELETE FROM guilds WHERE id = 'g1'")
    assert.deepEqual((await q("SELECT id FROM messages WHERE guild_id = 'g1'")), [])
    assert.deepEqual((await q("SELECT guild_id FROM guild_server_tag_rules WHERE guild_id = 'g1'")), [])
    assert.deepEqual((await q("SELECT guild_id FROM guild_security_settings WHERE guild_id = 'g1'")), [])
    assert.deepEqual((await q("SELECT guild_id FROM omikuji_draws WHERE guild_id = 'g1'")), [])
    assert.deepEqual((await q("SELECT guild_id FROM youtube_live_events WHERE guild_id = 'g1'")), [])
    assert.deepEqual((await q("SELECT guild_id FROM gemini_batches WHERE guild_id = 'g1'")), [])
    assert.deepEqual((await q('SELECT video_id FROM youtube_videos WHERE summary_batch IS NOT NULL')), [])
    await assert.rejects(q("INSERT INTO youtube_live_events (guild_id, video_id, event_id, status) VALUES ('nowhere', 'v1', 'e', 'scheduled')"), /foreign key/)
    await assert.rejects(q("INSERT INTO guild_server_tag_rules (guild_id, match_type, match_value, action) VALUES ('nowhere', 'tag_text', 'abc', 'alert')"), /foreign key/)
    await assert.rejects(q("INSERT INTO guild_security_settings (guild_id) VALUES ('nowhere')"), /foreign key/)
    await assert.rejects(q("INSERT INTO omikuji_draws (guild_id, user_id, result, message_url) VALUES ('nowhere', 'u1', 'x', 'https://discord.com/channels/1/2/3')"), /foreign key/)
  })

  test('security settings: JS field defaults equal the column DEFAULTs and the two stores split the columns', async () => {
    const stores = [
      require('../../src/db/interfaces/postgres/tokenBombSettings'),
      require('../../src/db/interfaces/postgres/securityShieldSettings')
    ]
    const cols = await q(`SELECT column_name, column_default FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = 'guild_security_settings'`)
    const byName = new Map(cols.map(c => [c.column_name, c.column_default]))
    const owned = stores.flatMap(s => s.fields.map(f => f.column))
    assert.equal(new Set(owned).size, owned.length, 'no column is owned by two stores')
    assert.deepEqual(
      [...byName.keys()].filter(c => !['guild_id', 'updated_by', 'updated_at'].includes(c)).sort(),
      [...owned].sort(),
      'every settings column is declared by exactly one store'
    )
    for (const f of stores.flatMap(s => s.fields)) {
      const raw = byName.get(f.column)
      const dbDefault = raw === null || raw === undefined
        ? null
        : raw.replace(/::[a-z ]+$/, '').replace(/^'(.*)'$/, '$1')
      const expected = f.default === null ? null : String(f.default)
      assert.equal(dbDefault, expected, `${f.column} default`)
    }
  })

  test('migrate recovers automatically when a stale session holds the migration advisory lock', async () => {
    const { LOCK_ID } = require('../../src/db/migrate')
    const holder = await pool.getPostgresClient()
    let holderError = null
    holder.on('error', err => { holderError = err })
    try {
      await holder.query('BEGIN')
      await holder.query('SELECT pg_advisory_lock($1)', [LOCK_ID])
      const logs = []
      const res = await migrate({
        log: m => logs.push(m),
        staleLockAgeSec: 0,
        lockRetryWaitMs: 50
      })
      assert.deepEqual(res, [])
      assert.ok(logs.some(m => m.includes('Terminating stale migration lock holder')))
      assert.ok(logs.some(m => m.includes('Acquired migration lock after clearing stale session')))
    } finally {
      holder.release(holderError || new Error('terminated stale holder'))
    }
  })
})
