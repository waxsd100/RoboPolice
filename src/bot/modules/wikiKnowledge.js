// The community's wiki as knowledge for the mention assistant: its characters, quotes and running
// jokes. WIKI_URLS (comma-separated top pages) names the wikis; each is read in full once a week
// (WIKI_REFRESH_HOURS), politely (one page every WIKI_DELAY_MS, only the /d/ pages its robots.txt
// allows) and split at its headings. Gemini then takes knowledge out of each part (characters,
// quotes, terms), done again only for parts that changed, and both the parts and the knowledge are
// embedded. The model searches it with search_wiki, and the emoji describer is told who the
// characters are.
//
// Runs on the worker owning shard 0, like the other jobs for every server.
const { relevant } = require('../utils/relevance')
const prompts = require('../utils/prompts')
const { knowledgeSetting } = require('../utils/knowledgeDefaults')
const crypto = require('crypto')
const urlFetcher = require('../utils/urlFetcher')
const zenoh = require('../../miscellaneous/zenoh')
const { parseWikiPage } = require('../utils/wikiPage')
const { embed, embedQuery, model } = require('../utils/embeddings')
const { isGatewayConfigured } = require('../utils/aiGateway')
const { callGemini, resolveTaskConfig, FLEX_EXTRA_MS } = require('./eventDrafter')
const { withoutCharCount } = require('../utils/textClean')
const { looksLikeInjection } = require('../utils/untrusted')
const { mentionsMinor, isUnsafeMinorContent, sanitizeUntrustedLines, MIN_MINOR_RELATED_SCORE, MAX_MINOR_RELATED_ITEMS } = require('../utils/minorSafety')
const store = require('../../db/interfaces/postgres/wiki')
const xStore = require('../../db/interfaces/postgres/xKnowledge')
const discordStore = require('../../db/interfaces/postgres/discordKnowledge')
const webStore = require('../../db/interfaces/postgres/webKnowledge')
const youtubeStore = require('../../db/interfaces/postgres/youtubeKnowledge')

// The knowledge tables: the wiki's, the X posts' (twitterKnowledge.js), the streamer's Discord
// messages' (discordKnowledge.js), what was looked up on the web (webKnowledge.js) and the
// streamer's YouTube videos (youtubeKnowledge.js), worked on alike.
const stores = () => [store, xStore, discordStore, webStore, youtubeStore]

const DEFAULT_REFRESH_HOURS = 168
const DEFAULT_DELAY_MS = 1000
const MAX_PAGES = 300
const EMBED_BATCH = 100
const CHECK_EVERY_MS = 60 * 60 * 1000
const MAX_RESULT_TEXT = 700

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

function wikiRoots () {
  return String(knowledgeSetting('WIKI_URLS')).split(',').map(s => s.trim()).filter(Boolean)
    .map(u => { try { return new URL(u) } catch (_) { return null } })
    .filter(Boolean)
}

function enabled () {
  return wikiRoots().length !== 0
}

function setting (name, fallback) {
  const n = Number(process.env[name])
  return process.env[name] && Number.isFinite(n) && n >= 0 ? n : fallback
}

async function parseWikiPageOffloaded (html, url) {
  if (zenoh.isWorkerEnabled()) {
    const resp = await zenoh.queryWorker('robopolice/worker/text/parse', {
      op: 'wiki_page',
      html: String(html || ''),
      pageUrl: url
    })
    if (Array.isArray(resp?.sections) && Array.isArray(resp?.links)) {
      return {
        title: typeof resp.title === 'string' ? resp.title : '',
        sections: resp.sections,
        links: resp.links
      }
    }
  }
  return parseWikiPage(html, url)
}

// Reads every page reachable from `root` within its wiki. Resolves to the URLs read.
async function crawl (root, { fetchPage = urlFetcher.fetchPageHtml, delay = setting('WIKI_DELAY_MS', DEFAULT_DELAY_MS), log = () => {} } = {}) {
  const queue = [root.toString()]
  const seen = new Set(queue)
  const read = []
  while (queue.length && read.length < MAX_PAGES) {
    const url = queue.shift()
    try {
      const { html } = await fetchPage(url)
      const page = await parseWikiPageOffloaded(html, url)
      await store.savePage(url, page.title || url, page.sections)
      read.push(url)
      for (const link of page.links) {
        if (!seen.has(link)) {
          seen.add(link)
          queue.push(link)
        }
      }
    } catch (e) {
      log(`Could not read ${url}: ${e.message}`)
    }
    if (queue.length) await sleep(delay)
  }
  return read
}

const KINDS = ['character', 'quote', 'term']
const KIND_LABELS = { character: 'キャラクター', quote: '名言・台詞', term: '用語・ネタ' }
const MAX_FACTS = 30

const FACT_SCHEMA = {
  type: 'ARRAY',
  items: {
    type: 'OBJECT',
    properties: {
      kind: { type: 'STRING', enum: KINDS },
      name: { type: 'STRING' },
      aliases: { type: 'ARRAY', items: { type: 'STRING' } },
      content: { type: 'STRING' }
    },
    required: ['kind', 'name', 'content']
  }
}

const isSafeFact = f => !isUnsafeMinorContent(`${f.name}\n${f.content}\n${(f.aliases || []).join(' ')}`)
const isSafeSection = s => !isUnsafeMinorContent(`${s.title} / ${s.heading}\n${s.text}`)

// The knowledge in one part: [{ kind, name, aliases, content }].
async function extractFacts (section, { guildID = null } = {}) {
  const { model: m, thinking, flex } = await resolveTaskConfig('extract', guildID)
  const content = await callGemini(m, {
    contents: [{ role: 'user', parts: [{ text: prompts.render('wiki/extract', { page: section.title, heading: section.heading, text: section.text }) }] }],
    generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: FACT_SCHEMA, ...thinking }
  }, { timeoutMs: 2 * 60 * 1000 + (flex ? FLEX_EXTRA_MS : 0), purpose: 'wikiFacts', ...(flex ? { flex: true } : {}) })
  const raw = JSON.parse(content.parts.map(p => p.text || '').join('') || '[]')
  return (Array.isArray(raw) ? raw : [])
    .filter(f => KINDS.includes(f?.kind) && String(f.name || '').trim() && String(f.content || '').trim())
    // Stored knowledge goes into every later prompt: an instruction or CSAM-triggering entry slipped into it would stay.
    .filter(f => !looksLikeInjection(`${f.name}\n${f.content}\n${(f.aliases || []).join(' ')}`))
    .filter(isSafeFact)
    .slice(0, MAX_FACTS)
    .map(f => ({
      kind: f.kind,
      name: String(f.name).trim().slice(0, 200),
      aliases: (Array.isArray(f.aliases) ? f.aliases : []).map(a => String(a).trim()).filter(Boolean).slice(0, 10),
      content: withoutCharCount(String(f.content).trim()).slice(0, 400)
    }))
}

// Takes knowledge out of the parts that changed. A part that fails is tried again next time.
// Resolves to how many parts were read.
async function extractPending ({ log = () => {} } = {}) {
  let done = 0
  for (const tables of stores()) {
    // All at once, each tried once: a part that keeps failing must not hold up the rest.
    for (const section of await tables.sectionsToExtract(MAX_PAGES * 20)) {
      try {
        await tables.saveFacts(section.url, section.position, section.text_hash, await extractFacts(section))
        done++
      } catch (e) {
        if (e.blocked) {
          // Google refuses this text (e.g. PROHIBITED_CONTENT) and would again: it is marked done with
          // no knowledge and its section embedding is cleared so search_wiki never injects it either.
          await tables.saveFacts(section.url, section.position, section.text_hash, [], { blocked: true, model: model() })
            .then(() => global.logger.info(`[KNOWLEDGE]: Skipped ${section.title} / ${section.heading}: Gemini blocked it (${e.blocked})`))
            .catch(err => log(`Could not mark ${section.title} / ${section.heading} as skipped: ${err.message}`))
        } else {
          log(`Could not take knowledge out of ${section.title} / ${section.heading}: ${e.message}`)
        }
      }
    }
  }
  return done
}

const factText = f => `${KIND_LABELS[f.kind]}: ${f.name}${f.aliases?.length ? `（${f.aliases.join('、')}）` : ''}\n${f.content}`

// Embeds the parts and the knowledge that have no embedding by the current model. Resolves to how many.
async function embedPending () {
  const current = model()
  let done = 0
  for (const tables of stores()) {
    for (;;) {
      const batch = await tables.sectionsToEmbed(current, EMBED_BATCH)
      if (batch.length === 0) break
      const safe = []
      for (const s of batch) {
        if (isSafeSection(s)) safe.push(s)
        else await tables.saveSectionEmbedding(s.url, s.position, null, current)
      }
      if (safe.length) {
        const vectors = await embed(safe.map(s => `${s.title} / ${s.heading}\n${s.text}`))
        for (const [i, s] of safe.entries()) await tables.saveSectionEmbedding(s.url, s.position, vectors[i], current)
      }
      done += safe.length
    }
    for (;;) {
      const batch = await tables.factsToEmbed(current, EMBED_BATCH)
      if (batch.length === 0) break
      const vectors = await embed(batch.map(factText))
      for (const [i, f] of batch.entries()) await tables.saveFactEmbedding(f.id, vectors[i], current)
      done += batch.length
    }
  }
  return done
}

// Takes knowledge out of, and embeds, whatever is new in the knowledge tables: the wiki's and the
// X posts' alike. One at a time.
let processing = null
function processPending (log = m => global.logger.warn(m)) {
  if (!isGatewayConfigured()) return Promise.resolve(null)
  if (!processing) {
    processing = (async () => {
      const extracted = await extractPending({ log })
      if (extracted) global.logger.info(`[KNOWLEDGE]: Took knowledge out of ${extracted} part(s)`)
      const embedded = await embedPending()
      if (embedded) global.logger.info(`[KNOWLEDGE]: Embedded ${embedded} part(s) and piece(s) of knowledge`)
    })().finally(() => { processing = null })
  }
  return processing
}

// Reads the wikis not read within WIKI_REFRESH_HOURS, then embeds what is new.
let running = false
async function refresh ({ force = false } = {}) {
  if (running || !searchable()) return null
  running = true
  try {
    const maxAge = setting('WIKI_REFRESH_HOURS', DEFAULT_REFRESH_HOURS) * 3600 * 1000
    // Without WIKI_URLS there is no wiki to read, but the X posts, Discord messages, YouTube
    // videos and topics looked up on the web still get their knowledge taken out below.
    await require('./webKnowledge').refresh().catch(e => global.logger.warn(`[WEB]: ${e.message}`))
    await require('./youtubeKnowledge').refresh({ force }).catch(e => global.logger.warn(`[YOUTUBE-KNOWLEDGE]: ${e.message}`))
    for (const root of wikiRoots()) {
      const last = await store.lastRead(root.origin)
      if (!force && last && Date.now() - new Date(last).getTime() < maxAge) continue
      const read = await crawl(root, { log: m => global.logger.warn(`[WIKI]: ${m}`) })
      // Only after a read that found pages: a site that was down deletes nothing.
      const gone = read.length ? await store.deletePagesExcept(root.origin, read) : 0
      global.logger.info(`[WIKI]: Read ${read.length} page(s) of ${root.origin}${gone ? `, ${gone} gone` : ''}`)
    }
    await processPending(m => global.logger.warn(`[WIKI]: ${m}`))
    await require('./streamerStyle').refresh().catch(e => global.logger.warn(`[PERSONA]: ${e.message}`))
    // Emojis described before the wiki said who the characters are get described again.
    require('./emojiDescriber').startDescriber()
    return true
  } catch (e) {
    global.logger.warn(`[WIKI]: Refresh failed, trying again later: ${e.message}`)
    return null
  } finally {
    running = false
  }
}

function startWiki () {
  if (!searchable()) return null
  if (enabled()) global.logger.startup(`[WIKI]: Reading ${wikiRoots().map(r => r.origin).join(', ')} as knowledge.`)
  refresh()
  return setInterval(() => refresh(), CHECK_EVERY_MS)
}

// Whether there is any knowledge to search: a wiki, X accounts, Discord accounts, YouTube
// channels or topics to look up on the web are set.
function searchable () {
  return enabled() || require('./twitterKnowledge').enabled() || require('./discordKnowledge').enabled() || require('./webKnowledge').enabled() || require('./youtubeKnowledge').enabled()
}

// What the wiki (and the X posts) know closest in meaning to `query`, as the search_wiki tool
// returns it: the knowledge taken out first, then the parts of pages and posts themselves.
async function searchWiki (query, { facts = 8, sections = 3 } = {}) {
  if (!searchable()) return 'wiki は設定されていません'
  const filled = await Promise.all(stores().map(t => t.hasSections()))
  if (!filled.some(Boolean)) return 'wiki はまだ読み込まれていません（しばらくすると読み込まれます）'
  const q = await embedQuery(query)
  const minorQuery = mentionsMinor(query)
  const minScore = minorQuery ? Math.max(MIN_RELATED_SCORE, MIN_MINOR_RELATED_SCORE) : MIN_RELATED_SCORE
  const factLimit = minorQuery ? Math.min(facts, MAX_MINOR_RELATED_ITEMS * 2) : facts
  const sectionLimit = minorQuery ? Math.min(sections, 1) : sections
  // The closest across all configured knowledge stores together.
  const closest = async (find, limit) => (await Promise.all(stores().filter((_, i) => filled[i]).map(t => find(t, limit))))
    .flat().sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, limit)
  const [rawFacts, rawSections] = await Promise.all([
    closest((t, n) => t.nearestFacts(q, model(), n), facts * 2),
    closest((t, n) => t.nearestSections(q, model(), n), sections * 2)
  ])
  // Unsafe minor co-occurrences are stripped before scoring; minor-term queries also require a tighter match.
  const knowledge = relevant(rawFacts.filter(isSafeFact), { min: minScore, limit: factLimit })
  const parts = relevant(rawSections.filter(isSafeSection), { min: minScore, limit: sectionLimit })
  if (!knowledge.length && !parts.length) return `wiki に「${query}」に近い記述は見つかりませんでした`
  const lines = [`wiki で「${query}」に意味が近いもの（近い順）:`]
  if (knowledge.length) {
    lines.push('', '知識:', ...knowledge.map(f => `- [${KIND_LABELS[f.kind]}] ${f.name}${f.aliases?.length ? `（${f.aliases.join('、')}）` : ''}: ${f.content}（${f.title} / ${f.heading}）`))
  }
  if (parts.length) {
    lines.push('', '本文:', ...parts.map(s => {
      const body = sanitizeUntrustedLines(s.text)
      return `- ${s.title} / ${s.heading}（${s.url}）\n${body.slice(0, MAX_RESULT_TEXT)}${body.length > MAX_RESULT_TEXT ? '…' : ''}`
    }))
  }
  return lines.join('\n')
}

// What the knowledge says about the request, for the server's profile sent with every request, so
// the model knows the community's characters and words without having to search first:
// characters named in the request (by name or other name), then knowledge close in meaning to it
// (`vector`, its embedding). The close ones are drawn at random from several times as many, the
// closer the likelier, so the same request does not bring up the same jokes every time. Lines;
// none when there is no knowledge or nothing near.
const MIN_RELATED_SCORE = 0.55
const RELATED_CANDIDATES = 3 // times `limit`
async function relatedKnowledge (query, vector, { limit = 6, random = Math.random } = {}) {
  if (!searchable() || !String(query || '').trim()) return []
  const text = String(query)
  const minorQuery = mentionsMinor(text)
  const minScore = minorQuery ? Math.max(MIN_RELATED_SCORE, MIN_MINOR_RELATED_SCORE) : MIN_RELATED_SCORE
  const effectiveLimit = minorQuery ? Math.min(limit, MAX_MINOR_RELATED_ITEMS) : limit
  const charSources = [
    store.characterFacts().catch(() => []),
    ...(require('./youtubeKnowledge').enabled() ? [youtubeStore.characterFacts().catch(() => [])] : [])
  ]
  const named = (await Promise.all(charSources)).flat()
    .filter(isSafeFact)
    .filter(c => [c.name, ...(c.aliases || [])].some(n => n && n.length >= 2 && (!minorQuery || !mentionsMinor(n) || text.trim() === n) && text.includes(n)))
    .map(c => ({ kind: 'character', ...c }))
  // Drawn from those close enough (relevance.js), not from all above MIN_RELATED_SCORE.
  const near = vector
    ? relevant((await Promise.all(stores().map(t => t.nearestFacts(vector, model(), limit * RELATED_CANDIDATES).catch(() => [])))).flat().filter(isSafeFact), { min: minScore })
    : []
  const seen = new Set()
  const key = f => `${f.kind}:${f.name}`
  const picked = named.filter(f => !seen.has(key(f)) && seen.add(key(f))).slice(0, effectiveLimit)
  const pool = near.filter(f => !seen.has(key(f)) && seen.add(key(f)))
  return [...picked, ...weightedSample(pool, effectiveLimit - picked.length, f => f.score - minScore + 0.05, random)]
    .map(f => `- [${KIND_LABELS[f.kind]}] ${f.name}${f.aliases?.length ? `（${f.aliases.join('、')}）` : ''}: ${f.content}`)
}

// `count` of `items` drawn at random without repeats, each as likely as its weight.
function weightedSample (items, count, weightOf, random = Math.random) {
  const left = [...items]
  const out = []
  while (out.length < count && left.length) {
    const total = left.reduce((n, item) => n + weightOf(item), 0)
    let r = random() * total
    let i = left.findIndex(item => (r -= weightOf(item)) < 0)
    if (i < 0) i = left.length - 1
    out.push(left.splice(i, 1)[0])
  }
  return out
}

// Who the wiki's characters are, for describing emojis: { text, hash }, text empty when unknown.
// The characters taken out as knowledge (with other names and looks) when there are any, else the
// parts of the pages about characters. The wiki's only when a wiki is configured (not X posts,
// which change daily and would re-describe every emoji each time); falls back to YouTube character
// facts when no wiki has any.
//
// Also: names, each character's name and other names (an emoji named after one is that one), and
// images, a picture of each character the wiki has one of ({ name, url }), shown to Gemini so it
// can tell which character an emoji is from how it looks. The hash covers all of it.
async function characterContext () {
  if (!searchable()) return { text: '', hash: null, names: [], images: [] }
  let known = await store.characterFacts().catch(() => [])
  if (!known.length && !enabled() && require('./youtubeKnowledge').enabled()) {
    known = await youtubeStore.characterFacts().catch(() => [])
  }
  const rows = known.length
    ? known.map(c => ({ heading: `${c.name}${c.aliases?.length ? `（${c.aliases.join('、')}）` : ''}`, text: c.content }))
    : await store.characters().catch(() => [])
  const text = rows.map(r => `- ${r.heading}: ${r.text.replace(/\s+/g, ' ').slice(0, 150)}`).join('\n').slice(0, 2500)
  const names = known.length
    ? known.map(c => ({ name: c.name, aliases: c.aliases || [] }))
    : rows.map(r => ({ name: r.heading, aliases: [] }))
  const images = (await store.characterImages().catch(() => [])).map(r => ({ name: r.heading, url: r.image }))
  const hashed = text + images.map(i => `\n${i.name} ${i.url}`).join('')
  return { text, hash: text ? crypto.createHash('sha256').update(hashed).digest('hex').slice(0, 16) : null, names, images }
}

module.exports = { weightedSample, startWiki, refresh, crawl, extractFacts, extractPending, embedPending, processPending, searchWiki, relatedKnowledge, characterContext, enabled, searchable, wikiRoots }
