const { test, describe, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')

const serverTagGuard = require('../../src/bot/modules/serverTagGuard')
const altDetector = require('../../src/bot/modules/altDetector')
const wickModeration = require('../../src/bot/modules/wickModeration')
const altcheck = require('../../src/bot/slashcommands/altcheck')
const { installAltDetectionStore } = require('../helpers/fakes')

const WATCHED_TAG_GUILD = '1216303889599565875'
const PUNISH_ROLE_ID = '882586674717138954'
const BOT_ROLE_ID = '900000000000000001'

const SAVED_ENV_KEYS = [
  'WATCHED_SERVER_TAG_GUILD_IDS',
  'SERVER_TAG_PUNISH_ROLE_ID',
  'SERVER_TAG_GUARD',
  'SERVER_TAG_DELAY_MIN_SEC',
  'SERVER_TAG_DELAY_MAX_SEC',
  'SERVER_TAG_STARTUP_SCAN',
  'ALT_OFFENDER_ROLE_IDS'
]

function makePerms (allowed = []) {
  const set = new Set(allowed)
  return {
    has: p => set.has(p),
    json: Object.fromEntries(allowed.map(p => [p, true]))
  }
}

function makeGuild ({
  id = '615170683068219393',
  name = 'メイン鯖',
  modChannelID = 'C_MOD',
  botPerms = ['manageRoles', 'viewChannel', 'sendMessages'],
  botRolePos = 50,
  punishRolePos = 10,
  includePunishRole = true,
  includeWick = true,
  members = [],
  onAddRole = null
} = {}) {
  const roles = new Map()
  roles.set(BOT_ROLE_ID, { id: BOT_ROLE_ID, name: 'RoboPolice', position: botRolePos, managed: true })
  if (includePunishRole) {
    roles.set(PUNISH_ROLE_ID, { id: PUNISH_ROLE_ID, name: '処罰ロール', position: punishRolePos, managed: false })
  }

  const memberMap = new Map()
  memberMap.set('BOT1', {
    id: 'BOT1',
    username: 'RoboPolice',
    bot: true,
    roles: [BOT_ROLE_ID],
    permissions: makePerms(botPerms)
  })
  if (includeWick) {
    memberMap.set(wickModeration.WICK_BOT_ID, {
      id: wickModeration.WICK_BOT_ID,
      username: 'Wick',
      bot: true,
      roles: [],
      permissions: makePerms(['administrator'])
    })
  }
  for (const m of members) memberMap.set(m.id, m)

  const channels = new Map()
  if (modChannelID) {
    channels.set(modChannelID, {
      id: modChannelID,
      name: 'mod-alerts',
      type: 0,
      guild: { id },
      permissionsOf: () => makePerms(['viewChannel', 'sendMessages', 'readMessageHistory'])
    })
  }

  const addedRoles = []
  const guild = {
    id,
    name,
    ownerID: 'OWNER1',
    publicUpdatesChannelID: modChannelID,
    channels,
    roles,
    members: memberMap,
    addedRoles,
    addMemberRole: async (userID, roleID, reason) => {
      if (onAddRole) await onAddRole(userID, roleID, reason)
      addedRoles.push({ userID, roleID, reason })
    }
  }
  return guild
}

describe('serverTagGuard', () => {
  let prevBot
  let prevEnv

  beforeEach(() => {
    prevBot = global.bot
    prevEnv = Object.fromEntries(SAVED_ENV_KEYS.map(k => [k, process.env[k]]))
    for (const k of SAVED_ENV_KEYS) delete process.env[k]
    serverTagGuard.resetRuntimeState()
    altDetector.resetRuntimeState()
    wickModeration.resetRuntimeState()
    installAltDetectionStore({ profiles: [] })
  })

  afterEach(() => {
    global.bot = prevBot
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
    serverTagGuard.resetRuntimeState()
    altDetector.resetRuntimeState()
    wickModeration.resetRuntimeState()
    installAltDetectionStore()
  })

  test('defaults to watching 1216303889599565875 and supports env overrides and empty disable', () => {
    assert.deepEqual([...serverTagGuard.watchedTagGuildIds()], [WATCHED_TAG_GUILD])
    assert.equal(serverTagGuard.isEnabled(), true)

    assert.equal(serverTagGuard.matchesWatchedTag(serverTagGuard.extractPrimaryGuild({
      primary_guild: { identity_guild_id: WATCHED_TAG_GUILD, identity_enabled: true, tag: 'TROL' }
    })), true)

    // identity_enabled: false means the user removed/hid the server tag
    assert.equal(serverTagGuard.matchesWatchedTag(serverTagGuard.extractPrimaryGuild({
      primary_guild: { identity_guild_id: WATCHED_TAG_GUILD, identity_enabled: false, tag: 'TROL' }
    })), false)

    // Unrelated guild ID must not match
    assert.equal(serverTagGuard.matchesWatchedTag(serverTagGuard.extractPrimaryGuild({
      primary_guild: { identity_guild_id: '999999999999999999', identity_enabled: true, tag: 'SAFE' }
    })), false)

    process.env.WATCHED_SERVER_TAG_GUILD_IDS = ''
    assert.equal(serverTagGuard.isEnabled(), false)

    process.env.WATCHED_SERVER_TAG_GUILD_IDS = '111111111111111111, 222222222222222222'
    assert.deepEqual([...serverTagGuard.watchedTagGuildIds()], ['111111111111111111', '222222222222222222'])
  })

  test('pickRandomDelayMs respects default 30-300s range, env overrides, and swapped bounds', () => {
    assert.deepEqual(serverTagGuard.delayRangeSec(), { minSec: 30, maxSec: 300 })
    assert.equal(serverTagGuard.pickRandomDelayMs({ randomFn: () => 0 }), 30000)
    assert.equal(serverTagGuard.pickRandomDelayMs({ randomFn: () => 0.5 }), 165000)
    assert.equal(serverTagGuard.pickRandomDelayMs({ randomFn: () => 1 }), 300000)

    process.env.SERVER_TAG_DELAY_MIN_SEC = '120'
    process.env.SERVER_TAG_DELAY_MAX_SEC = '60'
    assert.deepEqual(serverTagGuard.delayRangeSec(), { minSec: 60, maxSec: 120 })
    assert.equal(serverTagGuard.pickRandomDelayMs({ randomFn: () => 0 }), 60000)
    assert.equal(serverTagGuard.pickRandomDelayMs({ randomFn: () => 1 }), 120000)

    process.env.SERVER_TAG_DELAY_MIN_SEC = '0'
    process.env.SERVER_TAG_DELAY_MAX_SEC = '0'
    assert.equal(serverTagGuard.pickRandomDelayMs({ randomFn: () => 0.9 }), 0)
  })

  test('rawWS GUILD_MEMBER_ADD persists restricted immediately, waits random delay, assigns role, and posts Wick alert', async () => {
    const userID = '222222222222222222'
    const storeState = installAltDetectionStore({ profiles: [] })
    const guild = makeGuild()
    const posted = []
    global.bot = {
      user: { id: 'BOT1' },
      guildSettingsCache: {},
      guilds: new Map([[guild.id, guild]]),
      createMessage: async (chID, payload) => posted.push({ chID, payload })
    }

    const res = await serverTagGuard.onRawPacket({
      op: 0,
      t: 'GUILD_MEMBER_ADD',
      d: {
        guild_id: guild.id,
        roles: [],
        user: {
          id: userID,
          username: 'troll_user',
          global_name: '荒らし太郎',
          primary_guild: {
            identity_guild_id: WATCHED_TAG_GUILD,
            identity_enabled: true,
            tag: 'BAD1'
          }
        }
      }
    }, { delayMs: 25 })

    assert.equal(res.handled, true)
    assert.equal(res.result.matched, true)
    assert.equal(res.result.scheduled, true)
    assert.equal(res.result.delayMs, 25)
    assert.equal(serverTagGuard._pendingCount(), 1)
    // Role is NOT assigned yet before the delay elapses
    assert.equal(guild.addedRoles.length, 0)
    assert.equal(posted.length, 0)
    // DB already records `restricted` immediately (rejoin persistence safety)
    const saved = storeState.profiles.get(`${guild.id}:${userID}`)
    assert.equal(saved.status, 'restricted')
    assert.match(saved.moderationReason, /要注意サーバータグ検知.*1216303889599565875.*BAD1/)

    // A follow-up MESSAGE_CREATE while pending does NOT schedule a duplicate timer
    const dup = await serverTagGuard.onRawPacket({
      op: 0,
      t: 'MESSAGE_CREATE',
      d: {
        guild_id: guild.id,
        author: {
          id: userID,
          username: 'troll_user',
          primary_guild: { identity_guild_id: WATCHED_TAG_GUILD, identity_enabled: true, tag: 'BAD1' }
        }
      }
    }, { delayMs: 25 })
    assert.equal(dup.result.skipped, 'pending_delay')
    assert.equal(serverTagGuard._pendingCount(), 1)

    // Wait for the delayed timer to fire
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.equal(serverTagGuard._pendingCount(), 0)
    assert.equal(guild.addedRoles.length, 1)
    assert.equal(guild.addedRoles[0].userID, userID)
    assert.equal(guild.addedRoles[0].roleID, PUNISH_ROLE_ID)
    assert.equal(posted.length, 1)
    assert.equal(posted[0].chID, 'C_MOD')
    const embed = posted[0].payload.embeds[0]
    assert.match(embed.description, /処罰ロール/)
    assert.match(embed.description, /Wick の Anti-Nuke Whitelist/)
    const wickField = embed.fields.find(f => f.name.includes('Wick'))
    assert.ok(wickField)
    assert.match(wickField.value, /\/quarantine add user:222222222222222222/)
  })

  test('GUILD_MEMBER_UPDATE triggers when member equips watched tag, and does NOT fight moderator removing role while tag unchanged', async () => {
    const userID = '333333333333333333'
    const guild = makeGuild()
    const posted = []
    global.bot = {
      user: { id: 'BOT1' },
      guildSettingsCache: {},
      guilds: new Map([[guild.id, guild]]),
      createMessage: async (chID, payload) => posted.push({ chID, payload })
    }

    // Member equips watched server tag after joining
    const first = await serverTagGuard.onRawPacket({
      op: 0,
      t: 'GUILD_MEMBER_UPDATE',
      d: {
        guild_id: guild.id,
        roles: [],
        user: {
          id: userID,
          username: 'late_equipper',
          primary_guild: { identity_guild_id: WATCHED_TAG_GUILD, identity_enabled: true, tag: 'EVIL' }
        }
      }
    }, { delayMs: 0 })
    assert.equal(first.result.matched, true)
    assert.equal(first.result.roleResult.status, 'applied')
    assert.equal(guild.addedRoles.length, 1)

    // Moderator manually removes the punishment role; GUILD_MEMBER_UPDATE fires with unchanged tag
    const second = await serverTagGuard.onRawPacket({
      op: 0,
      t: 'GUILD_MEMBER_UPDATE',
      d: {
        guild_id: guild.id,
        roles: [],
        user: {
          id: userID,
          username: 'late_equipper',
          primary_guild: { identity_guild_id: WATCHED_TAG_GUILD, identity_enabled: true, tag: 'EVIL' }
        }
      }
    }, { delayMs: 0 })
    assert.equal(second.result.skipped, 'already_enforced')
    assert.equal(guild.addedRoles.length, 1)
  })

  test('rejoin persistence re-applies punishment role even if user removes server tag before rejoining', async () => {
    const userID = '444444444444444444'
    installAltDetectionStore({
      profiles: [{
        guildID: '615170683068219393',
        userID,
        username: 'evader',
        status: 'restricted',
        moderationReason: `${serverTagGuard.SERVER_TAG_REASON_PREFIX} (${WATCHED_TAG_GUILD} [BAD1])`
      }]
    })
    const guild = makeGuild()
    const posted = []
    global.bot = {
      user: { id: 'BOT1' },
      guildSettingsCache: {},
      guilds: new Map([[guild.id, guild]]),
      createMessage: async (chID, payload) => posted.push({ chID, payload })
    }

    const res = await serverTagGuard.onRawPacket({
      op: 0,
      t: 'GUILD_MEMBER_ADD',
      d: {
        guild_id: guild.id,
        roles: [],
        user: {
          id: userID,
          username: 'evader',
          primary_guild: null
        }
      }
    }, { delayMs: 0 })

    assert.equal(res.result.matched, true)
    assert.equal(res.result.trigger, 'rejoin_persist')
    assert.equal(res.result.roleResult.status, 'applied')
    assert.equal(guild.addedRoles.length, 1)
    assert.equal(posted.length, 1)
    assert.match(posted[0].payload.embeds[0].title, /再参加検知/)
  })

  test('exempts moderators, guild owner, and bots from punishment', async () => {
    const modID = '555555555555555555'
    const guild = makeGuild({
      members: [{
        id: modID,
        username: 'mod_user',
        roles: [],
        permissions: makePerms(['manageMessages'])
      }]
    })
    global.bot = {
      user: { id: 'BOT1' },
      guildSettingsCache: {},
      guilds: new Map([[guild.id, guild]])
    }

    const resMod = await serverTagGuard.onRawPacket({
      op: 0,
      t: 'GUILD_MEMBER_ADD',
      d: {
        guild_id: guild.id,
        roles: [],
        user: {
          id: modID,
          username: 'mod_user',
          primary_guild: { identity_guild_id: WATCHED_TAG_GUILD, identity_enabled: true, tag: 'BAD1' }
        }
      }
    }, { delayMs: 0 })
    assert.equal(resMod.result.exempt, true)
    assert.equal(guild.addedRoles.length, 0)

    const resOwner = await serverTagGuard.onRawPacket({
      op: 0,
      t: 'GUILD_MEMBER_ADD',
      d: {
        guild_id: guild.id,
        roles: [],
        user: {
          id: 'OWNER1',
          username: 'owner',
          primary_guild: { identity_guild_id: WATCHED_TAG_GUILD, identity_enabled: true, tag: 'BAD1' }
        }
      }
    }, { delayMs: 0 })
    assert.equal(resOwner.result.exempt, true)
    assert.equal(guild.addedRoles.length, 0)
  })

  test('gracefully alerts with Wick commands when punishment role is absent or hierarchy is insufficient', async () => {
    const userID = '666666666666666666'
    const guild = makeGuild({ includePunishRole: false })
    const posted = []
    global.bot = {
      user: { id: 'BOT1' },
      guildSettingsCache: {},
      guilds: new Map([[guild.id, guild]]),
      createMessage: async (chID, payload) => posted.push({ chID, payload })
    }

    const res = await serverTagGuard.onRawPacket({
      op: 0,
      t: 'GUILD_MEMBER_ADD',
      d: {
        guild_id: guild.id,
        roles: [],
        user: {
          id: userID,
          username: 'other_server_user',
          primary_guild: { identity_guild_id: WATCHED_TAG_GUILD, identity_enabled: true, tag: 'BAD1' }
        }
      }
    }, { delayMs: 0 })

    assert.equal(res.result.matched, true)
    assert.equal(res.result.roleResult.status, 'role_not_found')
    assert.equal(posted.length, 1)
    assert.match(posted[0].payload.embeds[0].description, /存在しない/)
  })

  test('scanGuildForWatchedTags reads paginated REST /guilds/:id/members and /altcheck tagscan + config render cleanly', async () => {
    const guild = makeGuild()
    const posted = []
    global.bot = {
      user: { id: 'BOT1', username: 'RoboPolice', discriminator: '0', avatarURL: 'https://example.com/a.png', dynamicAvatarURL: () => 'https://example.com/a.png' },
      guildSettingsCache: {},
      guilds: new Map([[guild.id, guild]]),
      createMessage: async (chID, payload) => posted.push({ chID, payload }),
      requestHandler: {
        request: async (method, path) => {
          if (method === 'GET' && path.startsWith(`/guilds/${guild.id}/members`)) {
            return [
              {
                roles: [],
                user: {
                  id: '777777777777777777',
                  username: 'tagged_member',
                  primary_guild: { identity_guild_id: WATCHED_TAG_GUILD, identity_enabled: true, tag: 'BAD1' }
                }
              },
              {
                roles: [],
                user: {
                  id: '888888888888888888',
                  username: 'clean_member',
                  primary_guild: { identity_guild_id: '100000000000000000', identity_enabled: true, tag: 'OK' }
                }
              }
            ]
          }
          return null
        }
      }
    }

    // Dry-run via /altcheck tagscan enforce:false
    let dryReply = null
    await altcheck.func({
      locale: 'ja',
      guildID: guild.id,
      data: {
        options: [{
          name: 'tagscan',
          type: 1,
          options: [{ name: 'enforce', value: false }]
        }]
      },
      createMessage: async payload => { dryReply = payload }
    })
    assert.ok(dryReply)
    assert.match(dryReply.embeds[0].title, /1 人検出/)
    assert.equal(guild.addedRoles.length, 0)

    // Scheduled enforcement via scanGuildForWatchedTags with random delay
    const scanRes = await serverTagGuard.scanGuildForWatchedTags(guild, { enforce: true, delayMs: 20 })
    assert.equal(scanRes.scanned, 2)
    assert.equal(scanRes.matches.length, 1)
    assert.equal(scanRes.scheduled, 1)
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(guild.addedRoles.length, 1)
    assert.equal(guild.addedRoles[0].userID, '777777777777777777')

    // /altcheck config displays watched server tag guard status
    let cfgReply = null
    await altcheck.func({
      locale: 'ja',
      guildID: guild.id,
      data: { options: [{ name: 'config', type: 1, options: [] }] },
      createMessage: async payload => { cfgReply = payload }
    })
    assert.ok(cfgReply)
    assert.match(cfgReply.embeds[0].description, /1216303889599565875/)
    assert.match(cfgReply.embeds[0].description, /ランダム遅延/)
  })
})
