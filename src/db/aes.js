require('dotenv').config()

const crypto = require('crypto')

const HKDF_SALT = Buffer.from('robopolice-aes-gcm-v1', 'utf8')
const HKDF_INFO = Buffer.alloc(0)
const GCM_IV_BYTES = 12
const GCM_TAG_BYTES = 16
const GCM_MIN_BYTES = GCM_IV_BYTES + GCM_TAG_BYTES
const LEGACY_IV_BYTES = 16
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/

let cachedRawKey = null
let cachedGcmKey = null
let cachedLegacyKey = null

function getKeys () {
  const key = process.env.AES_KEY
  if (!key || typeof key !== 'string') return null
  if (key !== cachedRawKey || !cachedGcmKey) {
    cachedGcmKey = Buffer.from(
      crypto.hkdfSync('sha256', Buffer.from(key, 'utf8'), HKDF_SALT, HKDF_INFO, 32)
    )
    cachedLegacyKey = crypto.createHash('sha256').update(key).digest()
    cachedRawKey = key
  }
  return { gcmKey: cachedGcmKey, legacyKey: cachedLegacyKey }
}

function decodeBase64Strict (str) {
  if (!str || str.length % 4 !== 0 || !BASE64_RE.test(str)) return null
  return Buffer.from(str, 'base64')
}

module.exports = {
  encrypt (plaintext) {
    if (plaintext == null) return null
    const keys = getKeys()
    if (!keys) return null
    const iv = crypto.randomBytes(GCM_IV_BYTES)
    const cipher = crypto.createCipheriv('aes-256-gcm', keys.gcmKey, iv)
    const ciphertext = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()])
    const authTag = cipher.getAuthTag()
    return 'v1:' + Buffer.concat([iv, authTag, ciphertext]).toString('base64')
  },
  decrypt (ciphertext) {
    if (ciphertext == null) return null
    const keys = getKeys()
    if (!keys) return null
    const raw = String(ciphertext)
    if (raw.startsWith('v1:')) {
      const buf = decodeBase64Strict(raw.slice(3))
      if (!buf || buf.length < GCM_MIN_BYTES) return null
      try {
        const iv = buf.subarray(0, GCM_IV_BYTES)
        const authTag = buf.subarray(GCM_IV_BYTES, GCM_MIN_BYTES)
        const enc = buf.subarray(GCM_MIN_BYTES)
        const decipher = crypto.createDecipheriv('aes-256-gcm', keys.gcmKey, iv)
        decipher.setAuthTag(authTag)
        return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8')
      } catch (_) {
        return null
      }
    }
    // Read-only legacy aes256 (AES-256-CTR with sha256(key) and 16-byte IV prefix) for
    // historical migration 006_decrypt_messages.js tests and rolling restarts.
    const legacyBuf = decodeBase64Strict(raw)
    if (!legacyBuf || legacyBuf.length <= LEGACY_IV_BYTES) return null
    try {
      const iv = legacyBuf.subarray(0, LEGACY_IV_BYTES)
      const enc = legacyBuf.subarray(LEGACY_IV_BYTES)
      const decipher = crypto.createDecipheriv('aes-256-ctr', keys.legacyKey, iv)
      return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8')
    } catch (_) {
      return null
    }
  }
}
