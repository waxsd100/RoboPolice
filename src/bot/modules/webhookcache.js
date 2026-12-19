const aes = require('../../db/aes')

// Redis 'EX' is in SECONDS. This was 10800000, i.e. 125 days, because a millisecond
// value was passed to a seconds parameter; 3 hours is what the value was written as.
const CACHE_TTL_SECONDS = 10800
const LEGACY_PLAINTEXT_RE = /^\d+\|[^\s|]+$/
const VALID_WEBHOOK_PAIR_RE = /^[^|\s]+\|[^\s|]+$/

function setWebhook (channelID, webhookID, webhookToken) {
  const raw = `${webhookID}|${webhookToken}`
  const encrypted = aes.encrypt(raw)
  return global.redis.set(`webhook-${channelID}`, encrypted || raw, 'EX', CACHE_TTL_SECONDS)
}

async function getWebhook (channelID) {
  const raw = await global.redis.get(`webhook-${channelID}`)
  if (!raw || typeof raw !== 'string') return raw
  if (raw.startsWith('v1:')) {
    return aes.decrypt(raw)
  }
  if (LEGACY_PLAINTEXT_RE.test(raw)) return raw
  const decrypted = aes.decrypt(raw)
  if (decrypted && VALID_WEBHOOK_PAIR_RE.test(decrypted)) return decrypted
  if (VALID_WEBHOOK_PAIR_RE.test(raw) && !process.env.AES_KEY) return raw
  return null
}

function deleteWebhook (channelID) {
  return global.redis.del(`webhook-${channelID}`)
}

module.exports = {
  setWebhook,
  setChannelWebhook: setWebhook,
  getWebhook,
  deleteWebhook
}
