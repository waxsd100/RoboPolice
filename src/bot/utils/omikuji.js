const DEFAULT_API_URL = 'https://app.cotogoto.ai/webapi/noby.json'
const DEFAULT_QUERY_TEXT = 'おみくじ引きたいな。'
const TIMEOUT_MS = 15000
const DEFAULT_MAYBE_THRESHOLD = 0.2
// Phrasing typical of server announcements or feature introductions rather than a personal draw request.
const ANNOUNCEMENT_REQUEST_RE = /お知らせ|告知|アナウンス|機能(?:を|が)追加|追加(?:しまし|したよ|されまし|された)|実装(?:しまし|したよ|されまし|された)|引けるようにな|使えるようにな|試してみて|引いてみて/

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

function omikujiRoute ({ decision = null, configured = isConfigured(), edit = false, trivialGreeting = false, announcement = false, request = '' } = {}) {
  if (!configured || edit || trivialGreeting || announcement) return { route: false, offerTool: false, why: null }
  if (decision?.intent && decision.intent !== 'chat') return { route: false, offerTool: false, why: null }
  const looksLikeAnnouncement = Boolean(request && ANNOUNCEMENT_REQUEST_RE.test(String(request)))
  if (decision?.isOmikuji === true) {
    if (looksLikeAnnouncement) {
      return {
        route: false,
        offerTool: true,
        why: `announcement phrasing; deferring omikuji to model${Number.isFinite(decision.omikujiProb) ? ` (p=${decision.omikujiProb.toFixed(2)})` : ''}`
      }
    }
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

function quoteOmikuji (formatted) {
  const clean = String(formatted || '').trim()
  if (!clean) return ''
  return clean
    .split('\n')
    .map(line => (line.trim() ? `> ${line}` : '>'))
    .join('\n')
}

// Prepends the verbatim formatted omikuji result (as a Discord quote block) above the AI's
// commentary so the original text is always preserved faithfully without LLM/polish drift.
function composeOmikujiReply (original, commentary) {
  const orig = String(original || '').trim()
  const body = String(commentary || '').trim()
  if (!orig) return body
  const quoted = quoteOmikuji(orig)
  if (!body) return quoted
  if (body.startsWith(quoted) || body.startsWith(orig)) return body
  return `${quoted}\n\n${body}`
}

function sanitizeDetail (value, secret) {
  let out = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (secret) {
    out = out.split(secret).join('[REDACTED]')
    const encoded = encodeURIComponent(secret)
    if (encoded && encoded !== secret) out = out.split(encoded).join('[REDACTED]')
  }
  return out.slice(0, 200)
}

function extractApiError (data, secret) {
  if (!data || typeof data !== 'object') return null
  if (Array.isArray(data.errors) && data.errors.length > 0) {
    const first = data.errors[0]
    if (first && typeof first === 'object') {
      const code = first.code !== undefined && first.code !== null && first.code !== '' ? Number(first.code) : null
      const msg = sanitizeDetail(first.message || first.error || '', secret)
      return { code: Number.isFinite(code) ? code : (first.code ?? null), message: msg }
    }
    return { code: null, message: sanitizeDetail(first, secret) }
  }
  if (data.error) {
    if (typeof data.error === 'object') {
      const code = data.error.code !== undefined && data.error.code !== null && data.error.code !== '' ? Number(data.error.code) : null
      return { code: Number.isFinite(code) ? code : (data.error.code ?? null), message: sanitizeDetail(data.error.message || '', secret) }
    }
    return { code: null, message: sanitizeDetail(data.error, secret) }
  }
  return null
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

  // Cotogoto Noby API returns application-level errors (e.g. code 20 Invalid or expired token)
  // with HTTP 200 and an `errors` array rather than a non-2xx HTTP status.
  const apiErr = extractApiError(data, key)
  if (apiErr) {
    let msg = 'おみくじ API がエラーを返しました'
    if (apiErr.code === 20) msg = 'おみくじ API の認証に失敗しました（APIキーが無効または期限切れです）'
    else if (apiErr.code === 21) msg = 'おみくじ API の利用上限に達しました。しばらく時間をおいてお試しください'
    else if (apiErr.code === 10) msg = 'おみくじ API のリクエストパラメータが不足しています'
    const err = new Error(msg)
    const parts = []
    if (apiErr.code !== null && apiErr.code !== undefined) parts.push(`code=${apiErr.code}`)
    if (apiErr.message) parts.push(apiErr.message)
    if (parts.length) err.detail = parts.join(': ')
    if (apiErr.code !== null && apiErr.code !== undefined) err.apiCode = apiErr.code
    throw err
  }

  const raw = typeof data?.text === 'string' ? data.text.trim() : ''
  if (!raw) {
    const err = new Error('おみくじ API から有効な結果を取得できませんでした')
    const keys = data && typeof data === 'object' ? Object.keys(data).slice(0, 10) : []
    err.detail = `keys=${keys.join(',') || 'none'}`
    throw err
  }
  return { raw, formatted: formatOmikuji(raw) }
}

module.exports = { DEFAULT_API_URL, DEFAULT_QUERY_TEXT, TIMEOUT_MS, DEFAULT_MAYBE_THRESHOLD, ANNOUNCEMENT_REQUEST_RE, apiUrl, isConfigured, omikujiRoute, formatOmikuji, quoteOmikuji, composeOmikujiReply, fetchOmikuji }
