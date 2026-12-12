const { test, describe, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fakes = require('../helpers/fakes')
const tokenBombGuard = require('../../src/bot/modules/tokenBombGuard')
const tokenBombSettings = require('../../src/db/interfaces/postgres/tokenBombSettings')
const altDetector = require('../../src/bot/modules/altDetector')
const altcheckCmd = require('../../src/bot/slashcommands/altcheck')
const { redact } = require('../../src/bot/utils/redact')

const GUILD_ID = '100000000000000001'
const MOD_CHAN_ID = '777777777777777701'
const ROLE_ID = '888888888888888801'
const BOT_ID = '999999999999999999'

// Dynamically constructs structurally valid synthetic Discord tokens at runtime so no
// secret-looking literal exists in source files.
function makeSyntheticToken (userId = '995155772361146438', { longHmac = true } = {}) {
  const p1 = Buffer.from(String(userId), 'utf8').toString('base64').replace(/=+$/, '')
  const p2 = 'Gq7AbC'
  const p3 = longHmac ? 'aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5zA' : 'aB3dE5fG7hI9jK1lM3nO5pQ7rS9'
  return [p1, p2, p3].join('.')
}

function makeSyntheticMfaToken () {
  const body = 'aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV1wX2yZ3aB4cD5eF6gH7iJ8kL9mN0oP1qR2sT3uV4wX5yZ6aB7cD8'
  return ['mfa', body].join('.')
}

function perms (list) {
  return {
    has: name => list.includes(name),
    json: Object.fromEntries(list.map(n => [n, true]))
  }
}

function makeEnv ({
  botPerms = ['manageMessages', 'moderateMembers', 'manageRoles', 'manageGuild', 'sendMessages', 'embedLinks', 'viewChannel'],
  botRolePos = 20,
  extraMembers = []
} = {}) {
  const restCalls = []
  const sentAlerts = []
  const assignedRoles = []
  const editedMembers = []

  const roles = new Map()
  roles.set('bot-role', { id: 'bot-role', name: 'RoboPolice', position: botRolePos, managed: false })
  roles.set(ROLE_ID, { id: ROLE_ID, name: '処罰ロール', position: 5, managed: false })

  const members = new Map()
  members.set(BOT_ID, { id: BOT_ID, bot: true, roles: ['bot-role'], permissions: perms(botPerms) })
  for (const m of extraMembers) members.set(m.id, m)

  const channels = new Map()
  channels.set(MOD_CHAN_ID, {
    id: MOD_CHAN_ID,
    name: 'mod-alerts',
    type: 0,
    permissionsOf: () => perms(['viewChannel', 'sendMessages', 'embedLinks']),
    createMessage: async payload => {
      sentAlerts.push(payload)
      return { id: `alert-${sentAlerts.length}` }
    }
  })

  const automodRules = []
  const guild = {
    id: GUILD_ID,
    name: 'テストサーバー',
    ownerID: '111111111111111111',
    publicUpdatesChannelID: MOD_CHAN_ID,
    roles,
    members,
    channels,
    addMemberRole: async (userID, roleID, reason) => {
      assignedRoles.push({ userID, roleID, reason })
    },
    editMember: async (userID, body, reason) => {
      editedMembers.push({ userID, body, reason })
    }
  }

  global.bot = {
    user: { id: BOT_ID, username: 'RoboPolice', avatarURL: 'https://cdn.example/bot.png', dynamicAvatarURL: () => 'https://cdn.example/bot.png' },
    guilds: new Map([[GUILD_ID, guild]]),
    guildSettingsCache: {},
    createMessage: async (channelID, payload) => {
      const ch = channels.get(channelID)
      if (ch) return ch.createMessage(payload)
      return { id: 'msg' }
    },
    requestHandler: {
      request: async (method, url, auth, body) => {
        restCalls.push({ method, url, body })
        if (method === 'GET' && url === `/guilds/${GUILD_ID}/auto-moderation/rules`) {
          return [...automodRules]
        }
        if (method === 'POST' && url === `/guilds/${GUILD_ID}/auto-moderation/rules`) {
          const created = { id: '555555555555555501', ...body }
          automodRules.push(created)
          return created
        }
        if (method === 'PATCH' && url.startsWith(`/guilds/${GUILD_ID}/auto-moderation/rules/`)) {
          const id = url.split('/').pop()
          const idx = automodRules.findIndex(r => r.id === id)
          const updated = { id, ...body }
          if (idx >= 0) automodRules[idx] = updated
          return updated
        }
        if (method === 'DELETE' && url.startsWith(`/guilds/${GUILD_ID}/auto-moderation/rules/`)) {
          const id = url.split('/').pop()
          const idx = automodRules.findIndex(r => r.id === id)
          if (idx >= 0) automodRules.splice(idx, 1)
          return {}
        }
        return {}
      }
    }
  }

  return { guild, restCalls, sentAlerts, assignedRoles, editedMembers, automodRules }
}

function makeMessage (guild, {
  id = '300000000000000001',
  userID = '500000000000000001',
  username = 'attacker',
  content = '',
  embeds = [],
  attachments = [],
  memberRoles = [],
  memberPerms = []
} = {}) {
  let deleted = false
  const member = {
    id: userID,
    username,
    roles: memberRoles,
    permissions: perms(memberPerms),
    user: { id: userID, username, bot: false }
  }
  guild.members.set(userID, member)
  return {
    msg: {
      id,
      content,
      embeds,
      attachments,
      author: { id: userID, username, bot: false },
      member,
      channel: { id: '200000000000000001', name: 'general', guild },
      delete: async () => { deleted = true }
    },
    isDeleted: () => deleted
  }
}

describe('tokenBombGuard', () => {
  let altStore

  beforeEach(() => {
    delete process.env.TOKEN_BOMB_GUARD
    tokenBombGuard.resetRuntimeState()
    altDetector.resetRuntimeState()
    altStore = fakes.installAltDetectionStore()
    fakes.installTokenBombStore()
  })

  afterEach(() => {
    tokenBombGuard.resetRuntimeState()
    altDetector.resetRuntimeState()
    delete process.env.TOKEN_BOMB_GUARD
  })

  test('detects standard, modern, MFA, and obfuscated Discord tokens with zero false positives and rejects kick/ban actions', () => {
    const std = makeSyntheticToken('995155772361146438', { longHmac: true })
    const legacy = makeSyntheticToken('123456789012345678', { longHmac: false })
    const mfa = makeSyntheticMfaToken()

    const h1 = tokenBombGuard.detectDiscordTokens(`drop: ${std}`)
    assert.equal(h1.length, 1)
    assert.equal(h1[0].kind, 'standard')
    assert.equal(h1[0].decodedUserId, '995155772361146438')
    assert.equal(h1[0].obfuscated, false)
    assert.ok(!h1[0].masked.includes(std), 'masked preview never exposes full token')

    const h2 = tokenBombGuard.detectDiscordTokens(legacy)
    assert.equal(h2.length, 1)
    assert.equal(h2[0].decodedUserId, '123456789012345678')

    const h3 = tokenBombGuard.detectDiscordTokens(`here ${mfa}`)
    assert.equal(h3.length, 1)
    assert.equal(h3[0].kind, 'mfa')

    // Zero-width space and spoiler obfuscation
    const obf = `||${std.slice(0, 10)}\u200B${std.slice(10)}||`
    const hObf = tokenBombGuard.detectDiscordTokens(obf)
    assert.equal(hObf.length, 1)
    assert.equal(hObf[0].obfuscated, true)
    assert.equal(hObf[0].decodedUserId, '995155772361146438')

    // False positive checks: JWT, random base64 dots, repeated-char dummy
    const jwtHeader = Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64').replace(/=+$/, '')
    const jwtFake = `${jwtHeader}.abcdef.aB3dE5fG7hI9jK1lM3nO5pQ7rS9tU1vW3xY5zA`
    assert.deepEqual(tokenBombGuard.detectDiscordTokens(jwtFake), [], 'JWT must NOT trigger token guard')
    assert.deepEqual(tokenBombGuard.detectDiscordTokens('https://example.com/some.long.path/test'), [])
    assert.deepEqual(tokenBombGuard.detectDiscordTokens(`${Buffer.from('995155772361146438').toString('base64').replace(/=+$/, '')}.aaaaaa.aaaaaaaaaaaaaaaaaaaaaaaaaaa`), [], 'low entropy dummy must not match')

    // Kick and ban actions are strictly disallowed
    assert.ok(tokenBombSettings.validateSettingsInput({ action: 'delete_ban' }).error)
    assert.ok(tokenBombSettings.validateSettingsInput({ action: 'delete_kick' }).error)
    assert.ok(tokenBombSettings.validateSettingsInput({ burstAction: 'ban' }).error)
    assert.ok(tokenBombSettings.validateSettingsInput({ burstAction: 'kick' }).error)

    // Redaction safety
    const redacted = tokenBombGuard.redactDiscordTokens(`token=${std} and mfa=${mfa}`)
    assert.ok(!redacted.includes(std))
    assert.ok(!redacted.includes(mfa))
    assert.match(redacted, /\[REDACTED:discord-token\]/)
    assert.ok(!redact(mfa).includes(mfa))
  })

  test('deletes token message, times out sender, and posts fully redacted mod alert without sending DM or leaking raw token', async () => {
    const { guild, sentAlerts, editedMembers } = makeEnv()
    const tok = makeSyntheticToken()
    const { msg, isDeleted } = makeMessage(guild, { content: `leak: ${tok}` })

    const res = await tokenBombGuard.onMessage(msg)
    assert.equal(res.detected, true)
    assert.equal(isDeleted(), true)
    assert.equal(res.actionResult.status, 'timed_out')
    assert.equal(editedMembers.length, 1)
    assert.equal(sentAlerts.length, 1)

    const alertJson = JSON.stringify(sentAlerts[0])
    assert.ok(!alertJson.includes(tok), 'raw token must NEVER appear in moderator alert')
    assert.match(sentAlerts[0].embeds[0].fields[2].value, /\/ban add user:500000000000000001/)
    assert.equal(altStore.profiles.get(`${GUILD_ID}:500000000000000001`).status, 'restricted')
  })

  test('scans embeds and SSRF-safe Discord CDN text attachments while rejecting untrusted hosts', async () => {
    const { guild, sentAlerts } = makeEnv()
    const tok = makeSyntheticToken()

    // Attachment on untrusted host is ignored (SSRF protection)
    const fetchedUrls = []
    const badHost = makeMessage(guild, {
      id: '300000000000000010',
      attachments: [{ filename: 'tokens.txt', size: 120, url: 'https://evil.example/tokens.txt', content_type: 'text/plain' }]
    })
    const resBad = await tokenBombGuard.onMessage(badHost.msg, {
      fetchFn: async u => { fetchedUrls.push(u); return { ok: true, text: async () => tok } }
    })
    assert.equal(resBad.detected, false)
    assert.equal(fetchedUrls.length, 0)

    // Attachment on cdn.discordapp.com is inspected & deleted
    const cdnAtt = makeMessage(guild, {
      id: '300000000000000011',
      attachments: [{ filename: 'dump.txt', size: 120, url: 'https://cdn.discordapp.com/attachments/1/2/dump.txt', content_type: 'text/plain' }]
    })
    const resCdn = await tokenBombGuard.onMessage(cdnAtt.msg, {
      fetchFn: async u => { fetchedUrls.push(u); return { ok: true, text: async () => `list:\n${tok}` } }
    })
    assert.equal(resCdn.detected, true)
    assert.equal(resCdn.hits[0].source, 'attachment')
    assert.equal(cdnAtt.isDeleted(), true)
    assert.equal(fetchedUrls.length, 1)

    // Embed text is inspected
    const embedMsg = makeMessage(guild, {
      id: '300000000000000012',
      embeds: [{ title: 'gift', description: tok }]
    })
    const resEmb = await tokenBombGuard.onMessage(embedMsg.msg)
    assert.equal(resEmb.detected, true)
    assert.equal(resEmb.hits[0].source, 'embed')
    assert.equal(embedMsg.isDeleted(), true)
    assert.equal(sentAlerts.length, 2)
  })

  test('escalates delete_only to timeout on burst raid and pauses guild invites via Discord Incident Actions', async () => {
    await tokenBombSettings.upsertSettings(GUILD_ID, {
      action: 'delete_only',
      burstThreshold: 3,
      burstWindowSec: 60,
      burstAction: 'timeout',
      pauseInvitesOnBurst: true
    })
    const { guild, restCalls, editedMembers, sentAlerts } = makeEnv()
    const tok = makeSyntheticToken()
    const baseNow = Date.now()

    for (let i = 1; i <= 3; i++) {
      const { msg, isDeleted } = makeMessage(guild, {
        id: `30000000000000002${i}`,
        userID: `50000000000000002${i}`,
        username: `raider_${i}`,
        content: tok
      })
      const res = await tokenBombGuard.onMessage(msg, { now: baseNow + i * 1000 })
      assert.equal(res.detected, true)
      assert.equal(isDeleted(), true)
      if (i < 3) {
        assert.equal(res.burstInfo.active, false)
        assert.equal(res.actionResult.status, 'delete_only')
      } else {
        assert.equal(res.burstInfo.active, true)
        assert.equal(res.burstInfo.uniqueUsers, 3)
        assert.equal(res.actionResult.status, 'timed_out', 'escalated from delete_only to timeout on 3rd hit')
        assert.equal(res.invitePauseResult.paused, true)
      }
    }

    assert.equal(editedMembers.length, 1)
    assert.ok(restCalls.some(c => c.method === 'PUT' && c.url === `/guilds/${GUILD_ID}/incident-actions` && c.body.invites_disabled_until))
    assert.match(sentAlerts[2].embeds[0].title, /トークン爆撃レイド検知/)
  })

  test('supports delete_role action to assign configured punishment role', async () => {
    await tokenBombSettings.upsertSettings(GUILD_ID, {
      action: 'delete_role',
      roleId: ROLE_ID
    })
    const { guild, assignedRoles, sentAlerts } = makeEnv()
    const tok = makeSyntheticToken()
    const { msg, isDeleted } = makeMessage(guild, { content: tok })

    const res = await tokenBombGuard.onMessage(msg)
    assert.equal(res.detected, true)
    assert.equal(isDeleted(), true)
    assert.equal(res.actionResult.status, 'role_assigned')
    assert.equal(assignedRoles.length, 1)
    assert.equal(assignedRoles[0].roleID, ROLE_ID)
    assert.equal(sentAlerts.length, 1)
  })

  test('/altcheck tokenguard status|config|automod manages settings and Discord AutoMod lifecycle', async () => {
    const { automodRules } = makeEnv()

    const invoke = async (options) => {
      let reply = null
      await altcheckCmd.func({
        locale: 'ja',
        guildID: GUILD_ID,
        member: { id: '900000000000000001', user: { id: '900000000000000001' } },
        data: { options },
        defer: async () => {},
        createMessage: async payload => { reply = payload },
        editOriginalMessage: async payload => { reply = payload }
      })
      return reply
    }

    // 1. Status shows defaults
    const st = await invoke([{ name: 'tokenguard', type: 2, options: [{ name: 'status', type: 1 }] }])
    assert.match(st.embeds[0].title, /トークン爆撃荒らし対策/)
    assert.match(st.embeds[0].description, /有効/)

    // 2. Config updates action to delete_role + burst_action timeout
    const cfg = await invoke([{
      name: 'tokenguard',
      type: 2,
      options: [{
        name: 'config',
        type: 1,
        options: [
          { name: 'action', value: 'delete_role' },
          { name: 'role', value: ROLE_ID },
          { name: 'burst_threshold', value: 4 },
          { name: 'burst_action', value: 'timeout' }
        ]
      }]
    }])
    assert.match(cfg.embeds[0].title, /保存しました/)
    assert.match(cfg.embeds[0].description, new RegExp(ROLE_ID))
    assert.match(cfg.embeds[0].description, /タイムアウトへ昇格/)

    // 3. Provision Discord native AutoMod rule (create -> update -> remove)
    const amCreate = await invoke([{ name: 'tokenguard', type: 2, options: [{ name: 'automod', type: 1, options: [] }] }])
    assert.match(amCreate.embeds[0].title, /AutoMod/)
    assert.match(amCreate.embeds[0].description, /新規作成/)
    assert.equal(automodRules.length, 1)
    assert.equal(automodRules[0].trigger_metadata.regex_patterns.length, 2)

    const amUpdate = await invoke([{ name: 'tokenguard', type: 2, options: [{ name: 'automod', type: 1, options: [] }] }])
    assert.match(amUpdate.embeds[0].description, /更新完了/)
    assert.equal(automodRules.length, 1)

    const amRemove = await invoke([{
      name: 'tokenguard',
      type: 2,
      options: [{ name: 'automod', type: 1, options: [{ name: 'remove', value: true }] }]
    }])
    assert.match(amRemove.embeds[0].title, /削除しました/)
    assert.equal(automodRules.length, 0)
  })

  test('times out uncached human members, omits trigger_type on AutoMod PATCH, skips AutoMod timeout for delete_role, and handles Eris 404', async () => {
    const uncachedId = '555555555555555599'
    const { guild, editedMembers, restCalls } = makeEnv()
    const deletedMessages = []

    // Uncached human (message.member === null, not in guild.members) must still be timed out
    const msg = {
      id: '777777777777777799',
      content: makeSyntheticToken(uncachedId),
      author: { id: uncachedId, username: 'uncached_raider', bot: false },
      member: null,
      channel: { id: '333333333333333302', guild },
      embeds: [],
      attachments: [],
      delete: async reason => deletedMessages.push({ id: '777777777777777799', reason })
    }
    const hit = await tokenBombGuard.onMessage(msg)
    assert.equal(hit.detected, true)
    assert.equal(hit.actionResult.status, 'timed_out')
    assert.equal(editedMembers.length, 1)
    assert.equal(deletedMessages.length, 1)

    // Create once, then switch to delete_role and update: PATCH must omit trigger_type and skip TIMEOUT
    await tokenBombGuard.syncAutoModRule(guild)
    await tokenBombSettings.upsertSettings(GUILD_ID, { action: 'delete_role', roleId: ROLE_ID })
    const synced = await tokenBombGuard.syncAutoModRule(guild)
    assert.equal(synced.ok, true)
    assert.equal(synced.status, 'updated')
    assert.equal(synced.hasTimeoutAction, false)
    const patchCall = restCalls.find(c => c.method === 'PATCH')
    assert.equal('trigger_type' in patchCall.body, false, 'PATCH must not send create-only trigger_type')

    // Eris DiscordRESTError 404 (err.res.statusCode === 404) treated as already_deleted
    global.bot.requestHandler.request = async (method, url) => {
      if (method === 'DELETE' && url.includes('/auto-moderation/rules/')) {
        throw Object.assign(new Error('404 Not Found'), { code: -1, res: { statusCode: 404 } })
      }
      return []
    }
    const removed = await tokenBombGuard.removeAutoModRule(guild)
    assert.equal(removed.ok, true)
    assert.equal(removed.status, 'already_deleted')
  })
})
