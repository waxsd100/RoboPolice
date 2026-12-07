const { test, describe } = require('node:test')
const assert = require('node:assert/strict')
require('../helpers/fakes')
const pool = require('../../src/db/clients/postgres')
// Loaded up front: it installs the real logger as global.logger, which tests then mock.
const batcher = require('../../src/db/messageBatcher')

global.webhook = global.webhook || { generic () {}, warn () {}, error () {} }

describe('messageBatcher', () => {
  test('stores a full batch and its images in one transaction', async (t) => {
    const sent = []
    t.mock.method(pool, 'getPostgresClient', async () => ({ query: async sql => sent.push(sql), release () {} }))
    for (let i = 0; i < 10; i++) await batcher.addItem([`m${i}`, '1', 'hi', i === 3 ? ['https://cdn/a.png', 'https://cdn/b.png'] : [], '2026-10-29T00:00:00.000Z', '201', '100', i === 4 ? 'm3' : null])
    assert.equal(sent[0], 'BEGIN')
    assert.match(sent[1], /^INSERT INTO messages \(id, author_id, content, attachment_urls, ts, channel_id, guild_id, reply_to\)\s+SELECT /s)
    assert.equal((sent[1].match(/\('m\d'/g) || []).length, 10, 'no message lost')
    assert.ok(sent[1].includes('https://cdn/a.png') && sent[1].includes('https://cdn/b.png'), 'attachment URLs stored inline')
    assert.ok(sent[1].includes("'m4', '1', 'hi', NULL, '2026-10-29T00:00:00.000Z', '201', '100', 'm3'"), 'reply_to stored inline')
    assert.equal(sent[2], 'COMMIT')
  })

  test('deleting a message still waiting in memory removes it before it is stored', async (t) => {
    t.mock.method(pool, 'query', async () => ({ rows: [] }))
    const { deleteMessage } = require('../../src/db/interfaces/postgres/delete')
    await batcher.addItem(['secret', '1', 'すぐ消した発言', [], '2026-10-29T00:00:00.000Z', '301', '100'])
    assert.equal(batcher.getMessage('secret').content, 'すぐ消した発言')
    await deleteMessage('secret')
    assert.equal(batcher.getMessage('secret'), undefined)
    assert.deepEqual(batcher.getChannelMessages('301'), [])
  })

  test('deleting a message while its batch transaction is in flight removes it before COMMIT', async (t) => {
    const sent = []
    t.mock.method(pool, 'getPostgresClient', async () => ({
      query: async (sql, params) => {
        sent.push(params ? [sql, params] : sql)
        if (typeof sql === 'string' && sql.startsWith('INSERT INTO messages')) {
          batcher.removeMessage('in-flight-del')
        }
      },
      release () {}
    }))
    await batcher.addItem(['in-flight-del', '1', '消される発言', [], '2026-10-29T00:00:00.000Z', '301', '100'])
    const count = await batcher.submitBatch(10)
    assert.equal(count, 1)
    assert.deepEqual(sent.at(-2), ['DELETE FROM messages WHERE id = ANY($1)', [['in-flight-del']]])
    assert.equal(sent.at(-1), 'COMMIT')
  })
})
