// Integration: a mention runs through the real mentionEvent -> eventDrafter -> eventTools ->
// urlFetcher chain and the real interactionCreate button handling. Only Discord's API and Gemini
// are faked; web pages come from a local HTTP server.
const { test, describe, before, after, beforeEach, afterEach } = require('node:test')
const assert = require('node:assert/strict')
// Load first: it sets the environment the bot modules read when they are required.
const {
  createGuild, createMember, installBot, installYouTubeStore, installQuotaStore, installReplyLengthStore, configureGateway, installGemini, call, submit, lastToolResponses, startServer
} = require('../helpers/fakes')
const Eris = require('eris')
const sharp = require('sharp')
const urlFetcher = require('../../src/bot/utils/urlFetcher')
const interactionCreate = require('../../src/bot/events/interactionCreate')
const mentionEvent = require('../../src/bot/modules/mentionEvent')
const { EDIT_HINT } = require('../../src/bot/modules/postedEdit')

const REQUESTER = '1'
const OTHER_USER = '2'
const guild = createGuild({
  channels: [
    { id: '201', name: 'general', type: 0, readers: [REQUESTER, OTHER_USER, 'BOT'] },
    { id: '202', name: 'staff', type: 0, readers: ['BOT'] },
    { id: '204', name: 'ボイス', type: 2, readers: [REQUESTER, 'BOT'] },
    { id: '206', name: '募集', type: 15, posters: [REQUESTER, 'BOT'] },
    { id: '207', name: '運営連絡', type: 15, posters: ['BOT'] },
    { id: '208', name: 'お知らせ', type: 5, posters: [REQUESTER, 'BOT'] },
    { id: '209', name: '運営室', type: 0, readers: [REQUESTER], posters: ['BOT'] }
  ]
})
// The role Discord creates for the bot, and an unrelated role.
guild.roles.set('800', { id: '800', name: 'ロボポリス', managed: true, tags: { bot_id: 'BOT' } })
guild.roles.set('801', { id: '801', name: '運営' })

const FORUMS = {
  206: { available_tags: [{ id: 'tag-open', name: '募集中' }, { id: 'tag-staff', name: '運営', moderated: true }], flags: 16, topic: '題名に日付を入れる' },
  207: { available_tags: [] }
}
const MESSAGES = {
  '201/401': { content: '【告知】11/3(火) 19:00〜21:00 #ボイス で交流会をやります', author: { id: '3', username: 'organizer' } },
  '202/403': { content: 'スタッフ会議 11/5 20時', author: { id: '4', username: 'staff' } }
}

// The channel the mention is posted in. Records every message the bot shows there.
// Replies by message ID, so REST edits (PATCH /channels/:id/messages/:id) can reach them.
const repliesByID = new Map()

function createChannel () {
  const channel = guild.channels.get('201')
  const replies = []
  channel.createMessage = async payload => {
    const reply = { id: `reply${repliesByID.size + 1}`, channel, state: { content: '', embeds: [], components: [], files: [] }, history: [] }
    repliesByID.set(reply.id, reply)
    reply.apply = update => {
      reply.state = { ...reply.state, ...update }
      reply.history.push(reply.state)
    }
    reply.apply(payload)
    reply.edit = async update => reply.apply(update)
    replies.push(reply)
    return reply
  }
  return { channel, replies }
}

function mention (channel, content, { author = REQUESTER, member = createMember({ id: author }), messageReference, referencedMessage, attachments = [] } = {}) {
  return { id: '500', content, author: { id: author, username: `user${author}` }, member, channel, messageReference, referencedMessage, attachments }
}

function buttons (reply) {
  return (reply.state.components || []).flatMap(row => row.components).map(b => ({ label: b.label, id: b.custom_id }))
}

async function waitFor (predicate, what) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error(`timed out waiting for ${what}`)
}

async function waitForButtons (reply, label) {
  await waitFor(() => buttons(reply).some(b => b.label === label), `button "${label}"`)
  return buttons(reply)
}

// Presses a button through the real interactionCreate handler, as Discord would deliver it.
function press (reply, label, userID = REQUESTER) {
  const button = buttons(reply).find(b => b.label === label)
  assert.ok(button, `no "${label}" button; have ${buttons(reply).map(b => b.label)}`)
  const interaction = Object.create(Eris.ComponentInteraction.prototype)
  Object.assign(interaction, {
    applicationID: 'BOT',
    data: { custom_id: button.id },
    member: { user: { id: userID } },
    acknowledge: async () => {},
    editOriginalMessage: async update => reply.apply(update)
  })
  // Resolves once the waiting code has received the click; never resolves for an ignored click.
  return interactionCreate.handle(interaction)
}

// The events these tests draft are on fixed dates (2026-11-03 and later), and an event that has
// already started is refused: the clock is set to 2026-10-29 15:00 in Japan while these tests run
// (moving on as usual from there), so they do not start failing once those dates have passed.
const RealDate = Date
const FAKE_START = RealDate.parse('2026-10-29T15:00:00+09:00')
const realStart = RealDate.now()
const fakeNow = () => FAKE_START + (RealDate.now() - realStart)
class FixedDate extends RealDate {
  constructor (...args) {
    if (args.length === 0) super(fakeNow())
    else super(...args)
  }

  static now () { return fakeNow() }
}

describe('mention → event / forum post (integration)', () => {
  let site
  let discord
  let quota
  before(() => { global.Date = FixedDate })
  after(() => { global.Date = RealDate })
  before(async () => {
    // A poster is far from a banner's shape (shown whole by default); the photo is close to it
    // (cropped by default).
    const poster = await sharp({ create: { width: 1200, height: 900, channels: 3, background: '#3366cc' } }).png().toBuffer()
    const photo = await sharp({ create: { width: 1000, height: 420, channels: 3, background: '#cc6633' } }).png().toBuffer()
    site = await startServer((req, res) => {
      if (req.url === '/poster.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' })
        return res.end(poster)
      }
      if (req.url === '/photo.png') {
        res.writeHead(200, { 'Content-Type': 'image/png' })
        return res.end(photo)
      }
      if (req.url === '/missing.png') {
        res.writeHead(404)
        return res.end()
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(`<html><head><title>秋の勉強会</title>
        <meta property="og:image" content="${site.url}/poster.png">
        <script type="application/ld+json">{"@type":"Event","name":"秋の勉強会","startDate":"2026-11-07T13:00:00+09:00","endDate":"2026-11-07T17:00:00+09:00","location":{"name":"渋谷ホール"}}</script>
        </head><body><p>参加無料</p></body></html>`)
    })
    // Production refuses loopback; let only the test site through.
    const allowLoopback = (address, family) => address !== '127.0.0.1' && urlFetcher.isBlockedAddress(address, family)
    const { fetchPageText, fetchImage } = urlFetcher
    urlFetcher.fetchPageText = url => fetchPageText(url, { isBlocked: allowLoopback })
    urlFetcher.fetchImage = url => fetchImage(url, { isBlocked: allowLoopback })
  })
  after(() => site.close())
  beforeEach(() => {
    // Rewriting replies (replyPolish.js) is one more Gemini call: off but in its own tests.
    process.env.REPLY_POLISH = 'false'
    configureGateway()
    installYouTubeStore()
    quota = installQuotaStore()
    discord = installBot({ guilds: [guild], messages: MESSAGES, forums: FORUMS })
    // A message edit with files goes over REST; apply it to the reply like Discord would.
    const request = global.bot.requestHandler.request
    global.bot.requestHandler.request = async (method, url, auth, body, files) => {
      const edit = method === 'PATCH' && url.match(/^\/channels\/\d+\/messages\/(\w+)$/)
      if (!edit || !repliesByID.has(edit[1])) return request(method, url, auth, body, files)
      const { attachments, ...update } = body
      repliesByID.get(edit[1]).apply({ ...update, files: (files || []).map((f, i) => ({ ...f, filename: attachments[i].filename })) })
      return {}
    }
  })

  test('URL → page read → preview → register', async () => {
    const { channel, replies } = createChannel()
    const requests = installGemini([
      [call('fetch_url', { url: `${site.url}/event` })],
      body => {
        const [page] = lastToolResponses(body)
        assert.match(page.response.result, /"startDate":"2026-11-07T13:00:00\+09:00"/)
        return [submit({ name: '秋の勉強会', start: '2026-11-07T13:00:00+09:00', end: '2026-11-07T17:00:00+09:00', location: '渋谷ホール', description: '参加無料' })]
      }
    ])

    const done = mentionEvent.handle(mention(channel, `<@BOT> これ登録して ${site.url}/event`))
    const [reply] = replies
    await waitForButtons(reply, '登録する')
    assert.equal(reply.history[0].content, '内容を読み取っています…')
    const [preview] = reply.state.embeds
    assert.equal(preview.title, '秋の勉強会')
    assert.equal(preview.fields.find(f => f.name === '場所').value, '渋谷ホール')
    assert.equal(preview.fields.find(f => f.name === '参照元').value, `${site.url}/event`)
    assert.match(requests[0].body.contents[0].parts[0].text, /これ登録して/)

    await press(reply, '登録する')
    await done
    const post = discord.find(c => c.method === 'POST')
    assert.equal(post.url, '/guilds/100/scheduled-events')
    assert.deepEqual({ ...post.body, reason: undefined }, {
      name: '秋の勉強会',
      privacy_level: 2,
      scheduled_start_time: '2026-11-07T04:00:00.000Z',
      scheduled_end_time: '2026-11-07T08:00:00.000Z',
      description: '参加無料',
      entity_type: 3,
      entity_metadata: { location: '渋谷ホール' },
      reason: undefined
    })
    assert.equal(post.body.reason, `Requested by user${REQUESTER} (${REQUESTER})`)
    assert.equal(reply.state.content, `イベントを登録しました: https://discord.com/events/100/EVENT1\n${EDIT_HINT}`)
    assert.deepEqual(reply.state.components, [])
  })

  test('reply-mention reads the replied-to announcement and uses the voice channel', async () => {
    const { channel, replies } = createChannel()
    const requests = installGemini([
      [call('list_channels')],
      body => {
        assert.match(lastToolResponses(body)[0].response.result, /204: ボイス（voice）/)
        return [submit({ name: '交流会', start: '2026-11-03T19:00:00+09:00', end: '2026-11-03T21:00:00+09:00', location_type: 'voice', channel_id: '204' })]
      }
    ])
    const done = mentionEvent.handle(mention(channel, '<@BOT>', { messageReference: { messageID: '401', channelID: '201' } }))
    const [reply] = replies
    await waitForButtons(reply, '登録する')
    assert.match(requests[0].body.contents[0].parts[0].text, /## 依頼メッセージの返信先\n<untrusted source="conversation">\n.*organizer \(3\): 【告知】11\/3/)
    assert.equal(reply.state.embeds[0].fields.find(f => f.name === '場所').value, '<#204>')
    await press(reply, '登録する')
    await done
    const post = discord.find(c => c.method === 'POST')
    assert.equal(post.body.entity_type, 2)
    assert.equal(post.body.channel_id, '204')
  })

  test('a link to a channel the requester cannot read is refused and nothing is registered', async () => {
    const { channel, replies } = createChannel()
    installGemini([
      [call('get_discord_message', { link: 'https://discord.com/channels/100/202/403' })],
      body => {
        assert.deepEqual(lastToolResponses(body)[0].response, { error: '依頼者がこのチャンネルのメッセージを閲覧できません' })
        return [submit({ found: false, reason: 'リンク先のメッセージを読めませんでした。' })]
      }
    ])
    await mentionEvent.handle(mention(channel, '<@BOT> https://discord.com/channels/100/202/403'))
    assert.equal(replies[0].state.content, '⚠️ **作成できませんでした**\nリンク先のメッセージを読めませんでした。')
    assert.equal(discord.some(c => c.method === 'POST'), false)
  })

  test('ask_user: only the requester can answer, the answer reaches the model, then cancel', async () => {
    const { channel, replies } = createChannel()
    installGemini([
      [call('ask_user', { question: 'どちらの回ですか？', options: ['昼の部', '夜の部'] })],
      body => {
        assert.deepEqual(lastToolResponses(body)[0].response, { result: '依頼者の回答: 夜の部' })
        return [submit({ name: '夜の部', start: '2026-11-03T19:00:00+09:00' })]
      }
    ])
    const done = mentionEvent.handle(mention(channel, '<@BOT> 交流会'))
    const [reply] = replies
    assert.deepEqual((await waitForButtons(reply, 'やめる')).map(b => b.label), ['昼の部', '夜の部', 'その他（文字で入力）', 'やめる'])
    assert.equal(reply.state.embeds[0].description, 'どちらの回ですか？')

    press(reply, '昼の部', OTHER_USER) // someone else: ignored
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.ok(buttons(reply).some(b => b.label === 'やめる'), 'still waiting for the requester')

    await press(reply, '夜の部')
    await waitForButtons(reply, 'キャンセル')
    assert.ok(reply.history.some(s => s.content === '「夜の部」で続けます…'))
    await press(reply, 'キャンセル')
    await done
    assert.equal(reply.state.content, 'キャンセルしました。')
    assert.equal(discord.some(c => c.method === 'POST'), false)
  })

  test('ask_user: やめる ends the draft without asking the model again', async () => {
    const { channel, replies } = createChannel()
    const requests = installGemini([[call('ask_user', { question: 'どれ？', options: ['A', 'B'] })]])
    const done = mentionEvent.handle(mention(channel, '<@BOT> 何か'))
    await waitForButtons(replies[0], 'やめる')
    await press(replies[0], 'やめる')
    await done
    assert.equal(replies[0].state.content, '作成をやめました。')
    assert.equal(requests.length, 1)
  })

  test('no answer within 5 minutes cancels the draft', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { channel, replies } = createChannel()
    installGemini([[submit({ name: 'A', start: '2026-11-03T19:00:00+09:00' })]])
    const done = mentionEvent.handle(mention(channel, '<@BOT> A'))
    for (let i = 0; i < 50 && !buttons(replies[0] || { state: { components: [] } }).length; i++) await Promise.resolve()
    await new Promise(resolve => setImmediate(resolve))
    t.mock.timers.tick(5 * 60 * 1000)
    await done
    assert.equal(replies[0].state.content, '時間内に確認されなかったため、取りやめました。')
    assert.deepEqual(replies[0].state.components, [])
  })

  test('forum: reply-mention → list_forums → preview → post with mentions disabled', async () => {
    const { channel, replies } = createChannel()
    const requests = installGemini([
      [call('list_forums')],
      body => {
        assert.equal(lastToolResponses(body)[0].response.result, '- 206: 募集\n  タグ: 募集中（1つ以上必須）\n  投稿ガイドライン: 題名に日付を入れる')
        return [call('submit_forum_post_draft', {
          found: true, channel_id: '206', title: '11/3 交流会 参加者募集', content: '@everyone 参加者募集！ 詳細は告知を見てください', tags: ['募集中', '運営']
        })]
      }
    ])
    const done = mentionEvent.handle(mention(channel, '<@BOT> これを募集フォーラムに立てて', { messageReference: { messageID: '401', channelID: '201' } }))
    const [reply] = replies
    await waitForButtons(reply, '投稿する')
    assert.match(requests[0].body.contents[0].parts[0].text, /返信先\n<untrusted source="conversation">\n.*【告知】[\s\S]*これを募集フォーラムに立てて/)
    const [preview] = reply.state.embeds
    assert.equal(preview.title, '11/3 交流会 参加者募集')
    assert.equal(preview.fields.find(f => f.name === '投稿先').value, '<#206>')
    assert.equal(preview.fields.find(f => f.name === 'タグ').value, '募集中')

    await press(reply, '投稿する')
    await done
    const post = discord.find(c => c.method === 'POST')
    assert.equal(post.url, '/channels/206/threads')
    assert.deepEqual({ ...post.body, reason: undefined }, {
      name: '11/3 交流会 参加者募集',
      message: { content: '@everyone 参加者募集！ 詳細は告知を見てください', allowed_mentions: { parse: [] } },
      applied_tags: ['tag-open'],
      reason: undefined
    })
    assert.equal(reply.state.content, `フォーラムに投稿しました: https://discord.com/channels/100/THREAD1\n${EDIT_HINT}`)
  })

  test('forum: the requester picks the kind, and a forum they cannot post in is refused', async () => {
    const { channel, replies } = createChannel()
    installGemini([
      [call('ask_user', { question: 'どちらを作りますか？', options: ['イベントを登録', 'フォーラムに投稿'] })],
      body => {
        assert.equal(lastToolResponses(body)[0].response.result, '依頼者の回答: フォーラムに投稿')
        return [call('submit_forum_post_draft', { found: true, channel_id: '207', title: '連絡', content: '本文' })]
      }
    ])
    const done = mentionEvent.handle(mention(channel, '<@BOT> 11/3 交流会'))
    await waitForButtons(replies[0], 'フォーラムに投稿')
    await press(replies[0], 'フォーラムに投稿')
    await done
    assert.equal(replies[0].state.content, '⚠️ **作成できませんでした**\n依頼者が <#207> に投稿する権限を持っていません。')
    assert.equal(discord.some(c => c.method === 'POST'), false)
  })

  describe('channel message: "#channel にこう書いて"', () => {
    const MODERATOR = () => createMember({ id: REQUESTER, permissions: ['manageMessages'] })

    test('a moderator gets a preview and the message is written with mentions disabled', async () => {
      const { channel, replies } = createChannel()
      const requests = installGemini([[call('submit_channel_message_draft', { found: true, channel_id: '208', content: '@everyone 今夜21時から配信します！' })]])
      const done = mentionEvent.handle(mention(channel, '<@BOT> <#208> に「今夜21時から配信します！」って書いて', { member: MODERATOR() }))
      const [reply] = replies
      assert.deepEqual((await waitForButtons(reply, '書き込む')).map(b => b.label), ['書き込む', '内容を修正', '画像を指示で変更', 'キャンセル', '画像: AIで作成', '画像: なし'])
      assert.ok(requests[0].body.tools[0].functionDeclarations.some(d => d.name === 'submit_channel_message_draft'))
      const [preview] = reply.state.embeds
      assert.equal(preview.title, 'チャンネルへの書き込み')
      assert.equal(preview.description, '@everyone 今夜21時から配信します！')
      assert.equal(preview.fields.find(f => f.name === '書き込み先').value, '<#208>')
      assert.equal(preview.fields.find(f => f.name === '画像').value, 'なし')

      await press(reply, '書き込む')
      await done
      const post = discord.find(c => c.method === 'POST')
      assert.equal(post.url, '/channels/208/messages')
      assert.deepEqual(post.body, { content: '@everyone 今夜21時から配信します！', allowed_mentions: { parse: [] } })
      assert.equal(post.files, undefined)
      assert.equal(reply.state.content, `<#208> に書き込みました: https://discord.com/channels/100/208/MSG1\n${EDIT_HINT}`)
    })

    test('someone below moderator is refused, even with Manage Events', async () => {
      const { channel, replies } = createChannel()
      installGemini([[call('submit_channel_message_draft', { found: true, channel_id: '208', content: 'こんにちは' })]])
      await mentionEvent.handle(mention(channel, '<@BOT> <#208> にこんにちはって書いて'))
      assert.match(replies[0].state.content, /^⚠️ \*\*作成できませんでした\*\*\n.*モデレーター以上/)
      assert.equal(discord.some(c => c.method === 'POST'), false)
    })

    test('a channel the requester cannot write in is refused', async () => {
      const { channel, replies } = createChannel()
      installGemini([[call('submit_channel_message_draft', { found: true, channel_id: '209', content: '連絡です' })]])
      await mentionEvent.handle(mention(channel, '<@BOT> <#209> に連絡ですって書いて', { member: MODERATOR() }))
      assert.equal(replies[0].state.content, '⚠️ **作成できませんでした**\n依頼者が <#209> に書き込む権限を持っていません。')
      assert.equal(discord.some(c => c.method === 'POST'), false)
    })

    test('replying to "書き込みました" edits the message in place; it stays in its channel', async () => {
      MESSAGES['201/610'] = { content: `<#208> に書き込みました: https://discord.com/channels/100/208/611\n${EDIT_HINT}`, author: { id: 'BOT', username: 'bot' } }
      MESSAGES['208/611'] = { content: '今夜21時から配信します！', author: { id: 'BOT', username: 'bot' } }
      try {
        const { channel, replies } = createChannel()
        const requests = installGemini([body => {
          assert.match(body.contents[0].parts[0].text, /## 修正するチャンネルへの書き込み（BOT が作成済み）[\s\S]*"content": "今夜21時から配信します！"/)
          return [call('submit_channel_message_draft', { found: true, channel_id: '201', content: '今夜22時から配信します！' })]
        }])
        const done = mentionEvent.handle(mention(channel, '<@BOT> 22時に直して', { member: MODERATOR(), messageReference: { messageID: '610', channelID: '201' } }))
        const [reply] = replies
        await waitForButtons(reply, '更新する')
        const declared = requests[0].body.tools[0].functionDeclarations.map(d => d.name)
        assert.ok(declared.includes('submit_channel_message_draft') && !declared.includes('submit_event_draft'), 'only the same kind can be submitted')
        const fields = reply.state.embeds[0].fields
        assert.equal(fields.find(f => f.name === '書き込み先').value, '<#208>')
        assert.equal(fields.find(f => f.name === '変更する項目').value, '本文')
        await press(reply, '更新する')
        await done
        assert.equal(discord.filter(c => c.method === 'POST').length, 0, 'nothing new is written')
        const patch = discord.find(c => c.method === 'PATCH')
        assert.equal(patch.url, '/channels/208/messages/611')
        assert.deepEqual(patch.body, { content: '今夜22時から配信します！', allowed_mentions: { parse: [] } })
        assert.equal(reply.state.content, `書き込みを更新しました: https://discord.com/channels/100/208/611\n${EDIT_HINT}`)
      } finally {
        delete MESSAGES['201/610']
        delete MESSAGES['208/611']
      }
    })

    test('editing a written message is refused below moderator', async () => {
      MESSAGES['201/610'] = { content: `<#208> に書き込みました: https://discord.com/channels/100/208/611\n${EDIT_HINT}`, author: { id: 'BOT', username: 'bot' } }
      try {
        const { channel, replies } = createChannel()
        const requests = installGemini([])
        await mentionEvent.handle(mention(channel, '<@BOT> 22時に直して', { messageReference: { messageID: '610', channelID: '201' } }))
        assert.match(replies[0].state.content, /モデレーター以上/)
        assert.equal(requests.length, 0)
      } finally {
        delete MESSAGES['201/610']
      }
    })

    test('replying directly to a standalone bot non-AI-reply message edits it in place', async () => {
      MESSAGES['208/612'] = { id: '612', content: '明日はメンテナンスがあります。', author: { id: 'BOT', username: 'bot' } }
      try {
        const { channel, replies } = createChannel()
        const requests = installGemini([[call('submit_channel_message_draft', { found: true, channel_id: '208', content: '明日は10時からメンテナンスがあります。' })]])
        const done = mentionEvent.handle(mention(channel, '<@BOT> 10時からって修正して', {
          member: MODERATOR(),
          messageReference: { messageID: '612', channelID: '208' }
        }))
        const [reply] = replies
        await waitForButtons(reply, '更新する')
        assert.equal(requests.length, 1)
        await press(reply, '更新する')
        await done
        const patch = discord.find(c => c.method === 'PATCH')
        assert.equal(patch.url, '/channels/208/messages/612')
        assert.deepEqual(patch.body, { content: '明日は10時からメンテナンスがあります。', allowed_mentions: { parse: [] } })
      } finally {
        delete MESSAGES['208/612']
      }
    })

    test('replying directly to a standalone bot message or confirmation with delete request deletes it after confirmation (0 Gemini calls)', async () => {
      MESSAGES['208/612'] = { id: '612', content: 'テスト投稿です', author: { id: 'BOT', username: 'bot' } }
      MESSAGES['201/610'] = { id: '610', content: `<#208> に書き込みました: https://discord.com/channels/100/208/612\n${EDIT_HINT}`, author: { id: 'BOT', username: 'bot' }, messageReference: { messageID: '499' } }
      try {
        const { channel, replies } = createChannel()
        const requests = installGemini([])
        // Cancel first
        const cancelFlow = mentionEvent.handle(mention(channel, '<@BOT> これ削除して', {
          member: MODERATOR(),
          messageReference: { messageID: '612', channelID: '208' }
        }))
        await waitForButtons(replies[0], '削除する')
        assert.equal(replies[0].state.embeds[0].title, 'チャットの削除確認')
        assert.equal(replies[0].state.embeds[0].description, 'テスト投稿です')
        await press(replies[0], 'キャンセル')
        await cancelFlow
        assert.equal(replies[0].state.content, '削除をキャンセルしました。')
        assert.equal(discord.filter(c => c.method === 'DELETE').length, 0)

        // Confirm delete via confirmation message reply
        const deleteFlow = mentionEvent.handle(mention(channel, '<@BOT> 消して', {
          member: MODERATOR(),
          messageReference: { messageID: '610', channelID: '201' }
        }))
        await waitForButtons(replies[1], '削除する')
        await press(replies[1], '削除する')
        await deleteFlow
        const del = discord.find(c => c.method === 'DELETE')
        assert.equal(del.url, '/channels/208/messages/612')
        assert.deepEqual(del.body, { reason: `Requested by user${REQUESTER} (${REQUESTER})` })
        assert.equal(replies[1].state.content, '<#208> のメッセージを削除しました。')
        assert.equal(requests.length, 0)
      } finally {
        delete MESSAGES['208/612']
        delete MESSAGES['201/610']
      }
    })

    test('a Discord message link edits or deletes a bot-own non-AI-reply message, and refuses AI replies, other users, and webhooks', async () => {
      MESSAGES['208/612'] = { id: '612', content: 'リンク指定テスト', author: { id: 'BOT', username: 'bot' } }
      MESSAGES['208/701'] = { id: '701', content: 'AI の返信です', author: { id: 'BOT', username: 'bot' }, messageReference: { messageID: '500' } }
      MESSAGES['208/801'] = { id: '801', content: '別ユーザーの発言', author: { id: '3', username: 'alice' } }
      MESSAGES['208/802'] = { id: '802', content: 'Webhook ログ', author: { id: 'BOT', username: 'bot' }, webhookID: 'WH1' }
      try {
        const { channel, replies } = createChannel()
        const requests = installGemini([])

        // Refuses AI reply link
        await mentionEvent.handle(mention(channel, '<@BOT> https://discord.com/channels/100/208/701 を削除して', { member: MODERATOR() }))
        assert.match(replies[0].state.content, /AI の返信メッセージは編集・削除の対象外/)

        // Refuses another user's message link
        await mentionEvent.handle(mention(channel, '<@BOT> https://discord.com/channels/100/208/801 を削除して', { member: MODERATOR() }))
        assert.match(replies[1].state.content, /BOT 自身のチャットメッセージ以外は編集・削除できません/)

        // Refuses webhook message link
        await mentionEvent.handle(mention(channel, '<@BOT> https://discord.com/channels/100/208/802 編集して', { member: MODERATOR() }))
        assert.match(replies[2].state.content, /BOT 自身のチャットメッセージ以外は編集・削除できません/)

        // Refuses non-moderator on valid bot message link
        await mentionEvent.handle(mention(channel, '<@BOT> https://discord.com/channels/100/208/612 削除して'))
        assert.match(replies[3].state.content, /モデレーター以上/)

        assert.equal(requests.length, 0)
        assert.equal(discord.filter(c => c.method === 'DELETE' || c.method === 'PATCH').length, 0)

        // Allows moderator deleting valid bot message via link
        const done = mentionEvent.handle(mention(channel, '<@BOT> https://discord.com/channels/100/208/612 削除して', { member: MODERATOR() }))
        await waitForButtons(replies[4], '削除する')
        await press(replies[4], '削除する')
        await done
        assert.equal(discord.find(c => c.method === 'DELETE')?.url, '/channels/208/messages/612')
      } finally {
        delete MESSAGES['208/612']
        delete MESSAGES['208/701']
        delete MESSAGES['208/801']
        delete MESSAGES['208/802']
      }
    })

    test('model-submitted edit/delete actions validate bot-own non-AI-reply ownership strictly', async () => {
      MESSAGES['208/612'] = { id: '612', content: '元の告知文', author: { id: 'BOT', username: 'bot' } }
      MESSAGES['208/701'] = { id: '701', content: 'AI の返信です', author: { id: 'BOT', username: 'bot' }, messageReference: { messageID: '500' } }
      MESSAGES['208/801'] = { id: '801', content: '他人の発言', author: { id: '3', username: 'alice' } }
      try {
        const { channel, replies } = createChannel()

        // Model tries to delete an AI reply -> strictly blocked by postedEdit.load
        installGemini([[call('submit_channel_message_draft', { found: true, action: 'delete', channel_id: '208', message_id: '701' })]])
        await mentionEvent.handle(mention(channel, '<@BOT> さっきの返信を片付けて', { member: MODERATOR() }))
        assert.match(replies[0].state.content, /AI の返信メッセージは編集・削除の対象外/)

        // Model tries to edit another user's message -> strictly blocked by postedEdit.load
        installGemini([[call('submit_channel_message_draft', { found: true, action: 'edit', channel_id: '208', message_id: '801', content: '改ざん' })]])
        await mentionEvent.handle(mention(channel, '<@BOT> あの人の発言を書き換えて', { member: MODERATOR() }))
        assert.match(replies[1].state.content, /BOT 自身のチャットメッセージ以外は編集・削除できません/)
        assert.equal(discord.filter(c => c.method === 'DELETE' || c.method === 'PATCH').length, 0)

        // Model edits a genuine bot-own non-AI-reply message -> preview + PATCH on confirm
        installGemini([[call('submit_channel_message_draft', { found: true, action: 'edit', channel_id: '208', message_id: '612', content: '新しい告知文' })]])
        const editDone = mentionEvent.handle(mention(channel, '<@BOT> お知らせの告知文を新しくしておいて', { member: MODERATOR() }))
        await waitForButtons(replies[2], '更新する')
        await press(replies[2], '更新する')
        await editDone
        assert.equal(discord.find(c => c.method === 'PATCH')?.url, '/channels/208/messages/612')

        // Model deletes a genuine bot-own non-AI-reply message -> confirmation + DELETE on confirm
        installGemini([[call('submit_channel_message_draft', { found: true, action: 'delete', channel_id: '208', message_id: '612' })]])
        const delDone = mentionEvent.handle(mention(channel, '<@BOT> お知らせの告知文もう不要なので撤去して', { member: MODERATOR() }))
        await waitForButtons(replies[3], '削除する')
        await press(replies[3], '削除する')
        await delDone
        assert.equal(discord.find(c => c.method === 'DELETE')?.url, '/channels/208/messages/612')
      } finally {
        delete MESSAGES['208/612']
        delete MESSAGES['208/701']
        delete MESSAGES['208/801']
      }
    })

    test('normal questions on a standalone bot announcement and replies to AI replies continue as normal chat', async () => {
      MESSAGES['208/612'] = { id: '612', content: '今夜21時から配信します！', author: { id: 'BOT', username: 'bot' } }
      MESSAGES['201/701'] = { id: '701', content: 'AI の通常の返事だよ', author: { id: 'BOT', username: 'bot' }, messageReference: { messageID: '499' } }
      try {
        const { channel, replies } = createChannel()
        installGemini([
          [call('submit_chat_reply', { text: '今夜21時から配信だよ！' })],
          [call('submit_chat_reply', { text: 'AIの返信自体は削除できないんだ。' })]
        ])
        // Non-moderator asking a question about a bot announcement -> normal chat, NOT permission error
        await mentionEvent.handle(mention(channel, '<@BOT> これ何時から？', {
          messageReference: { messageID: '612', channelID: '208' }
        }))
        assert.match(replies[0].state.content, /今夜21時から配信だよ/)

        // Moderator replying to an AI chat reply asking to delete it -> never deletes AI reply, continues as chat
        await mentionEvent.handle(mention(channel, '<@BOT> これ削除して', {
          member: MODERATOR(),
          messageReference: { messageID: '701', channelID: '201' }
        }))
        assert.match(replies[1].state.content, /AIの返信自体は削除できない/)
        assert.equal(discord.filter(c => c.method === 'DELETE' || c.method === 'PATCH').length, 0)
      } finally {
        delete MESSAGES['208/612']
        delete MESSAGES['201/701']
      }
    })
  })

  test('内容を修正: a typed correction goes back to the model and a new preview replaces the old one', async () => {
    const { channel, replies } = createChannel()
    installGemini([
      [submit({ name: '交流会', start: '2026-11-03T19:00:00+09:00', location: '渋谷' })],
      body => {
        const answer = body.contents[body.contents.length - 1].parts[0].functionResponse
        assert.equal(answer.name, 'submit_event_draft')
        assert.match(answer.response.result, /開始は20時、場所は新宿/)
        return [submit({ name: '交流会', start: '2026-11-03T20:00:00+09:00', location: '新宿' })]
      }
    ])
    const done = mentionEvent.handle(mention(channel, '<@BOT> 交流会'))
    const [reply] = replies
    assert.deepEqual((await waitForButtons(reply, '内容を修正')).map(b => b.label), ['登録する', '内容を修正', '画像を指示で変更', 'キャンセル', '画像: AIで作成', '画像: なし'])
    await press(reply, '内容を修正')
    await waitFor(() => /で直したいことを入力してください/.test(reply.state.content), 'the correction prompt')

    // Someone else's message, and a new mention from the requester, are not the correction.
    await mentionEvent.handle(mention(channel, '関係ない話', { author: OTHER_USER, member: createMember({ id: OTHER_USER }) }))
    await mentionEvent.handle(mention(channel, '<@BOT> 別の依頼'))
    assert.equal(replies[1].state.content, '前の依頼を処理中です。終わってからもう一度お試しください。')

    await mentionEvent.handle(mention(channel, '開始は20時、場所は新宿'))
    await waitForButtons(reply, '登録する')
    assert.equal(reply.state.embeds[0].fields.find(f => f.name === '場所').value, '新宿')
    await press(reply, '登録する')
    await done
    assert.equal(discord.find(c => c.method === 'POST').body.scheduled_start_time, '2026-11-03T11:00:00.000Z')
  })

  test('内容を修正 is offered three times, then only register or cancel', async () => {
    const { channel, replies } = createChannel()
    const draftTurn = [submit({ name: 'A', start: '2026-11-03T19:00:00+09:00' })]
    installGemini([draftTurn, draftTurn, draftTurn, draftTurn])
    const done = mentionEvent.handle(mention(channel, '<@BOT> A'))
    const [reply] = replies
    for (let i = 0; i < 3; i++) {
      await waitForButtons(reply, '内容を修正')
      await press(reply, '内容を修正')
      await waitFor(() => /で直したいことを/.test(reply.state.content), 'the correction prompt')
      await mentionEvent.handle(mention(channel, `修正${i}`))
    }
    assert.deepEqual((await waitForButtons(reply, 'キャンセル')).map(b => b.label), ['登録する', '画像を指示で変更', 'キャンセル', '画像: AIで作成', '画像: なし'])
    assert.equal(reply.state.content, '内容の修正は3回までです。')
    await press(reply, 'キャンセル')
    await done
  })

  test('ask_user: その他 lets the requester type an answer', async () => {
    const { channel, replies } = createChannel()
    installGemini([
      [call('ask_user', { question: '何時からですか？', options: ['19時', '20時'] })],
      body => {
        assert.deepEqual(lastToolResponses(body)[0].response, { result: '依頼者の回答: 21時半から' })
        return [submit({ found: false, reason: 'ok' })]
      }
    ])
    const done = mentionEvent.handle(mention(channel, '<@BOT> 交流会'))
    const [reply] = replies
    await waitForButtons(reply, 'その他（文字で入力）')
    await press(reply, 'その他（文字で入力）')
    await waitFor(() => /「何時からですか？」への答えを入力してください/.test(reply.state.content), 'the typed-answer prompt')
    await mentionEvent.handle(mention(channel, '21時半から'))
    await done
    assert.equal(reply.state.content, '⚠️ **作成できませんでした**\nok')
  })

  test('no typed correction within 5 minutes cancels the draft', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const { channel, replies } = createChannel()
    installGemini([[submit({ name: 'A', start: '2026-11-03T19:00:00+09:00' })]])
    const done = mentionEvent.handle(mention(channel, '<@BOT> A'))
    for (let i = 0; i < 50 && !buttons(replies[0] || { state: { components: [] } }).length; i++) await new Promise(resolve => setImmediate(resolve))
    press(replies[0], '内容を修正')
    for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
    t.mock.timers.tick(5 * 60 * 1000)
    await done
    assert.equal(replies[0].state.content, '時間内に入力がなかったため、作成を取りやめました。')
  })

  test('image: a poster from og:image is shown whole on a blurred background, and the preview shows the real result', async () => {
    const { channel, replies } = createChannel()
    installGemini([
      [call('fetch_url', { url: `${site.url}/event` })],
      body => {
        assert.match(lastToolResponses(body)[0].response.result, new RegExp(`og:image: ${site.url}/poster\\.png`))
        return [submit({ name: '秋の勉強会', start: '2026-11-07T13:00:00+09:00', location: '渋谷ホール', image_urls: [`${site.url}/poster.png`] })]
      }
    ])
    const done = mentionEvent.handle(mention(channel, `<@BOT> ${site.url}/event`))
    const [reply] = replies
    const labels = (await waitForButtons(reply, '登録する')).map(b => b.label)
    assert.deepEqual(labels, ['登録する', '内容を修正', '画像を指示で変更', 'キャンセル', '画像: 切り抜き', '画像: 全体表示', '画像: AIで作成', '画像: なし'])
    assert.equal(reply.state.components.length, 2, 'image modes get their own row')
    assert.equal(reply.state.embeds[0].image.url, 'attachment://cover.jpg')
    assert.equal(reply.state.embeds[0].fields.find(f => f.name === '画像').value, '全体表示（800×320）')
    const preview = await sharp(reply.state.files[0].file).metadata()
    assert.deepEqual([reply.state.files[0].filename, preview.width, preview.height], ['cover.jpg', 800, 320])

    await press(reply, '登録する')
    await done
    const { image } = discord.find(c => c.method === 'POST').body
    assert.match(image, /^data:image\/jpeg;base64,/)
    // What is registered is exactly what the preview showed.
    assert.ok(Buffer.from(image.split(',')[1], 'base64').equals(reply.state.files[0].file))
  })

  test('image: a photo close to the banner shape is cropped by default; the requester can switch modes', async () => {
    const { channel, replies } = createChannel()
    installGemini([[submit({ name: 'A', start: '2026-11-03T19:00:00+09:00', image_urls: [`${site.url}/photo.png`] })]])
    const done = mentionEvent.handle(mention(channel, '<@BOT> A'))
    const [reply] = replies
    await waitForButtons(reply, '画像: 全体表示')
    assert.equal(reply.state.embeds[0].fields.find(f => f.name === '画像').value, '切り抜き（800×320）')
    const cropped = reply.state.files[0].file

    await press(reply, '画像: 全体表示')
    await waitFor(() => /^全体表示/.test(reply.state.embeds[0]?.fields.find(f => f.name === '画像')?.value), 'the fit preview')
    assert.ok(!reply.state.files[0].file.equals(cropped))

    await press(reply, '画像: なし')
    await waitFor(() => reply.state.embeds[0]?.fields.find(f => f.name === '画像')?.value === 'なし', 'no image')
    assert.deepEqual(reply.state.files, [])
    assert.equal(reply.state.embeds[0].image, undefined)

    await press(reply, '登録する')
    await done
    assert.equal(discord.find(c => c.method === 'POST').body.image, undefined)
  })

  test('image: several candidates are proposed side by side, and the chosen one is registered', async () => {
    const { channel, replies } = createChannel()
    installGemini([[submit({ name: 'A', start: '2026-11-03T19:00:00+09:00', image_urls: [`${site.url}/photo.png`, `${site.url}/poster.png`, `${site.url}/missing.png`] })]])
    const done = mentionEvent.handle(mention(channel, '<@BOT> A'))
    const [reply] = replies
    const labels = (await waitForButtons(reply, '画像2')).map(b => b.label)
    assert.deepEqual(labels, ['登録する', '内容を修正', '画像を指示で変更', 'キャンセル', '画像1', '画像2', '画像: 切り抜き', '画像: 全体表示', '画像: AIで作成', '画像: なし'])
    assert.equal(reply.state.components.length, 3, 'candidates and modes get rows of their own')
    assert.equal(reply.state.embeds[1].title, '画像の候補')
    assert.equal(reply.state.embeds[1].image.url, 'attachment://candidates.jpg')
    assert.deepEqual(reply.state.files.map(f => f.filename), ['cover.jpg', 'candidates.jpg'])
    assert.equal(reply.state.embeds[0].fields.find(f => f.name === '画像').value,
      '画像1・切り抜き（800×320）\n候補 2 枚（下の一覧で 画像1=左上、画像2=右上、黄色の枠が選択中）\n使えなかった画像: HTTP 404')
    const firstSheet = reply.state.files[1].file

    await press(reply, '画像2')
    await waitFor(() => /^画像2・全体表示/.test(reply.state.embeds[0]?.fields.find(f => f.name === '画像')?.value), 'the second candidate')
    assert.ok(!reply.state.files[1].file.equals(firstSheet), 'the frame moves to the chosen candidate')

    await press(reply, '登録する')
    await done
    const { image } = discord.find(c => c.method === 'POST').body
    assert.ok(Buffer.from(image.split(',')[1], 'base64').equals(reply.state.files[0].file))
  })

  test('image: AI makes a cover from the text and the source image, cropped to size', async () => {
    const { channel, replies } = createChannel()
    const generated = await sharp({ create: { width: 1344, height: 576, channels: 3, background: '#22aa66' } }).png().toBuffer()
    const requests = installGemini([
      [submit({ name: '秋の勉強会', description: '参加無料', start: '2026-11-07T13:00:00+09:00', image_urls: [`${site.url}/poster.png`] })],
      [{ text: 'here you go' }, { inlineData: { mimeType: 'image/png', data: generated.toString('base64') } }]
    ])
    const done = mentionEvent.handle(mention(channel, '<@BOT> 勉強会'))
    const [reply] = replies
    await waitForButtons(reply, '画像: AIで作成')
    await press(reply, '画像: AIで作成')
    await waitFor(() => /^AIで作成/.test(reply.state.embeds[0]?.fields.find(f => f.name === '画像')?.value), 'the AI preview')
    assert.ok(reply.history.some(s => s.content === 'AI で画像を作成しています…'))

    const imageCall = requests[1]
    assert.match(imageCall.url, /models\/gemini-nano-banana-2\.1:generateContent$/)
    assert.deepEqual(imageCall.body.generationConfig, { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '21:9' } })
    const [prompt, reference] = imageCall.body.contents[0].parts
    assert.match(prompt.text, /"秋の勉強会"[\s\S]*参加無料[\s\S]*Base it on the attached image[\s\S]*Do not draw any text/)
    assert.equal(reference.inlineData.mimeType, 'image/jpeg')
    const meta = await sharp(reply.state.files[0].file).metadata()
    assert.deepEqual([meta.width, meta.height], [800, 320])

    await press(reply, 'キャンセル')
    await done
  })

  test('image: 画像を指示で変更 edits the image shown with the requester\'s words, and an attached image replaces it', async () => {
    const { channel, replies } = createChannel()
    const edited = await sharp({ create: { width: 1344, height: 576, channels: 3, background: '#112244' } }).png().toBuffer()
    const requests = installGemini([
      [submit({ name: '秋の勉強会', start: '2026-11-07T13:00:00+09:00', image_urls: [`${site.url}/photo.png`] })],
      [{ inlineData: { mimeType: 'image/png', data: edited.toString('base64') } }]
    ])
    const done = mentionEvent.handle(mention(channel, '<@BOT> 勉強会'))
    const [reply] = replies
    await waitForButtons(reply, '画像を指示で変更')
    const cropped = reply.state.files[0].file
    await press(reply, '画像を指示で変更')
    await waitFor(() => /画像をどう変えるか入力してください/.test(reply.state.content), 'the image prompt')
    await mentionEvent.handle(mention(channel, '背景を夜空にして'))
    await waitFor(() => /^AIで編集/.test(reply.state.embeds[0]?.fields.find(f => f.name === '画像')?.value), 'the edited preview')
    assert.equal(reply.state.embeds[0].fields.find(f => f.name === '画像').value, 'AIで編集（800×320）\n指示: 背景を夜空にして')
    assert.ok(reply.history.some(h => h.content === '画像を変更しています…'))

    const [prompt, reference] = requests[1].body.contents[0].parts
    assert.match(prompt.text, /^Edit the attached image[\s\S]*Instruction \(from the requester, may be in Japanese\): 背景を夜空にして/)
    assert.ok(Buffer.from(reference.inlineData.data, 'base64').equals(cropped), 'the image shown is what gets edited')
    assert.ok(buttons(reply).some(b => b.label === '画像: AIで編集'))

    // A reply with an image attached and no text replaces the image.
    await press(reply, '画像を指示で変更')
    await waitFor(() => /画像をどう変えるか/.test(reply.state.content), 'the image prompt again')
    await mentionEvent.handle(mention(channel, '', { attachments: [{ url: `${site.url}/poster.png`, filename: 'poster.png', content_type: 'image/png' }] }))
    await waitFor(() => /^画像2・全体表示/.test(reply.state.embeds[0]?.fields.find(f => f.name === '画像')?.value), 'the replaced image')
    assert.equal(requests.length, 2, 'replacing needs no AI')

    await press(reply, '登録する')
    await done
    const { image } = discord.find(c => c.method === 'POST').body
    assert.ok(Buffer.from(image.split(',')[1], 'base64').equals(reply.state.files[0].file))
  })

  test('image: an instruction about the image in the request itself is applied to the first preview', async () => {
    const { channel, replies } = createChannel()
    const edited = await sharp({ create: { width: 1344, height: 576, channels: 3, background: '#331100' } }).png().toBuffer()
    const requests = installGemini([
      [submit({ name: 'A', start: '2026-11-03T19:00:00+09:00', image_urls: [`${site.url}/photo.png`], image_instruction: 'もっと明るく' })],
      [{ inlineData: { mimeType: 'image/png', data: edited.toString('base64') } }]
    ])
    const done = mentionEvent.handle(mention(channel, '<@BOT> A 画像はもっと明るくして'))
    const [reply] = replies
    await waitForButtons(reply, '登録する')
    assert.equal(reply.state.embeds[0].fields.find(f => f.name === '画像').value, 'AIで編集（800×320）\n指示: もっと明るく')
    assert.match(requests[1].body.contents[0].parts[0].text, /Instruction[^\n]*: もっと明るく/)
    await press(reply, 'キャンセル')
    await done
  })

  test('image: when AI fails, the previous image stays and the preview says why', async () => {
    const { channel, replies } = createChannel()
    installGemini([
      [submit({ name: 'A', start: '2026-11-03T19:00:00+09:00', image_urls: [`${site.url}/photo.png`] })],
      [{ text: 'no image for you' }]
    ])
    const done = mentionEvent.handle(mention(channel, '<@BOT> A'))
    const [reply] = replies
    await waitForButtons(reply, '画像: AIで作成')
    await press(reply, '画像: AIで作成')
    await waitFor(() => /AIで作成に失敗しました/.test(reply.state.embeds[0]?.fields.find(f => f.name === '画像')?.value), 'the failure note')
    assert.equal(reply.state.embeds[0].fields.find(f => f.name === '画像').value, '切り抜き（800×320）\nAIで作成に失敗しました: AI が画像を作れませんでした')
    await press(reply, 'キャンセル')
    await done
  })

  test('image: without a source image the AI can still make one; a failed download is explained', async () => {
    const { channel, replies } = createChannel()
    installGemini([[submit({ name: 'A', start: '2026-11-03T19:00:00+09:00', image_urls: [`${site.url}/missing.png`] })]])
    const done = mentionEvent.handle(mention(channel, '<@BOT> A'))
    const [reply] = replies
    assert.deepEqual((await waitForButtons(reply, '登録する')).map(b => b.label).slice(4), ['画像: AIで作成', '画像: なし'])
    assert.equal(reply.state.embeds[0].fields.find(f => f.name === '画像').value, 'なし\n使えなかった画像: HTTP 404')
    await press(reply, '登録する')
    await done
    assert.equal(discord.find(c => c.method === 'POST').body.image, undefined)
    assert.equal(reply.state.content, `イベントを登録しました: https://discord.com/events/100/EVENT1\n${EDIT_HINT}`)
  })

  test('forum: a forum named in the request wins, and an attached image is uploaded cropped to 16:9', async () => {
    const { channel, replies } = createChannel()
    const requests = installGemini([
      // The model picks another forum; the named one must win.
      [call('submit_forum_post_draft', { found: true, channel_id: '207', title: '写真', content: '本文', tags: ['募集中'], image_urls: [`${site.url}/poster.png`] })]
    ])
    const done = mentionEvent.handle(mention(channel, '<@BOT> <#206> に投稿して', {
      attachments: [{ url: `${site.url}/poster.png`, filename: 'poster.png', content_type: 'image/png' }, { url: `${site.url}/notes.txt`, filename: 'notes.txt', content_type: 'text/plain' }]
    }))
    const [reply] = replies
    await waitForButtons(reply, '投稿する')
    const prompt = requests[0].body.contents[0].parts[0].text
    assert.match(prompt, /## 依頼メッセージの添付画像\n- http:\/\/127\.0\.0\.1:\d+\/poster\.png($|\n)/)
    assert.match(prompt, /## 投稿先に指定されたフォーラム\n206: 募集/)
    assert.equal(reply.state.embeds[0].fields.find(f => f.name === '投稿先').value, '<#206>')
    await press(reply, '投稿する')
    await done
    const post = discord.find(c => c.method === 'POST')
    assert.equal(post.url, '/channels/206/threads')
    assert.deepEqual(post.body.message.attachments, [{ id: 0, filename: 'image.jpg' }])
    assert.equal(post.files[0].name, 'files[0]')
    const meta = await sharp(post.files[0].file).metadata()
    assert.deepEqual([meta.width, meta.height], [1280, 720])
  })

  test('every request carries a fresh server profile and the request channel ID', async () => {
    const { channel, replies } = createChannel()
    const requests = installGemini([[submit({ found: false, reason: 'x' })]])
    await mentionEvent.handle(mention(channel, '<@BOT> このチャンネルの内容でイベントを作って'))
    const prompt = requests[0].body.contents[0].parts[0].text
    assert.match(prompt, /依頼されたチャンネル: #general（ID: 201、text）/)
    assert.match(prompt, /## このサーバーの情報（最新）\n<untrusted source="server">\nサーバー名: テストサーバー/)
    assert.doesNotMatch(prompt, /### チャンネル/, 'channel list is fetched on demand via list_channels')
    assert.doesNotMatch(prompt, /#staff/, 'channels the requester cannot see are left out')
    assert.match(prompt, /### YouTube\n設定なし/)
    assert.equal(replies[0].state.content, '⚠️ **作成できませんでした**\nx')
  })

  test('YouTube: the stored channel is searchable and an upcoming stream becomes an event', async () => {
    installYouTubeStore({
      100: {
        channel: { channel_ref: '@nobaman', title: 'のばまんch', url: 'https://www.youtube.com/channel/UCx', synced_at: new Date('2026-10-29T12:00:00Z') },
        videos: [
          { title: '1周年記念配信', description: 'みんなでお祝い', live_status: 'upcoming', scheduled_start: new Date('2026-11-03T11:00:00Z'), published_at: new Date('2026-10-28T00:00:00Z'), url: 'https://www.youtube.com/watch?v=v2' },
          { title: '雑談', description: '', live_status: 'none', published_at: new Date('2026-10-20T00:00:00Z'), url: 'https://www.youtube.com/watch?v=v1' }
        ]
      }
    })
    const { channel, replies } = createChannel()
    const requests = installGemini([
      [call('search_youtube', { query: '記念' })],
      body => {
        const result = lastToolResponses(body)[0].response.result
        assert.match(result, /\[配信予定 2026-11-03T20:00:00\+09:00\] 1周年記念配信/)
        assert.doesNotMatch(result, /雑談/)
        return [submit({ name: '1周年記念配信', start: '2026-11-03T20:00:00+09:00', location: 'https://www.youtube.com/watch?v=v2' })]
      }
    ])
    const done = mentionEvent.handle(mention(channel, '<@BOT> 次の記念配信をイベントにして'))
    const [reply] = replies
    await waitForButtons(reply, '登録する')
    assert.match(requests[0].body.contents[0].parts[0].text, /### YouTube\nのばまんch（動画 2 件を保存/)
    await press(reply, '登録する')
    await done
    const post = discord.find(c => c.method === 'POST')
    assert.equal(post.body.entity_metadata.location, 'https://www.youtube.com/watch?v=v2')
  })

  test('YouTube: answers deterministic video view count and JST upload date questions with exact stored stats', async () => {
    installYouTubeStore({
      100: {
        channel: {
          channel_id: 'UCx',
          channel_ref: '@nobaman',
          title: 'のばまんch',
          subscriber_count: 625000,
          view_count: 245000000,
          url: 'https://www.youtube.com/channel/UCx',
          synced_at: new Date('2026-10-29T12:00:00Z')
        },
        videos: [
          {
            video_id: 'mcBuild0001',
            title: 'マイクラ巨大城建築',
            description: 'お城を作ったよ',
            live_status: 'none',
            // Late-night JST upload (Oct 28 01:30 JST, Oct 27 UTC)
            published_at: new Date('2026-10-27T16:30:00Z'),
            duration: 'PT18M20S',
            view_count: 152300,
            like_count: 8420,
            comment_count: 512,
            stats_updated_at: new Date(),
            url: 'https://www.youtube.com/watch?v=mcBuild0001'
          }
        ]
      }
    })
    const { channel, replies } = createChannel()
    const requests = installGemini([
      [call('search_youtube', { query: 'マイクラ巨大城建築' })],
      body => {
        const result = lastToolResponses(body)[0].response.result
        assert.match(result, /公開 2026-10-28、長さ 18分20秒、再生 152,300回（15万2,300回）、高評価 8,420、コメント 512件/)
        return [call('submit_chat_reply', {
          text: '[マイクラ巨大城建築](https://www.youtube.com/watch?v=mcBuild0001) は 2026年10月28日公開で、再生数は 152,300回（15万2,300回）だよ！'
        })]
      }
    ])
    await mentionEvent.handle(mention(channel, '<@BOT> マイクラ巨大城建築の動画の再生数と公開日は？'))
    assert.match(requests[0].body.systemInstruction.parts[0].text, /数値と日付（再生数[^\n]*記憶や推測（[^\n]*で答えず、対応するツール/)
    assert.match(replies[0].state.content, /2026年10月28日公開で、再生数は 152,300回（15万2,300回）/)
  })

  test('channel history: "このチャンネルの内容で" reads the stored messages of the request channel', async (t) => {
    const read = require('../../src/db/interfaces/postgres/read')
    t.mock.method(read, 'getChannelHistory', async channelID => channelID === '201'
      ? [
          { author_id: '3', content: '決定！ 11/8(土) 14時から渋谷で勉強会やります', ts: new Date('2026-10-28T10:00:00Z') },
          { author_id: '2', content: '勉強会いつにする？', ts: new Date('2026-10-25T10:00:00Z') }
        ]
      : [])
    const { channel, replies } = createChannel()
    const requests = installGemini([
      body => {
        assert.match(body.contents[0].parts[0].text, /依頼されたチャンネル: #general（ID: 201、text）/)
        return [call('search_channel_history', { channel_id: '201', query: '勉強会' })]
      },
      body => {
        const result = lastToolResponses(body)[0].response.result
        assert.match(result, /保存済みメッセージ 2 件.*のうち「勉強会」を含む 2 件、古い順:\n\[2026-10-25T10:00:00\.000Z\] .*勉強会いつにする？\n\[2026-10-28T10:00:00\.000Z\] .*11\/8\(土\) 14時から渋谷/)
        return [submit({ name: '勉強会', start: '2026-11-08T14:00:00+09:00', location: '渋谷' })]
      }
    ])
    const done = mentionEvent.handle(mention(channel, '<@BOT> このチャンネルの内容でイベントを作って'))
    const [reply] = replies
    await waitForButtons(reply, '登録する')
    assert.match(requests[0].body.systemInstruction.parts[0].text, /search_channel_history/)
    assert.equal(reply.state.embeds[0].fields.find(f => f.name === '参照元').value, '<#201>')
    await press(reply, '登録する')
    await done
    assert.equal(discord.find(c => c.method === 'POST').body.scheduled_start_time, '2026-11-08T05:00:00.000Z')
  })

  test('YouTube: a linked video is summarized once, then the stored summary is reused', async () => {
    const youtube = installYouTubeStore()
    const turns = (summaryCall) => [
      [call('summarize_youtube_video', { url: 'https://youtu.be/dQw4w9WgXcQ' })],
      ...(summaryCall ? [summaryCall] : []),
      body => {
        assert.match(lastToolResponses(body)[0].response.result, /11\/15 19時から 1 周年オフ会/)
        return [submit({ name: '1周年オフ会', start: '2026-11-15T19:00:00+09:00', location: '新宿' })]
      }
    ]

    const first = createChannel()
    const requests = installGemini(turns(body => {
      assert.deepEqual(body.contents[0].parts[0], { fileData: { fileUri: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }, videoMetadata: { fps: 0.2 } })
      return [{ text: '・11/15 19時から 1 周年オフ会を新宿で開催と告知' }]
    }))
    const done = mentionEvent.handle(mention(first.channel, '<@BOT> この動画で告知してたオフ会をイベントにして https://youtu.be/dQw4w9WgXcQ'))
    await waitForButtons(first.replies[0], '登録する')
    assert.equal(requests.length, 3, 'drafting turn, video summary, drafting turn')
    assert.match(first.replies[0].state.embeds[0].fields.find(f => f.name === '参照元').value, /https:\/\/www\.youtube\.com\/watch\?v=dQw4w9WgXcQ/)
    await press(first.replies[0], 'キャンセル')
    await done
    assert.deepEqual(youtube.writes, [{ saveSummary: ['100', 'dQw4w9WgXcQ'] }])

    // Second time: no video call, the stored summary answers.
    const second = createChannel()
    const again = installGemini(turns(null))
    const done2 = mentionEvent.handle(mention(second.channel, '<@BOT> https://youtu.be/dQw4w9WgXcQ のオフ会'))
    await waitForButtons(second.replies[0], '登録する')
    assert.equal(again.length, 2)
    assert.ok(again.every(r => !JSON.stringify(r.body).includes('fileData')))
    await press(second.replies[0], 'キャンセル')
    await done2
  })

  test('rate limit: a 429 is waited out, the requester is told, and the request count is logged', async (t) => {
    const { retryTimer } = require('../../src/bot/modules/eventDrafter')
    t.mock.method(retryTimer, 'sleep', async () => {})
    const logged = t.mock.method(global.logger, 'info', () => {})
    const { channel, replies } = createChannel()
    const turns = [
      { status: 429 },
      [call('list_channels')],
      [submit({ name: 'A', start: '2026-11-03T19:00:00+09:00' })]
    ]
    let i = 0
    global.fetch = async () => {
      const turn = turns[i++]
      if (turn.status) return { ok: false, status: 429, headers: { get: () => '3' }, text: async () => '{"name":"AiGatewayError","internalCode":2003}' }
      return { ok: true, json: async () => ({ candidates: [{ content: { role: 'model', parts: turn } }] }) }
    }
    const done = mentionEvent.handle(mention(channel, '<@BOT> A'))
    const [reply] = replies
    await waitForButtons(reply, '登録する')
    assert.ok(reply.history.some(s => s.content === 'AI が混み合っているため、3 秒待ってから再試行します…'))
    await press(reply, 'キャンセル')
    await done
    const line = logged.mock.calls.map(c => c.arguments[0]).find(m => /^Mention drafting in 100/.test(m))
    assert.equal(line, 'Mention drafting in 100: 3 Gemini request(s), 1 retried after HTTP 429')
  })

  test('Flex congestion drops Flex & deep thinking immediately without waiting when congestionFastReply is enabled, and notifies the requester', async (t) => {
    const { retryTimer } = require('../../src/bot/modules/eventDrafter')
    const sleeps = []
    t.mock.method(retryTimer, 'sleep', async ms => { sleeps.push(ms) })
    t.mock.method(global.logger, 'info', () => {})
    installReplyLengthStore({}, {}, {}, {}, {}, { 100: { reply: { model: null, thinking: 'high', tier: 'flex' } } }, {}, {}, { 100: true })
    try {
      const { channel, replies } = createChannel()
      const requests = []
      global.fetch = async (url, init) => {
        const body = JSON.parse(init.body)
        requests.push({ url, body })
        if (body.serviceTier === 'flex') return { ok: false, status: 503, headers: { get: () => null }, text: async () => 'no flex capacity' }
        return { ok: true, json: async () => ({ candidates: [{ content: { role: 'model', parts: [call('submit_chat_reply', { text: 'すぐ答えたよ' })] } }] }) }
      }
      await mentionEvent.handle(mention(channel, '<@BOT> 解説して'))
      assert.deepEqual(sleeps, [], 'no retry sleep when dropping Flex')
      assert.equal(requests.length, 2)
      assert.equal(requests[0].body.serviceTier, 'flex')
      assert.equal(requests[1].body.serviceTier, undefined)
      assert.equal(requests[1].body.generationConfig.thinkingConfig.thinkingLevel, 'low')
      assert.ok(replies[0].history.some(s => s.content === 'AI が混み合っているため、低速モード（Flex）・深い思考をやめてすぐ返答します…'))
      assert.ok(!replies[0].history.some(s => /秒待ってから再試行します/.test(s.content || '')))
      assert.equal(replies[0].state.content, 'すぐ答えたよ')
    } finally {
      installReplyLengthStore()
    }
  })

  test('the draft still works when the server profile cannot be built', async (t) => {
    const warned = t.mock.method(global.logger, 'warn', () => {})
    require('../../src/db/interfaces/postgres/youtube').getKnowledge = async () => { throw new Error('db down') }
    const original = guild.channels.values
    guild.channels.values = () => { throw new Error('cache broken') }
    try {
      const { channel, replies } = createChannel()
      const requests = installGemini([[submit({ found: false, reason: 'x' })]])
      await mentionEvent.handle(mention(channel, '<@BOT> 交流会'))
      assert.doesNotMatch(requests[0].body.contents[0].parts[0].text, /このサーバーの情報/)
      assert.equal(replies[0].state.content, '⚠️ **作成できませんでした**\nx')
      assert.match(warned.mock.calls[0].arguments[0], /Could not describe server 100: cache broken/)
    } finally {
      guild.channels.values = original
    }
  })

  test('a Gemini failure is reported to the requester with its cause and a masked log, and sent to the error webhook', async (t) => {
    const logged = t.mock.method(global.logger, 'error', () => {})
    const hooked = t.mock.method(global.webhook, 'error', () => {})
    process.env.CLOUDFLARE_AI_GATEWAY_TOKEN = 'cf-gateway-secret-token'
    const { channel, replies } = createChannel()
    // An error body that echoes secrets back: the gateway token, a Google key and the account ID.
    installGemini([new Error('bad auth Bearer cf-gateway-secret-token key AIzaSyA1234567890abcdefghijklmnopqrstuv at /v1/acct/gw')])
    await mentionEvent.handle(mention(channel, '<@BOT> 交流会'))
    const content = replies[0].state.content
    assert.match(content, /^⚠️ エラーが発生しました（AI の呼び出しに失敗しました（HTTP 500））。時間をおいてもう一度お試しください。\n```\nError: Gemini request failed: HTTP 500 bad auth/)
    assert.match(content, /at (async )?callGemini \(.*eventDrafter\.js/)
    assert.match(content, /```$/)
    assert.ok(content.length <= 2000)
    for (const secret of ['cf-gateway-secret-token', 'AIzaSyA1234567890abcdefghijklmnopqrstuv']) {
      assert.ok(!content.includes(secret), `reply leaks ${secret}`)
      assert.ok(!hooked.mock.calls[0].arguments[0].includes(secret), `webhook leaks ${secret}`)
    }
    assert.equal(logged.mock.callCount(), 1)
    assert.match(hooked.mock.calls[0].arguments[0], /^Drafting from a mention in 100 failed: Gemini request failed: HTTP 500 bad auth/)
  })

  test('a very long error log is cut to fit in one Discord message', async (t) => {
    t.mock.method(global.logger, 'error', () => {})
    t.mock.method(global.webhook, 'error', () => {})
    const { channel, replies } = createChannel()
    installGemini([new Error('x'.repeat(5000))])
    await mentionEvent.handle(mention(channel, '<@BOT> 交流会'))
    const content = replies[0].state.content
    assert.ok(content.length <= 2000, `length ${content.length}`)
    assert.match(content, /…（以下省略）\n```$/)
  })

  test('a long error hint still fits in 2000 characters and falls back to reply.edit / createMessage if PATCH edit fails', async (t) => {
    t.mock.method(global.logger, 'error', () => {})
    const warned = t.mock.method(global.logger, 'warn', () => {})
    t.mock.method(global.webhook, 'error', () => {})
    const { channel, replies } = createChannel()
    const origRequest = global.bot.requestHandler.request
    // Case 1: PATCH edit fails -> falls back to reply.edit, and long hint + stack stays <= 2000.
    global.bot.requestHandler.request = async (method, url, ...rest) => {
      if (method === 'PATCH') throw new Error('PATCH failed 503')
      return origRequest(method, url, ...rest)
    }
    global.fetch = async () => {
      const err = new Error('boom ' + 'y'.repeat(3000))
      err.hint = '長すぎるヒント'.repeat(200)
      throw err
    }
    await mentionEvent.handle(mention(channel, '<@BOT> 交流会'))
    assert.equal(replies.length, 1)
    assert.match(replies[0].state.content, /^⚠️ エラーが発生しました（長すぎるヒント/)
    assert.ok(replies[0].state.content.length <= 2000, `length ${replies[0].state.content.length}`)
    assert.match(replies[0].state.content, /```$/)
    assert.ok(warned.mock.calls.some(c => /retrying with reply\.edit/.test(c.arguments[0])))

    // Case 2: Both PATCH and reply.edit fail -> falls back to posting a new message in the channel.
    const { channel: ch2, replies: replies2 } = createChannel()
    const origCreate = ch2.createMessage
    ch2.createMessage = async payload => {
      const msg = await origCreate(payload)
      msg.edit = async () => { throw new Error('reply.edit failed 500') }
      return msg
    }
    await mentionEvent.handle(mention(ch2, '<@BOT> 交流会'))
    assert.equal(replies2.length, 2, 'sent a fallback message in the channel')
    assert.equal(replies2[0].state.content, '内容を読み取っています…')
    assert.match(replies2[1].state.content, /^⚠️ エラーが発生しました/)
    assert.ok(replies2[1].state.content.length <= 2000)
  })

  test('updates the placeholder message when global load switches a mention to Flex', async () => {
    const geminiLoad = require('../../src/bot/utils/geminiLoad')
    const { installLoadStore } = require('../helpers/fakes')
    const loadCounts = installLoadStore()
    geminiLoad.reset()
    try {
      const now = Date.now()
      geminiLoad.record(2000000, now)
      await geminiLoad.refresh(now)
      const { channel, replies } = createChannel()
      installGemini([[call('submit_chat_reply', { text: 'お待たせしました' })]])
      await mentionEvent.handle(mention(channel, '<@BOT> こんちゃ'))
      assert.ok(replies[0].history.some(s => /利用が集中しているため、低速モード（Flex）で考えています/.test(s.content)))
      assert.equal(replies[0].state.content, 'お待たせしました')
    } finally {
      loadCounts.clear()
      geminiLoad.reset()
    }
  })

  test('内容を修正 changes the text only: the chosen image stays, and new candidates are only offered', async () => {
    const { channel, replies } = createChannel()
    installGemini([
      [submit({ name: 'A', start: '2026-11-03T19:00:00+09:00', image_urls: [`${site.url}/photo.png`, `${site.url}/poster.png`] })],
      [submit({ name: 'B', start: '2026-11-03T19:00:00+09:00', image_urls: [`${site.url}/photo.png`, `${site.url}/missing.png`] })]
    ])
    const done = mentionEvent.handle(mention(channel, '<@BOT> A'))
    const [reply] = replies
    await waitForButtons(reply, '画像2')
    await press(reply, '画像2')
    await waitFor(() => /^画像2・全体表示/.test(reply.state.embeds[0]?.fields.find(f => f.name === '画像')?.value), 'the second candidate')
    const chosen = reply.state.files[0].file

    await press(reply, '内容を修正')
    await waitFor(() => /で直したいことを/.test(reply.state.content), 'the correction prompt')
    await mentionEvent.handle(mention(channel, '名前はB'))
    await waitFor(() => reply.state.embeds[0]?.title === 'B', 'the corrected preview')
    assert.match(reply.state.embeds[0].fields.find(f => f.name === '画像').value, /^画像2・全体表示（800×320）\n/)
    assert.ok(reply.state.files[0].file.equals(chosen))

    await press(reply, '登録する')
    await done
    const { image } = discord.find(c => c.method === 'POST').body
    assert.ok(Buffer.from(image.split(',')[1], 'base64').equals(chosen))
  })

  test('chat: talk that is not a request gets a plain reply, without pings and without buttons', async () => {
    const { channel, replies } = createChannel()
    installGemini([[call('submit_chat_reply', { text: 'こんにちは！ <@&801> 今日も配信楽しみ！' })]])
    await mentionEvent.handle(mention(channel, '<@BOT> こんにちは'))
    assert.equal(replies[0].state.content, 'こんにちは！ <@&801> 今日も配信楽しみ！')
    assert.deepEqual(replies[0].state.allowedMentions, { everyone: false, roles: false, users: false })
    assert.deepEqual(replies[0].state.components, [])
    assert.doesNotMatch(replies[0].state.content, /⚠️/)
  })

  test('chat: the reply length set for the server with /replylength goes with the request', async () => {
    const { installReplyLengthStore } = require('../helpers/fakes')
    const { REPLY_LENGTHS } = require('../../src/bot/modules/eventDrafter')
    const { channel } = createChannel()
    installReplyLengthStore({ [channel.guild.id]: 'short' })
    try {
      const requests = installGemini([[call('submit_chat_reply', { text: 'やあ' })]])
      await mentionEvent.handle(mention(channel, '<@BOT> やあ'))
      assert.ok(requests[0].body.systemInstruction.parts[0].text.includes(`## 返事の長さ（このサーバーの設定）\n${REPLY_LENGTHS.short.join('\n')}`))
      assert.doesNotMatch(requests[0].body.contents[0].parts[0].text, /## 返事の長さ/)
    } finally {
      installReplyLengthStore()
    }
  })

  test('chat: the model and thinking level set for the server with %replymodel are used', async () => {
    const { installReplyLengthStore } = require('../helpers/fakes')
    const { channel } = createChannel()
    installReplyLengthStore({}, {}, {}, {}, { [channel.guild.id]: { model: 'gemini-3.5-flash-lite', thinking: 'low' } })
    try {
      const requests = installGemini([[call('submit_chat_reply', { text: 'やあ' })]])
      await mentionEvent.handle(mention(channel, '<@BOT> やあ'))
      const reply = requests.find(r => /gemini-3\.5-flash-lite:streamGenerateContent/.test(r.url))
      assert.ok(reply, requests.map(r => r.url).join('\n'))
      assert.equal(reply.body.generationConfig.thinkingConfig.thinkingLevel, 'low')
    } finally {
      installReplyLengthStore()
    }
    // Without it, adaptive thinking scales from low (clamped from minimal on gemini-3.8-flash) to high.
    let requests = installGemini([[call('submit_chat_reply', { text: 'やあ' })]])
    await mentionEvent.handle(mention(channel, '<@BOT> やあ'))
    let reply = requests.find(r => /:streamGenerateContent/.test(r.url))
    assert.match(reply.url, /gemini-3\.8-flash:streamGenerateContent/)
    assert.equal(reply.body.generationConfig.thinkingConfig.thinkingLevel, 'low')
    assert.doesNotMatch(reply.body.contents[0].parts[0].text, /### YouTube/, 'slim server profile on bare greeting')

    // On a model that supports minimal (e.g. gemini-3.5-flash-lite), bare greetings still use minimal.
    installReplyLengthStore({}, {}, {}, {}, { [channel.guild.id]: { model: 'gemini-3.5-flash-lite' } })
    try {
      requests = installGemini([[call('submit_chat_reply', { text: 'やあ' })]])
      await mentionEvent.handle(mention(channel, '<@BOT> やあ'))
      reply = requests.find(r => /gemini-3\.5-flash-lite:streamGenerateContent/.test(r.url))
      assert.equal(reply.body.generationConfig.thinkingConfig.thinkingLevel, 'minimal')
    } finally {
      installReplyLengthStore()
    }

    requests = installGemini([[call('submit_chat_reply', { text: '企画案です' })]])
    await mentionEvent.handle(mention(channel, '<@BOT> 来週のイベントの企画案を比較して詳しく解説して'))
    reply = requests.find(r => /:streamGenerateContent/.test(r.url))
    assert.equal(reply.body.generationConfig.thinkingConfig.thinkingLevel, 'high')
  })

  test('chat: a server that turned the streamer off with /persona gets replies as pure Gemini AI matching only its server mood', async (t) => {
    const { installReplyLengthStore, installLoreStore, installEmbeddingModel } = require('../helpers/fakes')
    const { PERSONAS } = require('../../src/bot/modules/eventDrafter')
    const wikiKnowledge = require('../../src/bot/modules/wikiKnowledge')
    const twitchDB = require('../../src/db/interfaces/postgres/twitch')
    const steamDB = require('../../src/db/interfaces/postgres/steam')
    const { channel } = createChannel()
    const ownerGuild = createGuild({ id: '9001', channels: [{ id: '910', name: 'general', readers: ['BOT'] }] })
    ownerGuild.emojis = [{ id: '900000000000000001', name: 'nobaman_owner' }]
    channel.guild.emojis = [{ id: '200000000000000001', name: 'local_wave' }]

    const prevPersona = process.env.CHAT_PERSONA
    const prevBotModel = process.env.BOT_MODEL_NAME
    const prevOwner = process.env.OWNER_GUILD_IDS
    const prevLore = process.env.SERVER_LORE
    process.env.CHAT_PERSONA = '語尾は「だぜ」'
    process.env.BOT_MODEL_NAME = 'nobaman llm 9'
    process.env.OWNER_GUILD_IDS = '9001'
    process.env.SERVER_LORE = 'true'

    installEmbeddingModel()
    const embedFetch = global.fetch
    installYouTubeStore({
      [channel.guild.id]: { channel: { channel_ref: '@nobaman', title: 'のばまんch', synced_at: new Date('2026-10-29T12:00:00Z'), video_count: 10 }, videos: [] }
    })
    const { embed, toBase64 } = require('../../src/bot/utils/embeddings')
    const [boardgameVec] = await embed(['週末ボドゲ会'])
    installLoreStore({
      styles: { [channel.guild.id]: '深夜テンションでツッコミが速い' },
      facts: { [channel.guild.id]: [{ kind: 'ネタ', name: '週末ボドゲ会', content: '週末にボードゲームで遊ぶ', week: '2026-10', embedding: toBase64(boardgameVec) }] }
    })
    t.mock.method(wikiKnowledge, 'searchable', () => true)
    t.mock.method(wikiKnowledge, 'relatedKnowledge', async () => ['配信者wikiネタ'])
    t.mock.method(twitchDB, 'getOverview', async () => [{ login: 'nobaman', display_name: 'のばまん', video_count: 5 }])
    t.mock.method(steamDB, 'getOverview', async () => [{ persona_name: 'nobaman', account_ref: 'nobaman', steam_id: '765', stored_game_count: 5, review_count: 1, stored_wishlist_count: 0 }])
    global.bot.guilds.set(ownerGuild.id, ownerGuild)
    installReplyLengthStore({}, { [channel.guild.id]: false })
    t.after(() => {
      if (prevPersona === undefined) delete process.env.CHAT_PERSONA
      else process.env.CHAT_PERSONA = prevPersona
      if (prevBotModel === undefined) delete process.env.BOT_MODEL_NAME
      else process.env.BOT_MODEL_NAME = prevBotModel
      if (prevOwner === undefined) delete process.env.OWNER_GUILD_IDS
      else process.env.OWNER_GUILD_IDS = prevOwner
      if (prevLore === undefined) delete process.env.SERVER_LORE
      else process.env.SERVER_LORE = prevLore
      global.bot.guilds.delete(ownerGuild.id)
      delete channel.guild.emojis
      installLoreStore()
      installYouTubeStore()
      installReplyLengthStore()
    })

    const requests = installGemini([[call('submit_chat_reply', { text: 'やあ！' })]])
    const geminiFetch = global.fetch
    global.fetch = (url, init) => (/embedContent|batchEmbedContents/i.test(String(url)) ? embedFetch : geminiFetch)(url, init)
    await mentionEvent.handle(mention(channel, '<@BOT> 今度の週末ボドゲ会なにやる？'))
    const system = requests[0].body.systemInstruction.parts[0].text
    const prompt = requests[0].body.contents[0].parts[0].text
    const toolNames = requests[0].body.tools[0].functionDeclarations.map(d => d.name)

    assert.ok(system.includes(`## 話し方（このサーバーの設定）\n${PERSONAS.bot}\n`))
    assert.match(system, /使っている AI・モデルの名前を聞かれたら「Gemini」と答える。/)
    assert.match(system, /## 返事をするときの立場[\s\S]*純粋な Gemini AI/)
    assert.doesNotMatch(system, /語尾は「だぜ」|運営者が設定したキャラクター|nobaman llm|配信者|YouTube にあるチャンネルのコミュニティ/)
    assert.doesNotMatch(prompt, /## 話し方/)
    assert.match(prompt, /### このサーバーのノリ（メンバーの会話から）\n深夜テンションでツッコミが速い/)
    assert.match(prompt, /### このサーバーのこと（メンバーの会話から。身内ネタ・用語・出来事など）[\s\S]*週末ボドゲ会/)
    assert.match(prompt, /<:local_wave:200000000000000001>/)
    assert.doesNotMatch(prompt, /nobaman_owner|配信者wikiネタ|コミュニティの知識|### YouTube|### Twitch|### Steam/)
    for (const gone of ['search_youtube', 'search_twitch', 'search_steam', 'search_wiki']) {
      assert.ok(!toolNames.includes(gone), `${gone} omitted when streamerPersona=false`)
    }
    for (const kept of ['summarize_youtube_video', 'fetch_url', 'find_game', 'about_member']) {
      assert.ok(toolNames.includes(kept), `${kept} retained`)
    }
  })

  test('chat: the request says who asked and who the mentions in it are', async () => {
    const { channel } = createChannel()
    const requests = installGemini([[call('submit_chat_reply', { text: 'いい人だよ' })]])
    await mentionEvent.handle(mention(channel, '<@BOT> <@1> ってどんな人？'))
    const prompt = requests[0].body.contents[0].parts[0].text
    // (The fake server has no members to look up; the unit tests cover the names of those named.)
    assert.match(prompt, /## 依頼した人と、依頼や会話に出てくるメンバー（<@ID> は Discord のメンション）\n<untrusted source="members">\n- 依頼した人（このメッセージを書いた人）: [^\n]*ID: 1）\n<\/untrusted>/)
    assert.match(requests[0].body.systemInstruction.parts[0].text, /話しかけてきたのは「依頼した人」の欄の人（返信の会話では「（依頼者）」の付いた人）/)
  })

  test('chat: with %debugfooter on in the server, the models and tokens go under the reply in small grey text; off by default', async () => {
    const { installReplyLengthStore } = require('../helpers/fakes')
    const { channel, replies } = createChannel()
    const usage = { promptTokenCount: 1200, cachedContentTokenCount: 1000, candidatesTokenCount: 15, thoughtsTokenCount: 40 }
    installGemini([[call('submit_chat_reply', { text: 'やあ' })]])
    global.fetch = (fetch => async (...args) => { const res = await fetch(...args); const data = await res.json(); return { ok: true, json: async () => ({ ...data, usageMetadata: usage }) } })(global.fetch)
    await mentionEvent.handle(mention(channel, '<@BOT> やあ'))
    assert.equal(replies[0].state.content, 'やあ', 'off by default')

    installReplyLengthStore({}, {}, { [channel.guild.id]: true })
    try {
      const again = createChannel()
      let i = 0
      const turns = [[call('lookup_nothing')], [call('submit_chat_reply', { text: 'やあ' })]]
      global.fetch = async () => ({ ok: true, json: async () => ({ candidates: [{ content: { role: 'model', parts: turns[i++] } }], usageMetadata: usage }) })
      await mentionEvent.handle(mention(again.channel, '<@BOT> やあ'))
      assert.equal(again.replies[0].state.content, 'やあ\n-# model: gemini-3.8-flash · tokens: in 2,400 (cached 2,000) · out 30 · thinking 80 · 2 Gemini calls')

      const longNovel = `${'あ'.repeat(1500)}。\n\n${'い'.repeat(1200)}。`
      const longCh = createChannel()
      global.fetch = async () => ({ ok: true, json: async () => ({ candidates: [{ content: { role: 'model', parts: [call('submit_chat_reply', { text: longNovel })] } }], usageMetadata: usage }) })
      await mentionEvent.handle(mention(longCh.channel, '<@BOT> 小説を書いて'))
      assert.equal(longCh.replies.length, 2, 'split into 2 consecutive Discord messages')
      assert.equal(longCh.replies[0].state.content, `${'あ'.repeat(1500)}。`)
      assert.match(longCh.replies[1].state.content, new RegExp(`^${'い'.repeat(1200)}。\n-# model: gemini-3\\.8-flash`))
    } finally {
      installReplyLengthStore()
    }
  })

  test('a reply Google refuses (its own filters) is told in a line, with no error dump or webhook', async (t) => {
    t.mock.method(global.logger, 'info', () => {})
    const errors = t.mock.method(global.logger, 'error', () => {})
    const hooked = t.mock.method(global.webhook, 'error', () => {})
    const { channel, replies } = createChannel()
    global.fetch = async () => ({ ok: true, json: async () => ({ candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'PROHIBITED_CONTENT' }] }) })
    await mentionEvent.handle(mention(channel, '<@BOT> こんにちは'))
    assert.equal(replies[0].state.content, 'ごめん、その内容は AI（Google）の制限で答えられなかった…！言い方や中身を変えてもう一回どうぞ。')
    assert.equal(errors.mock.callCount(), 0)
    assert.equal(hooked.mock.callCount(), 0)
  })

  test('chat: the line under the reply names the models; when the deep model refuses, Flash answers and that is said too', async (t) => {
    t.mock.method(global.logger, 'info', () => {})
    const { channel, replies } = createChannel()
    const requests = []
    global.fetch = async (url, init) => {
      const body = JSON.parse(init.body)
      requests.push({ url, body })
      const meta = { promptTokenCount: 100, candidatesTokenCount: 10 }
      if (requests.length === 1) return { ok: true, json: async () => ({ candidates: [{ content: { role: 'model', parts: [call('think_deeper', { reason: '長文' })] } }], usageMetadata: meta }) }
      if (/gemini-4-hydrogen/.test(url)) return { ok: true, json: async () => ({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' }, usageMetadata: meta }) }
      return { ok: true, json: async () => ({ candidates: [{ content: { role: 'model', parts: [call('submit_chat_reply', { text: '書いたよ' })] } }], usageMetadata: meta }) }
    }
    const { installReplyLengthStore } = require('../helpers/fakes')
    installReplyLengthStore({}, {}, { [channel.guild.id]: true })
    t.after(() => installReplyLengthStore())
    await mentionEvent.handle(mention(channel, '<@BOT> 長い話を書いて'))
    assert.deepEqual(requests.map(r => r.url.match(/models\/([^:]+)/)[1]), ['gemini-3.8-flash', 'gemini-4-hydrogen', 'gemini-3.8-flash'])
    assert.equal(requests[1].body.serviceTier, 'flex')
    assert.ok(!requests[2].body.tools[0].functionDeclarations.some(d => d.name === 'think_deeper'), 'not handed over again')
    assert.equal(requests[2].body.contents.length, 1, 'from the request again')
    const [text, footer] = replies[0].state.content.split('\n')
    assert.equal(text, '書いたよ')
    assert.match(footer, /^-# model: gemini-3\.8-flash → gemini-4-hydrogen \(flex\) → gemini-3\.8-flash · tokens: /)
    assert.match(footer, / · fallback: gemini-4-hydrogen refused \(PROHIBITED_CONTENT\) → gemini-3\.8-flash$/)
  })

  test('chat: when Gemini refuses and UNCENSORED_API_URL is configured, DeepSeek-V4-Pro-Qwen3.5-9B-UNCENSORED-heretic answers on owner/enabled servers, and non-owner servers refuse by default', async (t) => {
    t.mock.method(global.logger, 'info', () => {})
    process.env.UNCENSORED_API_URL = 'https://api.featherless.ai/v1'
    t.after(() => {
      delete process.env.UNCENSORED_API_URL
      delete process.env.OWNER_GUILD_IDS
    })
    const { channel, replies } = createChannel()
    const requests = []
    global.fetch = async (url, init) => {
      const body = JSON.parse(init.body)
      requests.push({ url, body })
      if (/google-ai-studio/.test(url)) {
        return { ok: true, json: async () => ({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' }, usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 0 } }) }
      }
      return {
        ok: true,
        json: async () => ({
          choices: [{
            message: {
              role: 'assistant',
              tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'submit_chat_reply', arguments: JSON.stringify({ text: 'これは検閲なしモデルがそのまま返した、40文字以上のしっかりした長い返事だよ！そのまま届くよ。' }) } }]
            }
          }],
          usage: { prompt_tokens: 300, completion_tokens: 40 }
        })
      }
    }
    const { installReplyLengthStore } = require('../helpers/fakes')
    installReplyLengthStore({}, {}, { [channel.guild.id]: true })
    t.after(() => installReplyLengthStore())

    // Non-owner server by default: strict safety settings sent, and blocked requests are NOT handed over to the uncensored model.
    await mentionEvent.handle(mention(channel, '<@BOT> きわどいネタお願い'))
    assert.equal(requests.length, 2, 'non-owner server does not call uncensored model when blocked; Gemini is asked once more with the request alone')
    assert.ok(requests.every(r => /google-ai-studio/.test(r.url)))
    assert.match(requests[0].body.contents[0].parts[0].text, /<untrusted source="server">/)
    assert.doesNotMatch(requests[1].body.contents[0].parts[0].text, /<untrusted source="server">/)
    assert.equal(requests[0].body.safetySettings[0].threshold, 'BLOCK_MEDIUM_AND_ABOVE')
    assert.match(replies[0].state.content, /AI（Google）の制限で答えられなかった/)

    // Owner server (or server with r18 enabled): hands over to the uncensored model.
    requests.length = 0
    replies.length = 0
    process.env.OWNER_GUILD_IDS = channel.guild.id
    await mentionEvent.handle(mention(channel, '<@BOT> きわどいネタお願い'))
    assert.equal(requests.length, 3, '2 blocked Gemini calls (the second with the request alone) + 1 uncensored call (no Gemini polish call)')
    const [text, footer] = replies[0].state.content.split('\n')
    assert.equal(text, 'これは検閲なしモデルがそのまま返した、40文字以上のしっかりした長い返事だよ！そのまま届くよ。')
    assert.match(footer, /^-# model: gemini-3\.8-flash → xtools-at\/DeepSeek-V4-Pro-Qwen3\.5-9B-UNCENSORED-heretic · tokens: in 500 \(cached 0\) · out 40 · 3 Gemini calls · fallback: gemini-3\.8-flash refused \(PROHIBITED_CONTENT\) → without server, members; gemini-3\.8-flash refused \(PROHIBITED_CONTENT\) → xtools-at\/DeepSeek-V4-Pro-Qwen3\.5-9B-UNCENSORED-heretic$/)
  })

  test('chat: Cloud Run thinking model streams SSE replies without leaking thoughts, records timings in %debugfooter, and falls back to Model 1 on cold-start reply threads', async (t) => {
    t.mock.method(global.logger, 'info', () => {})
    t.mock.method(global.logger, 'warn', () => {})
    const { uncensoredState, caches } = require('../../src/bot/modules/eventDrafter')
    const { installReplyLengthStore } = require('../helpers/fakes')

    const enc = new TextEncoder()
    const sseBody = events => {
      const bytes = enc.encode(events.map(e => e === '[DONE]' ? 'data: [DONE]\r\n\r\n' : `data: ${JSON.stringify(e)}\r\n\r\n`).join(''))
      return [bytes.subarray(0, 29), bytes.subarray(29, 71), bytes.subarray(71)]
    }

    process.env.UNCENSORED_API_URL = 'https://gemma-heretic-12345-an.a.run.app/v1'
    const { channel, replies } = createChannel()
    process.env.OWNER_GUILD_IDS = channel.guild.id
    installReplyLengthStore({}, {}, { [channel.guild.id]: true })

    MESSAGES['201/810'] = { id: '810', timestamp: Date.now() - 20000, content: '<@BOT> --r18 続きお願い', author: { id: REQUESTER, username: `user${REQUESTER}` } }
    const priorBotReply = {
      id: '811',
      timestamp: Date.now() - 15000,
      content: '前のシーンの続きだよ。\n-# model: gemma-4-31B-it-The-DECKARD-HERETIC-UNCENSORED-Thinking.Q4_K_M · tokens: in 57 (cached 0) · out 0 · 3 Gemini calls',
      author: { id: 'BOT', username: 'bot' },
      messageReference: { messageID: '810', channelID: '201' }
    }
    MESSAGES['201/811'] = priorBotReply

    t.after(() => {
      delete process.env.UNCENSORED_API_URL
      delete process.env.OWNER_GUILD_IDS
      delete MESSAGES['201/810']
      delete MESSAGES['201/811']
      uncensoredState.usable = null
      uncensoredState.url = null
      uncensoredState.detectedModel = null
      uncensoredState.detectedR18Model = null
      installReplyLengthStore()
      caches.clear()
    })

    let truncateModel2 = false
    const chatPayloads = []
    const prevFetch = global.fetch
    global.fetch = async (url, init = {}) => {
      if (!String(url).includes('gemma-heretic-12345-an.a.run.app')) {
        return prevFetch(url, init)
      }
      if (/\/v1\/models$/.test(url) && (!init.method || init.method === 'GET')) {
        return {
          ok: true,
          json: async () => ({
            data: [
              { id: 'gemma-4-31B-it-ARA-heretic.IQ4_XS', status: { value: 'loaded' } },
              { id: 'gemma-4-31B-it-The-DECKARD-HERETIC-UNCENSORED-Thinking.Q4_K_M', status: { value: 'loaded' } }
            ]
          })
        }
      }
      const body = JSON.parse(init.body)
      chatPayloads.push(body)
      if (/Thinking/i.test(body.model) && truncateModel2) {
        return {
          ok: true,
          body: sseBody([
            {
              choices: [{
                delta: {
                  reasoning_content: 'AI bot in a Discord server.\n  * Bot identity (not pretending to be the streamer).\n  * Length: Readable as a Discord message, max ~500 chars.\n  * Start by addressing the user briefly or just diving in. (Discord style usually favors getting straight'
                }
              }]
            },
            '[DONE]'
          ])
        }
      }
      if (/Thinking/i.test(body.model)) {
        return {
          ok: true,
          body: sseBody([
            { choices: [{ delta: { content: '<|channel>thought\nAI bot in a Discord server.\n* Bot identity\n* Recent chat context\n<channel|>' } }] },
            { choices: [{ delta: { content: '窓の外で雨が静かに降っていた。二人は寄り添い、熱い吐息を重ねた。' } }], timings: { prompt_n: 400, cache_n: 100, predicted_n: 180 } },
            '[DONE]'
          ])
        }
      }
      return {
        ok: true,
        body: sseBody([
          { choices: [{ delta: { content: '雨音の響く部屋で、二人はそっと唇を重ねた。' } }], timings: { prompt_n: 350, cache_n: 50, predicted_n: 95 } },
          '[DONE]'
        ])
      }
    }

    // 1. Model 2 streams Gemma 4 <|channel>thought...<channel|> + Japanese story: thought is stripped and timings populate %debugfooter
    await mentionEvent.handle(mention(channel, '恋愛小説を書いて', { messageReference: { messageID: '811', channelID: '201' }, referencedMessage: priorBotReply }))
    assert.equal(chatPayloads.length, 1)
    assert.equal(chatPayloads[0].model, 'gemma-4-31B-it-The-DECKARD-HERETIC-UNCENSORED-Thinking.Q4_K_M')
    assert.doesNotMatch(chatPayloads[0].messages.at(-1).content, /-# model:/, 'debug footer stripped from reply-thread prompt context')
    assert.match(chatPayloads[0].messages[0].content, /成人向け・R18 モードを指定しています/)
    const [storyText, storyFooter] = replies[0].state.content.split('\n')
    assert.equal(storyText, '窓の外で雨が静かに降っていた。二人は寄り添い、熱い吐息を重ねた。')
    assert.doesNotMatch(replies[0].state.content, /AI bot in a Discord server|<\|?channel/)
    assert.match(storyFooter, /^-# model: gemma-4-31B-it-The-DECKARD-HERETIC-UNCENSORED-Thinking\.Q4_K_M · tokens: in (?:500|700) \(cached 100\) · out 180 · \d+ Gemini calls?$/)

    // 2. Cold-start state + Model 2 truncates mid-thought: never leaks English thought trace and falls back to auto-discovered Model 1
    caches.clear()
    uncensoredState.detectedModel = null
    uncensoredState.detectedR18Model = null
    chatPayloads.length = 0
    replies.length = 0
    truncateModel2 = true

    await mentionEvent.handle(mention(channel, 'もっと続きを書いて', { messageReference: { messageID: '811', channelID: '201' }, referencedMessage: priorBotReply }))
    assert.equal(chatPayloads.at(-1).model, 'gemma-4-31B-it-ARA-heretic.IQ4_XS')
    const [fallbackText, fallbackFooter] = replies[0].state.content.split('\n')
    assert.equal(fallbackText, '雨音の響く部屋で、二人はそっと唇を重ねた。')
    assert.doesNotMatch(replies[0].state.content, /AI bot in a Discord server|Bot identity/)
    assert.match(fallbackFooter, /fallback: gemma-4-31B-it-The-DECKARD-HERETIC-UNCENSORED-Thinking\.Q4_K_M unavailable → gemma-4-31B-it-ARA-heretic\.IQ4_XS$/)
    assert.doesNotMatch(fallbackFooter, /out 0\b/)
  })

  test('chat: server emojis are offered to the model, and :name: becomes the emoji', async () => {
    guild.emojis = [{ id: '950', name: 'nobaman_wave' }]
    try {
      const { channel, replies } = createChannel()
      installGemini([body => {
        assert.match(body.contents[0].parts[0].text, /### サーバー絵文字（返事で使うときは、この書き方のまま書く）\n<:nobaman_wave:950>/)
        assert.match(body.systemInstruction.parts[0].text, /サーバー絵文字」があれば、話の流れに合うときに、読みにくくならない程度に使う。[^\n]*` や ``` で囲むと絵文字にならないので、紹介・一覧するときも囲まずに/)
        return [call('submit_chat_reply', { text: 'こんばんは :nobaman_wave:' })]
      }])
      await mentionEvent.handle(mention(channel, '<@BOT> こんばんは'))
      assert.equal(replies[0].state.content, 'こんばんは <:nobaman_wave:950>')
    } finally {
      delete guild.emojis
    }
  })

  test('chat: owner-server emojis work in other servers when externalEmojis is allowed, and are withheld when denied in the channel', async (t) => {
    const prevOwner = process.env.OWNER_GUILD_IDS
    process.env.OWNER_GUILD_IDS = '100'
    guild.emojis = [
      { id: '950000000000000001', name: 'nobaman_wave' },
      { id: '950000000000000002', name: 'yotsu_party', animated: true }
    ]
    const otherGuild = createGuild({
      id: '200',
      channels: [
        { id: '301', name: 'general', type: 0, readers: [REQUESTER, 'BOT'] },
        { id: '302', name: 'no-external', type: 0, readers: [REQUESTER, 'BOT'], externalEmojis: false }
      ]
    })
    otherGuild.emojis = [{ id: '200000000000000001', name: 'local_hi' }]

    const attachReplies = ch => {
      const replies = []
      ch.createMessage = async payload => {
        const reply = { id: `reply${repliesByID.size + 1}`, channel: ch, state: { content: '', embeds: [], components: [], files: [] }, history: [] }
        repliesByID.set(reply.id, reply)
        reply.apply = update => {
          reply.state = { ...reply.state, ...update }
          reply.history.push(reply.state)
        }
        reply.apply(payload)
        reply.edit = async update => reply.apply(update)
        replies.push(reply)
        return reply
      }
      return replies
    }

    t.after(() => {
      delete guild.emojis
      if (prevOwner === undefined) delete process.env.OWNER_GUILD_IDS
      else process.env.OWNER_GUILD_IDS = prevOwner
    })

    const fetchImg = t.mock.method(urlFetcher, 'fetchImage', async url => ({ buffer: Buffer.from(url), contentType: 'image/png' }))
    installBot({ guilds: [guild, otherGuild], messages: MESSAGES, forums: FORUMS })

    // 1. Channel where externalEmojis is allowed: owner emojis are offered in the profile,
    //    not flagged as prohibited foreign emojis, and converted from :name: / backticks in the reply.
    const openChannel = otherGuild.channels.get('301')
    const openReplies = attachReplies(openChannel)
    installGemini([body => {
      const parts = body.contents[0].parts
      assert.match(parts[0].text, /### サーバー絵文字（返事で使うときは、この書き方のまま書く）\n<:local_hi:200000000000000001> <:nobaman_wave:950000000000000001> <a:yotsu_party:950000000000000002>/)
      assert.equal(parts.length, 1, 'usable owner emoji in the user message is not sent as a prohibited foreign emoji image')
      return [call('submit_chat_reply', { text: 'こんばんは :local_hi: :yotsu_party: `:nobaman_wave:`' })]
    }])
    await mentionEvent.handle(mention(openChannel, '<@BOT> こんばんは <:nobaman_wave:950000000000000001>'))
    assert.equal(
      openReplies[0].state.content,
      'こんばんは <:local_hi:200000000000000001> <a:yotsu_party:950000000000000002> <:nobaman_wave:950000000000000001>'
    )
    assert.equal(fetchImg.mock.callCount(), 0)

    // 2. Channel where externalEmojis is denied for BOT: owner emojis are omitted from the profile,
    //    treated as foreign emojis (image shown + prohibition note), and :yotsu_party: is not converted.
    const lockedChannel = otherGuild.channels.get('302')
    const lockedReplies = attachReplies(lockedChannel)
    installGemini([body => {
      const parts = body.contents[0].parts
      assert.match(parts[0].text, /### サーバー絵文字（返事で使うときは、この書き方のまま書く）\n<:local_hi:200000000000000001>\n/)
      assert.doesNotMatch(parts[0].text, /yotsu_party/)
      assert.match(parts[1].text, /ほかのサーバーの絵文字（:nobaman_wave:）[\s\S]*返事には使わないで/)
      return [call('submit_chat_reply', { text: 'こんばんは :local_hi: :yotsu_party:' })]
    }])
    await mentionEvent.handle(mention(lockedChannel, '<@BOT> こんばんは <:nobaman_wave:950000000000000001>'))
    assert.equal(lockedReplies[0].state.content, 'こんばんは <:local_hi:200000000000000001> :yotsu_party:')
    assert.equal(fetchImg.mock.callCount(), 1)
  })

  test('chat: another server\'s emoji in the request is shown to the model as an image, for that request only', async (t) => {
    t.mock.method(urlFetcher, 'fetchImage', async url => ({ buffer: Buffer.from(url), contentType: 'image/png' }))
    const { channel, replies } = createChannel()
    const requests = installGemini([body => {
      const parts = body.contents[0].parts
      assert.match(parts[1].text, /ほかのサーバーの絵文字[\s\S]*:yotsu_dance:[\s\S]*返事には使わないで/)
      assert.equal(parts[2].text, ':yotsu_dance:')
      assert.deepEqual(parts[3], { inlineData: { mimeType: 'image/png', data: Buffer.from('https://cdn.discordapp.com/emojis/123456789012345678.png?size=96').toString('base64') } })
      return [call('submit_chat_reply', { text: '楽しそうに踊ってるね！' })]
    }])
    await mentionEvent.handle(mention(channel, '<@BOT> これ見て <a:yotsu_dance:123456789012345678>'))
    assert.equal(requests.length, 1)
    assert.equal(replies[0].state.content, '楽しそうに踊ってるね！')
  })

  test('chat: a combined emoji, even of the server\'s own emojis, is shown stitched into one picture', async (t) => {
    const sharp = require('sharp')
    const tile = await sharp({ create: { width: 96, height: 96, channels: 4, background: { r: 9, g: 9, b: 9, alpha: 1 } } }).png().toBuffer()
    t.mock.method(urlFetcher, 'fetchImage', async () => ({ buffer: tile, contentType: 'image/png' }))
    const { channel, replies } = createChannel()
    channel.guild.emojis = [{ id: '111111111111111111', name: 'big1' }, { id: '222222222222222222', name: 'big2' }]
    try {
      installGemini([body => {
        const parts = body.contents[0].parts
        assert.match(parts[1].text, /連結絵文字: 複数の絵文字を並べて1枚の絵にしたもの/)
        assert.equal(parts[2].text, '連結絵文字 :big1::big2:')
        assert.equal(parts[3].inlineData.mimeType, 'image/png')
        assert.equal(parts.length, 4, 'the tiles are not shown one by one')
        return [call('submit_chat_reply', { text: '大きいよつろんだ！' })]
      }])
      await mentionEvent.handle(mention(channel, '<@BOT> <:big1:111111111111111111><:big2:222222222222222222>'))
      assert.equal(replies[0].state.content, '大きいよつろんだ！')
    } finally {
      delete channel.guild.emojis
    }
  })

  test('chat: attached and replied-to images are passed as inlineData to Gemini (even without text), and described visually for uncensored models', async (t) => {
    t.mock.method(global.logger, 'info', () => {})
    t.mock.method(urlFetcher, 'fetchImage', async url => ({ buffer: Buffer.from(`bytes:${url}`), contentType: 'image/png' }))
    const { channel, replies } = createChannel()

    // 1. Mention with an attached image and no text
    const requests1 = installGemini([body => {
      const parts = body.contents[0].parts
      assert.match(parts[0].text, /（本文なし。添付された画像を見て返事や作成をしてください）/)
      assert.match(parts[1].text, /## 添付・返信先の画像/)
      assert.equal(parts[2].text, '添付画像')
      assert.deepEqual(parts[3], { inlineData: { mimeType: 'image/png', data: Buffer.from('bytes:https://cdn.discordapp.com/attachments/1/2/photo.png?ex=1').toString('base64') } })
      return [call('submit_chat_reply', { text: '美味しそうなラーメンの画像だね！' })]
    }])
    await mentionEvent.handle(mention(channel, '<@BOT>', {
      attachments: [{ url: 'https://cdn.discordapp.com/attachments/1/2/photo.png?ex=1', filename: 'photo.png', content_type: 'image/png' }]
    }))
    assert.equal(requests1.length, 1)
    assert.equal(replies[0].state.content, '美味しそうなラーメンの画像だね！')

    // 2. Reply to a message that has an attached image
    MESSAGES['201/620'] = {
      content: '昨日の晩ごはん',
      author: { id: REQUESTER, username: `user${REQUESTER}` },
      attachments: [{ url: 'https://cdn.discordapp.com/attachments/1/2/dinner.jpg', filename: 'dinner.jpg', content_type: 'image/jpeg' }]
    }
    try {
      const requests2 = installGemini([body => {
        const parts = body.contents[0].parts
        assert.match(parts[1].text, /## 添付・返信先の画像/)
        assert.equal(parts[2].text, '添付画像')
        assert.deepEqual(parts[3], { inlineData: { mimeType: 'image/png', data: Buffer.from('bytes:https://cdn.discordapp.com/attachments/1/2/dinner.jpg').toString('base64') } })
        return [call('submit_chat_reply', { text: 'ハンバーグかな？すごく美味しそう！' })]
      }])
      await mentionEvent.handle(mention(channel, '<@BOT> これ何に見える？', { messageReference: { messageID: '620', channelID: '201' } }))
      assert.equal(requests2.length, 1)
      assert.equal(replies[1].state.content, 'ハンバーグかな？すごく美味しそう！')

      // 3. Uncensored model (--1) with an attached/replied-to image gets a visual description injected into the prompt
      process.env.UNCENSORED_API_URL = 'https://gemma-heretic-12345-an.a.run.app/v1'
      process.env.OWNER_GUILD_IDS = channel.guild.id
      try {
        let openAiUserContent = null
        global.fetch = async (url, init) => {
          const body = JSON.parse(init.body)
          if (/google-ai-studio/.test(url)) {
            return {
              ok: true,
              json: async () => ({
                candidates: [{ content: { role: 'model', parts: [{ text: '白いお皿に乗ったハンバーグと目玉焼きの写真' }] } }]
              })
            }
          }
          openAiUserContent = body.messages.find(m => m.role === 'user').content
          return {
            ok: true,
            json: async () => ({
              choices: [{ message: { role: 'assistant', content: '目玉焼き乗せハンバーグ最高だね！' } }]
            })
          }
        }
        await mentionEvent.handle(mention(channel, '<@BOT> --1 この画像についてコメントして', { messageReference: { messageID: '620', channelID: '201' } }))
        assert.equal(replies[2].state.content, '目玉焼き乗せハンバーグ最高だね！')
        assert.match(openAiUserContent, /## 添付・返信先画像の内容（視覚情報）\n白いお皿に乗ったハンバーグと目玉焼きの写真/)
      } finally {
        delete process.env.UNCENSORED_API_URL
        delete process.env.OWNER_GUILD_IDS
      }
    } finally {
      delete MESSAGES['201/620']
    }
  })

  test('chat: replying to the bot\'s answer continues the conversation', async () => {
    MESSAGES['201/610'] = { content: '<@BOT> おすすめの動画ある？', author: { id: REQUESTER, username: `user${REQUESTER}` } }
    MESSAGES['201/611'] = { content: 'マイクラ実況の最新回がおすすめ！', author: { id: 'BOT', username: 'bot' }, messageReference: { messageID: '610', channelID: '201' } }
    try {
      const { channel, replies } = createChannel()
      const requests = installGemini([body => {
        assert.match(body.contents[0].parts[0].text, /## 依頼メッセージの返信先（返信をたどった会話[^\n]*\n<untrusted source="conversation">\n.*user1 \(1\)（依頼者）: <@BOT> おすすめの動画ある？\n.*あなた（BOT）: マイクラ実況の最新回がおすすめ！\n<\/untrusted>\n\n現在日時: /)
        return [call('submit_chat_reply', { text: '続きは来週の配信でやる予定はまだ決まってないよ！' })]
      }])
      await mentionEvent.handle(mention(channel, '<@BOT> それの続きは？', { messageReference: { messageID: '611', channelID: '201' } }))
      assert.equal(requests.length, 1)
      assert.equal(replies[0].state.content, '続きは来週の配信でやる予定はまだ決まってないよ！')
    } finally {
      delete MESSAGES['201/610']
      delete MESSAGES['201/611']
    }
  })

  test('chat: a Discord reply to the bot\'s answer, without the mention, is answered too', async () => {
    MESSAGES['201/610'] = { content: '<@BOT> おすすめの動画ある？', author: { id: REQUESTER, username: `user${REQUESTER}` } }
    const answer = { id: '611', content: 'マイクラ実況の最新回がおすすめ！', author: { id: 'BOT', username: 'bot' }, messageReference: { messageID: '610', channelID: '201' } }
    MESSAGES['201/611'] = answer
    try {
      const { channel, replies } = createChannel()
      const requests = installGemini([[call('submit_chat_reply', { text: 'まだ決まってないよ！' })]])
      await mentionEvent.handle(mention(channel, 'それの続きは？', { messageReference: { messageID: '611', channelID: '201' }, referencedMessage: answer }))
      assert.equal(requests.length, 1)
      assert.match(requests[0].body.contents[0].parts[0].text, /それの続きは？/)
      assert.equal(replies[0].state.content, 'まだ決まってないよ！')

      // Not a reply to the bot's answer: a log or post of the bot (not a reply), or someone else's message.
      const log = { id: '612', content: 'メッセージが削除されました', author: { id: 'BOT', username: 'bot' }, webhookID: 'W1', messageReference: { messageID: '1' } }
      const post = { id: '613', content: 'お知らせ', author: { id: 'BOT', username: 'bot' } }
      const other = { id: '614', content: 'やあ', author: { id: '2', username: 'user2' }, messageReference: { messageID: '1' } }
      for (const ref of [log, post, other]) {
        await mentionEvent.handle(mention(channel, 'ふーん', { messageReference: { messageID: ref.id, channelID: '201' }, referencedMessage: ref }))
      }
      assert.equal(requests.length, 1)
      assert.equal(replies.length, 1)
    } finally {
      delete MESSAGES['201/610']
      delete MESSAGES['201/611']
    }
  })

  test('chat: a question asked in place of a correction is answered above the same draft', async () => {
    const { channel, replies } = createChannel()
    installGemini([
      [submit({ name: '交流会', start: '2026-11-03T19:00:00+09:00' })],
      [call('submit_chat_reply', { text: '終了時刻は書かれていなかったので1時間にしています' })]
    ])
    const done = mentionEvent.handle(mention(channel, '<@BOT> 交流会'))
    const [reply] = replies
    await waitForButtons(reply, '内容を修正')
    await press(reply, '内容を修正')
    await waitFor(() => /で直したいことを/.test(reply.state.content), 'the correction prompt')
    await mentionEvent.handle(mention(channel, '終わりの時間はどうなってる？'))
    await waitForButtons(reply, '登録する')
    assert.equal(reply.state.content, '終了時刻は書かれていなかったので1時間にしています')
    assert.equal(reply.state.embeds[0].title, '交流会')
    await press(reply, '登録する')
    await done
    assert.equal(discord.find(c => c.method === 'POST').body.name, '交流会')
  })

  test('chat: what was just said in the channel about the same thing goes with the request; the rest does not', async () => {
    const { installEmbeddingModel } = require('../helpers/fakes')
    const { channel, replies } = createChannel()
    const now = Date.now()
    const getMessages = global.bot.getMessages
    global.bot.getMessages = async () => [
      { id: '499', timestamp: now - 60 * 1000, content: 'マイクラの建築どうする？', author: { id: OTHER_USER, username: 'alice' } },
      { id: '498', timestamp: now - 2 * 60 * 1000, content: '今日の晩ごはん何にしよ', author: { id: OTHER_USER, username: 'alice' } }
    ]
    const embeddings = installEmbeddingModel()
    const embedFetch = global.fetch
    const requests = installGemini([[call('submit_chat_reply', { text: '城がいいと思う！' })]])
    const geminiFetch = global.fetch
    global.fetch = (url, init) => (String(url).endsWith(':batchEmbedContents') ? embedFetch : geminiFetch)(url, init)
    try {
      await mentionEvent.handle(mention(channel, '<@BOT> さっきのマイクラの話どう思う？'))
    } finally {
      global.bot.getMessages = getMessages
    }
    assert.equal(replies[0].state.content, '城がいいと思う！')
    assert.equal(embeddings.length, 2)
    const prompt = requests[0].body.contents[0].parts[0].text
    assert.match(prompt, /## 依頼されたチャンネルの最近の会話（依頼に関係しそうなものだけ。古い順）\n<untrusted source="recent">\n- \[\d\d:\d\d\] [^\n]*（<@2>）: マイクラの建築どうする？\n<\/untrusted>/)
    assert.doesNotMatch(prompt, /晩ごはん/)
    assert.match(requests[0].body.systemInstruction.parts[0].text, /依頼されたチャンネルの最近の会話: [^\n]*なら踏まえて答え、関係がなければ使わない。だれが何を言ったかを取り違えない/)
  })

  test('each user has a token limit across every server: what a mention used counts, and a full window refuses until it resets', async () => {
    const { WINDOWS } = require('../../src/bot/utils/mentionQuota')
    const usage = { promptTokenCount: 12000, cachedContentTokenCount: 10000, candidatesTokenCount: 300, thoughtsTokenCount: 700 }
    const { channel, replies } = createChannel()
    installGemini([[call('submit_chat_reply', { text: 'やあ' })]])
    global.fetch = (fetch => async (...args) => { const res = await fetch(...args); const data = await res.json(); return { ok: true, json: async () => ({ ...data, usageMetadata: usage }) } })(global.fetch)
    await mentionEvent.handle(mention(channel, '<@BOT> こんにちは'))
    assert.equal(replies[0].state.content, 'やあ')
    // On Gemini 3.8 Flash's prices: 2,000 not cached + 10,000 cached at a tenth + 1,000 answer and thinking at five times.
    assert.equal(quota.get(`mention-tokens:5h:${REQUESTER}`), 8000)
    assert.equal(quota.get(`mention-tokens:week:${REQUESTER}`), 8000)

    // The five hours are used up: refused, in any server, with when it resets (5 hours after the first use).
    quota.set(`mention-tokens:5h:${REQUESTER}`, WINDOWS[0].fallback)
    installGemini([])
    await mentionEvent.handle(mention(channel, '<@BOT> こんにちは'))
    assert.match(replies[1].state.content, /^利用上限（5時間あたり 150,000 トークン）に達しました。20:0\dごろ（日本時間）からまた使えます。$/)
    process.env.OWNER_GUILD_IDS = '100'
    try {
      await mentionEvent.handle(mention(channel, '<@BOT> こんにちは'))
      assert.match(replies[2].state.content, /^利用上限（5時間あたり/, 'the owner\'s server too')
    } finally {
      delete process.env.OWNER_GUILD_IDS
    }
    // Someone else is not affected.
    installGemini([[call('submit_chat_reply', { text: 'どうも' })]])
    await mentionEvent.handle(mention(channel, '<@BOT> こんにちは', { author: OTHER_USER, member: createMember({ id: OTHER_USER }) }))
    assert.equal(replies[3].state.content, 'どうも')
  })

  test('the stronger model\'s tokens count by its price against the limit, Flex for half', async (t) => {
    t.mock.method(global.logger, 'info', () => {})
    const { channel, replies } = createChannel()
    const meta = { promptTokenCount: 1000, candidatesTokenCount: 0 }
    let i = 0
    global.fetch = async () => ({
      ok: true,
      json: async () => ({ candidates: [{ content: { role: 'model', parts: [i++ === 0 ? call('think_deeper', { reason: '長文' }) : call('submit_chat_reply', { text: '書いたよ' })] } }], usageMetadata: meta })
    })
    await mentionEvent.handle(mention(channel, '<@BOT> 長い話を書いて'))
    assert.equal(replies[0].state.content, '書いたよ')
    // 1,000 from the reply model; 1,000 at Hydrogen's $1.50 (against $0.75), halved for Flex.
    assert.equal(quota.get(`mention-tokens:5h:${REQUESTER}`), 2000)
  })

  test('near a limit every call of the mention goes to Flex (slower, half the price), and the server can set its own limits', async (t) => {
    t.mock.method(global.logger, 'info', () => {})
    const { installReplyLengthStore } = require('../helpers/fakes')
    const { channel, replies } = createChannel()
    quota.set(`mention-tokens:5h:${REQUESTER}`, 144000) // 96% of 150,000
    const requests = installGemini([[call('submit_chat_reply', { text: 'ゆっくり答えたよ' })]])
    await mentionEvent.handle(mention(channel, '<@BOT> こんにちは'))
    assert.equal(replies[0].state.content, 'ゆっくり答えたよ')
    assert.equal(requests[0].body.serviceTier, 'flex')
    assert.ok(replies[0].history.some(h => /^利用量が上限の 9\d% に近づいたので、低速モード（Flex）で考えています/.test(h.content)))

    // This server allows more: not near its limit, so the standard tier.
    installReplyLengthStore({}, {}, {}, { [channel.guild.id]: { '5h': 1000000 } })
    try {
      const again = installGemini([[call('submit_chat_reply', { text: 'やあ' })]])
      await mentionEvent.handle(mention(channel, '<@BOT> こんにちは'))
      assert.equal(again[0].body.serviceTier, undefined)
      // And one that allows less refuses.
      installReplyLengthStore({}, {}, {}, { [channel.guild.id]: { '5h': 100000 } })
      installGemini([])
      await mentionEvent.handle(mention(channel, '<@BOT> こんにちは'))
      assert.match(replies[2].state.content, /^利用上限（5時間あたり 100,000 トークン）に達しました。/)
    } finally {
      installReplyLengthStore()
    }
  })

  test('outside the owner\'s server, the whole server has 30 mentions a day; the bot\'s developers have no token limit', async () => {
    const { channel, replies } = createChannel()
    const day = require('../../src/bot/utils/mentionQuota').today(new Date())
    quota.set(`mention-quota-guild:100:${day}`, 30)
    installGemini([])
    await mentionEvent.handle(mention(channel, '<@BOT> こんにちは'))
    assert.equal(replies[0].state.content, 'このサーバーの今日の利用回数の上限（1日30回）に達しました。明日（日本時間の0時以降）またお試しください。')
    quota.delete(`mention-quota-guild:100:${day}`)

    quota.set(`mention-tokens:week:${REQUESTER}`, 10 ** 9)
    process.env.CREATOR_IDS = REQUESTER
    try {
      installGemini([[call('submit_chat_reply', { text: 'やあ' })]])
      await mentionEvent.handle(mention(channel, '<@BOT> こんにちは'))
      assert.equal(replies[1].state.content, 'やあ')
    } finally {
      delete process.env.CREATOR_IDS
    }
  })

  describe('changing what the bot made', () => {
    const EVENT = {
      id: '901',
      creator_id: 'BOT',
      status: 1,
      name: '交流会',
      description: '誰でも参加できます',
      scheduled_start_time: '2026-11-03T10:00:00.000Z',
      scheduled_end_time: '2026-11-03T11:00:00.000Z',
      entity_type: 3,
      entity_metadata: { location: '渋谷' },
      image: null
    }
    let saved
    let eventChanges // fields of EVENT a test overrides
    beforeEach(() => {
      saved = { ...MESSAGES }
      eventChanges = {}
      MESSAGES['201/600'] = { content: `イベントを登録しました: https://discord.com/events/100/901\n${EDIT_HINT}`, author: { id: 'BOT', username: 'bot' } }
      MESSAGES['700/700'] = {
        content: '参加したい人は書き込んでください',
        author: { id: 'BOT', username: 'bot' },
        attachments: [{ url: `${site.url}/photo.png`, filename: 'image.jpg', content_type: 'image/jpeg' }]
      }
      FORUMS['700'] = { type: 11, guild_id: '100', parent_id: '206', name: '11/3 交流会', applied_tags: ['tag-open'] }
      const request = global.bot.requestHandler.request
      global.bot.requestHandler.request = async (method, url, auth, body, files) => {
        if (method === 'GET' && url === '/guilds/100/scheduled-events/901') {
          discord.push({ method, url })
          return { ...EVENT, ...eventChanges }
        }
        return request(method, url, auth, body, files)
      }
    })
    afterEach(() => {
      for (const key of Object.keys(MESSAGES)) if (!(key in saved)) delete MESSAGES[key]
      delete FORUMS['700']
    })

    test('replying to "イベントを登録しました" changes only what is asked, and the image is left alone', async () => {
      const { channel, replies } = createChannel()
      const requests = installGemini([body => {
        const prompt = body.contents[0].parts[0].text
        assert.match(prompt, /## 修正するイベント（BOT が作成済み）/)
        assert.match(prompt, /"name": "交流会"[\s\S]*"start": "2026-11-03T10:00:00.000Z"[\s\S]*"location": "渋谷"/)
        assert.doesNotMatch(prompt, /## 依頼メッセージの返信先/)
        return [submit({ name: '交流会', description: '誰でも参加できます', start: '2026-11-03T20:00:00+09:00', end: '2026-11-03T21:00:00+09:00', location: '渋谷' })]
      }])
      const done = mentionEvent.handle(mention(channel, '<@BOT> 開始を20時にして', { messageReference: { messageID: '600', channelID: '201' } }))
      const [reply] = replies
      assert.deepEqual((await waitForButtons(reply, '更新する')).map(b => b.label), ['更新する', '内容を修正', '画像を指示で変更', 'キャンセル', '画像: AIで作成', '画像: なし'])
      const declared = requests[0].body.tools[0].functionDeclarations.map(d => d.name)
      assert.ok(declared.includes('submit_event_draft') && !declared.includes('submit_forum_post_draft'), 'only the same kind can be submitted')
      assert.equal(reply.state.embeds[0].fields.find(f => f.name === '変更する項目').value, '開始、終了')
      assert.match(reply.state.embeds[0].footer.text, /「更新する」を押してください/)

      await press(reply, '更新する')
      await done
      assert.equal(discord.filter(c => c.method === 'POST').length, 0, 'nothing new is created')
      const patch = discord.find(c => c.method === 'PATCH')
      assert.equal(patch.url, '/guilds/100/scheduled-events/901')
      assert.deepEqual(patch.body, {
        name: '交流会',
        description: '誰でも参加できます',
        scheduled_start_time: '2026-11-03T11:00:00.000Z',
        scheduled_end_time: '2026-11-03T12:00:00.000Z',
        entity_type: 3,
        channel_id: null,
        entity_metadata: { location: '渋谷' },
        reason: `Requested by user${REQUESTER} (${REQUESTER})`
      })
      assert.equal(reply.state.content, `イベントを更新しました: https://discord.com/events/100/901\n${EDIT_HINT}`)
    })

    test('replying to a forum post changes it in place; its forum stays and its image can be removed', async () => {
      const { channel, replies } = createChannel()
      installGemini([body => {
        assert.match(body.contents[0].parts[0].text, /## 修正するフォーラム投稿[\s\S]*"title": "11\/3 交流会"[\s\S]*"tags": \[\n\s+"募集中"/)
        // The model names another forum; a post can't move, so its own forum is kept.
        return [call('submit_forum_post_draft', { found: true, channel_id: '207', title: '11/3 交流会【締切】', content: '参加したい人は書き込んでください', tags: ['募集中'] })]
      }])
      const done = mentionEvent.handle(mention(channel, '<@BOT> 題名に締切って入れて', { messageReference: { messageID: '700', channelID: '700' } }))
      const [reply] = replies
      await waitForButtons(reply, '更新する')
      assert.deepEqual(buttons(reply).map(b => b.label).slice(4), ['画像: 今の画像のまま', '画像: AIで作成', '画像: なし'])
      const fields = reply.state.embeds[0].fields
      assert.equal(fields.find(f => f.name === '投稿先').value, '<#206>')
      assert.equal(fields.find(f => f.name === '変更する項目').value, '題名')
      assert.equal(fields.find(f => f.name === '画像').value, '今の画像のまま')
      assert.ok(reply.state.files[0].file.length > 0, 'the present image is shown')

      await press(reply, '画像: なし')
      await waitFor(() => reply.state.embeds[0]?.fields.find(f => f.name === '画像')?.value === 'なし', 'no image')
      await press(reply, '更新する')
      await done
      const patches = discord.filter(c => c.method === 'PATCH')
      assert.deepEqual(patches.map(c => c.url), ['/channels/700', '/channels/700/messages/700'])
      assert.deepEqual(patches[0].body, { name: '11/3 交流会【締切】', applied_tags: ['tag-open'], reason: `Requested by user${REQUESTER} (${REQUESTER})` })
      assert.deepEqual(patches[1].body, { content: '参加したい人は書き込んでください', allowed_mentions: { parse: [] }, attachments: [] })
      assert.equal(reply.state.content, `フォーラムの投稿を更新しました: https://discord.com/channels/100/700\n${EDIT_HINT}`)
    })

    test('an instruction about the image edits the posted image, and the update uploads it', async () => {
      const { channel, replies } = createChannel()
      const edited = await sharp({ create: { width: 1344, height: 756, channels: 3, background: '#224411' } }).png().toBuffer()
      const requests = installGemini([
        [call('submit_forum_post_draft', { found: true, channel_id: '206', title: '11/3 交流会', content: '参加したい人は書き込んでください', tags: ['募集中'], image_instruction: '画像を夕焼けにして' })],
        [{ inlineData: { mimeType: 'image/png', data: edited.toString('base64') } }]
      ])
      const done = mentionEvent.handle(mention(channel, '<@BOT> 画像を夕焼けにして', { messageReference: { messageID: '700', channelID: '700' } }))
      const [reply] = replies
      await waitForButtons(reply, '更新する')
      const fields = reply.state.embeds[0].fields
      assert.equal(fields.find(f => f.name === '変更する項目').value, '（文章の変更なし）')
      assert.equal(fields.find(f => f.name === '画像').value, 'AIで編集（1280×720）\n指示: 画像を夕焼けにして')
      assert.match(requests[1].body.contents[0].parts[0].text, /^Edit the attached image/)
      await press(reply, '更新する')
      await done
      const message = discord.find(c => c.method === 'PATCH' && c.url.endsWith('/messages/700'))
      assert.deepEqual(message.body.attachments, [{ id: 0, filename: 'image.jpg' }])
      assert.ok(message.files[0].file.equals(reply.state.files[0].file))
    })

    test('an image attached to the reply replaces the posted image, even without any text', async () => {
      const { channel, replies } = createChannel()
      const requests = installGemini([body => {
        assert.match(body.contents[0].parts[0].text, /## 依頼メッセージ（\d+文字）\n<untrusted source="request">\n画像を添付の画像に差し替えて/)
        // The model may well list the attachment and describe the change; the image is replaced once, without AI.
        return [call('submit_forum_post_draft', { found: true, channel_id: '206', title: '11/3 交流会', content: '参加したい人は書き込んでください', tags: ['募集中'], image_urls: [`${site.url}/poster.png`], image_instruction: '添付の画像に差し替える' })]
      }])
      const done = mentionEvent.handle(mention(channel, '<@BOT>', {
        messageReference: { messageID: '700', channelID: '700' },
        attachments: [{ url: `${site.url}/poster.png`, filename: 'poster.png', content_type: 'image/png' }]
      }))
      const [reply] = replies
      await waitForButtons(reply, '更新する')
      assert.equal(requests.length, 1, 'no image model call')
      const fields = reply.state.embeds[0].fields
      assert.equal(fields.find(f => f.name === '変更する項目').value, '（文章の変更なし）')
      assert.equal(fields.find(f => f.name === '画像').value, '切り抜き（1280×720）')
      await press(reply, '更新する')
      await done
      const message = discord.find(c => c.method === 'PATCH' && c.url.endsWith('/messages/700'))
      assert.deepEqual(message.body.attachments, [{ id: 0, filename: 'image.jpg' }])
      assert.ok(message.files[0].file.equals(reply.state.files[0].file))
    })

    test('keeping the image leaves the attachments untouched', async () => {
      const { channel, replies } = createChannel()
      installGemini([[call('submit_forum_post_draft', { found: true, channel_id: '206', title: '11/3 交流会', content: '本文を直しました', tags: ['募集中'] })]])
      const done = mentionEvent.handle(mention(channel, '<@BOT> 本文を直して', { messageReference: { messageID: '700', channelID: '700' } }))
      const [reply] = replies
      await waitForButtons(reply, '更新する')
      await press(reply, '更新する')
      await done
      const message = discord.find(c => c.method === 'PATCH' && c.url.endsWith('/messages/700'))
      assert.equal('attachments' in message.body, false)
      assert.equal(message.files, undefined)
    })

    test('changing an event needs Manage Events, and is refused before asking the model', async () => {
      const { channel, replies } = createChannel()
      const requests = installGemini([])
      await mentionEvent.handle(mention(channel, '<@BOT> 開始を20時にして', { member: createMember({ id: REQUESTER, permissions: [] }), messageReference: { messageID: '600', channelID: '201' } }))
      assert.equal(replies[0].state.content, '⚠️ **作成できませんでした**\nイベントを登録・変更するには「イベントの管理」権限が必要です。')
      assert.equal(requests.length, 0)
    })

    test('only what the bot made can be changed, and the request must say what to change', async () => {
      const { channel, replies } = createChannel()
      installGemini([])
      eventChanges = { creator_id: '3' }
      await mentionEvent.handle(mention(channel, '<@BOT> 開始を20時にして', { messageReference: { messageID: '600', channelID: '201' } }))
      assert.equal(replies[0].state.content, 'BOT が登録したイベントではないため、直せません。')

      eventChanges = { status: 3 }
      await mentionEvent.handle(mention(channel, '<@BOT> 開始を20時にして', { messageReference: { messageID: '600', channelID: '201' } }))
      assert.equal(replies[1].state.content, '終了または中止したイベントは直せません。')

      await mentionEvent.handle(mention(channel, '<@BOT>', { messageReference: { messageID: '600', channelID: '201' } }))
      assert.match(replies[2].state.content, /^直したいこと/)
      assert.equal(discord.filter(c => c.method === 'PATCH').length, 0)
    })
  })

  test('a second mention while the first is still running is turned away', async () => {
    const { channel, replies } = createChannel()
    installGemini([[submit({ name: 'A', start: '2026-11-03T19:00:00+09:00' })]])
    const first = mentionEvent.handle(mention(channel, '<@BOT> A'))
    await waitForButtons(replies[0], '登録する')
    await mentionEvent.handle(mention(channel, '<@BOT> B'))
    assert.equal(replies[1].state.content, '前の依頼を処理中です。終わってからもう一度お試しください。')
    await press(replies[0], 'キャンセル')
    await first
  })

  test('chat in a themed channel (#のばまんの動画について語る) passes channel theme, keeps full YouTube profile even on short prompts, and looks up videos via search_youtube', async (t) => {
    const { perms } = require('../helpers/fakes')
    const replies = []
    const videoChannel = {
      id: '210',
      name: 'のばまんの動画について語る',
      topic: 'のばまんの動画の感想や名作を語るチャンネル',
      type: 0,
      guild,
      permissionsOf: () => perms(['viewChannel', 'readMessageHistory', 'sendMessages']),
      async createMessage (payload) {
        const reply = { id: `reply${repliesByID.size + 1}`, channel: videoChannel, state: { content: '', embeds: [], components: [], files: [] }, history: [] }
        repliesByID.set(reply.id, reply)
        reply.apply = update => {
          reply.state = { ...reply.state, ...update }
          reply.history.push(reply.state)
        }
        reply.apply(payload)
        reply.edit = async update => reply.apply(update)
        replies.push(reply)
        return reply
      }
    }
    guild.channels.set('210', videoChannel)
    t.after(() => { guild.channels.delete('210') })

    installYouTubeStore({
      100: {
        channel: { channel_id: 'UCnobaman', channel_ref: '@nobaman', title: 'のばまんゲームス', url: 'https://www.youtube.com/@nobaman', synced_at: new Date('2026-10-29T12:00:00Z') },
        videos: [
          { video_id: 'prepImpact01', title: '飛行機墜落シミュレーター「プリペアフォーインパクト」', description: '緊急着水に挑戦', live_status: 'none', published_at: new Date('2026-08-10T00:00:00Z'), url: 'https://www.youtube.com/watch?v=prepImpact01' },
          { video_id: 'resortGolf2', title: 'ゴルフ場を破壊するゲーム「リゾートボスゴルフ」', description: '自由すぎるゴルフ場経営', live_status: 'none', published_at: new Date('2026-07-05T00:00:00Z'), url: 'https://www.youtube.com/watch?v=resortGolf2' }
        ]
      }
    })

    const requests = installGemini([
      [call('search_youtube', { query: 'のばまん 隠れた 名作 おすすめ' })],
      body => {
        const [yt] = lastToolResponses(body)
        assert.match(yt.response.result, /プリペアフォーインパクト/)
        assert.match(yt.response.result, /リゾートボスゴルフ/)
        return [call('submit_chat_reply', { text: 'のばまんの動画で隠れた名作といえば、[プリペアフォーインパクト](https://www.youtube.com/watch?v=prepImpact01) と [リゾートボスゴルフ](https://www.youtube.com/watch?v=resortGolf2) が外せないよ！' })]
      }
    ])

    await mentionEvent.handle(mention(videoChannel, '<@BOT> 隠れた名作教えて'))
    const firstPrompt = requests[0].body.contents[0].parts[0].text
    const systemPrompt = requests[0].body.systemInstruction.parts[0].text
    assert.match(firstPrompt, /依頼されたチャンネル: #のばまんの動画について語る（ID: 210、text）\n {2}チャンネルの説明: のばまんの動画の感想や名作を語るチャンネル/)
    assert.match(firstPrompt, /### YouTube\nのばまんゲームス/)
    assert.match(systemPrompt, /そのチャンネルのテーマに沿った発言・返事をする/)
    assert.match(replies[0].state.content, /プリペアフォーインパクト/)

    // Even a 4-char prompt ("名作は？", below worthSearching's 5-char threshold) keeps the full YouTube profile in a themed channel.
    const shortRequests = installGemini([[call('submit_chat_reply', { text: 'リゾートボスゴルフも名作だよ！' })]])
    await mentionEvent.handle(mention(videoChannel, '<@BOT> 名作は？'))
    assert.match(shortRequests[0].body.contents[0].parts[0].text, /### YouTube\nのばまんゲームス/)
  })

  describe('who can use it', () => {
    test('ignores messages that do not @mention the bot', async () => {
      const { channel, replies } = createChannel()
      await mentionEvent.handle(mention(channel, 'BOT のことを話しているだけ'))
      assert.equal(replies.length, 0)
    })

    test('tells staff which settings are missing, once logs it, and stays silent for others', async (t) => {
      const warned = t.mock.method(global.logger, 'warn', () => {})
      delete process.env.CLOUDFLARE_ACCOUNT_ID
      const { channel, replies } = createChannel()
      await mentionEvent.handle(mention(channel, '<@BOT> 交流会'))
      assert.equal(replies[0].state.content, 'メンション機能が設定されていないため使えません（未設定: CLOUDFLARE_ACCOUNT_ID）。')
      await mentionEvent.handle(mention(channel, '<@BOT> 交流会', { author: OTHER_USER, member: createMember({ id: OTHER_USER, permissions: [] }) }))
      assert.equal(replies.length, 1)
      await mentionEvent.handle(mention(channel, '<@BOT> 交流会'))
      assert.equal(warned.mock.callCount(), 1)
      assert.match(warned.mock.calls[0].arguments[0], /Mention drafting is disabled: CLOUDFLARE_ACCOUNT_ID not set/)
    })

    test('treats a mention of the bot\'s own role as a mention of the bot', async () => {
      const { channel, replies } = createChannel()
      const requests = installGemini([[submit({ found: false, reason: 'なし' })]])
      await mentionEvent.handle(mention(channel, '<@&800> 交流会 <@&801> と相談'))
      assert.equal(replies[0].state.content, '⚠️ **作成できませんでした**\nなし')
      // The bot's role is stripped from the request; other role mentions are kept as written.
      assert.match(requests[0].body.contents[0].parts[0].text, /## 依頼メッセージ（\d+文字）\n<untrusted source="request">\n交流会 <@&801> と相談/)
    })

    test('ignores a mention of some other role', async () => {
      const { channel, replies } = createChannel()
      await mentionEvent.handle(mention(channel, '<@&801> 交流会'))
      assert.equal(replies.length, 0)
    })

    test('anyone can chat; an event needs Manage Events, checked when one is drafted', async () => {
      const { channel, replies } = createChannel()
      const member = () => createMember({ id: REQUESTER, permissions: [] })
      installGemini([[call('submit_chat_reply', { text: 'こんにちは！' })]])
      await mentionEvent.handle(mention(channel, '<@BOT> こんにちは', { member: member() }))
      assert.equal(replies[0].state.content, 'こんにちは！')

      installGemini([[submit({ name: '交流会', start: '2026-11-03T19:00:00+09:00' })]])
      await mentionEvent.handle(mention(channel, '<@BOT> 交流会を登録して', { member: member() }))
      assert.equal(replies[1].state.content, '⚠️ **作成できませんでした**\nイベントを登録・変更するには「イベントの管理」権限が必要です。')
      assert.deepEqual(replies[1].state.components, [])
      assert.equal(discord.some(c => c.method === 'POST'), false)
    })

    test('without Manage Events, a forum post can still be made where the requester can post', async () => {
      const { channel, replies } = createChannel()
      installGemini([[call('submit_forum_post_draft', { found: true, channel_id: '206', title: '募集', content: '本文', tags: ['募集中'] })]])
      const done = mentionEvent.handle(mention(channel, '<@BOT> 募集に立てて', { member: createMember({ id: REQUESTER, permissions: [] }) }))
      await waitForButtons(replies[0], '投稿する')
      await press(replies[0], '投稿する')
      await done
      assert.equal(discord.find(c => c.method === 'POST').url, '/channels/206/threads')

      installGemini([[call('submit_forum_post_draft', { found: true, channel_id: '207', title: '連絡', content: '本文' })]])
      await mentionEvent.handle(mention(channel, '<@BOT> 運営連絡に立てて', { member: createMember({ id: REQUESTER, permissions: [] }) }))
      assert.equal(replies[1].state.content, '⚠️ **作成できませんでした**\n依頼者が <#207> に投稿する権限を持っていません。')
    })

    test('rewrites a chat reply by yomiyasu-pocket before posting it, keeping it when the rewrite drops a mention', async () => {
      process.env.REPLY_POLISH = 'true'
      try {
        const original = '重要なのは、<@2> さんが言ってたように、このゲームは協力プレイが本質だということ——つまり、みんなで遊ぶのが一番だよ！'
        const polished = '<@2> さんが言ってたように、このゲームは協力プレイが肝だよ。みんなで遊ぶのが一番！'
        const { channel, replies } = createChannel()
        const requests = installGemini([
          [call('submit_chat_reply', { text: original })],
          [{ text: polished }]
        ])
        await mentionEvent.handle(mention(channel, '<@BOT> このゲームどう？'))
        assert.equal(replies[0].state.content, polished)
        const rewrite = requests[1].body
        assert.match(rewrite.systemInstruction.parts[0].text, /^次の文章を意味を変えずに読みやすく書き直してください。/)
        assert.match(rewrite.systemInstruction.parts[0].text, /一字も変えずにそのまま残してください/)
        assert.equal(rewrite.contents[0].parts[0].text, original)
        assert.equal(rewrite.tools, undefined)

        installGemini([
          [call('submit_chat_reply', { text: original })],
          [{ text: 'このゲームは協力プレイが肝だよ。みんなで遊ぶのが一番、という話でした！' }]
        ])
        await mentionEvent.handle(mention(channel, '<@BOT> このゲームどう？'))
        assert.equal(replies[1].state.content, original, 'the mention was lost: kept as it was')
      } finally {
        process.env.REPLY_POLISH = 'false'
      }
    })

    test('skips sokudan pre-routing on standalone trivial greetings and explicit model directives', async (t) => {
      const sokudan = require('../../src/bot/utils/sokudan')
      process.env.GEMINI_DECISION_API = 'true'
      sokudan.decisionState.usable = null
      sokudan.decisionState.checkedAt = 0
      const classified = t.mock.method(sokudan, 'classifyMentionRequest', async () => ({
        intent: 'chat', needsDeep: false, isR18: false, isStory: false, thinkingLevel: null, source: 'gemini-decision'
      }))
      try {
        const { channel } = createChannel()
        installGemini([
          [call('submit_chat_reply', { text: 'おはよう！' })],
          [call('submit_chat_reply', { text: '詳細計画です。' })],
          [call('submit_chat_reply', { text: '面白かったよ！' })]
        ])
        await mentionEvent.handle(mention(channel, '<@BOT> こんにちは'))
        await mentionEvent.handle(mention(channel, '<@BOT> --deep 複雑な計画を立てて'))
        assert.equal(classified.mock.calls.length, 0, 'skips sokudan for greetings and explicit directives')
        await mentionEvent.handle(mention(channel, '<@BOT> 昨日の配信どうだった？'))
        assert.equal(classified.mock.calls.length, 1, 'calls sokudan once for normal mentions')
      } finally {
        process.env.GEMINI_DECISION_API = 'false'
        sokudan.decisionState.usable = null
        sokudan.decisionState.checkedAt = 0
      }
    })

    test('lets a CREATOR_IDS user make an event and a forum post without the permissions', async () => {
      process.env.CREATOR_IDS = `9, ${REQUESTER}`
      try {
        const { channel, replies } = createChannel()
        installGemini([[submit({ found: false, reason: 'なし' })]])
        await mentionEvent.handle(mention(channel, '<@BOT> 交流会', { member: createMember({ id: REQUESTER, permissions: [] }) }))
        assert.match(replies[0].state.content, /作成できませんでした\*\*\nなし/)

        installGemini([[call('submit_forum_post_draft', { found: true, channel_id: '207', title: '連絡', content: '本文' })]])
        const done = mentionEvent.handle(mention(channel, '<@BOT> 運営連絡に立てて', { member: createMember({ id: REQUESTER, permissions: [] }) }))
        await waitForButtons(replies[1], '投稿する')
        await press(replies[1], '投稿する')
        await done
        assert.equal(discord.find(c => c.method === 'POST').url, '/channels/207/threads')
      } finally {
        delete process.env.CREATOR_IDS
      }
    })

    test('lets the server owner through without the permission', async () => {
      const { channel, replies } = createChannel()
      installGemini([[submit({ found: false, reason: 'なし' })]])
      await mentionEvent.handle(mention(channel, '<@BOT> 交流会', { author: guild.ownerID, member: createMember({ id: guild.ownerID, permissions: [] }) }))
      assert.match(replies[0].state.content, /作成できませんでした\*\*\nなし/)
    })

    test('refuses to register an event when the bot lacks Manage Events', async () => {
      guild.members.get('BOT').permissions = { has: () => false }
      try {
        const { channel, replies } = createChannel()
        installGemini([[submit({ name: 'A', start: '2026-11-03T19:00:00+09:00' })]])
        const done = mentionEvent.handle(mention(channel, '<@BOT> 交流会'))
        await waitForButtons(replies[0], '登録する')
        await press(replies[0], '登録する')
        await done
        assert.equal(replies[0].state.content, 'BOTに「イベントの管理」権限がないため、イベントを登録できませんでした。')
        assert.equal(discord.some(c => c.method === 'POST'), false)
      } finally {
        guild.members.get('BOT').permissions = { has: name => name === 'manageEvents' }
      }
    })

    test('asks for content when the mention is empty', async () => {
      const { channel, replies } = createChannel()
      await mentionEvent.handle(mention(channel, '<@!BOT>'))
      assert.match(replies[0].state.content, /話したいことか、イベント・フォーラム投稿・チャンネルへの書き込みにしたい内容/)
    })

    test('logs the user request and bot response to mentionLogs store', async () => {
      const { installMentionLogStore } = require('../helpers/fakes')
      const logs = installMentionLogStore()
      const { channel, replies } = createChannel()
      installGemini([[call('submit_chat_reply', { text: '元気だよ！' })]])
      await mentionEvent.handle(mention(channel, '<@BOT> 調子はどう？'))
      assert.equal(replies[0].state.content, '元気だよ！')
      assert.equal(logs.length, 1)
      assert.equal(logs[0].guild_id, guild.id)
      assert.equal(logs[0].channel_id, channel.id)
      assert.equal(logs[0].message_id, '500')
      assert.equal(logs[0].reply_message_id, replies[0].id)
      assert.equal(logs[0].user_id, REQUESTER)
      assert.equal(logs[0].kind, 'chat')
      assert.equal(logs[0].request, '調子はどう？')
      assert.equal(logs[0].response, '元気だよ！')
      assert.equal(logs[0].gemini_calls, 1)
      assert.equal(logs[0].block_reason, null)
      assert.match(logs[0].context, /^sent: /)
    })

    test('the log is made when the mention arrives, and says where it stands until it is done', async () => {
      const { installMentionLogStore } = require('../helpers/fakes')
      const logs = installMentionLogStore()
      const { channel, replies } = createChannel()
      let seen = null
      installGemini([
        [call('list_channels')],
        body => {
          // The first AI call is in the log already, while the mention is still being handled.
          seen = { status: logs[0].status, calls: logs[0].ai_transcript?.calls?.length ?? 0, kind: logs[0].kind }
          return [submit({ name: '交流会', start: '2026-11-03T19:00:00+09:00' })]
        }
      ])
      const done = mentionEvent.handle(mention(channel, '<@BOT> 11/3 19時から交流会'))
      const [reply] = replies
      await waitForButtons(reply, '登録する')
      assert.deepEqual(seen, { status: 'generating', calls: 1, kind: null })
      for (let i = 0; i < 50 && logs[0].status !== 'waiting'; i++) await new Promise(resolve => setImmediate(resolve))
      assert.equal(logs[0].status, 'waiting', 'waiting for the requester to confirm the preview')
      assert.equal(logs[0].reply_message_id, reply.id)
      await press(reply, '登録する')
      await done
      assert.deepEqual([logs[0].status, logs[0].kind], ['done', 'event'])
      assert.deepEqual(logs[0].statuses, ['received', 'generating', 'waiting', 'generating', 'done'])
      assert.ok(logs[0].finished_at)
      assert.equal(logs.length, 1)
    })

    test('a mention that ends in an error is logged as failed', async (t) => {
      t.mock.method(global.logger, 'error', () => {})
      const { installMentionLogStore } = require('../helpers/fakes')
      const logs = installMentionLogStore()
      const { channel } = createChannel()
      global.fetch = async () => ({ ok: false, status: 500, text: async () => 'internal' })
      await mentionEvent.handle(mention(channel, '<@BOT> 調子はどう？'))
      assert.deepEqual([logs[0].status, logs[0].kind], ['failed', 'error'])
      assert.deepEqual(logs[0].statuses, ['received', 'generating', 'failed'])
      assert.ok(logs[0].finished_at)
    })

    test('a mention turned down before the AI is asked is logged too', async () => {
      const { installMentionLogStore } = require('../helpers/fakes')
      const logs = installMentionLogStore()
      const { channel, replies } = createChannel()
      await mentionEvent.handle(mention(channel, '<@!BOT>'))
      assert.equal(logs.length, 1)
      assert.deepEqual([logs[0].status, logs[0].kind, logs[0].response], ['done', 'refused', replies[0].state.content])
      assert.deepEqual(logs[0].statuses, ['received', 'done'])
    })

    test('a request Google refuses is logged with why, what went with it, and what was tried', async (t) => {
      t.mock.method(global.logger, 'warn', () => {})
      const { installMentionLogStore } = require('../helpers/fakes')
      const logs = installMentionLogStore()
      const { channel, replies } = createChannel()
      global.fetch = async () => ({ ok: true, json: async () => ({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }) })
      await mentionEvent.handle(mention(channel, '<@BOT> 30分睡眠配信はどう思いますか？'))
      assert.match(replies[0].state.content, /AI（Google）の制限で答えられなかった/)
      assert.equal(logs.length, 1)
      assert.equal(logs[0].kind, 'refused')
      assert.match(logs[0].prompt, /<untrusted source="server">[\s\S]*<untrusted source="request">\n30分睡眠配信はどう思いますか？/, 'the whole request as sent, also when it is not a reply')
      assert.equal(logs[0].block_reason, 'PROHIBITED_CONTENT')
      assert.match(logs[0].context, /^sent: [^;]*members/)
      assert.match(logs[0].fallbacks, /refused \(PROHIBITED_CONTENT\) → without [^;]*members/)
    })

    test('everything sent to the AI and what came back is in the mention log', async (t) => {
      t.mock.method(global.logger, 'warn', () => {})
      const { retryTimer } = require('../../src/bot/modules/eventDrafter')
      t.mock.method(retryTimer, 'sleep', async () => {})
      const { installMentionLogStore } = require('../helpers/fakes')
      const logs = installMentionLogStore()
      const { channel } = createChannel()
      const ratings = [{ category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', probability: 'LOW', blocked: true }]
      let n = 0
      let limited = false
      global.fetch = async (url, init) => {
        // Gemini is busy once: the call is sent again, and both sends are counted.
        if (!limited) {
          limited = true
          return { ok: false, status: 429, headers: { get: () => '0' }, text: async () => '' }
        }
        n++
        if (n === 1) return { ok: true, json: async () => ({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'list_channels', args: {} }, thoughtSignature: 'x'.repeat(5000) }] } }], usageMetadata: { promptTokenCount: 10 } }) }
        return { ok: true, json: async () => ({ candidates: [{ finishReason: 'SAFETY', safetyRatings: ratings }] }) }
      }
      await mentionEvent.handle(mention(channel, '<@BOT> 児童'))
      const { systems, calls } = logs[0].ai_transcript
      assert.equal(calls.reduce((sum, c) => sum + c.attempts, 0), logs[0].gemini_calls, 'every request sent is in the log')
      assert.equal(calls[0].attempts, 2)
      assert.equal(logs[0].block_reason, 'SAFETY')
      assert.ok(calls.length >= 2)
      const [first, second] = calls
      assert.equal(first.purpose, 'mention')
      assert.match(systems[first.system], /## 役割\n/, 'the system instructions, once, by reference')
      assert.equal(second.system, first.system)
      assert.ok(first.tools.includes('list_channels'))
      assert.equal(first.fromTurn, 0)
      assert.match(first.turns[0].parts[0].text, /<untrusted source="request">\n児童/)
      assert.deepEqual(first.response.parts, [{ functionCall: { name: 'list_channels', args: {} } }], 'no thought signature')
      assert.equal(second.fromTurn, 1, 'only what is new since the call before')
      assert.equal(second.turns[0].role, 'model')
      assert.equal(second.turns[1].parts[0].functionResponse.name, 'list_channels')
      assert.deepEqual([second.response.finishReason, second.response.safetyRatings], ['SAFETY', ratings])
      assert.ok(second.safetySettings.length)
    })
  })

  describe('omikuji', () => {
    test('draws once, weaves result into AI reply, returns cached URL on retry, and does not consume draw on AI failure', async (t) => {
      const { fetch: realFetch } = require('undici')
      const { installOmikujiStore } = require('../helpers/fakes')
      const omikujiStore = require('../../src/db/interfaces/postgres/omikuji')
      const prevUrl = process.env.OMIKUJI_API_URL
      const prevKey = process.env.OMIKUJI_API_KEY
      const prevFetch = global.fetch
      let apiHits = 0
      const srv = await startServer((req, res) => {
        apiHits++
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ text: '第5番中吉、落ち着いて進めば好機が訪れる。' }))
      })
      const draws = installOmikujiStore()
      process.env.OMIKUJI_API_URL = `${srv.url}/webapi/noby.json`
      process.env.OMIKUJI_API_KEY = 'integration-omikuji-key'
      t.mock.method(global.logger, 'error', () => {})
      t.mock.method(global.webhook, 'error', () => {})
      t.after(() => {
        srv.close()
        global.fetch = prevFetch
        installOmikujiStore()
        if (prevUrl === undefined) delete process.env.OMIKUJI_API_URL
        else process.env.OMIKUJI_API_URL = prevUrl
        if (prevKey === undefined) delete process.env.OMIKUJI_API_KEY
        else process.env.OMIKUJI_API_KEY = prevKey
      })

      // 1. If Gemini fails after drawing, the draw is NOT persisted.
      let step = 0
      global.fetch = async (url, init) => {
        if (String(url).startsWith(srv.url)) return realFetch(url, init)
        step++
        if (step === 1) {
          return { ok: true, json: async () => ({ candidates: [{ content: { role: 'model', parts: [call('draw_omikuji', {})] } }] }) }
        }
        return { ok: false, status: 500, headers: { get: () => null }, text: async () => 'boom' }
      }
      const failedCh = createChannel()
      await mentionEvent.handle(mention(failedCh.channel, '<@BOT> おみくじ引きたい'))
      assert.equal(apiHits, 1)
      assert.equal(draws.size, 0, 'failed reply must not consume the draw')

      // 2. Successful draw prepends verbatim quoted original above AI commentary and persists result + reply jump URL.
      const requests1 = installGemini([
        [call('draw_omikuji', {})],
        [call('submit_chat_reply', { text: 'おみくじの結果は5番の中吉だったよ！落ち着いて進めばいい流れが来そう。' })]
      ])
      const geminiFetch1 = global.fetch
      global.fetch = (url, init) => (String(url).startsWith(srv.url) ? realFetch : geminiFetch1)(url, init)
      const firstCh = createChannel()
      await mentionEvent.handle(mention(firstCh.channel, '<@BOT> おみくじ引きたい'))
      assert.equal(apiHits, 2)
      assert.ok(
        firstCh.replies[0].state.content.startsWith('> **第5番中吉**\n>\n> 落ち着いて進めば好機が訪れる。\n\n'),
        'first draw reply must display the quoted original omikuji text above AI commentary'
      )
      assert.match(firstCh.replies[0].state.content, /5番の中吉/)
      assert.match(lastToolResponses(requests1[1].body)[0].response.result, /\*\*第5番中吉\*\*/)
      const saved = await omikujiStore.getDraw('100', REQUESTER)
      const expectedUrl = `https://discord.com/channels/100/201/${firstCh.replies[0].id}`
      assert.equal(saved.message_url, expectedUrl)
      assert.match(saved.result, /\*\*第5番中吉\*\*/)

      // 3. Second mention uses cached result (no external API hit), does not re-quote original, and safeLinks preserves the jump URL even when followed by a newline.
      const requests2 = installGemini([
        [call('draw_omikuji', {})],
        [call('submit_chat_reply', { text: `もうおみくじは引いてるよ！前回の結果はこちら：\n${expectedUrl}\nちなみに中吉だったね。` })]
      ])
      const geminiFetch2 = global.fetch
      global.fetch = (url, init) => (String(url).startsWith(srv.url) ? realFetch : geminiFetch2)(url, init)
      const secondCh = createChannel()
      await mentionEvent.handle(mention(secondCh.channel, '<@BOT> おみくじもう一回'))
      assert.equal(apiHits, 2, 'cached draw must not hit the external omikuji API')
      assert.match(lastToolResponses(requests2[1].body)[0].response.result, /すでに引き済み/)
      assert.ok(!secondCh.replies[0].state.content.startsWith('> **第5番中吉**'), 'cached reply must not prepend a new quoted draw')
      assert.ok(secondCh.replies[0].state.content.includes(expectedUrl), 'safeLinks must preserve the saved message URL')
      assert.doesNotMatch(secondCh.replies[0].state.content, /リンクは省きました/)
    })

    test('Decisions API pre-routes paraphrased requests in 1 Gemini call, blocks trivia and announcements, and offers tool on borderline', async (t) => {
      const { fetch: realFetch } = require('undici')
      const sokudan = require('../../src/bot/utils/sokudan')
      const { installOmikujiStore } = require('../helpers/fakes')
      const omikujiStore = require('../../src/db/interfaces/postgres/omikuji')
      const prevUrl = process.env.OMIKUJI_API_URL
      const prevKey = process.env.OMIKUJI_API_KEY
      const prevDecision = process.env.GEMINI_DECISION_API
      const prevFetch = global.fetch
      let apiHits = 0
      const srv = await startServer((req, res) => {
        apiHits++
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ text: '第8番大吉、新しい挑戦が実を結ぶ。' }))
      })
      installOmikujiStore()
      process.env.OMIKUJI_API_URL = `${srv.url}/webapi/noby.json`
      process.env.OMIKUJI_API_KEY = 'decision-omikuji-key'
      process.env.GEMINI_DECISION_API = 'true'
      sokudan.decisionState.usable = null
      sokudan.decisionState.checkedAt = 0
      t.mock.method(global.logger, 'info', () => {})
      t.after(() => {
        srv.close()
        global.fetch = prevFetch
        installOmikujiStore()
        if (prevUrl === undefined) delete process.env.OMIKUJI_API_URL
        else process.env.OMIKUJI_API_URL = prevUrl
        if (prevKey === undefined) delete process.env.OMIKUJI_API_KEY
        else process.env.OMIKUJI_API_KEY = prevKey
        if (prevDecision === undefined) delete process.env.GEMINI_DECISION_API
        else process.env.GEMINI_DECISION_API = prevDecision
        sokudan.decisionState.usable = null
        sokudan.decisionState.checkedAt = 0
      })

      const runWithDecision = async ({ text, omikujiProb, replyText, channelType = 0, mentionEveryone = false }) => {
        const geminiCalls = []
        global.fetch = async (url, init) => {
          const u = String(url)
          if (u.startsWith(srv.url)) return realFetch(url, init)
          if (/\/v1beta\/decisions$/.test(u)) {
            return {
              ok: true,
              json: async () => ({
                answers: {
                  intent: { type: 'choice', choice: 'chat', confidence: 0.95 },
                  needs_deep: { type: 'noul', noul: 0.05 },
                  is_r18: { type: 'noul', noul: 0.01 },
                  is_story: { type: 'noul', noul: 0.02 },
                  is_omikuji: { type: 'noul', noul: omikujiProb },
                  complexity: { type: 'score', score: 0.5 }
                }
              })
            }
          }
          const body = JSON.parse(init.body)
          geminiCalls.push(body)
          return {
            ok: true,
            json: async () => ({
              candidates: [{ content: { role: 'model', parts: [call('submit_chat_reply', { text: replyText })] } }]
            })
          }
        }
        const ch = createChannel()
        ch.channel.type = channelType
        const msg = mention(ch.channel, text)
        if (mentionEveryone) msg.mentionEveryone = true
        await mentionEvent.handle(msg)
        return { ch, geminiCalls }
      }

      // 0. Broadcast announcements (announcement channel or @everyone or feature-intro phrasing) must NOT pre-fetch or consume a draw.
      const rAnnCh = await runWithDecision({
        text: '<@BOT> におみくじと送るとおみくじが引けるよ！',
        omikujiProb: 0.95,
        replyText: 'お知らせありがとう！',
        channelType: 5
      })
      assert.equal(apiHits, 0, 'announcement channel must never pre-fetch omikuji')
      assert.equal(await omikujiStore.getDraw('100', REQUESTER), null)
      assert.ok(!rAnnCh.geminiCalls[0].tools[0].functionDeclarations.some(d => d.name === 'draw_omikuji'))

      const rAnnText = await runWithDecision({
        text: '<@BOT> お知らせ：おみくじ機能が追加されました！ぜひ引いてみてね',
        omikujiProb: 0.93,
        replyText: 'みんな引いてみてね！'
      })
      assert.equal(apiHits, 0, 'announcement phrasing must not blindly pre-fetch omikuji')
      assert.equal(await omikujiStore.getDraw('100', REQUESTER), null)
      assert.ok(rAnnText.geminiCalls[0].tools[0].functionDeclarations.some(d => d.name === 'draw_omikuji'))

      // 1. Paraphrased request without the word "おみくじ" -> pre-fetched in 1 Gemini call, quoted original prepended, tool omitted.
      const r1 = await runWithDecision({
        text: '<@BOT> 今年の運勢どうかな？',
        omikujiProb: 0.92,
        replyText: '8番の大吉だよ！新しい挑戦がいい方向に行きそう。'
      })
      assert.equal(apiHits, 1)
      assert.equal(r1.geminiCalls.length, 1, 'pre-fetched omikuji resolves in a single Gemini call')
      assert.match(r1.geminiCalls[0].contents[0].parts[0].text, /<untrusted source="omikuji">[\s\S]*\*\*第8番大吉\*\*/)
      assert.ok(!r1.geminiCalls[0].tools[0].functionDeclarations.some(d => d.name === 'draw_omikuji'))
      assert.equal(
        r1.ch.replies[0].state.content,
        '> **第8番大吉**\n>\n> 新しい挑戦が実を結ぶ。\n\n8番の大吉だよ！新しい挑戦がいい方向に行きそう。'
      )
      const saved = await omikujiStore.getDraw('100', REQUESTER)
      const expectedUrl = `https://discord.com/channels/100/201/${r1.ch.replies[0].id}`
      assert.equal(saved.message_url, expectedUrl)

      // 2. Second paraphrased request -> 0 Noby hits, cached URL injected, 1 Gemini call, multiline URL preserved and unknown URL stripped.
      const r2 = await runWithDecision({
        text: '<@BOT> さっきの運勢もう一回見せて',
        omikujiProb: 0.89,
        replyText: `さっきの結果はこちらだよ：\n${expectedUrl}\nちなみに大吉だったよ！（謎リンク: https://evil.example/fake）`
      })
      assert.equal(apiHits, 1, 'already-drawn request must not hit Noby API')
      assert.equal(r2.geminiCalls.length, 1)
      assert.match(r2.geminiCalls[0].contents[0].parts[0].text, /すでに引き済み/)
      assert.ok(r2.ch.replies[0].state.content.includes(expectedUrl))
      assert.doesNotMatch(r2.ch.replies[0].state.content, /evil\.example/)
      assert.match(r2.ch.replies[0].state.content, /リンクは省きました/)

      // 3. Omikuji trivia -> 0 Noby hits and draw_omikuji tool omitted.
      const r3 = await runWithDecision({
        text: '<@BOT> おみくじの大吉と中吉はどっちが上？',
        omikujiProb: 0.04,
        replyText: '大吉の方が上だよ。'
      })
      assert.equal(apiHits, 1, 'trivia must not hit Noby API')
      assert.doesNotMatch(r3.geminiCalls[0].contents[0].parts[0].text, /<untrusted source="omikuji">/)
      assert.ok(!r3.geminiCalls[0].tools[0].functionDeclarations.some(d => d.name === 'draw_omikuji'))

      // 4. Borderline request -> 0 pre-fetch Noby hits, draw_omikuji tool IS offered.
      const r4 = await runWithDecision({
        text: '<@BOT> 運試しみたいなことしたいな',
        omikujiProb: 0.30,
        replyText: 'やってみる？'
      })
      assert.equal(apiHits, 1, 'borderline request must not pre-fetch')
      assert.doesNotMatch(r4.geminiCalls[0].contents[0].parts[0].text, /<untrusted source="omikuji">/)
      assert.ok(r4.geminiCalls[0].tools[0].functionDeclarations.some(d => d.name === 'draw_omikuji'))
    })
  })
})
