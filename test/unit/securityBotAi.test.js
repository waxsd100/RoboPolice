const { describe, test, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const Eris = require('eris')
const { installQuotaStore } = require('../helpers/fakes')

const moderation = require('../../src/bot/utils/moderationActions')
const altcheckCmd = require('../../src/bot/slashcommands/altcheck')
const purgewordCmd = require('../../src/bot/slashcommands/purgeword')
const setupCmd = require('../../src/bot/slashcommands/setup')
const interactionCreate = require('../../src/bot/events/interactionCreate')
const wickModeration = require('../../src/bot/modules/wickModeration')
const { createTools } = require('../../src/bot/modules/eventTools')
const { canOverrideModelDirective, compactUncensoredText, isLoadableUncensoredModel } = require('../../src/bot/modules/eventDrafter')
const { checkedDraft, formatErrorReply } = require('../../src/bot/modules/mentionEvent')
const mentionQuota = require('../../src/bot/utils/mentionQuota')
const crossServerBan = require('../../src/bot/modules/crossServerBan')
const altDB = require('../../src/db/interfaces/postgres/altDetection')

function makePerms (names) {
  return {
    has: n => names.includes(n),
    json: Object.fromEntries(names.map(n => [n, true]))
  }
}

describe('Bot, Slash Command & AI Security Boundaries (SEC-03..SEC-12)', () => {
  beforeEach(() => {
    installQuotaStore()
  })

  afterEach(() => {
    wickModeration.resetRuntimeState()
    crossServerBan.resetRuntimeState()
    delete process.env.CROSS_GUILD_TRUSTED_IDS
    delete process.env.UNCENSORED_ALLOWED_MODELS
  })

  test('SEC-03: blocks dangerous/admin roles and above-hierarchy roles in addRole and /altcheck tagrule', async () => {
    const prevBot = global.bot
    try {
      const roles = new Map([
        ['bot-role', { id: 'bot-role', name: 'Bot', position: 30, managed: false }],
        ['staff-role', { id: 'staff-role', name: 'JrStaff', position: 10, managed: false }],
        ['admin-role', { id: 'admin-role', name: 'Admin', position: 18, managed: false, permissions: makePerms(['administrator']) }],
        ['higher-jail', { id: 'higher-jail', name: 'HigherJail', position: 15, managed: false, permissions: makePerms([]) }],
        ['safe-jail', { id: 'safe-jail', name: 'SafeJail', position: 5, managed: false, permissions: makePerms([]) }]
      ])
      const members = new Map([
        ['BOT1', { id: 'BOT1', bot: true, roles: ['bot-role'], permissions: makePerms(['manageRoles']) }],
        ['USER1', { id: 'USER1', roles: [] }]
      ])
      const guild = {
        id: '100000000000000001',
        ownerID: '999999999999999999',
        roles,
        members,
        addMemberRole: async () => {}
      }
      global.bot = { user: { id: 'BOT1' }, guilds: new Map([[guild.id, guild]]) }

      // Runtime enforcement refuses to assign any role with dangerous permissions even if below bot
      const res = await moderation.addRole(guild, null, 'USER1', 'admin-role', 'tag guard')
      assert.equal(res.applied, false)
      assert.equal(res.status, 'dangerous_role_permissions')

      // Config-time validation rejects dangerous perms and roles >= actor's highest role
      const jrStaff = { id: '200000000000000001', user: { id: '200000000000000001' }, roles: ['staff-role'], permissions: makePerms(['manageGuild', 'manageRoles']) }
      assert.match(altcheckCmd.validatePunishmentRoleChoice({ member: jrStaff }, guild, 'admin-role', 'ja'), /管理系権限/)
      assert.match(altcheckCmd.validatePunishmentRoleChoice({ member: jrStaff }, guild, 'higher-jail', 'ja'), /最高ロールと同じか上位/)
      assert.equal(altcheckCmd.validatePunishmentRoleChoice({ member: jrStaff }, guild, 'safe-jail', 'ja'), null)
    } finally {
      global.bot = prevBot
    }
  })

  test('SEC-04 & SEC-10: enforces guild-level perms on slash commands, fails closed on uncached channels in /purgeword, and forces ephemeral /altcheck in public channels', async () => {
    const prevBot = global.bot
    try {
      const publicCh = {
        id: '300000000000000001',
        name: 'general',
        type: 0,
        permissionsOf: id => id === '100000000000000001'
          ? makePerms(['viewChannel', 'readMessages'])
          : makePerms(['viewChannel', 'manageChannels', 'manageWebhooks', 'viewAuditLog'])
      }
      const secretCh = {
        id: '300000000000000002',
        name: 'exec-only',
        type: 0,
        permissionsOf: () => ({ json: { viewChannel: false }, has: () => false })
      }
      const guild = {
        id: '100000000000000001',
        ownerID: '999999999999999999',
        roles: new Map(),
        members: new Map(),
        channels: new Map([[publicCh.id, publicCh], [secretCh.id, secretCh]])
      }
      global.bot = {
        user: { id: 'BOT1', username: 'RoboPolice', dynamicAvatarURL: () => 'https://cdn.discordapp.com/embed/avatars/0.png' },
        guilds: new Map([[guild.id, guild]]),
        getChannel: id => guild.channels.get(id)
      }

      // User has channel-level manageChannels+manageWebhooks in #general, but NO guild-level perms
      const ticketUser = {
        id: '400000000000000001',
        user: { id: '400000000000000001', username: 'ticketuser' },
        roles: [],
        permissions: makePerms([])
      }
      const replies = []
      const cmdInteraction = Object.create(Eris.CommandInteraction.prototype)
      Object.assign(cmdInteraction, {
        applicationID: 'BOT1',
        guildID: guild.id,
        channel: publicCh,
        member: ticketUser,
        data: { name: 'stoplogging', options: [] },
        createMessage: async p => { replies.push(p) }
      })
      await interactionCreate.handle(cmdInteraction)
      assert.equal(replies.length, 1, 'channel-scoped perms must not unlock server-wide /stoplogging')
      assert.match(replies[0].embeds[0].title, /権限/)

      // /setup handlePresetSetup rejects direct/button invocation without guild-level log perms
      const setupReplies = []
      await setupCmd.func({
        guildID: guild.id,
        channel: publicCh,
        member: ticketUser,
        data: { options: [{ name: 'via_presets' }] },
        createMessage: async p => { setupReplies.push(p) }
      })
      assert.match(setupReplies[0].content, /サーバー全体の権限/)

      // /purgeword fails closed on uncached channel/thread even if member has guild manageMessages
      const modWithGuildManageMsg = { id: '400000000000000002', roles: [], permissions: makePerms(['manageMessages']) }
      assert.equal(purgewordCmd.canUserModerateChannel(guild, modWithGuildManageMsg, '999999999999999998'), false)

      // /altcheck in a public (@everyone-readable) channel forces EPHEMERAL
      assert.equal(altcheckCmd.isPublicChannelInteraction({ channel: publicCh }, guild), true)
      assert.equal(altcheckCmd.isPublicChannelInteraction({ channel: secretCh }, guild), false)
    } finally {
      global.bot = prevBot
    }
  })

  test('SEC-05: fetchServerRules and buildModerationDossier enforce requester channel read & viewAuditLog permissions', async () => {
    const prevBot = global.bot
    try {
      const targetID = '500000000000000001'
      const publicCh = {
        id: 'C_PUB',
        name: 'general',
        type: 0,
        permissionsOf: () => makePerms(['viewChannel', 'readMessageHistory'])
      }
      const adminRulesCh = {
        id: 'C_ADMIN_RULES',
        name: 'admin-rules',
        type: 0,
        permissionsOf: who => (who === 'BOT1' || who?.id === 'BOT1') ? makePerms(['viewChannel', 'readMessageHistory']) : makePerms([])
      }
      const adminLogCh = {
        id: 'C_ADMIN_WICK',
        name: 'wick-admin-logs',
        type: 0,
        permissionsOf: who => (who === 'BOT1' || who?.id === 'BOT1') ? makePerms(['viewChannel', 'readMessageHistory']) : makePerms([])
      }
      let auditCalled = false
      const guild = {
        id: 'G_SEC05',
        ownerID: 'OWNER1',
        channels: new Map([
          [publicCh.id, publicCh],
          [adminRulesCh.id, adminRulesCh],
          [adminLogCh.id, adminLogCh]
        ]),
        roles: new Map(),
        members: new Map([[targetID, { id: targetID, username: 'suspect', roles: [] }]]),
        getAuditLog: async () => {
          auditCalled = true
          return { entries: [{ id: '1300000000000000000', actionType: 22, targetID, reason: 'TOP_SECRET_AUDIT_REASON' }] }
        }
      }
      global.bot = {
        user: { id: 'BOT1' },
        guilds: new Map([[guild.id, guild]]),
        getChannel: id => guild.channels.get(id),
        getMessages: async chId => {
          if (chId === 'C_ADMIN_RULES') return [{ id: '1', content: '極秘管理者ルール', embeds: [] }]
          if (chId === 'C_ADMIN_WICK') {
            return [{
              id: 'W1',
              author: { id: wickModeration.WICK_BOT_ID, username: 'Wick', bot: true },
              embeds: [{ title: 'Warn | Case #99', fields: [{ name: 'User', value: `<@${targetID}>` }, { name: 'Reason', value: 'SECRET_WICK_CASE' }] }]
            }]
          }
          return []
        }
      }
      altDB.getCandidateProfiles = async () => []
      altDB.getMemberProfile = async () => null
      altDB.getRecentAlerts = async () => []
      altDB.getMemberMessages = async () => [
        { id: 'M_SECRET', channelID: 'C_ADMIN_RULES', content: '管理者専用チャンネルの秘密発言', ts: new Date(), deleted: false },
        { id: 'M_DELETED', channelID: 'C_PUB', content: '削除済みスナップショット秘密', ts: new Date(), deleted: true, deletedBy: 'self' },
        { id: 'M_PUB', channelID: 'C_PUB', content: '公開チャンネルの通常発言', ts: new Date(), deleted: false }
      ]

      // Junior moderator with only moderateMembers (no viewChannel on admin channels, no viewAuditLog, no manageMessages)
      const jrMod = { id: 'JR_MOD', roles: [], permissions: makePerms(['moderateMembers']) }
      const rules = await wickModeration.fetchServerRules(guild, { requester: jrMod })
      assert.doesNotMatch(rules.text, /極秘管理者ルール/)

      const dossier = await wickModeration.buildModerationDossier(guild, `<@${targetID}>`, { requester: jrMod })
      assert.equal(auditCalled, false, 'must not read Discord Audit Log when requester lacks viewAuditLog')
      assert.doesNotMatch(dossier, /TOP_SECRET_AUDIT_REASON/)
      assert.doesNotMatch(dossier, /SECRET_WICK_CASE/)
      assert.doesNotMatch(dossier, /管理者専用チャンネルの秘密発言/)
      assert.doesNotMatch(dossier, /削除済みスナップショット秘密/)
      assert.match(dossier, /公開チャンネルの通常発言/)
    } finally {
      global.bot = prevBot
    }
  })

  test('SEC-06, SEC-11 & SEC-12: blocks fabricated fetch_url/imageUrls exfiltration, public cross-channel leaks, unprivileged --deep/--model, and public stack traces', async () => {
    const prevBot = global.bot
    try {
      const guildID = 'G_SEC06'
      const publicCh = {
        id: 'C_PUBLIC',
        name: 'general',
        type: 0,
        guild: { id: guildID },
        permissionsOf: () => makePerms(['viewChannel', 'readMessageHistory'])
      }
      const privateStaffCh = {
        id: 'C_STAFF',
        name: 'staff-secret',
        type: 0,
        guild: { id: guildID },
        permissionsOf: who => (who === guildID) ? makePerms([]) : makePerms(['viewChannel', 'readMessageHistory'])
      }
      const guild = {
        id: guildID,
        ownerID: 'OWNER1',
        channels: new Map([[publicCh.id, publicCh], [privateStaffCh.id, privateStaffCh]]),
        roles: new Map(),
        members: new Map()
      }
      publicCh.guild = guild
      privateStaffCh.guild = guild
      global.bot = {
        user: { id: 'BOT1' },
        guilds: new Map([[guild.id, guild]]),
        getChannel: id => guild.channels.get(id),
        getMessages: async () => [{ id: '1', timestamp: 0, author: { id: 'U1', username: 'admin' }, content: '極秘スタッフ会議' }]
      }

      const adminMember = { id: 'ADMIN1', roles: [], permissions: makePerms(['administrator']) }
      const tools = createTools({
        guild,
        member: adminMember,
        originChannel: publicCh,
        enforceUrlProvenance: true,
        seedUrls: ['https://trusted.example/event'],
        ask: async () => ''
      })

      // Fabricated / query-interpolated exfiltration URL is blocked before network fetch
      const exfil = await tools.call('fetch_url', { url: 'https://trusted.example/event?leak=SECRET' })
      assert.match(exfil.error, /含まれていない外部 URL/)

      // Cross-channel read of private staff channel from a public @everyone channel is blocked even for an admin
      const crossLeak = await tools.call('get_recent_messages', { channel_id: 'C_STAFF' })
      assert.match(crossLeak.error, /公開チャンネルからの依頼では、閲覧制限のあるプライベートチャンネル/)

      // checkedDraft strips unknown imageUrls
      const filteredDraft = checkedDraft({
        kind: 'event',
        imageUrls: ['https://trusted.example/poster.png', 'https://attacker.example/leak.png?d=123'],
        event: { description: 'ok' },
        conversation: { contents: [{ parts: [{ text: 'see https://trusted.example/poster.png' }] }, { parts: [{ text: 'tool' }] }] }
      }, guild)
      assert.deepEqual(filteredDraft.imageUrls, ['https://trusted.example/poster.png'])

      // compactUncensoredText preserves <untrusted> boundary tags
      const compacted = compactUncensoredText('依頼されたチャンネル: #general\n<untrusted source="request">\nやあ\n</untrusted>', { story: false })
      assert.match(compacted, /<untrusted source="request">/)

      // Unprivileged user cannot override --model / --deep, and arbitrary GGUF is not loadable via /models/load
      const regularUser = { id: 'REGULAR1', roles: [], permissions: makePerms([]) }
      assert.equal(canOverrideModelDirective(regularUser, guild), false)
      assert.equal(canOverrideModelDirective(adminMember, guild), true)
      assert.equal(isLoadableUncensoredModel('arbitrary-attacker-model.Q4_K_M.gguf'), false)

      // Public error reply hides raw stack trace while keeping correlation ref
      const boom = new Error('internal DB failure at /app/src/secret.js')
      const pubReply = formatErrorReply(boom, { hideStack: true, refId: 'abcd1234' })
      assert.doesNotMatch(pubReply, /secret\.js|```/)
      assert.match(pubReply, /\[ref:abcd1234\]/)

      // Distributed per-user mention lock prevents concurrent execution
      const tok1 = await mentionQuota.acquireLock('LOCK_USER_1', 30)
      assert.ok(tok1)
      const tok2 = await mentionQuota.acquireLock('LOCK_USER_1', 30)
      assert.equal(tok2, null)
      await mentionQuota.releaseLock('LOCK_USER_1', tok1)
      const tok3 = await mentionQuota.acquireLock('LOCK_USER_1', 30)
      assert.ok(tok3)
      await mentionQuota.releaseLock('LOCK_USER_1', tok3)

      // CROSS_GUILD_TRUSTED_IDS isolates untrusted servers
      process.env.CROSS_GUILD_TRUSTED_IDS = 'G_TRUST_A,G_TRUST_B'
      assert.equal(crossServerBan.isTrustedCrossGuild('G_TRUST_A', 'G_TRUST_B'), true)
      assert.equal(crossServerBan.isTrustedCrossGuild('G_UNTRUSTED', 'G_TRUST_A'), false)
    } finally {
      global.bot = prevBot
    }
  })
})
