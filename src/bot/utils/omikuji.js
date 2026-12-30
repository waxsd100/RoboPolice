const DEFAULT_API_URL = 'https://app.cotogoto.ai/webapi/noby.json'
const DEFAULT_QUERY_TEXT = 'おみくじ引きたいな。'
const TIMEOUT_MS = 15000
const DEFAULT_MAYBE_THRESHOLD = 0.2

function maybeThreshold () {
  const n = Number(process.env.GEMINI_DECISION_OMIKUJI_MAYBE_THRESHOLD)
  return Number.isFinite(n) && n > 0 && n < 1 ? n : DEFAULT_MAYBE_THRESHOLD
}

function apiUrl () {
  const raw = (process.env.OMIKUJI_API_URL || '').trim() || DEFAULT_API_URL
  let parsed
  try {
    parsed = new URL(raw)
  } catch (_) {
    throw new Error('OMIKUJI_API_URL が不正です')
  }
  if (!/^https?:$/i.test(parsed.protocol)) {
    throw new Error('OMIKUJI_API_URL が不正です')
  }
  return parsed.toString()
}

function apiKey () {
  return (process.env.OMIKUJI_API_KEY || '').trim()
}

function isConfigured () {
  if (!apiKey()) return false
  try {
    apiUrl()
    return true
  } catch (_) {
    return false
  }
}

function omikujiRoute ({ decision = null, configured = isConfigured(), edit = false, trivialGreeting = false } = {}) {
  if (!configured || edit || trivialGreeting) return { route: false, offerTool: false, why: null }
  if (decision?.intent && decision.intent !== 'chat') return { route: false, offerTool: false, why: null }
  if (decision?.isOmikuji === true) {
    return {
      route: true,
      offerTool: false,
      why: `decision omikuji${Number.isFinite(decision.omikujiProb) ? ` (p=${decision.omikujiProb.toFixed(2)})` : ''}`
    }
  }
  if (decision?.isOmikuji === false) {
    const borderline = Number.isFinite(decision.omikujiProb) && decision.omikujiProb >= maybeThreshold()
    return {
      route: false,
      offerTool: borderline,
      why: borderline ? `borderline omikuji (p=${decision.omikujiProb.toFixed(2)})` : null
    }
  }
  return { route: false, offerTool: true, why: null }
}

function formatOmikuji (text) {
  return String(text || '')
    .replace(/(第.+?番.+?[吉凶])、/g, '**$1**\n\n')
    .replace(/。/g, '。\n')
    .trim()
}

async function fetchOmikuji ({ fetchImpl = global.fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const key = apiKey()
  if (!key) throw new Error('おみくじ API が設定されていないため引けません')
  const url = new URL(apiUrl())
  url.searchParams.set('text', DEFAULT_QUERY_TEXT)
  url.searchParams.set('appkey', key)

  let res
  try {
    res = await fetchImpl(url.toString(), {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeoutMs)
    })
  } catch (err) {
    if (err?.name === 'TimeoutError') {
      throw new Error('おみくじ API の応答が時間内に返りませんでした')
    }
    throw new Error('おみくじ API に接続できませんでした')
  }

  if (!res.ok) {
    throw new Error(`おみくじ API に接続できませんでした（HTTP ${res.status}）`)
  }

  let data
  try {
    data = await res.json()
  } catch (_) {
    throw new Error('おみくじ API の応答を解析できませんでした')
  }

  const raw = typeof data?.text === 'string' ? data.text.trim() : ''
  if (!raw) {
    throw new Error('おみくじ API から有効な結果を取得できませんでした')
  }
  return { raw, formatted: formatOmikuji(raw) }
}

module.exports = { DEFAULT_API_URL, DEFAULT_QUERY_TEXT, TIMEOUT_MS, DEFAULT_MAYBE_THRESHOLD, apiUrl, isConfigured, omikujiRoute, formatOmikuji, fetchOmikuji }
