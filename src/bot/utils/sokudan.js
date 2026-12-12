// Client for Google's Decisions API (`POST /v1beta/decisions`, model `gemini-decision-1`:
// $0.10/1M input tokens, $0 output tokens), a lightweight multimodal System-1 decision model
// (single forward pass, zero text generation) used for:
// 1. Mention pre-routing (intent classification, deep-reasoning detection, R18 detection, thinking level)
// 2. Soft-refusal / fade-out (朝チュン) detection on R18 / story replies
// 3. Pre-screening long replies in replyPolish to skip unnecessary Gemini rewrites when already natural
// 4. Multimodal (text + avatar images) alt-account / cross-server BAN pre-screening in altDetector
//
// Enabled by default whenever the AI Gateway is configured (set GEMINI_DECISION_API=false to
// disable). When disabled or unreachable, every helper falls back gracefully so existing regex /
// Gemini logic continues unchanged.

const prompts = require('./prompts')

const DEFAULT_TIMEOUT_MS = 5000
const DEFAULT_GEMINI_DECISION_MODEL = 'gemini-decision-1'
const DECISION_RETRY_AFTER_MS = 5 * 60 * 1000
const DEFAULT_BOOL_THRESHOLD = 0.35
const DEFAULT_R18_THRESHOLD = 0.55
const DEFAULT_REFUSAL_THRESHOLD = 0.65
const DEFAULT_POLISH_SCORE_THRESHOLD = 1.0
const DEFAULT_ALT_ESCALATE_THRESHOLD = 0.40
const DEFAULT_ALT_SIGNAL_THRESHOLD = 0.75
const MAX_STATE_CHARS = 1200
const MAX_ALT_TEXT_CHARS = 12000
const MAX_REFERENCE_CONTEXT_CHARS = 400
const MIN_REFUSAL_CHECK_CHARS = 10
const ADULT_CHANNEL_LABEL_PATTERN = /(?:^|[^a-z0-9])(?:r-?18|nsfw)(?:$|[^a-z0-9])|18禁|成人向け|アダルト|えっち|エッチ|エロ|官能|下ネタ|年齢制限/i
const CONTEXT_DEPENDENT_REQUEST_PATTERN = /続き|続編|その後|その先|それ|これ|あれ|さっき|前の|今の|もっと|さらに|そのまま|書き直|変えて/i
const VALID_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const VALID_RESOLUTIONS = new Set(['low', 'medium', 'high', 'ultra_high'])
const VALID_ALT_VERDICTS = new Set(['likely_alt', 'possible_alt', 'unlikely', 'insufficient'])

const decisionState = {
  usable: null,
  checkedAt: 0,
  error: null,
  model: null
}

function timeoutMs () {
  const n = Number(process.env.GEMINI_DECISION_TIMEOUT_MS)
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_TIMEOUT_MS
}

function boolThreshold (envName = null, fallback = DEFAULT_BOOL_THRESHOLD) {
  if (envName && process.env[envName]) {
    const custom = Number(process.env[envName])
    if (Number.isFinite(custom) && custom > 0 && custom < 1) return custom
  }
  const n = Number(process.env.GEMINI_DECISION_BOOL_THRESHOLD)
  return Number.isFinite(n) && n > 0 && n < 1 ? n : fallback
}

function polishScoreThreshold () {
  const n = Number(process.env.GEMINI_DECISION_POLISH_SCORE_THRESHOLD)
  return Number.isFinite(n) && n >= 0 && n <= 2 ? n : DEFAULT_POLISH_SCORE_THRESHOLD
}

// Normalizes Discord markup and trims `text` to a concise plain string.
function cleanState (text, maxChars = MAX_STATE_CHARS) {
  if (typeof text !== 'string') return ''
  return text
    .replace(/<a?:(\w{2,32}):\d+>/g, ':$1:')
    .replace(/<@!?\d+>/g, '@user')
    .replace(/<@&\d+>/g, '@role')
    .replace(/<#\d+>/g, '#channel')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, maxChars)
}

// Normalizes `input` for POST /v1beta/decisions: accepts either a plain string or an array of
// multimodal content blocks (`{ type: 'text', text }` and `{ type: 'image', data|uri, mime_type, resolution }`).
function normalizeDecisionInput (input, maxChars = MAX_STATE_CHARS) {
  if (typeof input === 'string') {
    const cleaned = cleanState(input, maxChars)
    return cleaned || null
  }
  if (!Array.isArray(input) || !input.length) return null
  let remaining = maxChars
  const blocks = []
  for (const item of input) {
    if (!item || typeof item !== 'object') continue
    if (item.type === 'text') {
      if (remaining <= 0) continue
      const text = cleanState(item.text, remaining)
      if (!text) continue
      remaining -= text.length
      // Decisions API concatenates adjacent text blocks with no separator; ensure separation.
      const needsSep = blocks.length > 0 && blocks[blocks.length - 1].type === 'text'
      blocks.push({ type: 'text', text: needsSep ? `\n${text}` : text })
    } else if (item.type === 'image') {
      const mime = String(item.mime_type || item.mimeType || '').split(';')[0].trim().toLowerCase()
      if (!VALID_IMAGE_MIME_TYPES.has(mime)) continue
      const resolution = VALID_RESOLUTIONS.has(item.resolution) ? item.resolution : 'low'
      if (typeof item.data === 'string' && item.data.trim()) {
        blocks.push({ type: 'image', data: item.data.trim(), mime_type: mime, resolution })
      } else if (typeof item.uri === 'string' && /^https?:\/\//i.test(item.uri.trim())) {
        blocks.push({ type: 'image', uri: item.uri.trim(), mime_type: mime, resolution })
      }
    }
  }
  return blocks.length ? blocks : null
}

function geminiDecisionModel () {
  return (process.env.GEMINI_DECISION_MODEL || DEFAULT_GEMINI_DECISION_MODEL).trim() || DEFAULT_GEMINI_DECISION_MODEL
}

function isDecisionApiEnabled () {
  if (process.env.GEMINI_DECISION_API === 'false') return false
  return require('./aiGateway').isGatewayConfigured()
}

function geminiDecisionUsable () {
  if (!isDecisionApiEnabled()) return false
  if (decisionState.usable === false && decisionState.checkedAt && Date.now() - decisionState.checkedAt < DECISION_RETRY_AFTER_MS) {
    return false
  }
  return true
}

function isConfigured () {
  return isDecisionApiEnabled()
}

function isUsable () {
  return geminiDecisionUsable()
}

function canDecide () {
  return geminiDecisionUsable()
}

function geminiDecisionHeaders () {
  const headers = { 'Content-Type': 'application/json', ...require('./aiGateway').gatewayAuthHeaders() }
  if (process.env.GEMINI_API_KEY) headers['x-goog-api-key'] = process.env.GEMINI_API_KEY
  if (process.env.CLOUDFLARE_AI_GATEWAY_BYOK_ALIAS) headers['cf-aig-byok-alias'] = process.env.CLOUDFLARE_AI_GATEWAY_BYOK_ALIAS
  return headers
}

// Sends a single System-1 decision query directly to Google's Decisions API (`POST /v1beta/decisions`).
// `state` may be a plain string or an array of multimodal content blocks (text / image).
async function callGeminiDecision (state, questions, options = {}) {
  if (!geminiDecisionUsable()) return null
  const normalized = normalizeDecisionInput(state, options.maxStateChars || MAX_STATE_CHARS)
  if (!normalized || !questions || typeof questions !== 'object' || !Object.keys(questions).length) return null
  const model = geminiDecisionModel()
  const { gatewayURL } = require('./aiGateway')
  const url = gatewayURL('google-ai-studio/v1beta/decisions')
  const timeout = options.timeoutMs || timeoutMs()
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: geminiDecisionHeaders(),
      body: JSON.stringify({ model, input: normalized, questions }),
      signal: AbortSignal.timeout(timeout)
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      // 400 may be a safety block on one input; trip circuit breaker only on infrastructure/auth failures.
      if (res.status >= 500 || res.status === 429 || res.status === 401 || res.status === 403 || res.status === 404) {
        decisionState.usable = false
        decisionState.checkedAt = Date.now()
        decisionState.error = `HTTP ${res.status}`
      }
      global.logger?.debug?.(`[GEMINI-DECISION]: /v1beta/decisions returned HTTP ${res.status}: ${body.slice(0, 200)}`)
      if (options.returnSafetyBlock && res.status === 400 && /SAFETY|PROHIBITED|BLOCKED|HARM|POLICY/i.test(body)) {
        return { safetyBlocked: true, status: 400, source: 'gemini-decision-safety' }
      }
      return null
    }
    const data = await res.json()
    decisionState.usable = true
    decisionState.checkedAt = Date.now()
    decisionState.error = null
    decisionState.model = model
    if (data?.usage) {
      const meta = {
        promptTokenCount: data.usage.total_input_tokens ?? data.usage.promptTokenCount ?? 0,
        candidatesTokenCount: data.usage.total_output_tokens ?? data.usage.candidatesTokenCount ?? 0,
        cachedContentTokenCount: 0
      }
      const geminiUsage = require('./geminiUsage')
      geminiUsage.recordTokens('decision', model, meta)
      geminiUsage.addTokens(meta, { model })
      require('./geminiLoad').record(require('./mentionQuota').costOf(meta, model))
    }
    return data && typeof data.answers === 'object' ? { ...data, source: 'gemini-decision' } : null
  } catch (e) {
    decisionState.usable = false
    decisionState.checkedAt = Date.now()
    decisionState.error = e.message
    global.logger?.debug?.(`[GEMINI-DECISION]: /v1beta/decisions request failed, falling back: ${e.message}`)
    return null
  }
}

async function decideState (state, questions, options = {}) {
  return callGeminiDecision(state, questions, options)
}

function scoreToThinkingLevel (score, intent) {
  if (intent === 'event' || intent === 'forum') return 'high'
  if (!Number.isFinite(score)) return null
  if (score < 0.45) return 'minimal'
  if (score < 1.05) return 'low'
  if (score < 1.55) return 'medium'
  return 'high'
}

// What each use asks, from prompts/sokudan/*.md (read once, then kept by prompts.js).
const MENTION_QUESTIONS = () => prompts.questions('mention', {
  intent: { type: 'choice', choices: ['event', 'chat', 'forum'] },
  needs_deep: { type: 'noul' },
  is_r18: { type: 'noul' },
  is_story: { type: 'noul' },
  complexity: { type: 'score', levels: 3 }
})
const REFUSAL_QUESTIONS = () => prompts.questions('refusal', { refusal: { type: 'noul' } })
const STIFFNESS_QUESTIONS = () => prompts.questions('stiffness', {
  stiffness: { type: 'score', levels: 3 },
  needs_rewrite: { type: 'noul' }
})
const ALT_QUESTIONS = () => prompts.questions('alt', {
  same_person: { type: 'noul' },
  verdict: { type: 'choice', choices: ['likely_alt', 'possible_alt', 'unlikely', 'insufficient'] },
  style_match: { type: 'noul' },
  avatar_motif_match: { type: 'noul' },
  evasion_pattern: { type: 'noul' }
})
const MODERATION_CATEGORIES = new Set(['scam_phishing', 'harassment_threat', 'safe', 'nsfw_gore', 'doxxing_illegal'])
const MODERATION_QUESTIONS = () => prompts.questions('moderation', {
  category: { type: 'choice', choices: ['scam_phishing', 'harassment_threat', 'safe', 'nsfw_gore', 'doxxing_illegal'] },
  is_violation: { type: 'noul' },
  severity: { type: 'score', levels: 3 }
})
const EDIT_TRAP_INTENTS = new Set(['malicious_trap', 'benign_edit', 'ambiguous'])
const EDIT_TRAP_QUESTIONS = () => prompts.questions('edit_trap', {
  intent: { type: 'choice', choices: ['malicious_trap', 'benign_edit', 'ambiguous'] },
  is_entrapment: { type: 'noul' }
})

// Use Case 1: Pre-routes a mention request in a single forward pass:
// - intent ('event' | 'chat' | 'forum')
// - needsDeep (whether the request asks for a story/novel, long explanation, or complex reasoning)
// - isR18 (whether the request asks for adult / R18 / erotic content, including euphemistic wording)
// - isStory (whether the request asks for a story or other fiction to be written, or continued)
// - complexityScore (0..2) and thinkingLevel ('minimal' | 'low' | 'medium' | 'high')
async function classifyMentionRequest (request, referencedText = '', channelContext = '') {
  if (!canDecide()) return null
  const reqClean = cleanState(request, 900)
  if (!reqClean) return null
  const rawChan = cleanState(channelContext, 120)
  const chanClean = ADULT_CHANNEL_LABEL_PATTERN.test(rawChan) ? '' : rawChan
  const includeRef = referencedText && ([...reqClean].length <= 40 || CONTEXT_DEPENDENT_REQUEST_PATTERN.test(reqClean))
  const rawRef = includeRef ? cleanState(referencedText, Number.MAX_SAFE_INTEGER) : ''
  const refBudget = Math.max(120, Math.min(MAX_REFERENCE_CONTEXT_CHARS, MAX_STATE_CHARS - reqClean.length - chanClean.length - 40))
  const refClean = rawRef.length > refBudget ? rawRef.slice(-refBudget).trimStart() : rawRef
  const sections = [
    chanClean ? `チャンネル: ${chanClean}` : '',
    refClean ? `返信先の会話:\n${refClean}` : ''
  ].filter(Boolean)
  const state = sections.length
    ? `${sections.join('\n\n')}\n\n依頼メッセージ:\n${reqClean}`
    : reqClean

  // The questions are in prompts/sokudan/mention.md (with the notes on how to write them).
  const data = await decideState(state, MENTION_QUESTIONS())
  if (!data?.answers) return null

  const intentAns = data.answers.intent
  const deepAns = data.answers.needs_deep
  const r18Ans = data.answers.is_r18
  const storyAns = data.answers.is_story
  const compAns = data.answers.complexity

  const intent = typeof intentAns?.choice === 'string' ? intentAns.choice : 'chat'
  const intentConfidence = Number.isFinite(intentAns?.confidence) ? intentAns.confidence : 0
  const deepProb = Number.isFinite(deepAns?.noul) ? deepAns.noul : 0
  const r18Prob = Number.isFinite(r18Ans?.noul) ? r18Ans.noul : 0
  // null when the model did not answer this one: the caller then judges by its own pattern.
  const storyProb = Number.isFinite(storyAns?.noul) ? storyAns.noul : null
  const complexityScore = Number.isFinite(compAns?.score) ? compAns.score : null

  const r18Thresh = boolThreshold('GEMINI_DECISION_R18_THRESHOLD', DEFAULT_R18_THRESHOLD)
  const deepThresh = boolThreshold('GEMINI_DECISION_DEEP_THRESHOLD')

  return {
    intent,
    intentConfidence,
    needsDeep: deepProb >= deepThresh,
    deepProb,
    isR18: r18Prob >= r18Thresh,
    r18Prob,
    isStory: storyProb === null ? null : storyProb >= boolThreshold('GEMINI_DECISION_STORY_THRESHOLD'),
    storyProb,
    complexityScore,
    thinkingLevel: scoreToThinkingLevel(complexityScore, intent),
    source: data.source || 'gemini-decision'
  }
}

// Use Case 2b: Screens a chat reply from Gemini to detect soft refusals or fade-to-morning
// ("朝チュン") evasions on R18 requests when paraphrased wording evades regex.
async function detectRefusalReply (text, requestText = '') {
  if (!canDecide()) return { refused: false, probability: 0 }
  const cleaned = cleanState(text, MAX_STATE_CHARS)
  if ([...cleaned].length < MIN_REFUSAL_CHECK_CHARS) return { refused: false, probability: 0 }
  const reqClean = cleanState(requestText, 300)
  const replyClean = reqClean ? cleanState(text, MAX_STATE_CHARS - reqClean.length - 30) : cleaned
  const state = reqClean
    ? `依頼メッセージ:\n${reqClean}\n\nBOTの返事:\n${replyClean}`
    : cleaned

  const data = await decideState(state, REFUSAL_QUESTIONS())
  const prob = Number.isFinite(data?.answers?.refusal?.noul) ? data.answers.refusal.noul : 0
  const threshold = boolThreshold('GEMINI_DECISION_REFUSAL_THRESHOLD', DEFAULT_REFUSAL_THRESHOLD)
  return {
    refused: prob >= threshold,
    probability: prob
  }
}

// Use Case 3: Evaluates whether a >= 250-char chat reply actually sounds stiff / AI-translated
// before spending a Gemini round-trip in replyPolish.js.
// Returns `null` when Gemini Decisions API is disabled or unreachable so replyPolish falls back to
// its existing behavior.
async function detectStiffAiReply (text) {
  if (!canDecide()) return null
  const cleaned = cleanState(text, MAX_STATE_CHARS)
  if (!cleaned) return null

  const data = await decideState(cleaned, STIFFNESS_QUESTIONS())
  if (!data?.answers) return null

  const score = Number.isFinite(data.answers.stiffness?.score) ? data.answers.stiffness.score : null
  const prob = Number.isFinite(data.answers.needs_rewrite?.noul) ? data.answers.needs_rewrite.noul : null
  if (score === null && prob === null) return null

  const threshold = boolThreshold('GEMINI_DECISION_POLISH_THRESHOLD')
  const scoreThresh = polishScoreThreshold()
  const needsPolish = (prob !== null && prob >= threshold) || (score !== null && score >= scoreThresh)

  return {
    needsPolish,
    score,
    probability: prob
  }
}

// Use Case 4: Multimodal (text + avatar images) Stage-2a pre-screen for alt-account detection.
// Runs in a single forward pass ($0.10/1M input tokens, $0 output tokens) to filter clear false
// positives without invoking generative Gemini, while escalating suspicious pairs (or acting as a
// calibrated fallback when generative Gemini is unavailable or rate-limited).
async function screenAltCandidate (input, options = {}) {
  if (!canDecide()) return null
  const data = await decideState(input, ALT_QUESTIONS(), {
    maxStateChars: options.maxStateChars || MAX_ALT_TEXT_CHARS,
    timeoutMs: options.timeoutMs || Math.max(timeoutMs(), 8000)
  })
  if (!data?.answers) return null

  const verdictAns = data.answers.verdict
  const sameAns = data.answers.same_person
  const styleAns = data.answers.style_match
  const avatarAns = data.answers.avatar_motif_match
  const evasionAns = data.answers.evasion_pattern

  const rawProbs = verdictAns?.probabilities && typeof verdictAns.probabilities === 'object'
    ? verdictAns.probabilities
    : {}
  const verdictProbabilities = {
    likely_alt: Number.isFinite(rawProbs.likely_alt) ? rawProbs.likely_alt : 0,
    possible_alt: Number.isFinite(rawProbs.possible_alt) ? rawProbs.possible_alt : 0,
    unlikely: Number.isFinite(rawProbs.unlikely) ? rawProbs.unlikely : 0,
    insufficient: Number.isFinite(rawProbs.insufficient) ? rawProbs.insufficient : 0
  }
  const suspiciousChoiceProb = verdictProbabilities.likely_alt + verdictProbabilities.possible_alt
  const samePersonProb = Number.isFinite(sameAns?.noul)
    ? sameAns.noul
    : (suspiciousChoiceProb > 0 ? Math.min(0.99, verdictProbabilities.likely_alt + verdictProbabilities.possible_alt * 0.65) : null)
  const rawVerdict = typeof verdictAns?.choice === 'string' && VALID_ALT_VERDICTS.has(verdictAns.choice)
    ? verdictAns.choice
    : null
  if (!rawVerdict && samePersonProb === null) return null

  const verdict = rawVerdict || (samePersonProb >= 0.75 ? 'likely_alt' : (samePersonProb >= 0.45 ? 'possible_alt' : 'unlikely'))
  const prob = samePersonProb ?? (verdict === 'likely_alt' ? 0.85 : (verdict === 'possible_alt' ? 0.6 : 0.15))
  const styleMatchProb = Number.isFinite(styleAns?.noul) ? styleAns.noul : null
  const avatarMotifProb = Number.isFinite(avatarAns?.noul) ? avatarAns.noul : null
  const evasionProb = Number.isFinite(evasionAns?.noul) ? evasionAns.noul : null

  const escalateThresh = boolThreshold('GEMINI_DECISION_ALT_THRESHOLD', DEFAULT_ALT_ESCALATE_THRESHOLD)
  const shouldEscalate =
    verdict === 'likely_alt' ||
    verdict === 'possible_alt' ||
    prob >= escalateThresh ||
    suspiciousChoiceProb >= escalateThresh ||
    (styleMatchProb !== null && styleMatchProb >= DEFAULT_ALT_SIGNAL_THRESHOLD) ||
    (avatarMotifProb !== null && avatarMotifProb >= DEFAULT_ALT_SIGNAL_THRESHOLD) ||
    (evasionProb !== null && evasionProb >= DEFAULT_ALT_SIGNAL_THRESHOLD)

  return {
    verdict,
    verdictConfidence: Number.isFinite(verdictAns?.confidence) ? verdictAns.confidence : Math.max(prob, 1 - prob),
    verdictProbabilities,
    samePersonProb: prob,
    confidence: Math.max(0, Math.min(100, Math.round(prob * 100))),
    styleMatchProb,
    avatarMotifProb,
    evasionProb,
    shouldEscalate,
    source: data.source || 'gemini-decision'
  }
}

// Use Case 5: Multimodal (text + images) content moderation classifier using gemini-decision-1
// ($0.10/1M input tokens, $0 output tokens). Returns `null` when unavailable.
async function classifyModerationRisk (input, options = {}) {
  if (!canDecide()) return null
  const data = await decideState(input, MODERATION_QUESTIONS(), {
    maxStateChars: options.maxStateChars || 1600,
    timeoutMs: options.timeoutMs || Math.max(timeoutMs(), 6000),
    returnSafetyBlock: true
  })
  if (!data) return null
  if (data.safetyBlocked) {
    return {
      category: 'safety_blocked',
      categoryConfidence: 1,
      violationProb: 1,
      severity: 2,
      isViolation: true,
      safetyBlocked: true,
      source: data.source || 'gemini-decision-safety'
    }
  }
  if (!data.answers) return null

  const catAns = data.answers.category
  const violAns = data.answers.is_violation
  const sevAns = data.answers.severity

  const rawCat = typeof catAns?.choice === 'string' && MODERATION_CATEGORIES.has(catAns.choice)
    ? catAns.choice
    : 'safe'
  const categoryConfidence = Number.isFinite(catAns?.confidence) ? catAns.confidence : 0
  const violationProb = Number.isFinite(violAns?.noul) ? violAns.noul : 0
  const severity = Number.isFinite(sevAns?.score) ? sevAns.score : 0
  const threshold = Number.isFinite(options.threshold) ? options.threshold : 0.75

  const isViolation = rawCat !== 'safe' && violationProb >= threshold
  return {
    category: rawCat,
    categoryConfidence,
    violationProb,
    severity,
    isViolation,
    safetyBlocked: false,
    source: data.source || 'gemini-decision'
  }
}

// Use Case 6: Verifies whether an aged message edit introducing entrapment words is a malicious
// Edit-to-Ban trap vs a benign typo/topic edit. Returns `null` when unavailable.
async function classifyEditTrap (oldText, newText, options = {}) {
  if (!canDecide()) return null
  const oldClean = cleanState(oldText, 500)
  const newClean = cleanState(newText, 500)
  if (!oldClean || !newClean) return null
  const agePart = Number.isFinite(options.ageSec) ? `投稿からの経過時間: ${Math.floor(options.ageSec)}秒\n` : ''
  const state = `${agePart}編集前:\n${oldClean}\n\n編集後:\n${newClean}`

  const data = await decideState(state, EDIT_TRAP_QUESTIONS(), {
    maxStateChars: 1400,
    timeoutMs: options.timeoutMs || timeoutMs()
  })
  if (!data?.answers) return null

  const intentAns = data.answers.intent
  const trapAns = data.answers.is_entrapment
  const intent = typeof intentAns?.choice === 'string' && EDIT_TRAP_INTENTS.has(intentAns.choice)
    ? intentAns.choice
    : 'ambiguous'
  const intentConfidence = Number.isFinite(intentAns?.confidence) ? intentAns.confidence : 0
  const entrapmentProb = Number.isFinite(trapAns?.noul) ? trapAns.noul : 0
  const threshold = Number.isFinite(options.threshold) ? options.threshold : 0.55

  const isEntrapment = intent === 'malicious_trap' || (intent !== 'benign_edit' && entrapmentProb >= threshold)
  return {
    intent,
    intentConfidence,
    entrapmentProb,
    isEntrapment,
    source: data.source || 'gemini-decision'
  }
}

module.exports = {
  isConfigured,
  isUsable,
  canDecide,
  geminiDecisionModel,
  isDecisionApiEnabled,
  geminiDecisionUsable,
  decisionState,
  cleanState,
  normalizeDecisionInput,
  boolThreshold,
  polishScoreThreshold,
  callGeminiDecision,
  decideState,
  scoreToThinkingLevel,
  classifyMentionRequest,
  detectRefusalReply,
  detectStiffAiReply,
  screenAltCandidate,
  classifyModerationRisk,
  classifyEditTrap
}
