const cluster = require('cluster')
const { redact } = require('../bot/utils/redact')

if (!cluster.isWorker && !process.env.DISCORD_WEBHOOK_URL && !process.env.BOT_TOKEN) {
  require('dotenv').config()
}

const MAX_DESCRIPTION_LENGTH = 4096
const MAX_TITLE_LENGTH = 256
const DEFAULT_AVATAR_URL = 'https://cdn4.iconfinder.com/data/icons/ionicons/512/icon-ios7-bell-512.png'

let globalHookErrors = 0
let lastHookErrorAt = 0
let warnedMissingUrl = false

function currentHookErrors () {
  if (globalHookErrors <= 0) return 0
  const decayed = Math.floor((Date.now() - lastHookErrorAt) / 5000)
  if (decayed > 0) {
    globalHookErrors = Math.max(0, globalHookErrors - decayed)
    lastHookErrorAt = Date.now()
  }
  return globalHookErrors
}

function recordHookError () {
  currentHookErrors()
  globalHookErrors += 1
  lastHookErrorAt = Date.now()
}

function getWebhookUrl () {
  if (process.env.DISCORD_WEBHOOK_URL) return process.env.DISCORD_WEBHOOK_URL
  if (!warnedMissingUrl) {
    warnedMissingUrl = true
    global.logger?.warn('Discord webhook url not specified, disabling webhook notifier.')
  }
  return null
}

function sanitizeDescription (msg, fallback = 'No message description provided.') {
  const raw = msg instanceof Error ? (msg.stack || msg.message || String(msg)) : String(msg ?? '')
  const clean = redact(raw).slice(0, MAX_DESCRIPTION_LENGTH)
  return clean || fallback
}

function postWebhook (payload) {
  const url = getWebhookUrl()
  if (!url || currentHookErrors() >= 5) return
  fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(10000)
  }).then(res => {
    if (!res.ok) recordHookError()
  }).catch(() => {
    recordHookError()
  })
}

function sendLevel (label, title, color, message) {
  postWebhook({
    avatar_url: DEFAULT_AVATAR_URL,
    username: `${label} RoboPolice Webhook Notification`,
    embeds: [{
      title,
      description: sanitizeDescription(message),
      color
    }]
  })
}

const fatal = message => sendLevel('Fatal Error', 'Fatal', 16777215, message)
const error = message => sendLevel('Error', 'Error', 16711680, message)
const warn = message => sendLevel('Warning', 'Warning', 15466375, message)
const generic = message => sendLevel('Generic', 'Generic', 6052351, message)

function custom (message) {
  postWebhook({
    avatar_url: message?.avatar_url || DEFAULT_AVATAR_URL,
    embeds: [{
      title: redact(String(message?.title || 'Custom Notification')).slice(0, MAX_TITLE_LENGTH),
      color: message?.color || 6052351,
      description: sanitizeDescription(message?.description),
      timestamp: new Date().toISOString()
    }]
  })
}

exports.error = error
exports.warn = warn
exports.generic = generic
exports.fatal = fatal
exports.custom = custom
