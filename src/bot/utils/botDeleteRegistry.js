// Short-lived in-memory registry of message IDs actively being deleted by RoboPolice itself
// (via /purgeword, Web Console delete/purge, Token Bomb Guard, or Security Shield / AI Mod).
// Checked by `altDetector.onMessageDelete` / `onMessageDeleteBulk` so bot-initiated deletions
// are deterministically recorded with their exact actor (`purge` = 検索削除, `bot` = Bot削除)
// without racing Discord audit logs or misclassifying them as `self` (本人削除).

const DEFAULT_TTL_MS = 120 * 1000
const MAX_ENTRIES = 5000
const VALID_ACTORS = new Set(['moderator', 'bot', 'purge', 'bulk'])

const entries = new Map() // messageID -> { deletedBy: string, moderatorID: string | null, expiresAt: number }

function normalizeActor (raw) {
  return VALID_ACTORS.has(raw) ? raw : 'bot'
}

function pruneExpired (now = Date.now()) {
  for (const [id, entry] of entries) {
    if (entry.expiresAt <= now) entries.delete(id)
    else break // Insertion-ordered with constant TTL: earliest entries expire first.
  }
}

function markBotDeleted (messageIDs, { deletedBy = 'bot', moderatorID = null, ttlMs = DEFAULT_TTL_MS, now = Date.now() } = {}) {
  const list = Array.isArray(messageIDs) ? messageIDs : [messageIDs]
  const actor = normalizeActor(deletedBy)
  const modId = moderatorID ? String(moderatorID) : null
  const expiresAt = now + Math.max(1000, Number(ttlMs) || DEFAULT_TTL_MS)
  pruneExpired(now)
  for (const raw of list) {
    const id = String(raw || '').trim()
    if (!id) continue
    if (entries.has(id)) entries.delete(id)
    if (entries.size >= MAX_ENTRIES) {
      const oldest = entries.keys().next().value
      entries.delete(oldest)
    }
    entries.set(id, { deletedBy: actor, moderatorID: modId, expiresAt })
  }
}

function unmarkBotDeleted (messageIDs) {
  const list = Array.isArray(messageIDs) ? messageIDs : [messageIDs]
  for (const raw of list) {
    const id = String(raw || '').trim()
    if (id) entries.delete(id)
  }
}

function consumeBotDeleted (messageID, now = Date.now()) {
  const id = String(messageID || '').trim()
  if (!id) return null
  const entry = entries.get(id)
  if (!entry) return null
  entries.delete(id)
  if (entry.expiresAt <= now) return null
  return { deletedBy: entry.deletedBy, moderatorID: entry.moderatorID }
}

function isBotDeleted (messageID, now = Date.now()) {
  const id = String(messageID || '').trim()
  if (!id) return false
  const entry = entries.get(id)
  if (!entry) return false
  if (entry.expiresAt <= now) {
    entries.delete(id)
    return false
  }
  return true
}

function reset () {
  entries.clear()
}

module.exports = {
  markBotDeleted,
  unmarkBotDeleted,
  consumeBotDeleted,
  isBotDeleted,
  reset
}
