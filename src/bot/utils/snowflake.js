// Discord snowflake timestamp extraction using exact 64-bit BigInt bitshift
// (avoids IEEE-754 double precision loss on 64-bit snowflake IDs).
const DISCORD_EPOCH = 1420070400000
const DISCORD_EPOCH_BIGINT = 1420070400000n
const SNOWFLAKE_RE = /^\d{15,22}$/

function snowflakeToMs (id) {
  if (!id) return null
  const s = String(id).trim()
  if (!SNOWFLAKE_RE.test(s)) return null
  try {
    return Number((BigInt(s) >> 22n) + DISCORD_EPOCH_BIGINT)
  } catch (_) {
    return null
  }
}

function snowflakeToDate (id) {
  const ms = snowflakeToMs(id)
  return ms === null ? null : new Date(ms)
}

function isRecentSnowflake (id, maxAgeMs = 3000, now = Date.now()) {
  const ms = snowflakeToMs(id)
  return ms !== null && (now - ms) < maxAgeMs
}

module.exports = {
  DISCORD_EPOCH,
  DISCORD_EPOCH_BIGINT,
  SNOWFLAKE_RE,
  snowflakeToMs,
  snowflakeToDate,
  isRecentSnowflake
}
