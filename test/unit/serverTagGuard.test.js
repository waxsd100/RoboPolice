const { test, describe, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fakes = require('../helpers/fakes')
const serverTagGuard = require('../../src/bot/modules/serverTagGuard')
const serverTagRules = require('../../src/db/interfaces/postgres/serverTagRules')
const altDetector = require('../../src/bot/modules/altDetector')
const altcheckCmd = require('../../src/bot/slashcommands/altcheck')
const rawWS = require('../../src/bot/events/rawWS')

const GUILD_A = '100000000000000001'
const GUILD_B = '100000000000000002'
const WATCHED_TAG_GUILD_1 = '222222222222222221'
const WATCHED_TAG_GUILD_2 = '222222222222222222'
const ROLE_A = '888888888888888801'
const ROLE_B = '888888888888888802'
const MOD_CHAN_A = '777777777777777701'
const MOD_CHAN_B = '777777777777777702'
const BOT_ID = '999999999999999999'

function perms (list) {
  return {
    has: name => list.includes(name),
    json: Object.fromEntries(list.map(n => [n, true]))
  }
}

function makeGuild ({
  id = GUILD_A,
  name = 'テストサーバーA',
  ownerID = '111111111111111111',
  punishRoleID = ROLE_A,
  modChanID = MOD_CHAN_A,
  botPerms = ['manageRoles', 'sendMessages', 'embedLinks', 'viewChannel'],
  botRolePosition = 20,
  punishRolePosition = 5,
  withWick = true,
  extraMembers = []
} = {}) {
  const assigned = []
  const sentAlerts = []
  const roles = new Map()
  roles.set('bot-role', { id: 'bot-role', name: 'RoboPolice', position: botRolePosition, managed: false })
  if (punishRoleID) {
    roles.set(punishRoleID, { id: punishRoleID, name: '処罰ロール', position: punishRolePosition, managed: false })
  }

  const members = new Map()
  members.set(BOT_ID, {
    id: BOT_ID,
    bot: true,
    roles: ['bot-role'],
    permissions: perms(botPerms)
  })
  if (withWick) {
    members.set('536991182035746816', {
      id: '536991182035746816',
      bot: true,
      roles: [],
      permissions: perms(['administrator'])
    })
  }
  for (const m of extraMembers) members.set(m.id, m)

  const channels = new Map()
  channels.set(modChanID, {
    id: modChanID,
    name: 'mod-alerts',
    type: 0,
    permissionsOf: () => perms(['viewChannel', 'sendMessages', 'embedLinks']),
    createMessage: async payload => {
      sentAlerts.push(payload)
      return { id: `msg-${sentAlerts.length}` }
    }
  })

  const guild = {
    id,
    name,
    ownerID,
    publicUpdatesChannelID: modChanID,
    roles,
    members,
    channels,
    addMemberRole: async (userID, roleID, reason) => {
      assigned.push({ userID, roleID, reason })
      const m = members.get(userID)
      if (m && Array.isArray(m.roles) && !m.roles.includes(roleID)) m.roles.push(roleID)
    }
  }

  return { guild, assigned, sentAlerts }
}

function setupBot (guilds, restHandler = null) {
  const guildMap = new Map(guilds.map(g => [g.id, g]))
  global.bot = {
    user: { id: BOT_ID, username: 'RoboPolice', avatarURL: 'https://cdn.example/bot.png', dynamicAvatarURL: () => 'https://cdn.example/bot.png' },
    guilds: guildMap,
    guildSettingsCache: {},
    requestHandler: {
      request: restHandler || (async () => [])
    },
    createMessage: async (channelID, payload) => {
      for (const g of guilds) {
        const ch = g.channels.get(channelID)
        if (ch) return ch.createMessage(payload)
      }
      return { id: 'msg-fallback' }
    }
  }
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

describe('serverTagGuard (generic per-guild rules)', () => {
  let altStore

  beforeEach(() => {
    delete process.env.SERVER_TAG_GUARD
    delete process.env.WATCHED_SERVER_TAG_GUILD_IDS
    delete process.env.SERVER_TAG_PUNISH_ROLE_ID
    delete process.env.SERVER_TAG_DELAY_MIN_SEC
    delete process.env.SERVER_TAG_DELAY_MAX_SEC
    delete process.env.SERVER_TAG_STARTUP_SCAN
    serverTagGuard.resetRuntimeState()
    altDetector.resetRuntimeState()
    altStore = fakes.installAltDetectionStore()
    fakes.installServerTagRuleStore()
  })

  afterEach(() => {
    serverTagGuard.resetRuntimeState()
    altDetector.resetRuntimeState()
    delete process.env.SERVER_TAG_GUARD
    delete process.env.WATCHED_SERVER_TAG_GUILD_IDS
    delete process.env.SERVER_TAG_PUNISH_ROLE_ID
    delete process.env.SERVER_TAG_DELAY_MIN_SEC
    delete process.env.SERVER_TAG_DELAY_MAX_SEC
    delete process.env.SERVER_TAG_STARTUP_SCAN
  })

  test('has zero hardcoded defaults and validates rule inputs strictly', async () => {
    assert.deepEqual(await serverTagGuard.getActiveRules(GUILD_A), [])
    assert.equal(serverTagGuard.isGloballyEnabled(), true)

    // Validation checks
    assert.ok(serverTagRules.validateRuleInput({ matchType: 'guild_id', matchValue: 'not-a-snowflake', action: 'alert' }).error)
    assert.ok(serverTagRules.validateRuleInput({ matchType: 'guild_id', matchValue: WATCHED_TAG_GUILD_1, action: 'role' }).error, 'role action requires roleId')
    assert.ok(serverTagRules.validateRuleInput({ matchType: 'tag_text', matchValue: 'has space', action: 'alert' }).error)
    assert.ok(serverTagRules.validateRuleInput({ matchType: 'tag_text', matchValue: 'TAG', action: 'alert', delayMinSec: 200, delayMaxSec: 100 }).error)

    const okGuild = serverTagRules.validateRuleInput({
      matchType: 'guild_id',
      matchValue: WATCHED_TAG_GUILD_1,
      action: 'role',
      roleId: `<@&${ROLE_A}>`,
      delayMinSec: 60,
      delayMaxSec: 180,
      note: '荒らし拠点'
    })
    assert.equal(okGuild.error, undefined)
    assert.equal(okGuild.value.roleId, ROLE_A)
    assert.equal(okGuild.value.delayMinSec, 60)
    assert.equal(okGuild.value.delayMaxSec, 180)

    const okTag = serverTagRules.validateRuleInput({
      matchType: 'tag_text',
      matchValue: 'BaD1',
      action: 'alert'
    })
    assert.equal(okTag.error, undefined)
    assert.equal(okTag.value.matchValue, 'bad1', 'tag_text normalized lowercase')
    assert.equal(okTag.value.roleId, null)

    // Random delay calculation
    assert.equal(serverTagGuard.pickRandomDelayMs({ minSec: 30, maxSec: 300, randomFn: () => 0 }), 30000)
    assert.equal(serverTagGuard.pickRandomDelayMs({ minSec: 30, maxSec: 300, randomFn: () => 0.5 }), 165000)
    assert.equal(serverTagGuard.pickRandomDelayMs({ minSec: 30, maxSec: 300, randomFn: () => 1 }), 300000)
  })

  test('enforces per-guild isolation: guild A rule does not affect guild B', async () => {
    await serverTagRules.upsertRule(GUILD_A, {
      matchType: 'guild_id',
      matchValue: WATCHED_TAG_GUILD_1,
      action: 'role',
      roleId: ROLE_A,
      delayMinSec: 0,
      delayMaxSec: 0,
      note: 'A鯖のみ監視'
    })
    const a = makeGuild({ id: GUILD_A, punishRoleID: ROLE_A, modChanID: MOD_CHAN_A })
    const b = makeGuild({ id: GUILD_B, punishRoleID: ROLE_B, modChanID: MOD_CHAN_B })
    setupBot([a.guild, b.guild])

    const packetB = {
      op: 0,
      t: 'GUILD_MEMBER_ADD',
      d: {
        guild_id: GUILD_B,
        roles: [],
        user: {
          id: '500000000000000001',
          username: 'tagged_user',
          primary_guild: { identity_guild_id: WATCHED_TAG_GUILD_1, identity_enabled: true, tag: 'BAD1' }
        }
      }
    }
    await serverTagGuard.onRawPacket(packetB)
    assert.equal(b.assigned.length, 0)
    assert.equal(b.sentAlerts.length, 0)

    const packetA = {
      ...packetB,
      d: { ...packetB.d, guild_id: GUILD_A }
    }
    await serverTagGuard.onRawPacket(packetA)
    assert.equal(a.assigned.length, 1)
    assert.equal(a.assigned[0].roleID, ROLE_A)
    assert.equal(a.sentAlerts.length, 1)
  })

  test('rawWS GUILD_MEMBER_ADD schedules delayed role assignment per rule, immediately records restricted, and sends Wick alert after delay', async () => {
    const rule = await serverTagRules.upsertRule(GUILD_A, {
      matchType: 'guild_id',
      matchValue: WATCHED_TAG_GUILD_1,
      action: 'role',
      roleId: ROLE_A,
      delayMinSec: 30,
      delayMaxSec: 300,
      note: '要注意グループ'
    })
    const { guild, assigned, sentAlerts } = makeGuild()
    setupBot([guild])

    const res = await serverTagGuard.onRawPacket({
      op: 0,
      t: 'GUILD_MEMBER_ADD',
      d: {
        guild_id: GUILD_A,
        roles: [],
        joined_at: new Date().toISOString(),
        user: {
          id: '555555555555555555',
          username: 'troll_tagged',
          global_name: '荒らし太郎',
          primary_guild: {
            identity_guild_id: WATCHED_TAG_GUILD_1,
            identity_enabled: true,
            tag: 'BAD1',
            badge: 'abc123'
          }
        }
      }
    }, { delayMs: 25 })

    assert.equal(res.handled, true)
    assert.equal(res.result.matched, true)
    assert.equal(res.result.scheduled, true)
    assert.equal(res.result.rule.id, rule.id)
    assert.equal(res.result.delayMs, 25)
    assert.equal(assigned.length, 0, 'role is NOT assigned yet during delay')
    assert.equal(serverTagGuard._pendingCount(), 1)

    // Immediately recorded as restricted before delay finishes
    const saved = altStore.profiles.get(`${GUILD_A}:555555555555555555`)
    assert.equal(saved.status, 'restricted')
    assert.match(saved.moderationReason, new RegExp(`#${rule.id} guild_id:${WATCHED_TAG_GUILD_1}`))
    assert.match(saved.moderationReason, /要注意グループ/)

    // Duplicate packet while pending does not schedule a second timer
    const dup = await serverTagGuard.onRawPacket({
      op: 0,
      t: 'MESSAGE_CREATE',
      d: {
        guild_id: GUILD_A,
        author: {
          id: '555555555555555555',
          username: 'troll_tagged',
          primary_guild: { identity_guild_id: WATCHED_TAG_GUILD_1, identity_enabled: true, tag: 'BAD1' }
        },
        member: { roles: [] }
      }
    }, { delayMs: 25 })
    assert.equal(dup.result.skipped, 'pending_delay')
    assert.equal(serverTagGuard._pendingCount(), 1)

    await wait(60)
    assert.equal(serverTagGuard._pendingCount(), 0)
    assert.equal(assigned.length, 1)
    assert.equal(assigned[0].userID, '555555555555555555')
    assert.equal(assigned[0].roleID, ROLE_A)

    assert.equal(sentAlerts.length, 1)
    const embed = sentAlerts[0].embeds[0]
    assert.match(embed.description, new RegExp(ROLE_A))
    assert.match(embed.description, /Anti-Nuke Whitelist/)
    assert.match(embed.fields[1].value, /要注意グループ/)
    assert.match(embed.fields[2].value, /\/quarantine add user:555555555555555555/)
  })

  test('supports tag_text case-insensitive rules with alert-only action (no role assigned)', async () => {
    await serverTagRules.upsertRule(GUILD_A, {
      matchType: 'tag_text',
      matchValue: 'RAID',
      action: 'alert',
      note: 'タグ文字列監視'
    })
    const { guild, assigned, sentAlerts } = makeGuild()
    setupBot([guild])

    const res = await serverTagGuard.onRawPacket({
      op: 0,
      t: 'GUILD_MEMBER_ADD',
      d: {
        guild_id: GUILD_A,
        roles: [],
        user: {
          id: '566666666666666666',
          username: 'tag_text_user',
          primary_guild: {
            identity_guild_id: '333333333333333333',
            identity_enabled: true,
            tag: 'rAiD'
          }
        }
      }
    })

    assert.equal(res.result.matched, true)
    assert.equal(res.result.scheduled, false)
    assert.equal(res.result.roleResult.status, 'alert_only')
    assert.equal(assigned.length, 0, 'alert-only rule assigns no role')
    assert.equal(sentAlerts.length, 1)
    assert.match(sentAlerts[0].embeds[0].title, /通知ルール/)
    assert.equal(altStore.profiles.get(`${GUILD_A}:566666666666666666`).status, 'restricted')
  })

  test('guild_id rule takes priority over tag_text rule when both match', async () => {
    const guildRule = await serverTagRules.upsertRule(GUILD_A, {
      matchType: 'guild_id',
      matchValue: WATCHED_TAG_GUILD_1,
      action: 'role',
      roleId: ROLE_A
    })
    await serverTagRules.upsertRule(GUILD_A, {
      matchType: 'tag_text',
      matchValue: 'BAD1',
      action: 'alert'
    })
    const active = await serverTagGuard.getActiveRules(GUILD_A)
    const matched = serverTagGuard.findMatchingRule(active, {
      guildID: WATCHED_TAG_GUILD_1,
      enabled: true,
      tag: 'BAD1'
    })
    assert.equal(matched.id, guildRule.id)
  })

  test('GUILD_MEMBER_UPDATE punishes newly equipped tag and avoids mod fight-loop if manually un-roled', async () => {
    await serverTagRules.upsertRule(GUILD_A, {
      matchType: 'guild_id',
      matchValue: WATCHED_TAG_GUILD_1,
      action: 'role',
      roleId: ROLE_A
    })
    const { guild, assigned } = makeGuild()
    setupBot([guild])

    const first = await serverTagGuard.onRawPacket({
      op: 0,
      t: 'GUILD_MEMBER_UPDATE',
      d: {
        guild_id: GUILD_A,
        roles: [],
        user: {
          id: '600000000000000001',
          username: 'switcher',
          primary_guild: { identity_guild_id: WATCHED_TAG_GUILD_1, identity_enabled: true, tag: 'BAD1' }
        }
      }
    }, { delayMs: 0 })
    assert.equal(first.result.roleResult.status, 'applied')
    assert.equal(assigned.length, 1)

    // Mod manually removes role; next GUILD_MEMBER_UPDATE with unchanged tag does NOT fight mod
    const second = await serverTagGuard.onRawPacket({
      op: 0,
      t: 'GUILD_MEMBER_UPDATE',
      d: {
        guild_id: GUILD_A,
        roles: [],
        user: {
          id: '600000000000000001',
          username: 'switcher',
          primary_guild: { identity_guild_id: WATCHED_TAG_GUILD_1, identity_enabled: true, tag: 'BAD1' }
        }
      }
    }, { delayMs: 0 })
    assert.equal(second.result.skipped, 'already_enforced')
    assert.equal(assigned.length, 1)
  })

  test('rejoin persistence re-applies the matched rule role even if user hides tag, and stops if rule is deleted', async () => {
    const rule = await serverTagRules.upsertRule(GUILD_A, {
      matchType: 'guild_id',
      matchValue: WATCHED_TAG_GUILD_1,
      action: 'role',
      roleId: ROLE_A
    })
    const { guild, assigned, sentAlerts } = makeGuild()
    setupBot([guild])

    altStore.profiles.set(`${GUILD_A}:600000000000000002`, {
      guildID: GUILD_A,
      userID: '600000000000000002',
      username: 'evader',
      status: 'restricted',
      moderationReason: `${serverTagGuard.SERVER_TAG_REASON_PREFIX} [#${rule.id} guild_id:${WATCHED_TAG_GUILD_1}] (${WATCHED_TAG_GUILD_1} [BAD1])`
    })

    const res = await serverTagGuard.onRawPacket({
      op: 0,
      t: 'GUILD_MEMBER_ADD',
      d: {
        guild_id: GUILD_A,
        roles: [],
        user: {
          id: '600000000000000002',
          username: 'evader',
          primary_guild: null
        }
      }
    }, { delayMs: 0 })

    assert.equal(res.result.matched, true)
    assert.equal(res.result.trigger, 'rejoin_persist')
    assert.equal(assigned.length, 1)
    assert.equal(assigned[0].roleID, ROLE_A)
    assert.equal(sentAlerts.length, 1)
    assert.match(sentAlerts[0].embeds[0].title, /再参加検知/)

    // Now delete the rule: rejoining no longer re-applies the role
    await serverTagRules.deleteRule(GUILD_A, rule.id)
    const afterDelete = await serverTagGuard.onRawPacket({
      op: 0,
      t: 'GUILD_MEMBER_ADD',
      d: {
        guild_id: GUILD_A,
        roles: [],
        user: {
          id: '600000000000000002',
          username: 'evader',
          primary_guild: null
        }
      }
    }, { delayMs: 0 })
    assert.equal(afterDelete.result, undefined)
    assert.equal(assigned.length, 1)
  })

  test('exempts guild owner and moderators, and handles role hierarchy & member leaving during delay', async () => {
    await serverTagRules.upsertRule(GUILD_A, {
      matchType: 'guild_id',
      matchValue: WATCHED_TAG_GUILD_1,
      action: 'role',
      roleId: ROLE_A
    })
    const modMember = {
      id: '600000000000000010',
      username: 'mod_user',
      roles: [],
      permissions: perms(['banMembers'])
    }
    const { guild, assigned } = makeGuild({ ownerID: '600000000000000011', extraMembers: [modMember] })
    setupBot([guild])

    const resMod = await serverTagGuard.onRawPacket({
      op: 0,
      t: 'GUILD_MEMBER_ADD',
      d: {
        guild_id: GUILD_A,
        roles: [],
        user: { id: modMember.id, username: 'mod_user', primary_guild: { identity_guild_id: WATCHED_TAG_GUILD_1, identity_enabled: true } }
      }
    }, { delayMs: 0 })
    assert.equal(resMod.result.exempt, true)

    const resOwner = await serverTagGuard.onRawPacket({
      op: 0,
      t: 'GUILD_MEMBER_ADD',
      d: {
        guild_id: GUILD_A,
        roles: [],
        user: { id: '600000000000000011', username: 'owner', primary_guild: { identity_guild_id: WATCHED_TAG_GUILD_1, identity_enabled: true } }
      }
    }, { delayMs: 0 })
    assert.equal(resOwner.result.exempt, true)
    assert.equal(assigned.length, 0)

    // Role hierarchy warning
    const low = makeGuild({ id: GUILD_B, punishRoleID: ROLE_B, modChanID: MOD_CHAN_B, botRolePosition: 3, punishRolePosition: 10 })
    await serverTagRules.upsertRule(GUILD_B, {
      matchType: 'guild_id',
      matchValue: WATCHED_TAG_GUILD_1,
      action: 'role',
      roleId: ROLE_B
    })
    setupBot([guild, low.guild])
    const resLow = await serverTagGuard.onRawPacket({
      op: 0,
      t: 'GUILD_MEMBER_ADD',
      d: {
        guild_id: GUILD_B,
        roles: [],
        user: { id: '600000000000000012', username: 'troll', primary_guild: { identity_guild_id: WATCHED_TAG_GUILD_1, identity_enabled: true } }
      }
    }, { delayMs: 0 })
    assert.equal(resLow.result.roleResult.status, 'role_hierarchy')
    assert.equal(low.sentAlerts.length, 1)

    // Member leaves before delayed timer fires -> graceful member_left
    guild.addMemberRole = async () => {
      throw Object.assign(new Error('Unknown Member'), { code: 10007, status: 404 })
    }
    const resLeft = await serverTagGuard.onRawPacket({
      op: 0,
      t: 'GUILD_MEMBER_ADD',
      d: {
        guild_id: GUILD_A,
        roles: [],
        user: { id: '600000000000000013', username: 'quick_leaver', primary_guild: { identity_guild_id: WATCHED_TAG_GUILD_1, identity_enabled: true } }
      }
    }, { delayMs: 15 })
    assert.equal(resLeft.result.scheduled, true)
    assert.equal(altStore.profiles.get(`${GUILD_A}:600000000000000013`).status, 'restricted')
    await wait(50)
    assert.equal(serverTagGuard._pendingCount(), 0)
  })

  test('ignores legacy env vars (rules are DB-only, per guild) and indexes rules for lookup', async () => {
    process.env.WATCHED_SERVER_TAG_GUILD_IDS = WATCHED_TAG_GUILD_2
    process.env.SERVER_TAG_PUNISH_ROLE_ID = ROLE_A
    const rules = await serverTagGuard.getActiveRules(GUILD_A)
    assert.equal(rules.length, 0)

    await serverTagRules.upsertRule(GUILD_A, {
      matchType: 'guild_id',
      matchValue: WATCHED_TAG_GUILD_2,
      action: 'alert',
      note: 'DB優先'
    })
    const merged = await serverTagGuard.getActiveRules(GUILD_A)
    assert.equal(merged.length, 1)
    assert.equal(merged[0].action, 'alert')

    const index = await serverTagGuard.getRuleIndex(GUILD_A)
    assert.equal(index.enabled.length, 1)
    assert.equal(serverTagGuard.findMatchingRule(index, { guildID: WATCHED_TAG_GUILD_2, enabled: true, tag: 'x' })?.action, 'alert')
    assert.equal(serverTagGuard.findMatchingRule(index, { guildID: '999999999999999999', enabled: true, tag: 'x' }), null)
  })

  test('/altcheck tagrule add|list|remove, /altcheck config, /altcheck tagscan, and rawWS event work end-to-end', async () => {
    const { guild, assigned, sentAlerts } = makeGuild()
    const restMembers = [
      {
        roles: [],
        user: {
          id: '700000000000000001',
          username: 'tagged_role',
          primary_guild: { identity_guild_id: WATCHED_TAG_GUILD_1, identity_enabled: true, tag: 'BAD1' }
        }
      },
      {
        roles: [],
        user: {
          id: '700000000000000002',
          username: 'tagged_alert',
          primary_guild: { identity_guild_id: '333333333333333333', identity_enabled: true, tag: 'SPAM' }
        }
      },
      {
        roles: [],
        user: {
          id: '700000000000000003',
          username: 'clean_user',
          primary_guild: { identity_guild_id: '444444444444444444', identity_enabled: true, tag: 'OK' }
        }
      }
    ]
    setupBot([guild], async (method, url) => {
      if (method === 'GET' && url.startsWith(`/guilds/${GUILD_A}/members`)) return restMembers
      return []
    })

    const invokeCmd = async (options) => {
      let reply = null
      await altcheckCmd.func({
        locale: 'ja',
        guildID: GUILD_A,
        member: { id: '900000000000000001', user: { id: '900000000000000001' } },
        data: { options },
        defer: async () => {},
        createMessage: async payload => { reply = payload },
        editOriginalMessage: async payload => { reply = payload }
      })
      return reply
    }

    // 1. Initially list shows empty
    const emptyList = await invokeCmd([{ name: 'tagrule', type: 2, options: [{ name: 'list', type: 1 }] }])
    assert.match(emptyList.embeds[0].description, /設定されていません/)

    // 2. Add a guild_id role rule via /altcheck tagrule add
    const addRes1 = await invokeCmd([{
      name: 'tagrule',
      type: 2,
      options: [{
        name: 'add',
        type: 1,
        options: [
          { name: 'target', value: WATCHED_TAG_GUILD_1 },
          { name: 'role', value: ROLE_A },
          { name: 'delay_min', value: 0 },
          { name: 'delay_max', value: 0 },
          { name: 'note', value: '荒らし拠点A' }
        ]
      }]
    }])
    assert.match(addRes1.embeds[0].title, /保存しました/)
    assert.match(addRes1.embeds[0].description, new RegExp(WATCHED_TAG_GUILD_1))
    assert.match(addRes1.embeds[0].description, new RegExp(ROLE_A))

    // 3. Add a tag_text alert rule (auto-detects match_type=tag_text, action=alert)
    const addRes2 = await invokeCmd([{
      name: 'tagrule',
      type: 2,
      options: [{
        name: 'add',
        type: 1,
        options: [
          { name: 'target', value: 'SPAM' },
          { name: 'note', value: 'スパムタグ' }
        ]
      }]
    }])
    assert.match(addRes2.embeds[0].title, /保存しました/)
    assert.match(addRes2.embeds[0].description, /spam/)
    assert.match(addRes2.embeds[0].description, /通知のみ/)

    // 4. List shows 2 rules & /altcheck config shows active rules
    const listRes = await invokeCmd([{ name: 'tagrule', type: 2, options: [{ name: 'list', type: 1 }] }])
    assert.match(listRes.embeds[0].title, /2件/)

    const cfgReply = await invokeCmd([{ name: 'config', options: [] }])
    assert.match(cfgReply.embeds[0].description, /有効ルール 2 件/)
    assert.match(cfgReply.embeds[0].fields[0].value, new RegExp(WATCHED_TAG_GUILD_1))

    // 5. /altcheck tagscan enforces both rules cleanly
    const scanReply = await invokeCmd([{ name: 'tagscan', options: [{ name: 'enforce', value: true }] }])
    assert.match(scanReply.embeds[0].title, /2 人検出/)
    assert.equal(assigned.length, 1)
    assert.equal(assigned[0].userID, '700000000000000001')
    assert.equal(sentAlerts.length, 2)

    // 6. Remove first rule by server ID and second rule by tag text
    const rm1 = await invokeCmd([{
      name: 'tagrule',
      type: 2,
      options: [{ name: 'remove', type: 1, options: [{ name: 'target', value: WATCHED_TAG_GUILD_1 }] }]
    }])
    assert.match(rm1.embeds[0].title, /削除しました/)

    const rm2 = await invokeCmd([{
      name: 'tagrule',
      type: 2,
      options: [{ name: 'remove', type: 1, options: [{ name: 'target', value: 'spam' }] }]
    }])
    assert.match(rm2.embeds[0].title, /削除しました/)
    assert.equal((await serverTagRules.listRules(GUILD_A)).length, 0)

    // 7. rawWS event module safely forwards packets
    await rawWS.handle({
      op: 0,
      t: 'USER_UPDATE',
      d: { id: '700000000000000099', primary_guild: { identity_guild_id: WATCHED_TAG_GUILD_1, identity_enabled: true, tag: 'Z' } }
    })
    assert.equal(serverTagGuard.getCachedUserTag('700000000000000099')?.guildID, WATCHED_TAG_GUILD_1)
  })

  test('dedups rawWS GUILD_MEMBER_ADD + onMemberJoin and skips delayed assignment if rule was deleted during delay', async () => {
    const rule = await serverTagRules.upsertRule(GUILD_A, {
      matchType: 'guild_id',
      matchValue: WATCHED_TAG_GUILD_1,
      action: 'role',
      roleId: ROLE_A
    })
    const { guild, assigned } = makeGuild()
    setupBot([guild])

    const uid = '600000000000000088'
    await serverTagGuard.onRawPacket({
      op: 0,
      t: 'GUILD_MEMBER_ADD',
      d: {
        guild_id: GUILD_A,
        roles: [],
        user: { id: uid, username: 'dup_joiner', primary_guild: { identity_guild_id: WATCHED_TAG_GUILD_1, identity_enabled: true } }
      }
    }, { delayMs: 0 })
    assert.equal(assigned.length, 1)

    // Subsequent Eris guildMemberAdd for the same join must not run a second time
    const dupJoin = await serverTagGuard.onMemberJoin(guild, { id: uid, roles: [], user: { id: uid, username: 'dup_joiner' } }, { delayMs: 0 })
    assert.equal(dupJoin.skipped, 'handled_by_raw_ws')
    assert.equal(assigned.length, 1)

    // Deleting the rule while a delayed assignment is pending cancels the role assignment
    const uid2 = '600000000000000089'
    const sched = await serverTagGuard.onRawPacket({
      op: 0,
      t: 'GUILD_MEMBER_ADD',
      d: {
        guild_id: GUILD_A,
        roles: [],
        user: { id: uid2, username: 'cancelled_delay', primary_guild: { identity_guild_id: WATCHED_TAG_GUILD_1, identity_enabled: true } }
      }
    }, { delayMs: 25 })
    assert.equal(sched.result.scheduled, true)
    await serverTagRules.deleteRule(GUILD_A, rule.id)
    await wait(60)
    assert.equal(assigned.length, 1, 'deleted rule must not assign role when delayed timer fires')
  })
})
