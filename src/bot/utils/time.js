// Shared JST formatting and small async timing helpers.
const JST_OFFSET_MS = 9 * 60 * 60 * 1000

function formatJstDate (input) {
  if (input === null || input === undefined || input === '') return null
  const d = input instanceof Date ? input : new Date(input)
  if (Number.isNaN(d.getTime())) return null
  return new Date(d.getTime() + JST_OFFSET_MS).toISOString().slice(0, 10)
}

function formatJstIso (input) {
  if (input === null || input === undefined || input === '') return null
  const d = input instanceof Date ? input : new Date(input)
  if (Number.isNaN(d.getTime())) return null
  return `${new Date(d.getTime() + JST_OFFSET_MS).toISOString().slice(0, 19)}+09:00`
}

function jstDay (now = Date.now()) {
  const ts = now instanceof Date ? now.getTime() : Number(now)
  return new Date((Number.isFinite(ts) ? ts : Date.now()) + JST_OFFSET_MS).toISOString().slice(0, 10)
}

function sleep (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

module.exports = {
  JST_OFFSET_MS,
  formatJstDate,
  formatJstIso,
  jstDay,
  sleep
}
