const dns = require('dns')
const net = require('net')
const http = require('http')
const https = require('https')

const FETCH_TIMEOUT_MS = 10000
const MAX_REDIRECTS = 3
const MAX_BODY_BYTES = 2 * 1024 * 1024
// Per page, after HTML is reduced to text. Keeps the Gemini prompt small and cheap.
const MAX_TEXT_CHARS = 20000
const MAX_IMAGE_BYTES = 10 * 1024 * 1024

// The URL comes from a Discord message, so without this anyone allowed to trigger the bot could make
// it request internal addresses (Redis, Postgres, cloud metadata). Checked inside `lookup` so the
// address that is validated is the address that is connected to: no DNS rebinding window.
const blockedAddresses = new net.BlockList()
for (const [subnet, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
]) blockedAddresses.addSubnet(subnet, prefix, 'ipv4')
for (const [subnet, prefix] of [
  ['::', 128], ['::1', 128], ['::', 96], ['::ffff:0:0:0', 96], ['100::', 64], ['64:ff9b::', 96], ['64:ff9b:1::', 48],
  ['2001::', 32], ['2001:2::', 48], ['2001:20::', 28], ['2001:db8::', 32],
  ['2002::', 16], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]
]) {
  blockedAddresses.addSubnet(subnet, prefix, 'ipv6')
}

function isBlockedAddress (address, family) {
  if (family === 6 || family === 'IPv6') {
    const lower = address.toLowerCase()
    const mapped = lower.match(/^::(?:ffff:(?:0:)?)?(\d+\.\d+\.\d+\.\d+)$/)
    if (mapped) return blockedAddresses.check(mapped[1], 'ipv4')
    const hexMapped = lower.match(/^::ffff:(?:0:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/)
    if (hexMapped) {
      const hi = parseInt(hexMapped[1], 16)
      const lo = parseInt(hexMapped[2], 16)
      return blockedAddresses.check(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`, 'ipv4')
    }
    return blockedAddresses.check(address, 'ipv6')
  }
  return blockedAddresses.check(address, 'ipv4')
}

function safeLookup (isBlocked) {
  return (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err)
      const allowed = addresses.filter(a => !isBlocked(a.address, a.family))
      if (allowed.length === 0) return callback(new Error(`${hostname} はプライベートアドレスを指しているため取得できません`))
      if (options.all) return callback(null, allowed)
      callback(null, allowed[0].address, allowed[0].family)
    })
  }
}

// What a request is for: the Accept header, the content types it takes, and how much it reads.
// A page that is too long is cut (its start is still useful); an image that is too big is refused.
const KINDS = {
  page: {
    accept: 'text/html,text/plain;q=0.9,*/*;q=0.1',
    types: /^text\/(html|plain)|application\/xhtml\+xml/i,
    maxBytes: MAX_BODY_BYTES,
    truncate: true
  },
  image: {
    accept: 'image/*',
    types: /^image\/(jpeg|png|webp|gif|avif)/i,
    maxBytes: MAX_IMAGE_BYTES,
    truncate: false
  }
}

function request (url, isBlocked, kind) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http
    const req = client.get(url, {
      lookup: safeLookup(isBlocked),
      timeout: FETCH_TIMEOUT_MS,
      headers: { 'User-Agent': 'RoboPolice (+https://github.com/waxsd100/RoboPolice)', Accept: kind.accept }
    }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        clearTimeout(deadline)
        res.resume()
        return resolve({ redirect: new URL(res.headers.location, url) })
      }
      if (res.statusCode !== 200) {
        clearTimeout(deadline)
        res.resume()
        return reject(new Error(`HTTP ${res.statusCode}`))
      }
      const contentType = res.headers['content-type'] || ''
      if (!kind.types.test(contentType)) {
        clearTimeout(deadline)
        res.resume()
        return reject(new Error(`対応していない形式です (${contentType || '不明'})`))
      }
      const chunks = []
      let size = 0
      const done = () => {
        clearTimeout(deadline)
        resolve({ body: Buffer.concat(chunks), contentType })
      }
      res.on('data', chunk => {
        size += chunk.length
        if (size > kind.maxBytes) {
          clearTimeout(deadline)
          // Settle before destroying, since destroying emits an error.
          if (kind.truncate) {
            chunks.push(chunk.subarray(0, chunk.length - (size - kind.maxBytes)))
            done()
          } else {
            reject(new Error(`ファイルが大きすぎます（${Math.floor(kind.maxBytes / 1024 / 1024)}MB まで）`))
          }
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      res.on('end', done)
      res.on('error', err => { clearTimeout(deadline); reject(err) })
    })
    const deadline = setTimeout(() => req.destroy(new Error('タイムアウトしました')), FETCH_TIMEOUT_MS)
    deadline.unref?.()
    req.on('timeout', () => req.destroy(new Error('タイムアウトしました')))
    req.on('error', err => { clearTimeout(deadline); reject(err) })
  })
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }

function decodeEntities (text) {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code) => {
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10)
      return Number.isFinite(n) && n >= 1 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff) ? String.fromCodePoint(n) : whole
    }
    return ENTITIES[code.toLowerCase()] ?? whole
  })
}

// Event pages usually carry the facts that matter (date, venue) in <title>, meta tags and
// schema.org JSON-LD, so those are kept separately ahead of the body text.
function htmlToText (html) {
  const parts = []
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  if (title) parts.push(`タイトル: ${decodeEntities(title[1]).trim()}`)
  for (const meta of html.matchAll(/<meta\s[^>]*>/gi)) {
    const key = meta[0].match(/(?:property|name)\s*=\s*["']([^"']+)["']/i)?.[1]
    const content = meta[0].match(/content\s*=\s*["']([^"']*)["']/i)?.[1]
    if (key && content && /^(description|og:title|og:description|og:image$|twitter:image$|event:|og:start_time|og:end_time)/i.test(key)) {
      parts.push(`${key}: ${decodeEntities(content).trim()}`)
    }
  }
  for (const ld of html.matchAll(/<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    parts.push(`JSON-LD: ${ld[1].trim()}`)
  }
  const body = decodeEntities(html
    .replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' '))
    .replace(/[ \t\f\v\u00a0]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim()
  parts.push(`本文:\n${body}`)
  return parts.join('\n')
}

// Follows redirects itself so every hop goes through the same address checks.
async function fetchChecked (rawUrl, kind, isBlocked, { allowCustomPort = false } = {}) {
  let url = new URL(rawUrl)
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('http/https 以外の URL は取得できません')
    if (!allowCustomPort && url.port !== '' && url.port !== '80' && url.port !== '443') {
      throw new Error(`Blocked port: ${url.port}`)
    }
    // An IP literal is connected to directly without calling `lookup`, so check it here.
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const family = net.isIP(host)
    if (family !== 0 && isBlocked(host, family)) throw new Error(`${host} はプライベートアドレスのため取得できません`)
    const res = await request(url, isBlocked, kind)
    if (res.redirect) {
      url = res.redirect
      continue
    }
    return { url: url.toString(), ...res }
  }
  throw new Error('リダイレクトが多すぎます')
}

// The page's charset: from Content-Type, else a <meta> near the top of the page, else UTF-8.
// Japanese sites still serve Shift_JIS and EUC-JP, which read as UTF-8 come out garbled.
function decodeBody (buffer, contentType) {
  const head = buffer.subarray(0, 4096).toString('latin1')
  const label = contentType.match(/charset=["']?([\w-]+)/i)?.[1] ||
    head.match(/<meta[^>]+charset=["']?([\w-]+)/i)?.[1] ||
    'utf-8'
  try {
    return new TextDecoder(label).decode(buffer)
  } catch (_) {
    return buffer.toString('utf8') // unknown label
  }
}

// `isBlocked` exists so tests can reach a local server; production callers never pass it.
async function fetchPageText (rawUrl, { isBlocked = isBlockedAddress, _allowCustomPort = isBlocked !== isBlockedAddress } = {}) {
  const res = await fetchChecked(rawUrl, KINDS.page, isBlocked, { allowCustomPort: _allowCustomPort })
  const body = decodeBody(res.body, res.contentType)
  if (/html/i.test(res.contentType)) {
    if (body.length >= 4096) {
      const zenoh = require('../../miscellaneous/zenoh')
      if (zenoh.isWorkerEnabled()) {
        const resp = await zenoh.queryWorker('robopolice/worker/text/parse', {
          op: 'html_to_text',
          html: body,
          maxChars: MAX_TEXT_CHARS
        })
        if (typeof resp?.text === 'string') {
          return { url: res.url, text: resp.text.slice(0, MAX_TEXT_CHARS) }
        }
      }
    }
    return { url: res.url, text: htmlToText(body).slice(0, MAX_TEXT_CHARS) }
  }
  return { url: res.url, text: body.trim().slice(0, MAX_TEXT_CHARS) }
}

// The page's HTML, decoded, for readers that need its structure (wikiKnowledge.js).
async function fetchPageHtml (rawUrl, { isBlocked = isBlockedAddress, _allowCustomPort = isBlocked !== isBlockedAddress } = {}) {
  const res = await fetchChecked(rawUrl, KINDS.page, isBlocked, { allowCustomPort: _allowCustomPort })
  return { url: res.url, html: decodeBody(res.body, res.contentType), contentType: res.contentType }
}

async function fetchImage (rawUrl, { isBlocked = isBlockedAddress, _allowCustomPort = isBlocked !== isBlockedAddress } = {}) {
  const res = await fetchChecked(rawUrl, KINDS.image, isBlocked, { allowCustomPort: _allowCustomPort })
  return { url: res.url, buffer: res.body, contentType: res.contentType }
}

module.exports = { fetchPageText, fetchPageHtml, fetchImage, htmlToText, decodeBody, decodeEntities, isBlockedAddress }
