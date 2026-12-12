const { test, describe, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const fakes = require('../helpers/fakes')
const securityShield = require('../../src/bot/modules/securityShield')
const securityShieldSettings = require('../../src/db/interfaces/postgres/securityShieldSettings')
const sokudan = require('../../src/bot/utils/sokudan')
const altcheckCmd = require('../../src/bot/slashcommands/altcheck')

const GUILD_ID = '100000000000000001'
const MOD_CHAN_ID = '777777777777777701'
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
  botPerms = ['manageMessages', 'moderateMembers', 'manageGuild', 'manageWebhooks', 'sendMessages', 'embedLinks', 'viewChannel'],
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
  const editedMembers = []
  const deletedMessages = []

  const roles = new Map()
  roles.set(GUILD_ID, { id: GUILD_ID, name: '@everyone', position: 0, managed: false, permissions: perms(everyoneRolePerms) })
  roles.set('bot-role', { id: 'bot-role', name: 'RoboPolice', position: botRolePos, managed: false })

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
    editMember: async (userID, body, reason) => {
      editedMembers.push({ userID, body, reason })
    }
  }

  global.bot = {
    user: { id: BOT_ID, username: 'RoboPolice', avatarURL: 'https://cdn.example/bot.png', dynamicAvatarURL: () => 'https://cdn.example/bot.png' },
    guilds: new Map([[GUILD_ID, guild]]),
    guildSettingsCache: {},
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

  return { guild, restCalls, sentAlerts, editedMembers, deletedMessages }
}

describe('securityShield (slimmed defenses + Gemini Decision AI moderation)', () => {
  const origCanDecide = sokudan.canDecide
  const origClassifyMod = sokudan.classifyModerationRisk
  const origClassifyEdit = sokudan.classifyEditTrap
  const origFetch = global.fetch

  let altStore

  beforeEach(() => {
    delete process.env.SECURITY_SHIELD
    securityShield.resetRuntimeState()
    altStore = fakes.installAltDetectionStore()
    fakes.installTokenBombStore()
    fakes.installSecurityShieldStore()
    sokudan.canDecide = () => false
    sokudan.classifyModerationRisk = origClassifyMod
    sokudan.classifyEditTrap = origClassifyEdit
    global.fetch = origFetch
  })

  afterEach(() => {
    securityShield.resetRuntimeState()
    delete process.env.SECURITY_SHIELD
    sokudan.canDecide = origCanDecide
    sokudan.classifyModerationRisk = origClassifyMod
    sokudan.classifyEditTrap = origClassifyEdit
    global.fetch = origFetch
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

    // Real Eris Permission (BigInt bitfield): Eris 0.16 has no `useExternalApps` constant and
    // `Permission#has('useExternalApps')` throws, which used to leave /altcheck audit "thinking" forever.
    const ErisPermission = require('eris').Permission
    const erisEveryone = new ErisPermission(String((1n << 50n) | (1n << 15n) | (1n << 17n)))
    assert.throws(() => erisEveryone.has('useExternalApps'), TypeError)
    guild.roles.get(GUILD_ID).permissions = erisEveryone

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

  test('3B. Dangerous executable attachments (.exe/.scr/.bat) are deleted with alert only while safe files pass', async () => {
    const userId = '222222222222222230'
    const { guild, editedMembers, sentAlerts } = makeEnv()

    const safeRes = await securityShield.onMessage({
      id: '630000000000000001',
      content: 'screenshot',
      author: { id: userId, username: 'alice', bot: false },
      channel: { id: '333333333333333301', guild },
      attachments: [{ filename: 'screen.png', url: 'https://cdn.discordapp.com/attachments/1/2/screen.png' }],
      embeds: []
    })
    assert.equal(safeRes.handled, false)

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

  test('4. Edit-to-Ban entrapment alert uses Gemini Decision AI to filter benign edits and confirm traps', async () => {
    const { guild, sentAlerts } = makeEnv()
    const now = Date.now()
    const freshMsgId = makeSnowflakeAt(now - 30 * 1000, 1)
    const benignMsgId = makeSnowflakeAt(now - 600 * 1000, 2)
    const trapMsgId = makeSnowflakeAt(now - 700 * 1000, 3)

    // Fresh message (< 300s old) ignored
    const freshRes = await securityShield.onMessageEdit(
      { id: freshMsgId, content: '何歳ですか？', author: { id: '222222222222222240', username: 'bob', bot: false }, channel: { id: '333333333333333301', guild } },
      { content: '好きな数字は？' },
      { now }
    )
    assert.equal(freshRes.detected, false)

    // With Gemini Decision AI enabled: benign edit is suppressed
    sokudan.canDecide = () => true
    sokudan.classifyEditTrap = async () => ({ intent: 'benign_edit', intentConfidence: 0.92, entrapmentProb: 0.08, isEntrapment: false, source: 'gemini-decision' })
    const benignRes = await securityShield.onMessageEdit(
      { id: benignMsgId, content: 'このアニメの主人公って何歳ですか？', author: { id: '222222222222222240', username: 'fan', bot: false }, channel: { id: '333333333333333301', guild } },
      { content: 'このアニメの主人公について質問' },
      { now }
    )
    assert.equal(benignRes.detected, false)
    assert.equal(benignRes.filteredByAi, true)
    assert.equal(sentAlerts.length, 0)

    // Malicious trap confirmed by Gemini Decision AI -> alerts mods with AI verdict
    sokudan.classifyEditTrap = async () => ({ intent: 'malicious_trap', intentConfidence: 0.95, entrapmentProb: 0.91, isEntrapment: true, source: 'gemini-decision' })
    const trapRes = await securityShield.onMessageEdit(
      { id: trapMsgId, content: '何歳ですか？', author: { id: '222222222222222240', username: 'troll', bot: false }, channel: { id: '333333333333333301', guild } },
      { content: '好きな数字は？' },
      { now }
    )
    assert.equal(trapRes.detected, true)
    assert.equal(sentAlerts.length, 1)
    assert.match(sentAlerts[0].embeds[0].description, /Gemini 判定AI評価/)
    assert.equal(sentAlerts[0].embeds[0].fields[1].value, '好きな数字は？')
    assert.equal(sentAlerts[0].embeds[0].fields[2].value, '何歳ですか？')
  })

  test('5. Thread / Forum / Poll flood ignores member-sync packets and times out sender on burst', async () => {
    const floodUserId = '222222222222222250'
    const floodMember = { id: floodUserId, roles: [], user: { id: floodUserId, username: 'flooder' } }
    const { editedMembers, sentAlerts } = makeEnv({ extraMembers: [floodMember] })
    await securityShieldSettings.upsertSettings(GUILD_ID, { threadPollThreshold: 3 })
    const now = Date.now()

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

  test('6. Gemini Decision AI multimodal moderation screens text + Discord CDN images, respects alert_only / delete_timeout / NSFW channel / daily cap', async () => {
    const userId = '222222222222222260'
    const member = { id: userId, roles: [], user: { id: userId, username: 'scammer', bot: false } }
    const { guild, editedMembers, sentAlerts } = makeEnv({ extraMembers: [member] })
    const aiCalls = []

    sokudan.canDecide = () => true
    global.fetch = async url => {
      assert.match(String(url), /^https:\/\/cdn\.discordapp\.com\//)
      return {
        ok: true,
        headers: { get: () => '16' },
        arrayBuffer: async () => Buffer.from('89504e470d0a1a0a', 'hex')
      }
    }

    // 6a. Trivial short chat is skipped with 0 AI calls
    sokudan.classifyModerationRisk = async input => {
      aiCalls.push(input)
      return { category: 'safe', categoryConfidence: 0.99, violationProb: 0.01, severity: 0.1, isViolation: false, safetyBlocked: false }
    }
    const trivial = await securityShield.onMessage({
      id: '710000000000000001',
      content: '草',
      author: member.user,
      member,
      channel: { id: '333333333333333301', name: 'general', nsfw: false, guild },
      attachments: []
    })
    assert.equal(trivial.handled, false)
    assert.equal(aiCalls.length, 0)

    // 6b. Default alert_only flags scam text + image WITHOUT deleting or timing out
    sokudan.classifyModerationRisk = async input => {
      aiCalls.push(input)
      return { category: 'scam_phishing', categoryConfidence: 0.94, violationProb: 0.92, severity: 1.9, isViolation: true, safetyBlocked: false }
    }
    let deletedCount = 0
    const scamAlertOnly = await securityShield.onMessage({
      id: '710000000000000002',
      content: '無料Nitro配布中！今すぐここからログイン https://evil.example',
      author: member.user,
      member,
      channel: { id: '333333333333333301', name: 'general', nsfw: false, guild },
      attachments: [{ filename: 'fake_nitro.png', content_type: 'image/png', size: 1200, url: 'https://cdn.discordapp.com/attachments/1/2/fake_nitro.png' }],
      delete: async () => { deletedCount++ }
    })
    assert.equal(scamAlertOnly.handled, true)
    assert.equal(scamAlertOnly.type, 'ai_moderation')
    assert.equal(scamAlertOnly.scannedImages, 1)
    assert.equal(scamAlertOnly.deleted, false)
    assert.equal(deletedCount, 0)
    assert.equal(editedMembers.length, 0)
    assert.equal(sentAlerts.length, 1)
    assert.match(sentAlerts[0].embeds[0].title, /Gemini 判定AI/)
    assert.ok(aiCalls[0].some(b => b.type === 'image' && b.mime_type === 'image/png' && b.resolution === 'low'))

    // 6c. In delete_timeout mode, high-confidence violation deletes + times out (never bans)
    await securityShieldSettings.upsertSettings(GUILD_ID, { aiModAction: 'delete_timeout', aiModDailyCap: 3 })
    const scamDelTimeout = await securityShield.onMessage({
      id: '710000000000000003',
      content: '仮想通貨2倍キャンペーン！今すぐウォレット接続 https://drain.example',
      author: member.user,
      member,
      channel: { id: '333333333333333301', name: 'general', nsfw: false, guild },
      attachments: [],
      delete: async () => { deletedCount++ }
    })
    assert.equal(scamDelTimeout.handled, true)
    assert.equal(scamDelTimeout.deleted, true)
    assert.equal(deletedCount, 1)
    assert.equal(editedMembers.length, 1)
    assert.equal(editedMembers[0].userID, userId)

    // 6d. Adult nsfw_gore inside designated NSFW channel is allowed (no alert/delete)
    sokudan.classifyModerationRisk = async input => {
      aiCalls.push(input)
      return { category: 'nsfw_gore', categoryConfidence: 0.9, violationProb: 0.88, severity: 1.7, isViolation: true, safetyBlocked: false }
    }
    const nsfwAllowed = await securityShield.onMessage({
      id: '710000000000000004',
      content: 'r18イラスト投稿します',
      author: member.user,
      member,
      channel: { id: '333333333333333399', name: 'nsfw-art', nsfw: true, guild },
      attachments: []
    })
    assert.equal(nsfwAllowed.handled, false)

    // 6e. Daily cap reached (3/3 used) -> 4th call skipped
    const capped = await securityShield.onMessage({
      id: '710000000000000005',
      content: 'これは日次上限到達後のテストメッセージです',
      author: member.user,
      member,
      channel: { id: '333333333333333301', name: 'general', nsfw: false, guild },
      attachments: []
    })
    assert.equal(capped.handled, false)
    assert.equal(aiCalls.length, 3)
  })

  test('7. /altcheck audit and /altcheck shield status|config work end-to-end', async () => {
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

    await altcheckCmd.func(makeInteraction([{ type: 1, name: 'audit', options: [] }]))
    assert.equal(replies.length, 1)
    assert.match(replies[0].embeds[0].title, /サーバーセキュリティ診断/)

    await altcheckCmd.func(makeInteraction([{ type: 2, name: 'shield', options: [{ type: 1, name: 'status', options: [] }] }]))
    assert.equal(replies.length, 2)
    assert.match(replies[1].embeds[0].title, /荒らし防御シールド＆Gemini 判定AI設定/)

    await altcheckCmd.func(makeInteraction([{
      type: 2,
      name: 'shield',
      options: [{
        type: 1,
        name: 'config',
        options: [
          { name: 'ai_mod', value: true },
          { name: 'ai_mod_images', value: true },
          { name: 'ai_mod_action', value: 'delete_alert' },
          { name: 'ai_mod_threshold', value: 85 },
          { name: 'ai_mod_daily_cap', value: 300 },
          { name: 'timeout_sec', value: 7200 }
        ]
      }]
    }]))
    assert.equal(replies.length, 3)
    assert.match(replies[2].embeds[0].title, /設定を保存しました/)
    const cfg = await securityShieldSettings.getSettings(GUILD_ID)
    assert.equal(cfg.aiModAction, 'delete_alert')
    assert.equal(cfg.aiModThreshold, 85)
    assert.equal(cfg.aiModDailyCap, 300)
    assert.equal(cfg.timeoutSec, 7200)
  })

  test('8. sokudan.classifyModerationRisk & classifyEditTrap parse Decisions API responses and HTTP 400 safety blocks', async () => {
    const prevDecision = process.env.GEMINI_DECISION_API
    const prevAcc = process.env.CLOUDFLARE_ACCOUNT_ID
    const prevGw = process.env.CLOUDFLARE_AI_GATEWAY_ID
    const prevTok = process.env.CLOUDFLARE_AI_GATEWAY_TOKEN
    const prevKey = process.env.GEMINI_API_KEY
    fakes.configureGateway()
    delete process.env.GEMINI_DECISION_API
    sokudan.canDecide = origCanDecide
    sokudan.decisionState.usable = null
    sokudan.decisionState.checkedAt = 0

    try {
      // 8a. Normal JSON violation response
      global.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          answers: {
            category: { choice: 'scam_phishing', confidence: 0.91 },
            is_violation: { noul: 0.89 },
            severity: { score: 1.8 }
          }
        })
      })
      const modRes = await sokudan.classifyModerationRisk('無料Nitro配布中 https://evil.example', { threshold: 0.75 })
      assert.equal(modRes.category, 'scam_phishing')
      assert.equal(modRes.isViolation, true)
      assert.equal(modRes.safetyBlocked, false)

      // 8b. HTTP 400 Google safety block maps to high-risk safety_blocked without tripping circuit breaker
      global.fetch = async () => ({
        ok: false,
        status: 400,
        text: async () => '{"error":{"message":"Request blocked by SAFETY policy"}}'
      })
      const blockRes = await sokudan.classifyModerationRisk('unsafe payload')
      assert.equal(blockRes.safetyBlocked, true)
      assert.equal(blockRes.category, 'safety_blocked')
      assert.equal(blockRes.isViolation, true)
      assert.notEqual(sokudan.decisionState.usable, false)

      // 8c. Edit-trap classifier distinguishes benign_edit vs malicious_trap
      global.fetch = async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          answers: {
            intent: { choice: 'benign_edit', confidence: 0.94 },
            is_entrapment: { noul: 0.05 }
          }
        })
      })
      const editRes = await sokudan.classifyEditTrap('キャラについて質問', 'このキャラって何歳ですか？', { ageSec: 600 })
      assert.equal(editRes.intent, 'benign_edit')
      assert.equal(editRes.isEntrapment, false)
    } finally {
      if (prevDecision === undefined) delete process.env.GEMINI_DECISION_API; else process.env.GEMINI_DECISION_API = prevDecision
      if (prevAcc === undefined) delete process.env.CLOUDFLARE_ACCOUNT_ID; else process.env.CLOUDFLARE_ACCOUNT_ID = prevAcc
      if (prevGw === undefined) delete process.env.CLOUDFLARE_AI_GATEWAY_ID; else process.env.CLOUDFLARE_AI_GATEWAY_ID = prevGw
      if (prevTok === undefined) delete process.env.CLOUDFLARE_AI_GATEWAY_TOKEN; else process.env.CLOUDFLARE_AI_GATEWAY_TOKEN = prevTok
      if (prevKey === undefined) delete process.env.GEMINI_API_KEY; else process.env.GEMINI_API_KEY = prevKey
      sokudan.decisionState.usable = null
      sokudan.decisionState.checkedAt = 0
    }
  })

  test('9. guild-installed bot missing from member cache is not flagged as external app; failed timeout does not mark restricted; audit handles private parent categories & English output', async () => {
    const invokerId = '222222222222222277'
    const privateCat = {
      id: '333333333333333390',
      name: 'staff-cat',
      type: 4,
      permissionOverwrites: new Map([[GUILD_ID, { allow: 0n, deny: 1n << 10n }]])
    }
    const nsfwInPrivateCat = {
      id: '333333333333333391',
      name: 'staff-nsfw',
      type: 0,
      nsfw: true,
      parentID: privateCat.id,
      permissionOverwrites: new Map()
    }
    const { guild, deletedMessages } = makeEnv({
      botPerms: ['manageMessages', 'manageGuild', 'viewChannel', 'sendMessages'], // no moderateMembers
      extraChannels: [privateCat, nsfwInPrivateCat],
      everyoneRolePerms: ['useExternalApps']
    })

    // Guild-installed bot ('0' in authorizing_integration_owners) absent from guild.members cache must NOT trigger external app guard
    const now = Date.now()
    for (let i = 0; i < 4; i++) {
      const r = await securityShield.onRawPacket({
        op: 0,
        t: 'MESSAGE_CREATE',
        d: {
          id: `9990000000000000${i}`,
          guild_id: GUILD_ID,
          channel_id: '333333333333333302',
          author: { id: '777777777777777777', username: 'GuildBot', bot: true },
          interaction_metadata: {
            user: { id: invokerId, username: 'member' },
            authorizing_integration_owners: { 0: GUILD_ID }
          }
        }
      }, { now: now + i * 1000 })
      assert.equal(r.handled, false)
    }
    assert.equal(deletedMessages.length, 0)

    // When timeout fails (missing moderateMembers), thread/poll burst must NOT mark user restricted
    await securityShieldSettings.upsertSettings(GUILD_ID, { threadPollThreshold: 2 })
    for (let i = 0; i < 2; i++) {
      await securityShield.onRawPacket({
        op: 0,
        t: 'THREAD_CREATE',
        d: { id: `8880000000000000${i}`, guild_id: GUILD_ID, owner_id: invokerId, newly_created: true }
      }, { now: now + i * 1000 })
    }
    assert.equal(altStore.profiles.has(`${GUILD_ID}:${invokerId}`), false, 'failed timeout must not mark restricted')

    // Private category child NSFW channel is skipped; English embed contains no Japanese leftovers
    const audit = await securityShield.auditGuildSecurity(guild)
    assert.equal(audit.nsfwOpenChannels.length, 0)
    const enEmbed = securityShield.buildSecurityAuditEmbed(audit, 'en')
    assert.doesNotMatch(JSON.stringify(enEmbed), /[ぁ-んァ-ヶ一-龯]/, 'English audit embed must not contain Japanese text')
  })
})
