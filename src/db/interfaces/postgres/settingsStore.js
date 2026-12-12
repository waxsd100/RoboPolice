// Generic, declarative per-guild 1:1 settings store (one row per guild keyed by `guild_id`).
//
// A store is declared from a list of field specs ({ key, column, type, default, ... }) and gets:
//   - defaultSettings(): JS defaults (kept equal to the column DEFAULTs; checked by test/db),
//   - validateSettingsInput(patch, { existing }): camelCase or snake_case keys, bounded ints,
//     enums, booleans and Discord snowflakes (role mentions accepted), plus an optional
//     cross-field `validate` hook,
//   - getSettings(): one primary-key read cached for CACHE_TTL_MS,
//   - upsertSettings(): writes ONLY the columns that the patch touched (validated against a fresh
//     row, never the cache), so concurrent writers (bot slash commands, Web Console, AutoMod sync)
//     never overwrite each other's columns with stale cached values.
//
// Several stores may share one table (each owning a disjoint set of columns): they share the row
// cache, so one cached SELECT serves all of them and one resetCache() invalidates all of them.
const pool = require('../../clients/postgres')

const CACHE_TTL_MS = 60 * 1000
const SNOWFLAKE_RE = /^\d{15,22}$/
const MAX_ACTOR_LEN = 64

const rowCaches = new Map() // table -> Map(guildID -> { row, expiresAt })

function tableCache (table) {
  let cache = rowCaches.get(table)
  if (!cache) {
    cache = new Map()
    rowCaches.set(table, cache)
  }
  return cache
}

function snakeCase (key) {
  return key.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`)
}

function isBlank (raw) {
  return raw === undefined || raw === null || String(raw).trim() === ''
}

// Accepts a bare snowflake or a role mention (<@&id>); returns the ID or null.
function parseSnowflake (raw) {
  if (isBlank(raw)) return null
  const m = String(raw).trim().match(/^(?:<@&)?(\d{15,22})>?$/)
  return m ? m[1] : null
}

function parseBoundedInt (raw, fallback, { min, max }, name) {
  if (isBlank(raw)) return { value: fallback }
  const n = Number(raw)
  if (!Number.isInteger(n) || n < min || n > max) {
    return { error: `${name} must be an integer between ${min} and ${max}` }
  }
  return { value: n }
}

function parseBool (raw, fallback, name) {
  if (raw === undefined) return { value: fallback }
  if (typeof raw !== 'boolean') return { error: `${name} must be a boolean` }
  return { value: raw }
}

function normalizeActor (raw) {
  return isBlank(raw) ? null : String(raw).trim().slice(0, MAX_ACTOR_LEN)
}

function readInput (input, key) {
  if (key in input) return { present: true, raw: input[key] }
  const snake = snakeCase(key)
  if (snake in input) return { present: true, raw: input[snake] }
  return { present: false, raw: undefined }
}

function parseField (field, raw, fallback) {
  switch (field.type) {
    case 'bool':
      return parseBool(raw, fallback, field.key)
    case 'int':
      return parseBoundedInt(raw, fallback, field, field.key)
    case 'enum': {
      if (isBlank(raw)) return { value: fallback }
      const v = String(raw).trim()
      if (!field.values.includes(v)) return { error: `${field.key} must be one of ${field.values.join(', ')}` }
      return { value: v }
    }
    case 'snowflake': {
      if (isBlank(raw)) return { value: null }
      const id = parseSnowflake(raw)
      if (!id) return { error: `${field.key} must be empty or a valid Discord ID (15-22 digits)` }
      return { value: id }
    }
    default:
      return { error: `Unsupported field type for ${field.key}` }
  }
}

function fromColumn (field, v) {
  if (v === undefined || v === null) return field.type === 'snowflake' ? null : field.default
  if (field.type === 'bool') return Boolean(v)
  if (field.type === 'int') return Number(v)
  return String(v)
}

function createSettingsStore ({ table, label, fields, validate = null, cacheTtlMs = CACHE_TTL_MS }) {
  if (!/^[a-z_]+$/.test(table)) throw new Error(`Invalid settings table name: ${table}`)
  for (const f of fields) {
    if (!/^[a-z_]+$/.test(f.column)) throw new Error(`Invalid settings column name: ${f.column}`)
  }
  const cache = tableCache(table)
  const LIMITS = Object.freeze(Object.fromEntries(
    fields.filter(f => f.type === 'int').map(f => [f.key, Object.freeze({ min: f.min, max: f.max })])
  ))

  function defaultSettings (guildID = null) {
    const out = { guildID: guildID ? String(guildID) : null }
    for (const f of fields) out[f.key] = f.default
    out.updatedBy = null
    out.updatedAt = null
    out.isDefault = true
    return out
  }

  function rowToSettings (row, guildID) {
    if (!row) return defaultSettings(guildID)
    const out = { guildID: row.guild_id }
    for (const f of fields) out[f.key] = fromColumn(f, row[f.column])
    out.updatedBy = row.updated_by || null
    out.updatedAt = row.updated_at ? new Date(row.updated_at) : null
    out.isDefault = false
    return out
  }

  // Returns { value, touched } where `value` is the full merged settings object and `touched`
  // lists the keys the patch explicitly provided.
  function validateSettingsInput (input = {}, { existing = null } = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return { error: `Invalid ${label} settings payload` }
    }
    const base = existing || defaultSettings()
    const value = {}
    const touched = []
    for (const f of fields) {
      const { present, raw } = readInput(input, f.key)
      const res = present ? parseField(f, raw, base[f.key]) : { value: base[f.key] }
      if (res.error) return { error: res.error }
      value[f.key] = res.value
      if (present) touched.push(f.key)
    }
    if (validate) {
      const err = validate(value)
      if (err) return { error: err }
    }
    const actor = readInput(input, 'updatedBy')
    value.updatedBy = normalizeActor(actor.present ? actor.raw : base.updatedBy)
    return { value, touched }
  }

  function resetCache (guildID = null) {
    if (guildID) cache.delete(String(guildID))
    else cache.clear()
  }

  async function fetchRow (gId) {
    const { rows } = await pool.query(`SELECT * FROM ${table} WHERE guild_id = $1`, [gId])
    return rows[0] || null
  }

  async function getSettings (guildID) {
    if (!guildID) return defaultSettings(null)
    const gId = String(guildID)
    const hit = cache.get(gId)
    if (hit && hit.expiresAt > Date.now()) return rowToSettings(hit.row, gId)
    const row = await fetchRow(gId)
    cache.set(gId, { row, expiresAt: Date.now() + cacheTtlMs })
    return rowToSettings(row, gId)
  }

  async function upsertSettings (guildID, patch = {}) {
    if (!guildID) throw Object.assign(new Error('guildID is required'), { status: 400 })
    const gId = String(guildID)
    const existing = rowToSettings(await fetchRow(gId), gId)
    const validated = validateSettingsInput(patch, { existing })
    if (validated.error) throw Object.assign(new Error(validated.error), { status: 400 })
    const v = validated.value
    const changed = fields.filter(f => validated.touched.includes(f.key) || v[f.key] !== existing[f.key])
    await require('./read').getGuild(gId)

    const cols = changed.map(f => f.column)
    const params = [gId, ...changed.map(f => v[f.key]), v.updatedBy]
    const actorIdx = params.length
    const insertCols = ['guild_id', ...cols, 'updated_by', 'updated_at']
    const insertVals = ['$1', ...cols.map((_, i) => `$${i + 2}`), `$${actorIdx}`, 'now()']
    const updates = [
      ...cols.map(c => `${c} = EXCLUDED.${c}`),
      `updated_by = COALESCE(EXCLUDED.updated_by, ${table}.updated_by)`,
      'updated_at = now()'
    ]
    const { rows } = await pool.query(
      `INSERT INTO ${table} (${insertCols.join(', ')})
       VALUES (${insertVals.join(', ')})
       ON CONFLICT (guild_id) DO UPDATE SET ${updates.join(', ')}
       RETURNING *`,
      params
    )
    cache.set(gId, { row: rows[0], expiresAt: Date.now() + cacheTtlMs })
    return rowToSettings(rows[0], gId)
  }

  return {
    table,
    fields: Object.freeze(fields.map(f => Object.freeze({ ...f }))),
    LIMITS,
    defaultSettings,
    validateSettingsInput,
    resetCache,
    getSettings,
    upsertSettings
  }
}

module.exports = {
  CACHE_TTL_MS,
  SNOWFLAKE_RE,
  MAX_ACTOR_LEN,
  isBlank,
  parseSnowflake,
  parseBoundedInt,
  parseBool,
  normalizeActor,
  createSettingsStore
}
