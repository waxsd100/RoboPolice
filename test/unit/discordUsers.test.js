const { test, describe, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
require('../helpers/fakes')

const discordUsers = require('../../src/web/discordUsers')

describe('web/discordUsers', () => {
  beforeEach(() => {
    discordUsers.clearCaches()
  })

  afterEach(() => {
    discordUsers.clearCaches()
  })

  test('defaultAvatarUrl and buildAvatarUrl build authentic Discord CDN URLs safely', () => {
    const uid = '615170548187791365'
    const gid = '615170683068219393'
    const expectedIdx = Number((BigInt(uid) >> 22n) % 6n)
    assert.equal(discordUsers.defaultAvatarUrl(uid), `https://cdn.discordapp.com/embed/avatars/${expectedIdx}.png`)
    assert.equal(discordUsers.defaultAvatarUrl(uid, '1234'), 'https://cdn.discordapp.com/embed/avatars/4.png')
    assert.equal(discordUsers.defaultAvatarUrl('not-a-snowflake'), null)

    // Guild member animated avatar takes priority over user avatar
    assert.equal(
      discordUsers.buildAvatarUrl({ userId: uid, guildId: gid, userAvatar: 'userhash1', memberAvatar: 'a_guildgif' }),
      `https://cdn.discordapp.com/guilds/${gid}/users/${uid}/avatars/a_guildgif.gif?size=128`
    )
    // User avatar used when memberAvatar is absent or invalid
    assert.equal(
      discordUsers.buildAvatarUrl({ userId: uid, guildId: gid, userAvatar: 'userhash1', memberAvatar: '../evil' }),
      `https://cdn.discordapp.com/avatars/${uid}/userhash1.png?size=128`
    )
    // Falls back to Discord Clyde default avatar when hashes are absent
    assert.equal(
      discordUsers.buildAvatarUrl({ userId: uid, guildId: gid }),
      `https://cdn.discordapp.com/embed/avatars/${expectedIdx}.png`
    )
  })

  test('resolveHighestRoleColor picks highest-position non-zero role color', () => {
    const roles = new Map([
      ['1', { color: 0x000000, position: 10 }],
      ['2', { color: 0x3498db, position: 3 }],
      ['3', { color: 0xe74c3c, position: 7 }]
    ])
    assert.equal(discordUsers.resolveHighestRoleColor(['1', '2', '3'], roles), '#e74c3c')
    assert.equal(discordUsers.resolveHighestRoleColor(['1'], roles), null)
    assert.equal(discordUsers.formatRoleColor(0x00ffaa), '#00ffaa')
    assert.equal(discordUsers.formatRoleColor(0), null)
  })

  test('fetchMemberProfile resolves nick, server avatar, bot tag, role color, caches results, and falls back to /users/:id on 404', async () => {
    const calls = []
    const fetchImpl = async url => {
      calls.push(url)
      if (url.endsWith('/guilds/100000000000000001/members/200000000000000001')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            nick: 'サーバーあだ名',
            avatar: 'memberhash99',
            roles: ['10', '20'],
            user: {
              id: '200000000000000001',
              username: 'alice_dev',
              global_name: 'Alice',
              avatar: 'globalhash11',
              bot: false
            }
          })
        }
      }
      if (url.endsWith('/guilds/100000000000000001/roles')) {
        return {
          ok: true,
          status: 200,
          json: async () => [
            { id: '10', color: 0x1abc9c, position: 2 },
            { id: '20', color: 0xf1c40f, position: 5 }
          ]
        }
      }
      if (url.endsWith('/guilds/100000000000000001/members/200000000000000002')) {
        return { ok: false, status: 404, json: async () => ({ code: 10007, message: 'Unknown Member' }) }
      }
      if (url.endsWith('/users/200000000000000002')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: '200000000000000002',
            username: 'helper_bot',
            global_name: 'HelperBot',
            avatar: 'a_botanim',
            bot: true
          })
        }
      }
      if (url.endsWith('/users/@me')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: '300000000000000000',
            username: 'RoboPolice',
            global_name: 'ロボポリス',
            avatar: 'robopic1'
          })
        }
      }
      return { ok: false, status: 404, json: async () => ({}) }
    }

    const member = await discordUsers.fetchMemberProfile('100000000000000001', '200000000000000001', { token: 'tkn', fetchImpl })
    assert.equal(member.nick, 'サーバーあだ名')
    assert.equal(member.username, 'alice_dev')
    assert.equal(member.globalName, 'Alice')
    assert.equal(member.roleColor, '#f1c40f')
    assert.equal(member.avatarUrl, 'https://cdn.discordapp.com/guilds/100000000000000001/users/200000000000000001/avatars/memberhash99.png?size=128')

    // Second call is served from cache (no extra HTTP requests)
    const beforeCached = calls.length
    const cached = await discordUsers.fetchMemberProfile('100000000000000001', '200000000000000001', { token: 'tkn', fetchImpl })
    assert.equal(calls.length, beforeCached)
    assert.equal(cached.nick, 'サーバーあだ名')

    // Member who left falls back to /users/:id
    const leftBot = await discordUsers.fetchMemberProfile('100000000000000001', '200000000000000002', { token: 'tkn', fetchImpl })
    assert.equal(leftBot.username, 'helper_bot')
    assert.equal(leftBot.bot, true)
    assert.equal(leftBot.avatarUrl, 'https://cdn.discordapp.com/avatars/200000000000000002/a_botanim.gif?size=128')

    // Bot self profile
    const me = await discordUsers.getBotProfile({ token: 'tkn', fetchImpl })
    assert.equal(me.globalName, 'ロボポリス')
    assert.equal(me.avatarUrl, 'https://cdn.discordapp.com/avatars/300000000000000000/robopic1.png?size=128')
  })

  test('enrichRowsWithUsers applies cross-guild DB fallback, live Discord enrichment, camelCase support, and default avatars', async () => {
    const fakePool = {
      query: async () => ({
        rows: [{
          user_id: '400000000000000001',
          username: 'cross_guild_user',
          global_name: '別鯖ユーザー',
          avatar_url: 'https://cdn.discordapp.com/avatars/400000000000000001/crosshash.png?size=256'
        }]
      })
    }

    // Without token: uses cross-guild DB fallback and guarantees Discord default avatar for unknown users
    const noTokenRows = await discordUsers.enrichRowsWithUsers([
      { guild_id: '100000000000000001', author_id: '400000000000000001', author_username: null, author_avatar_url: null },
      { guild_id: '100000000000000001', author_id: '400000000000000002', author_username: null, author_avatar_url: null }
    ], {
      poolImpl: fakePool,
      token: ''
    })
    assert.equal(noTokenRows[0].author_username, 'cross_guild_user')
    assert.equal(noTokenRows[0].author_global_name, '別鯖ユーザー')
    assert.equal(noTokenRows[0].author_avatar_url, 'https://cdn.discordapp.com/avatars/400000000000000001/crosshash.png?size=256')
    assert.match(noTokenRows[1].author_avatar_url, /^https:\/\/cdn\.discordapp\.com\/embed\/avatars\/[0-5]\.png$/)

    // With token + camelCase (e.g. topUsers): enriches via Discord REST
    const fetchImpl = async url => {
      if (url.endsWith('/users/400000000000000003')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: '400000000000000003', username: 'top_chatter', global_name: 'トップ勢', avatar: 'tophash', bot: false })
        }
      }
      return { ok: false, status: 404, json: async () => ({}) }
    }
    const topUsers = await discordUsers.enrichRowsWithUsers([
      { userId: '400000000000000003', userName: '400000000000000003', count: 5, tokens: 1200, usd: 0.01 }
    ], {
      guildIdField: null,
      userIdField: 'userId',
      camelCase: true,
      poolImpl: { query: async () => ({ rows: [] }) },
      token: 'tkn',
      fetchImpl
    })
    assert.equal(topUsers[0].username, 'top_chatter')
    assert.equal(topUsers[0].globalName, 'トップ勢')
    assert.equal(topUsers[0].avatarUrl, 'https://cdn.discordapp.com/avatars/400000000000000003/tophash.png?size=128')
  })
})
