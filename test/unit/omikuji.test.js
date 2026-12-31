const { test, describe, afterEach } = require('node:test')
const assert = require('node:assert/strict')
const { startServer } = require('../helpers/fakes')
const omikuji = require('../../src/bot/utils/omikuji')

describe('omikuji utility', () => {
  const prevUrl = process.env.OMIKUJI_API_URL
  const prevKey = process.env.OMIKUJI_API_KEY
  const prevMaybe = process.env.GEMINI_DECISION_OMIKUJI_MAYBE_THRESHOLD

  afterEach(() => {
    if (prevUrl === undefined) delete process.env.OMIKUJI_API_URL
    else process.env.OMIKUJI_API_URL = prevUrl
    if (prevKey === undefined) delete process.env.OMIKUJI_API_KEY
    else process.env.OMIKUJI_API_KEY = prevKey
    if (prevMaybe === undefined) delete process.env.GEMINI_DECISION_OMIKUJI_MAYBE_THRESHOLD
    else process.env.GEMINI_DECISION_OMIKUJI_MAYBE_THRESHOLD = prevMaybe
  })

  test('formatOmikuji formats fortune rank headings and sentence line breaks like omikuji_discord', () => {
    assert.equal(
      omikuji.formatOmikuji('第12番大吉、願い事は叶います。待ち人は来ます。'),
      '**第12番大吉**\n\n願い事は叶います。\n待ち人は来ます。'
    )
    assert.equal(
      omikuji.formatOmikuji('第3番末吉、焦らず待つべし。'),
      '**第3番末吉**\n\n焦らず待つべし。'
    )
    assert.equal(
      omikuji.formatOmikuji('第99番大凶、今日は慎重に。失せ物は出にくい。'),
      '**第99番大凶**\n\n今日は慎重に。\n失せ物は出にくい。'
    )
    assert.equal(omikuji.formatOmikuji(''), '')
  })

  test('apiUrl and isConfigured validate API key and endpoint URL', () => {
    delete process.env.OMIKUJI_API_KEY
    delete process.env.OMIKUJI_API_URL
    assert.equal(omikuji.apiUrl(), omikuji.DEFAULT_API_URL)
    assert.equal(omikuji.isConfigured(), false)

    process.env.OMIKUJI_API_KEY = 'secret-omikuji-key'
    assert.equal(omikuji.isConfigured(), true)

    process.env.OMIKUJI_API_URL = 'https://example.test/noby.json'
    assert.equal(omikuji.apiUrl(), 'https://example.test/noby.json')
    assert.equal(omikuji.isConfigured(), true)

    process.env.OMIKUJI_API_URL = 'ftp://example.test/noby.json'
    assert.throws(() => omikuji.apiUrl(), /OMIKUJI_API_URL が不正/)
    assert.equal(omikuji.isConfigured(), false)

    process.env.OMIKUJI_API_URL = 'not-a-url'
    assert.throws(() => omikuji.apiUrl(), /OMIKUJI_API_URL が不正/)
    assert.equal(omikuji.isConfigured(), false)
  })

  test('quoteOmikuji and composeOmikujiReply place quoted original omikuji above AI commentary', () => {
    const formatted = '**第12番大吉**\n\n願い事は叶います。\n待ち人は来ます。'
    const expectedQuote = '> **第12番大吉**\n>\n> 願い事は叶います。\n> 待ち人は来ます。'
    assert.equal(omikuji.quoteOmikuji(formatted), expectedQuote)
    assert.equal(
      omikuji.composeOmikujiReply(formatted, '大吉おめでとう！今年はいい年になりそうだね！'),
      `${expectedQuote}\n\n大吉おめでとう！今年はいい年になりそうだね！`
    )
    assert.equal(omikuji.composeOmikujiReply(formatted, ''), expectedQuote)
    assert.equal(omikuji.composeOmikujiReply('', '普通の返信'), '普通の返信')
    // Idempotent if commentary already starts with the quoted original
    assert.equal(
      omikuji.composeOmikujiReply(formatted, `${expectedQuote}\n\nすでに含まれてるコメント`),
      `${expectedQuote}\n\nすでに含まれてるコメント`
    )
  })

  test('omikujiRoute decides direct pre-fetch, borderline tool fallback, announcement guards, and non-omikuji suppression', () => {
    assert.deepEqual(
      omikuji.omikujiRoute({ configured: false, decision: { intent: 'chat', isOmikuji: true, omikujiProb: 0.95 } }),
      { route: false, offerTool: false, why: null }
    )
    assert.deepEqual(
      omikuji.omikujiRoute({ configured: true, edit: true, decision: { intent: 'chat', isOmikuji: true, omikujiProb: 0.95 } }),
      { route: false, offerTool: false, why: null }
    )
    assert.deepEqual(
      omikuji.omikujiRoute({ configured: true, trivialGreeting: true, decision: null }),
      { route: false, offerTool: false, why: null }
    )
    assert.deepEqual(
      omikuji.omikujiRoute({ configured: true, announcement: true, decision: { intent: 'chat', isOmikuji: true, omikujiProb: 0.95 } }),
      { route: false, offerTool: false, why: null }
    )
    assert.deepEqual(
      omikuji.omikujiRoute({
        configured: true,
        decision: { intent: 'chat', isOmikuji: true, omikujiProb: 0.91 },
        request: 'お知らせ！おみくじ機能が追加されたのでぜひ引いてみてね'
      }),
      { route: false, offerTool: true, why: 'announcement phrasing; deferring omikuji to model (p=0.91)' }
    )
    assert.deepEqual(
      omikuji.omikujiRoute({ configured: true, decision: { intent: 'event', isOmikuji: true, omikujiProb: 0.95 } }),
      { route: false, offerTool: false, why: null }
    )
    assert.deepEqual(
      omikuji.omikujiRoute({ configured: true, decision: { intent: 'chat', isOmikuji: true, omikujiProb: 0.87 } }),
      { route: true, offerTool: false, why: 'decision omikuji (p=0.87)' }
    )
    assert.deepEqual(
      omikuji.omikujiRoute({ configured: true, decision: { intent: 'chat', isOmikuji: false, omikujiProb: 0.05 } }),
      { route: false, offerTool: false, why: null }
    )
    assert.deepEqual(
      omikuji.omikujiRoute({ configured: true, decision: { intent: 'chat', isOmikuji: false, omikujiProb: 0.30 } }),
      { route: false, offerTool: true, why: 'borderline omikuji (p=0.30)' }
    )
    assert.deepEqual(
      omikuji.omikujiRoute({ configured: true, decision: null }),
      { route: false, offerTool: true, why: null }
    )
    assert.deepEqual(
      omikuji.omikujiRoute({ configured: true, decision: { intent: 'chat', isOmikuji: null, omikujiProb: null } }),
      { route: false, offerTool: true, why: null }
    )
    process.env.GEMINI_DECISION_OMIKUJI_MAYBE_THRESHOLD = '0.4'
    assert.deepEqual(
      omikuji.omikujiRoute({ configured: true, decision: { intent: 'chat', isOmikuji: false, omikujiProb: 0.30 } }),
      { route: false, offerTool: false, why: null }
    )
  })

  test('fetchOmikuji sends expected GET params and formats response', async (t) => {
    const seen = []
    const srv = await startServer((req, res) => {
      seen.push(req.url)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ text: '第7番中吉、良い出会いがあります。無理をせず進もう。' }))
    })
    t.after(() => srv.close())

    process.env.OMIKUJI_API_URL = `${srv.url}/webapi/noby.json`
    process.env.OMIKUJI_API_KEY = 'top-secret-appkey-123'

    const out = await omikuji.fetchOmikuji()
    assert.equal(seen.length, 1)
    const parsed = new URL(seen[0], srv.url)
    assert.equal(parsed.pathname, '/webapi/noby.json')
    assert.equal(parsed.searchParams.get('text'), 'おみくじ引きたいな。')
    assert.equal(parsed.searchParams.get('appkey'), 'top-secret-appkey-123')
    assert.equal(out.raw, '第7番中吉、良い出会いがあります。無理をせず進もう。')
    assert.equal(out.formatted, '**第7番中吉**\n\n良い出会いがあります。\n無理をせず進もう。')
  })

  test('fetchOmikuji throws clean errors without exposing appkey on HTTP, network, parse, or empty failures', async () => {
    const secret = 'super-secret-omikuji-key-999'
    process.env.OMIKUJI_API_URL = 'https://example.test/webapi/noby.json'
    process.env.OMIKUJI_API_KEY = secret

    await assert.rejects(
      () => omikuji.fetchOmikuji({ fetchImpl: async () => ({ ok: false, status: 503 }) }),
      err => /HTTP 503/.test(err.message) && !err.message.includes(secret)
    )

    await assert.rejects(
      () => omikuji.fetchOmikuji({
        fetchImpl: async url => {
          throw new Error(`connect ECONNREFUSED ${url}`)
        }
      }),
      err => /接続できませんでした/.test(err.message) && !err.message.includes(secret)
    )

    await assert.rejects(
      () => omikuji.fetchOmikuji({
        fetchImpl: async () => {
          const e = new Error('timed out')
          e.name = 'TimeoutError'
          throw e
        }
      }),
      err => /時間内に返りませんでした/.test(err.message) && !err.message.includes(secret)
    )

    await assert.rejects(
      () => omikuji.fetchOmikuji({
        fetchImpl: async () => ({
          ok: true,
          json: async () => { throw new SyntaxError('Unexpected token') }
        })
      }),
      err => /解析できませんでした/.test(err.message) && !err.message.includes(secret)
    )

    await assert.rejects(
      () => omikuji.fetchOmikuji({
        fetchImpl: async () => ({ ok: true, json: async () => ({ text: '   ' }) })
      }),
      err => /有効な結果を取得できませんでした/.test(err.message) && err.detail === 'keys=text' && !err.message.includes(secret)
    )

    await assert.rejects(
      () => omikuji.fetchOmikuji({
        fetchImpl: async () => ({
          ok: true,
          json: async () => ({ errors: [{ code: 20, message: `Invalid or expired token (${secret})` }] })
        })
      }),
      err => /認証に失敗しました/.test(err.message) && err.apiCode === 20 && /code=20: Invalid or expired token \(\[REDACTED\]\)/.test(err.detail) && !err.detail.includes(secret)
    )

    await assert.rejects(
      () => omikuji.fetchOmikuji({
        fetchImpl: async () => ({
          ok: true,
          json: async () => ({ errors: [{ code: 21, message: 'Rate limit exceeded' }] })
        })
      }),
      err => /利用上限に達しました/.test(err.message) && err.apiCode === 21 && err.detail === 'code=21: Rate limit exceeded'
    )

    await assert.rejects(
      () => omikuji.fetchOmikuji({
        fetchImpl: async () => ({
          ok: true,
          json: async () => ({ errors: [{ code: 10, message: 'parameter is required' }] })
        })
      }),
      err => /パラメータが不足/.test(err.message) && err.apiCode === 10 && err.detail === 'code=10: parameter is required'
    )

    delete process.env.OMIKUJI_API_KEY
    await assert.rejects(
      () => omikuji.fetchOmikuji({ fetchImpl: async () => assert.fail('must not fetch') }),
      /設定されていない/
    )
  })
})
