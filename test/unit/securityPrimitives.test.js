const { describe, test, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const pool = require('../../src/db/clients/postgres')
const read = require('../../src/db/interfaces/postgres/read')
const { createSettingsStore } = require('../../src/db/interfaces/postgres/settingsStore')
const moderation = require('../../src/bot/utils/moderationActions')

const GUILD = '400000000000000001'

describe('settingsStore (generic per-guild settings)', () => {
  const fields = [
    { key: 'enabled', column: 'a_enabled', type: 'bool', default: true },
    { key: 'mode', column: 'a_mode', type: 'enum', values: ['x', 'y'], default: 'x' },
    { key: 'limit', column: 'a_limit', type: 'int', min: 1, max: 10, default: 3 },
    { key: 'roleId', column: 'a_role_id', type: 'snowflake', default: null }
  ]

  test('validates camelCase / snake_case input, bounds, enums, snowflakes and the cross-field hook', () => {
    const store = createSettingsStore({
      table: 'unit_settings_a',
      label: 'unit',
      fields,
      validate: v => (v.mode === 'y' && !v.roleId) ? 'roleId required for y' : null
    })
    assert.deepEqual(store.LIMITS, { limit: { min: 1, max: 10 } })
    const ok = store.validateSettingsInput({ a_limit: 5, roleId: '<@&123456789012345678>' })
    assert.equal(ok.value.limit, 3) // snake_case of key "limit" is "limit", column names are not accepted
    assert.equal(ok.value.roleId, '123456789012345678')
    assert.deepEqual(ok.touched, ['roleId'])
    assert.equal(store.validateSettingsInput({ limit: 11 }).error, 'limit must be an integer between 1 and 10')
    assert.equal(store.validateSettingsInput({ mode: 'z' }).error, 'mode must be one of x, y')
    assert.equal(store.validateSettingsInput({ enabled: 'yes' }).error, 'enabled must be a boolean')
    assert.equal(store.validateSettingsInput({ roleId: 'abc' }).error, 'roleId must be empty or a valid Discord ID (15-22 digits)')
    assert.equal(store.validateSettingsInput({ mode: 'y' }).error, 'roleId required for y')
    assert.throws(() => createSettingsStore({ table: 'bad;table', fields: [] }), /Invalid settings table name/)
  })

  afterEach(() => {
    createSettingsStore({ table: 'unit_settings_b', label: 'b', fields: [] }).resetCache()
  })

  test('upsert writes only touched columns from a fresh row, and stores on one table share the row cache', async (t) => {
    const storeA = createSettingsStore({ table: 'unit_settings_b', label: 'a', fields: fields.slice(0, 2) })
    const storeB = createSettingsStore({ table: 'unit_settings_b', label: 'b', fields: fields.slice(2) })
    let row = { guild_id: GUILD, a_enabled: true, a_mode: 'x', a_limit: 3, a_role_id: null, updated_by: null, updated_at: new Date() }
    const calls = []
    t.mock.method(read, 'ensureGuild', async () => {})
    t.mock.method(pool, 'query', async (sql, params) => {
      calls.push({ sql, params })
      if (/^SELECT/.test(sql)) return { rows: [row] }
      row = { ...row, a_limit: params[1], updated_by: params[2] }
      return { rows: [row] }
    })

    assert.equal((await storeA.getSettings(GUILD)).mode, 'x')
    assert.equal((await storeB.getSettings(GUILD)).limit, 3)
    assert.equal(calls.length, 1, 'second store is served from the shared row cache')

    row = { ...row, a_mode: 'y' } // another worker changed storeA's column meanwhile
    const saved = await storeB.upsertSettings(GUILD, { limit: 7, updatedBy: 'tester' })
    assert.equal(saved.limit, 7)
    const upsert = calls.find(c => /^INSERT/.test(c.sql))
    assert.match(upsert.sql, /a_limit = EXCLUDED\.a_limit/)
    assert.doesNotMatch(upsert.sql, /a_mode|a_enabled|a_role_id/, 'untouched columns are never rewritten')
    assert.deepEqual(upsert.params, [GUILD, 7, 'tester'])
    assert.equal((await storeA.getSettings(GUILD)).mode, 'y', 'shared cache refreshed by the upsert')
  })
})

describe('moderationActions (shared non-destructive primitives)', () => {
  test('snowflake/time helpers, bounded maps and cooldowns', () => {
    assert.equal(moderation.snowflakeToMs('175928847299117063'), 1462015105796)
    assert.equal(moderation.snowflakeToMs('abc'), null)
    assert.equal(moderation.formatDurationJa(30), '30秒')
    assert.equal(moderation.formatDurationJa(86400), '1日')
    assert.equal(moderation.clamp('abcdef', 4), 'abc…')
    const m = new Map()
    for (let i = 0; i < 5; i++) moderation.setBounded(m, i, i, 3)
    assert.deepEqual([...m.keys()], [2, 3, 4])
    const cd = moderation.createCooldowns(10)
    cd.mark('k', 1000, 0)
    assert.equal(cd.isOn('k', 500), true)
    assert.equal(cd.isOn('k', 1500), false)
  })

  test('role/timeout actions report precise statuses and never throw', async () => {
    const prevBot = global.bot
    global.bot = { user: { id: '100000000000000001' } }
    try {
      const roles = new Map([['200000000000000001', { name: 'jail', position: 5 }], ['200000000000000002', { name: 'top', position: 50 }]])
      const members = new Map([
        ['100000000000000001', { id: '100000000000000001', roles: ['200000000000000002'], permissions: { has: p => p === 'manageRoles' } }],
        ['300000000000000001', { id: '300000000000000001', roles: [] }]
      ])
      const added = []
      const guild = { id: GUILD, ownerID: '999999999999999999', roles, members, addMemberRole: async (u, r) => added.push([u, r]) }
      assert.equal((await moderation.addRole(guild, null, '300000000000000001', '200000000000000009')).status, 'role_not_found')
      const ok = await moderation.addRole(guild, null, '300000000000000001', '200000000000000001', 'test')
      assert.equal(ok.status, 'applied')
      assert.deepEqual(added, [['300000000000000001', '200000000000000001']])
      assert.equal((await moderation.timeoutMember(guild, null, '300000000000000001', { timeoutSec: 60 })).status, 'missing_permission')
      assert.equal(moderation.canModerateMember(guild, { id: '999999999999999999' }), false, 'never the guild owner')

      const del = await moderation.deleteMessage({ delete: async () => { throw Object.assign(new Error('Unknown Message'), { code: 10008 }) } })
      assert.deepEqual(del, { deleted: true, status: 'already_deleted' })

      const del404 = await moderation.deleteMessage({ delete: async () => { throw Object.assign(new Error('Not Found'), { code: -1, res: { statusCode: 404 } }) } })
      assert.deepEqual(del404, { deleted: true, status: 'already_deleted' })

      // Real Eris Permission with unknown perm name must never throw in botHasPerm
      const { Permission } = require('eris')
      members.set('100000000000000001', { id: '100000000000000001', roles: ['200000000000000002'], permissions: new Permission(String(1n << 40n)) })
      assert.equal(moderation.botHasPerm(guild, 'useExternalApps'), false)

      // 28-day timeout leaves safety margin below Discord's hard ceiling
      let capturedUntil = null
      guild.editMember = async (_u, opts) => { capturedUntil = opts.communicationDisabledUntil }
      const tRes = await moderation.timeoutMember(guild, null, '300000000000000001', { timeoutSec: moderation.MAX_TIMEOUT_SEC })
      assert.equal(tRes.applied, true)
      assert.ok(Date.parse(capturedUntil) <= Date.now() + (moderation.MAX_TIMEOUT_SEC - 5) * 1000)

      // Profile snapshot prefers global user avatar over guild-specific member.avatar and ignores invalid dates
      const snap = moderation.buildProfileSnapshot(
        { id: '300000000000000001', avatar: 'guild_only_hash', joinedAt: 'not-a-date' },
        { id: '300000000000000001', avatar: 'global_hash', username: 'u' }
      )
      assert.equal(snap.avatarHash, 'global_hash')
      assert.match(snap.avatarURL, /global_hash\.png/)
      assert.equal(snap.joinedAt, null)
    } finally {
      global.bot = prevBot
    }
  })
})
