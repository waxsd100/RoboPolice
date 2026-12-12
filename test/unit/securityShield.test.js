const { test, describe, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fakes = require('../helpers/fakes')
const securityShield = require('../../src/bot/modules/securityShield')
const securityShieldSettings = require('../../src/db/interfaces/postgres/securityShieldSettings')
const tokenBombGuard = require('../../src/bot/modules/tokenBombGuard')
const altDB = require('../../src/db/interfaces/postgres/altDetection')
const altcheckCmd = require('../../src/bot/slashcommands/altcheck')

const GUILD_ID = '100000000000000001'
const MOD_CHAN_ID = '777777777777777701'
const LOG_CHAN_ID = '777777777777777702'
const PUNISH_ROLE_ID = '888888888888888801'
const TRUST_ROLE_ID = '888888888888888802'
const BOT_ID = '999999999999999999'

const DISCORD_EPOCH = 1420070400000

function makeSnowflakeAt (timestampMs, inc = 1) {
  const delta = BigInt(Math.max(0, Math.floor(timestampMs - DISCORD_EPOCH)))
  return String((delta << 22n) | BigInt(inc))
}

function perms (list) {
  return {
    has: name => list.includes(name),
    json: Object.fromEntries(list.map(n => [n, true]))
  }
}

function makeEnv ({
  botPerms = ['manageMessages', 'moderateMembers', 'manageRoles', 'manageGuild', 'manageWebhooks', 'sendMessages', 'embedLinks', 'viewChannel'],
  botRolePos = 20,
  everyoneRolePerms = [],
  extraChannels = [],
  extraMembers = [],
  verificationLevel = 2,
  explicitContentFilter = 2,
  webhooks = []
} = {}) {
  const restCalls = []
  const sentAlerts = []
  const assignedRoles = []
  const editedMembers = []
  const deletedMessages = []

  const roles = new Map()
  roles.set(GUILD_ID, { id: GUILD_ID, name: '@everyone', position: 0, managed: false, permissions: perms(everyoneRolePerms) })
  roles.set('bot-role', { id: 'bot-role', name: 'RoboPolice', position: botRolePos, managed: false })
  roles.set(PUNISH_ROLE_ID, { id: PUNISH_ROLE_ID, name: '処罰ロール', position: 5, managed: false })
  roles.set(TRUST_ROLE_ID, { id: TRUST_ROLE_ID, name: '信頼メンバー', position: 4, managed: false })

  const members = new Map()
  members.set(BOT_ID, { id: BOT_ID, bot: true, roles: ['bot-role'], permissions: perms(botPerms) })
  for (const m of extraMembers) members.set(m.id, m)

  const channels = new Map()
  channels.set(MOD_CHAN_ID, {
    id: MOD_CHAN_ID,
    name: 'mod-alerts',
    type: 0,
    permissionOverwrites: new Map([[GUILD_ID, { allow: 0n, deny: 1n << 10n }]]),
    permissionsOf: () => perms(['viewChannel', 'sendMessages', 'embedLinks']),
    createMessage: async payload => {
      sentAlerts.push(payload)
      return { id: `alert-${sentAlerts.length}` }
    }
  })
  for (const ch of extraChannels) channels.set(ch.id, ch)

  const guild = {
    id: GUILD_ID,
    name: 'テストサーバー',
    ownerID: '111111111111111111',
    publicUpdatesChannelID: MOD_CHAN_ID,
    verificationLevel,
    explicitContentFilter,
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
    guildSettingsCache: {
      [GUILD_ID]: {
        event_logs: { messageDelete: LOG_CHAN_ID }
      }
    },
    deleteMessage: async (channelID, messageID, reason) => {
      deletedMessages.push({ channelID, messageID, reason })
    },
    createMessage: async (channelID, payload) => {
      const ch = channels.get(channelID)
      if (ch) return ch.createMessage(payload)
      return { id: 'msg' }
    },
    requestHandler: {
      request: async (method, url, auth, body) => {
        restCalls.push({ method, url, body })
        if (method === 'GET' && url === `/guilds/${GUILD_ID}/webhooks`) {
          return webhooks
        }
        return {}
      }
    }
  }

  return { guild, restCalls, sentAlerts, assignedRoles, editedMembers, deletedMessages }
}

describe('securityShield (comprehensive non-destructive anti-raid defenses)', () => {
  beforeEach(() => {
    delete process.env.SECURITY_SHIELD
    securityShield.resetRuntimeState()
    tokenBombGuard.resetRuntimeState()
    fakes.installAltDetectionStore()
    fakes.installTokenBombStore()
    fakes.installSecurityShieldStore()
  })

  afterEach(() => {
    securityShield.resetRuntimeState()
    tokenBombGuard.resetRuntimeState()
    delete process.env.SECURITY_SHIELD
  })

  test('1A. redacts deleted attachment image previews by default to prevent secondary server suspension', async () => {
    const { guild } = makeEnv()
    const summary = securityShield.extractAttachmentSummary([
      'https://cdn.discordapp.com/attachments/1/2/illegal_image.png?ex=abc',
      'https://cdn.discordapp.com/attachments/1/2/video.mp4'
    ])
    assert.deepEqual(summary, ['`illegal_image.png`', '`video.mp4`'])

    // Verify messageDelete event does NOT embed image preview when redactDeleteLogImages is true (default)
    const sentLogs = []
    const guildLogStub = {
      id: GUILD_ID,
      event_logs: { messageDelete: LOG_CHAN_ID },
      isChannelIgnored: () => false,
      isLogBots: () => false,
      getEventByName: () => LOG_CHAN_ID
    }
    global.bot.guildSettingsCache[GUILD_ID] = guildLogStub
    const msgStore = require('../../src/db/interfaces/postgres/read')
    const origGetMsg = msgStore.getMessageById
    msgStore.getMessageById = async () => ({
      id: '555555555555555551',
      author_id: '222222222222222201',
      channel_id: '333333333333333301',
      content: 'test message with image',
      attachment_urls: ['https://cdn.discordapp.com/attachments/1/2/spoiler.png?ex=123'],
      ts: Date.now()
    })
    global.bot.users = new Map([['222222222222222201', { id: '222222222222222201', username: 'alice', bot: false, avatarURL: 'https://cdn.example/a.png' }]])
    const webhookSenderPath = require.resolve('../../src/bot/modules/webhooksender')
    require(webhookSenderPath)
    const origSendWebhook = require.cache[webhookSenderPath].exports
    require.cache[webhookSenderPath].exports = async payload => { sentLogs.push(payload) }

    try {
      // Reload messageDelete so it picks up stubbed webhooksender
      delete require.cache[require.resolve('../../src/bot/events/messageDelete')]
      const freshMessageDelete = require('../../src/bot/events/messageDelete')
      await freshMessageDelete.handle({
        id: '555555555555555551',
        channel: { id: '333333333333333301', name: 'general', guild }
      })
      assert.equal(sentLogs.length, 1)
      const embedDefault = sentLogs[0].embeds[0]
      assert.equal(embedDefault.image, undefined, 'deleted image preview must be omitted by default')
      assert.ok(embedDefault.fields.some(f => f.name.includes('二次凍結防止') && f.value.includes('spoiler.png')))

      // When admin explicitly disables redaction, image preview is shown again
      await securityShieldSettings.upsertSettings(GUILD_ID, { redactDeleteLogImages: false })
      await freshMessageDelete.handle({
        id: '555555555555555551',
        channel: { id: '333333333333333301', name: 'general', guild }
      })
      assert.equal(sentLogs.length, 2)
      assert.equal(sentLogs[1].embeds[0].image?.url, 'https://cdn.discordapp.com/attachments/1/2/spoiler.png?ex=123')
    } finally {
      msgStore.getMessageById = origGetMsg
      require.cache[webhookSenderPath].exports = origSendWebhook
      delete require.cache[require.resolve('../../src/bot/events/messageDelete')]
    }
  })

  test('1B. auditGuildSecurity flags @everyone risky perms, VC/forum blind spots, open NSFW, low safety & webhooks', async () => {
    const vcChan = {
      id: '333333333333333310',
      name: 'vc-lobby',
      type: 2,
      nsfw: false,
      permissionOverwrites: new Map()
    }
    const nsfwChan = {
      id: '333333333333333311',
      name: 'nsfw-open',
      type: 0,
      nsfw: true,
      permissionOverwrites: new Map()
    }
    const privateNsfw = {
      id: '333333333333333312',
      name: 'nsfw-locked',
      type: 0,
      nsfw: true,
      permissionOverwrites: new Map([[GUILD_ID, { allow: 0n, deny: 1n << 10n }]])
    }
    const { guild } = makeEnv({
      everyoneRolePerms: ['useExternalApps', 'attachFiles', 'mentionEveryone'],
      extraChannels: [vcChan, nsfwChan, privateNsfw],
      verificationLevel: 1,
      explicitContentFilter: 1,
      webhooks: [{ id: '444444444444444401', name: 'GitHub Hook', channel_id: '333333333333333310', type: 1 }]
    })

    const audit = await securityShield.auditGuildSecurity(guild)
    assert.deepEqual(audit.everyoneRisks, ['useExternalApps', 'attachFiles', 'mentionEveryone'])
    assert.equal(audit.channelFindings.length, 1)
    assert.equal(audit.channelFindings[0].id, vcChan.id)
    assert.equal(audit.channelFindings[0].inheritedBlindSpot, true)
    assert.equal(audit.nsfwOpenChannels.length, 1)
    assert.equal(audit.nsfwOpenChannels[0].id, nsfwChan.id)
    assert.equal(audit.webhooks.length, 1)
    assert.ok(audit.scoreDeductions.includes('everyone_external_apps'))
    assert.ok(audit.scoreDeductions.includes('everyone_attach_files'))
    assert.ok(audit.scoreDeductions.includes('low_verification'))
    assert.ok(audit.scoreDeductions.includes('explicit_filter_not_all'))
    assert.ok(audit.scoreDeductions.includes('nsfw_open_to_everyone'))

    const embed = securityShield.buildSecurityAuditEmbed(audit, 'ja')
    assert.match(embed.title, /サーバーセキュリティ診断/)
    assert.equal(embed.fields.length, 4)
  })

  test('1C. Trust Role auto-promotion promotes established clean members and skips newcomers & restricted offenders', async () => {
    const now = Date.now()
    const oldAccountId = makeSnowflakeAt(now - 30 * 86400000, 1)
    const brandNewAccountId = makeSnowflakeAt(now - 1 * 86400000, 2)
    const restrictedAccountId = makeSnowflakeAt(now - 60 * 86400000, 3)

    const cleanMember = { id: oldAccountId, roles: [], joinedAt: now - 10 * 86400000, user: { id: oldAccountId, username: 'clean_user', bot: false } }
    const newMember = { id: brandNewAccountId, roles: [], joinedAt: now - 10 * 86400000, user: { id: brandNewAccountId, username: 'new_user', bot: false } }
    const offenderMember = { id: restrictedAccountId, roles: [], joinedAt: now - 20 * 86400000, user: { id: restrictedAccountId, username: 'offender', bot: false } }

    const { guild, assignedRoles } = makeEnv({ extraMembers: [cleanMember, newMember, offenderMember] })
    const settings = await securityShieldSettings.upsertSettings(GUILD_ID, {
      trustRoleEnabled: true,
      trustRoleId: TRUST_ROLE_ID,
      trustMinMemberDays: 3,
      trustMinAccountDays: 7,
      trustMinMessages: 2
    })

    // Mark offender as restricted in DB
    await altDB.upsertMemberProfile(GUILD_ID, { userID: restrictedAccountId, status: 'restricted', moderationReason: 'watched tag' })

    // 1st message: not enough messages yet
    const r1 = await securityShield.maybePromoteTrustRole(guild, cleanMember, settings, now)
    assert.equal(r1.promoted, false)
    // 2nd message: meets all criteria -> promoted!
    const r2 = await securityShield.maybePromoteTrustRole(guild, cleanMember, settings, now)
    assert.equal(r2.promoted, true)
    assert.equal(r2.roleID, TRUST_ROLE_ID)
    assert.equal(assignedRoles.length, 1)
    assert.equal(assignedRoles[0].userID, oldAccountId)

    // Brand new account: blocked even after 2 messages
    await securityShield.maybePromoteTrustRole(guild, newMember, settings, now)
    const rNew = await securityShield.maybePromoteTrustRole(guild, newMember, settings, now)
    assert.equal(rNew.promoted, false)

    // Restricted offender: blocked with offender_status
    await securityShield.maybePromoteTrustRole(guild, offenderMember, settings, now)
    const rOff = await securityShield.maybePromoteTrustRole(guild, offenderMember, settings, now)
    assert.equal(rOff.promoted, false)
    assert.equal(rOff.reason, 'offender_status')
  })

  test('2. User-installed External App burst (Wick bypass) deletes messages and times out the invoking human user', async () => {
    const invokerId = '222222222222222210'
    const invokerMember = { id: invokerId, roles: [], user: { id: invokerId, username: 'raider' } }
    const { deletedMessages, editedMembers, sentAlerts } = makeEnv({ extraMembers: [invokerMember] })
    const now = Date.now()

    for (let i = 1; i <= 3; i++) {
      const res = await securityShield.onRawPacket({
        op: 0,
        t: 'MESSAGE_CREATE',
        d: {
          id: `60000000000000000${i}`,
          guild_id: GUILD_ID,
          channel_id: '333333333333333301',
          application_id: '911111111111111111',
          author: { id: '911111111111111111', username: 'EvilExternalApp', bot: true },
          interaction_metadata: {
            authorizing_integration_owners: { 1: invokerId },
            user: { id: invokerId, username: 'raider' }
          }
        }
      }, { now: now + i * 1000 })
      if (i < 3) assert.equal(res.burst, false)
      else {
        assert.equal(res.burst, true)
        assert.equal(res.invokingUserID, invokerId)
        assert.equal(res.deletedCount, 3)
      }
    }

    assert.equal(deletedMessages.length, 3)
    assert.equal(editedMembers.length, 1)
    assert.equal(editedMembers[0].userID, invokerId)
    assert.ok(editedMembers[0].body.communicationDisabledUntil)
    assert.equal(sentAlerts.length, 1)
    assert.match(sentAlerts[0].embeds[0].title, /外部アプリ/)
  })

  test('3A. Cross-channel spam burst ignores short trivial chat and contains rich/identical multi-channel spam', async () => {
    const spammerId = '222222222222222220'
    const spammer = { id: spammerId, roles: [], user: { id: spammerId, username: 'hacked_user' } }
    const { guild, deletedMessages, editedMembers, sentAlerts } = makeEnv({ extraMembers: [spammer] })
    const now = Date.now()

    // Short greetings ("hi") across 3 channels should NOT trigger
    for (let i = 1; i <= 3; i++) {
      const res = await securityShield.onMessage({
        id: `61000000000000000${i}`,
        content: 'こんにちは',
        author: spammer.user,
        member: spammer,
        channel: { id: `33333333333333330${i}`, guild },
        attachments: [],
        embeds: []
      }, { now: now + i * 500 })
      assert.equal(res.handled, false)
    }

    // Identical scam link across 3 channels -> deletes all 3 + timeouts sender + alerts mods (no kick/ban)
    let directDeleted = 0
    for (let i = 1; i <= 3; i++) {
      const res = await securityShield.onMessage({
        id: `62000000000000000${i}`,
        content: 'FREE NITRO CLAIM NOW https://scam.example/nitro-gift',
        author: spammer.user,
        member: spammer,
        channel: { id: `33333333333333331${i}`, guild },
        attachments: [],
        embeds: [],
        delete: async () => { directDeleted++ }
      }, { now: now + 3000 + i * 500 })
      if (i < 3) assert.equal(res.handled, false)
      else {
        assert.equal(res.handled, true)
        assert.equal(res.type, 'cross_channel_spam')
        assert.equal(res.deletedCount, 3)
        assert.equal(res.actionResult.status, 'timed_out')
      }
    }
    assert.equal(directDeleted, 1)
    assert.equal(deletedMessages.length, 2)
    assert.equal(editedMembers.length, 1)
    assert.equal(editedMembers[0].userID, spammerId)
    assert.equal(sentAlerts.length, 1)
  })

  test('3B. Dangerous executable attachments (.exe/.scr/.bat) are deleted with alert only while safe files pass', async () => {
    const userId = '222222222222222230'
    const { guild, editedMembers, sentAlerts } = makeEnv()

    // Safe PNG passes
    const safeRes = await securityShield.onMessage({
      id: '630000000000000001',
      content: 'screenshot',
      author: { id: userId, username: 'alice', bot: false },
      channel: { id: '333333333333333301', guild },
      attachments: [{ filename: 'screen.png', url: 'https://cdn.discordapp.com/attachments/1/2/screen.png' }],
      embeds: []
    })
    assert.equal(safeRes.handled, false)

    // Dangerous .scr executable is deleted + mod alert only (zero timeout/ban)
    let deleted = false
    const badRes = await securityShield.onMessage({
      id: '630000000000000002',
      content: 'try my game',
      author: { id: userId, username: 'compromised', bot: false },
      channel: { id: '333333333333333301', guild },
      attachments: [{ filename: 'MyGame_Setup.scr', url: 'https://cdn.discordapp.com/attachments/1/2/MyGame_Setup.scr' }],
      embeds: [],
      delete: async () => { deleted = true }
    })
    assert.equal(badRes.handled, true)
    assert.equal(badRes.type, 'dangerous_attachment')
    assert.equal(deleted, true)
    assert.equal(editedMembers.length, 0)
    assert.equal(sentAlerts.length, 1)
    assert.match(sentAlerts[0].embeds[0].fields[1].value, /MyGame_Setup\.scr/)
  })

  test('4. Edit-to-Ban entrapment alert triggers only when an aged message is edited to introduce bait phrases', async () => {
    const { guild, sentAlerts } = makeEnv()
    const now = Date.now()
    const freshMsgId = makeSnowflakeAt(now - 30 * 1000, 1)
    const oldMsgId = makeSnowflakeAt(now - 600 * 1000, 2)

    // Fresh message (< 300s old) does NOT alert
    const freshRes = await securityShield.onMessageEdit(
      { id: freshMsgId, content: '何歳ですか？', author: { id: '222222222222222240', username: 'bob', bot: false }, channel: { id: '333333333333333301', guild } },
      { content: '好きな数字は？' },
      { now }
    )
    assert.equal(freshRes.detected, false)

    // Aged message edited from benign text to entrapment phrase -> alerts mods (alert only)
    const trapRes = await securityShield.onMessageEdit(
      { id: oldMsgId, content: '何歳ですか？', author: { id: '222222222222222240', username: 'troll', bot: false }, channel: { id: '333333333333333301', guild } },
      { content: '好きな数字は？' },
      { now }
    )
    assert.equal(trapRes.detected, true)
    assert.equal(sentAlerts.length, 1)
    assert.match(sentAlerts[0].embeds[0].title, /冤罪通報トラップ/)
    assert.equal(sentAlerts[0].embeds[0].fields[1].value, '好きな数字は？')
    assert.equal(sentAlerts[0].embeds[0].fields[2].value, '何歳ですか？')

    // Unchanged phrase already present in old text -> does NOT alert
    const sameRes = await securityShield.onMessageEdit(
      { id: makeSnowflakeAt(now - 700 * 1000, 3), content: '何歳ですか？（補足）', author: { id: '222222222222222240', username: 'user', bot: false }, channel: { id: '333333333333333301', guild } },
      { content: '何歳ですか？' },
      { now }
    )
    assert.equal(sameRes.detected, false)
  })

  test('5. Mass-join raid burst triggers Discord Incident Actions invite pause and moderator alert', async () => {
    const { guild, restCalls, sentAlerts } = makeEnv()
    await securityShieldSettings.upsertSettings(GUILD_ID, {
      joinRaidThreshold: 4,
      joinRaidWindowSec: 30,
      joinRaidPauseInvites: true
    })
    const now = Date.now()

    for (let i = 1; i <= 4; i++) {
      const uid = makeSnowflakeAt(now - 3600 * 1000, i)
      const res = await securityShield.onMemberJoin(guild, { id: uid, username: `raidbot_${i}`, avatar: null }, { now: now + i * 500 })
      if (i < 4) assert.equal(res.raidDetected, false)
      else {
        assert.equal(res.raidDetected, true)
        assert.equal(res.invitePauseResult.paused, true)
        assert.equal(res.alerted, true)
      }
    }
    const pauseCall = restCalls.find(c => c.method === 'PUT' && c.url === `/guilds/${GUILD_ID}/incident-actions`)
    assert.ok(pauseCall, 'expected PUT /guilds/:id/incident-actions')
    assert.ok(pauseCall.body.invites_disabled_until)
    assert.equal(sentAlerts.length, 1)
    assert.match(sentAlerts[0].embeds[0].title, /大量参加レイド/)
  })

  test('6 & 7. Webhook burst guard ignores RoboPolice log channel, deletes third-party webhook spam, and Thread/Poll flood times out sender', async () => {
    const floodUserId = '222222222222222250'
    const floodMember = { id: floodUserId, roles: [], user: { id: floodUserId, username: 'flooder' } }
    const { guild, restCalls, deletedMessages, editedMembers, sentAlerts } = makeEnv({ extraMembers: [floodMember] })
    await securityShieldSettings.upsertSettings(GUILD_ID, {
      webhookBurstThreshold: 3,
      webhookAutoDelete: true,
      threadPollThreshold: 3
    })
    const now = Date.now()

    // RoboPolice's own audit log channel webhook is ignored
    for (let i = 1; i <= 4; i++) {
      const res = await securityShield.onMessage({
        id: `64000000000000000${i}`,
        webhookID: '555555555555555501',
        content: 'audit log entry',
        author: { id: '555555555555555501', username: 'RoboPolice', bot: true },
        channel: { id: LOG_CHAN_ID, guild }
      }, { now: now + i * 200 })
      assert.equal(res.handled, false)
    }

    // Third-party hijacked webhook @everyone ping burst in normal channel -> triggers on 2nd ping, deletes spam + deletes webhook + alerts
    for (let i = 1; i <= 2; i++) {
      const res = await securityShield.onMessage({
        id: `65000000000000000${i}`,
        webhookID: '555555555555555502',
        content: '@everyone FREE GIFT',
        author: { id: '555555555555555502', username: 'HijackedHook', bot: true },
        channel: { id: '333333333333333301', guild }
      }, { now: now + i * 200 })
      if (i === 1) assert.equal(res.handled, false)
      if (i === 2) {
        assert.equal(res.handled, true)
        assert.equal(res.type, 'webhook_abuse')
        assert.equal(res.webhookDeleted, true)
      }
    }
    assert.ok(restCalls.some(c => c.method === 'DELETE' && c.url === '/webhooks/555555555555555502'))
    assert.ok(deletedMessages.length >= 2)

    // Thread/Poll flood via rawWS: newly_created: false is ignored; 3 new threads/polls timeout sender
    const syncRes = await securityShield.onRawPacket({
      op: 0,
      t: 'THREAD_CREATE',
      d: { id: '700000000000000000', guild_id: GUILD_ID, owner_id: floodUserId, newly_created: false }
    }, { now })
    assert.equal(syncRes.handled, false)

    await securityShield.onRawPacket({
      op: 0,
      t: 'THREAD_CREATE',
      d: { id: '700000000000000001', guild_id: GUILD_ID, owner_id: floodUserId, newly_created: true }
    }, { now: now + 1000 })
    await securityShield.onRawPacket({
      op: 0,
      t: 'THREAD_CREATE',
      d: { id: '700000000000000002', guild_id: GUILD_ID, owner_id: floodUserId, newly_created: true }
    }, { now: now + 2000 })
    const pollBurst = await securityShield.onRawPacket({
      op: 0,
      t: 'MESSAGE_CREATE',
      d: { id: '700000000000000003', guild_id: GUILD_ID, channel_id: '333333333333333301', author: { id: floodUserId, bot: false }, poll: { question: { text: 'spam' } } }
    }, { now: now + 3000 })
    assert.equal(pollBurst.burst, true)
    assert.equal(editedMembers.length, 1)
    assert.equal(editedMembers[0].userID, floodUserId)
    assert.ok(sentAlerts.some(a => /スレッド／フォーラム／投票/.test(a.embeds[0].title)))
  })

  test('8. /altcheck audit and /altcheck shield status|config|trustrole work end-to-end', async () => {
    makeEnv({ everyoneRolePerms: ['useExternalApps'] })
    const replies = []
    const makeInteraction = (options) => ({
      guildID: GUILD_ID,
      locale: 'ja',
      member: { id: '111111111111111111', user: { id: '111111111111111111', username: 'admin' } },
      data: { name: 'altcheck', options },
      defer: async () => {},
      createMessage: async payload => { replies.push(payload) },
      editOriginalMessage: async payload => { replies.push(payload) }
    })

    // /altcheck audit
    await altcheckCmd.func(makeInteraction([{ type: 1, name: 'audit', options: [] }]))
    assert.equal(replies.length, 1)
    assert.match(replies[0].embeds[0].title, /サーバーセキュリティ診断/)

    // /altcheck shield status
    await altcheckCmd.func(makeInteraction([{ type: 2, name: 'shield', options: [{ type: 1, name: 'status', options: [] }] }]))
    assert.equal(replies.length, 2)
    assert.match(replies[1].embeds[0].title, /総合荒らし防御シールド設定/)

    // /altcheck shield config
    await altcheckCmd.func(makeInteraction([{
      type: 2,
      name: 'shield',
      options: [{
        type: 1,
        name: 'config',
        options: [
          { name: 'cross_channel_action', value: 'delete_role' },
          { name: 'punish_role', value: PUNISH_ROLE_ID },
          { name: 'webhook_auto_delete', value: true },
          { name: 'timeout_sec', value: 7200 }
        ]
      }]
    }]))
    assert.equal(replies.length, 3)
    assert.match(replies[2].embeds[0].title, /設定を保存しました/)
    const cfg1 = await securityShieldSettings.getSettings(GUILD_ID)
    assert.equal(cfg1.crossChannelAction, 'delete_role')
    assert.equal(cfg1.punishRoleId, PUNISH_ROLE_ID)
    assert.equal(cfg1.webhookAutoDelete, true)
    assert.equal(cfg1.timeoutSec, 7200)

    // /altcheck shield trustrole
    await altcheckCmd.func(makeInteraction([{
      type: 2,
      name: 'shield',
      options: [{
        type: 1,
        name: 'trustrole',
        options: [
          { name: 'role', value: TRUST_ROLE_ID },
          { name: 'min_member_days', value: 5 },
          { name: 'min_account_days', value: 14 },
          { name: 'min_messages', value: 20 }
        ]
      }]
    }]))
    assert.equal(replies.length, 4)
    assert.match(replies[3].embeds[0].title, /信頼ロール自動付与の設定を保存しました/)
    const cfg2 = await securityShieldSettings.getSettings(GUILD_ID)
    assert.equal(cfg2.trustRoleEnabled, true)
    assert.equal(cfg2.trustRoleId, TRUST_ROLE_ID)
    assert.equal(cfg2.trustMinMemberDays, 5)
    assert.equal(cfg2.trustMinAccountDays, 14)
    assert.equal(cfg2.trustMinMessages, 20)
  })
})
