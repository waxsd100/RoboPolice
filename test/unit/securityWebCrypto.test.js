const { test, describe, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('crypto')
require('../helpers/fakes')

const aes = require('../../src/db/aes')
const webhookcache = require('../../src/bot/modules/webhookcache')
const queries = require('../../src/web/queries')
const pool = require('../../src/db/clients/postgres')
const serverTagRules = require('../../src/db/interfaces/postgres/serverTagRules')
const tokenBombSettings = require('../../src/db/interfaces/postgres/tokenBombSettings')

describe('AES-256-GCM authenticated encryption & webhookcache (SEC-08)', () => {
  let prevKey
  let prevRedis

  beforeEach(() => {
    prevKey = process.env.AES_KEY
    prevRedis = global.redis
    process.env.AES_KEY = 'unit-test-aes-master-key-secret'
    const store = new Map()
    global.redis = {
      _store: store,
      set: async (k, v) => { store.set(k, v); return 'OK' },
      get: async k => store.get(k) ?? null,
      del: async k => { store.delete(k); return 1 }
    }
  })

  afterEach(() => {
    if (prevKey === undefined) delete process.env.AES_KEY
    else process.env.AES_KEY = prevKey
    global.redis = prevRedis
  })

  test('encrypts with v1: AES-256-GCM, rejects tampered ciphertext, and decrypts legacy CTR payloads', () => {
    const ct = aes.encrypt('1234567890|super-secret-webhook-token')
    assert.ok(ct.startsWith('v1:'))
    assert.equal(aes.decrypt(ct), '1234567890|super-secret-webhook-token')

    // Flip one byte in the ciphertext payload -> GCM authentication tag must reject
    const raw = Buffer.from(ct.slice(3), 'base64')
    raw[raw.length - 1] ^= 0xff
    const tampered = 'v1:' + raw.toString('base64')
    assert.equal(aes.decrypt(tampered), null)

    // Wrong key must reject
    process.env.AES_KEY = 'different-key'
    assert.equal(aes.decrypt(ct), null)
    process.env.AES_KEY = 'unit-test-aes-master-key-secret'

    // Legacy aes256 (sha256(key) + 16-byte IV + AES-256-CTR) read-only fallback
    const legacyKey = crypto.createHash('sha256').update(process.env.AES_KEY).digest()
    const iv = crypto.randomBytes(16)
    const cipher = crypto.createCipheriv('aes-256-ctr', legacyKey, iv)
    const legacyEnc = Buffer.concat([iv, cipher.update('legacy-invite-code', 'utf8'), cipher.final()]).toString('base64')
    assert.equal(aes.decrypt(legacyEnc), 'legacy-invite-code')
  })

  test('webhookcache encrypts webhook tokens at rest in Redis and reads legacy plaintext entries', async () => {
    await webhookcache.setWebhook('555', '999888777', 'tok_secret_abc')
    const stored = global.redis._store.get('webhook-555')
    assert.ok(stored.startsWith('v1:'), 'Redis value must be encrypted with v1: GCM')
    assert.doesNotMatch(stored, /tok_secret_abc/)
    assert.equal(await webhookcache.getWebhook('555'), '999888777|tok_secret_abc')

    // Rolling-upgrade plaintext fallback
    global.redis._store.set('webhook-legacy', '111222333|legacy_tok')
    assert.equal(await webhookcache.getWebhook('webhook-legacy'.replace('webhook-', '')), '111222333|legacy_tok')
  })
})

describe('Web settings mass-assignment & dangerous punishment role guards (SEC-03, SEC-09)', () => {
  afterEach(() => {
    serverTagRules.resetCache()
    tokenBombSettings.resetCache()
  })

  test('strips client updatedBy/automodRuleId and rejects dangerous punishment roles', async (t) => {
    const guildID = '111111111111111111'
    const adminRoleID = '888888888888888888'
    const prevBot = global.bot
    global.bot = {
      guilds: new Map([
        [guildID, {
          id: guildID,
          roles: new Map([
            [adminRoleID, { id: adminRoleID, name: 'Admin', managed: false, permissions: { json: { administrator: true } } }]
          ])
        }]
      ])
    }

    try {
      t.mock.method(pool, 'query', async sql => {
        if (/SELECT id FROM guilds/.test(sql)) return { rows: [{ id: guildID }] }
        return { rows: [] }
      })

      const blockedTag = await queries.createGuildTagRule(guildID, {
        matchType: 'tag_text',
        matchValue: 'raid',
        action: 'role',
        roleId: adminRoleID,
        updatedBy: 'spoofed-admin'
      }, { operator: 'cf:ops@wax100.io' })
      assert.equal(blockedTag.status, 400)
      assert.match(blockedTag.error, /管理系権限/)

      let capturedPatch = null
      t.mock.method(tokenBombSettings, 'upsertSettings', async (_gid, patch) => {
        capturedPatch = patch
        return { guildID, ...patch }
      })
      t.mock.method(queries, 'getGuildSettingsDetail', async () => ({ guild: { id: guildID } }))

      // Spoofed updatedBy and automodRuleId must be stripped and replaced with operator
      global.bot.guilds.get(guildID).roles.set('777777777777777777', {
        id: '777777777777777777',
        name: 'Muted',
        managed: false,
        permissions: { json: {} }
      })
      await queries.updateGuildTokenBombSettings(guildID, {
        enabled: true,
        action: 'delete_role',
        roleId: '777777777777777777',
        updatedBy: 'spoofed-actor',
        automodRuleId: '999999999999999999'
      }, { operator: 'cf:ops@wax100.io' })

      assert.equal(capturedPatch.updatedBy, 'cf:ops@wax100.io')
      assert.equal('automodRuleId' in capturedPatch, false)
    } finally {
      global.bot = prevBot
    }
  })
})
