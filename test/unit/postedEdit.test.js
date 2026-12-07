const { test, describe, beforeEach } = require('node:test')
const assert = require('node:assert/strict')
const { createGuild, createMember, installBot, installMentionLogStore } = require('../helpers/fakes')
const postedEdit = require('../../src/bot/modules/postedEdit')

describe('postedEdit intent detection (isDeleteRequest / isEditRequest)', () => {
  test('recognizes full-message delete requests in Japanese and English', () => {
    for (const text of [
      '削除して',
      'これ削除して',
      'これ消して',
      'メッセージ削除して',
      'このメッセージを削除してください',
      'このチャット消去して',
      '取り消して',
      '消してくれる？',
      '削除していただけますか？',
      '消しちゃって',
      'https://discord.com/channels/100/208/611 を削除して',
      'https://discord.com/channels/100/208/611 消して',
      'delete',
      'delete this message',
      'please remove it'
    ]) {
      assert.equal(postedEdit.isDeleteRequest(text), true, `expected delete: ${text}`)
      assert.equal(postedEdit.isEditRequest(text), false, `expected not edit: ${text}`)
    }
  })

  test('treats partial deletions and explicit edits as edit requests, never full deletes', () => {
    for (const text of [
      '22時に直して',
      '誤字を修正して',
      '「開始」を「開催」に書き換えて',
      '最後に「よろしく！」を追記して',
      '最後の一文を消して',
      '「未定」を削除して',
      '画像だけ消して',
      'テストを消して',
      '誤字を消して22時に直して',
      'https://discord.com/channels/100/208/611 の21時を22時に変更して',
      'edit this message'
    ]) {
      assert.equal(postedEdit.isDeleteRequest(text), false, `expected not full delete: ${text}`)
      assert.equal(postedEdit.isEditRequest(text), true, `expected edit: ${text}`)
    }
  })

  test('ignores normal questions, negations, and new event/forum/post requests', () => {
    for (const text of [
      'これ何時から？',
      '楽しみ！',
      '削除ログって何？',
      'なんで消したの？',
      'いつ編集されたの？',
      '削除しないで',
      '編集しないで',
      "don't delete this",
      'これをイベントにして',
      'フォーラムに投稿して',
      '<#208> に「明日は22時に変更になりました」って書いて',
      'https://discord.com/channels/100/208/611'
    ]) {
      assert.equal(postedEdit.isDeleteRequest(text), false, `expected not delete: ${text}`)
      assert.equal(postedEdit.isEditRequest(text), false, `expected not edit: ${text}`)
    }
  })
})

describe('postedEdit target resolution and non-AI-reply enforcement', () => {
  const guild = createGuild({
    id: '100',
    channels: [
      { id: '201', name: 'general', type: 0, readers: ['1', '2', 'BOT'] },
      { id: '202', name: 'staff', type: 0, readers: ['BOT'] },
      { id: '208', name: 'お知らせ', type: 5, posters: ['1', 'BOT'] },
      { id: '209', name: '運営室', type: 0, readers: ['1'], posters: ['BOT'] }
    ]
  })
  const mod = createMember({ id: '1', permissions: ['manageMessages'] })
  const regular = createMember({ id: '2', permissions: [] })
  let logs
  let discord

  beforeEach(() => {
    logs = installMentionLogStore([])
    discord = installBot({
      guilds: [guild],
      messages: {
        '208/611': { id: '611', content: '今夜21時から配信します！', author: { id: 'BOT', username: 'bot' } },
        '208/612': { id: '612', content: '', embeds: [{ title: 'システム告知', description: 'メンテナンス案内' }], author: { id: 'BOT', username: 'bot' } },
        '208/701': { id: '701', content: 'AI の返信です', author: { id: 'BOT', username: 'bot' }, messageReference: { messageID: '500' } },
        '208/702': { id: '702', content: 'AI の返信（type 19）', author: { id: 'BOT', username: 'bot' }, type: 19 },
        '208/703': { id: '703', content: 'DB記録のAI返信', author: { id: 'BOT', username: 'bot' } },
        '208/704': { id: '704', content: 'お知らせはこちらです https://discord.com/channels/100/208/611', author: { id: 'BOT', username: 'bot' }, messageReference: { messageID: '500' } },
        '208/801': { id: '801', content: '別ユーザーの発言', author: { id: '3', username: 'alice' } },
        '208/802': { id: '802', content: 'Webhookログ', author: { id: 'BOT', username: 'bot' }, webhookID: 'WH1' },
        '202/901': { id: '901', content: 'スタッフ専用', author: { id: 'BOT', username: 'bot' } }
      }
    })
    logs.push({
      id: '1',
      guild_id: '100',
      kind: 'chat',
      reply_message_id: '703',
      follow_up_message_ids: ['705']
    })
  })

  test('identifies bot-own non-AI-reply messages and rejects AI replies, webhooks, and other users', async () => {
    assert.equal(await postedEdit.isBotOwnNonAiReply(guild, await global.bot.getMessage('208', '611'), '611'), true)
    assert.equal(await postedEdit.isBotOwnNonAiReply(guild, await global.bot.getMessage('208', '701'), '701'), false)
    assert.equal(await postedEdit.isBotOwnNonAiReply(guild, await global.bot.getMessage('208', '702'), '702'), false)
    assert.equal(await postedEdit.isBotOwnNonAiReply(guild, await global.bot.getMessage('208', '703'), '703'), false)
    assert.equal(await postedEdit.isBotOwnNonAiReply(guild, await global.bot.getMessage('208', '801'), '801'), false)
    assert.equal(await postedEdit.isBotOwnNonAiReply(guild, await global.bot.getMessage('208', '802'), '802'), false)
  })

  test('findTarget supports direct edit/delete of standalone bot messages and lets normal questions pass', async () => {
    assert.deepEqual(
      await postedEdit.findTarget(guild, '208', '611', { request: '22時に修正して' }),
      { kind: 'message', action: 'edit', channelID: '208', id: '611' }
    )
    assert.deepEqual(
      await postedEdit.findTarget(guild, '208', '611', { request: 'これ削除して' }),
      { kind: 'message', action: 'delete', channelID: '208', id: '611' }
    )
    assert.equal(
      await postedEdit.findTarget(guild, '208', '611', { request: 'これ何時から？' }),
      null
    )
    // AI replies (including ones citing a Discord message link) are never matched.
    assert.equal(await postedEdit.findTarget(guild, '208', '701', { request: '削除して' }), null)
    assert.equal(await postedEdit.findTarget(guild, '208', '704', { request: '詳しく教えて' }), null)
    // Other users' and webhook messages are never matched.
    assert.equal(await postedEdit.findTarget(guild, '208', '801', { request: '削除して' }), null)
    assert.equal(await postedEdit.findTarget(guild, '208', '802', { request: '削除して' }), null)
  })

  test('findTargetFromRequest resolves bot-own non-AI-reply links and refuses AI replies, others, webhooks, and unreadable channels', async () => {
    assert.deepEqual(
      await postedEdit.findTargetFromRequest(guild, 'https://discord.com/channels/100/208/611 削除して', mod),
      { kind: 'message', action: 'delete', channelID: '208', id: '611' }
    )
    assert.deepEqual(
      await postedEdit.findTargetFromRequest(guild, 'https://discord.com/channels/100/208/611 22時に修正して', mod),
      { kind: 'message', action: 'edit', channelID: '208', id: '611' }
    )
    assert.equal(
      await postedEdit.findTargetFromRequest(guild, 'https://discord.com/channels/100/208/611 これ何？', mod),
      null
    )
    await assert.rejects(
      postedEdit.findTargetFromRequest(guild, 'https://discord.com/channels/100/208/701 削除して', mod),
      /AI の返信メッセージは編集・削除の対象外/
    )
    await assert.rejects(
      postedEdit.findTargetFromRequest(guild, 'https://discord.com/channels/100/208/703 編集して', mod),
      /AI の返信メッセージは編集・削除の対象外/
    )
    await assert.rejects(
      postedEdit.findTargetFromRequest(guild, 'https://discord.com/channels/100/208/801 削除して', mod),
      /BOT 自身のチャットメッセージ以外は編集・削除できません/
    )
    await assert.rejects(
      postedEdit.findTargetFromRequest(guild, 'https://discord.com/channels/100/208/802 削除して', mod),
      /BOT 自身のチャットメッセージ以外は編集・削除できません/
    )
    await assert.rejects(
      postedEdit.findTargetFromRequest(guild, 'https://discord.com/channels/100/202/901 削除して', mod),
      /閲覧・操作する権限がありません/
    )
    await assert.rejects(
      postedEdit.findTargetFromRequest(guild, 'https://discord.com/channels/999/208/611 削除して', mod),
      /別のサーバー/
    )
  })

  test('load and remove enforce permissions, embed summaries, and strict bot-own non-AI-reply checks', async () => {
    const embedMsg = await postedEdit.load(guild, { kind: 'message', action: 'delete', channelID: '208', id: '612' }, mod)
    assert.match(embedMsg.embedSummary, /システム告知/)

    await assert.rejects(
      postedEdit.remove(guild, { kind: 'message', channelID: '208', id: '611' }, regular, { id: '2', username: 'user2' }),
      /モデレーター以上/
    )
    await assert.rejects(
      postedEdit.remove(guild, { kind: 'message', channelID: '208', id: '701' }, mod, { id: '1', username: 'mod1' }),
      /AI の返信メッセージは編集・削除の対象外/
    )
    await assert.rejects(
      postedEdit.remove(guild, { kind: 'message', channelID: '208', id: '801' }, mod, { id: '1', username: 'mod1' }),
      /BOT 自身のチャットメッセージ以外は編集・削除できません/
    )
    assert.equal(discord.filter(c => c.method === 'DELETE').length, 0)

    const done = await postedEdit.remove(guild, { kind: 'message', channelID: '208', id: '611' }, mod, { id: '1', username: 'mod1' })
    assert.equal(done, '<#208> のメッセージを削除しました。')
    const del = discord.find(c => c.method === 'DELETE')
    assert.equal(del.url, '/channels/208/messages/611')
    assert.deepEqual(del.body, { reason: 'Requested by mod1 (1)' })
  })
})
