const Eris = require('eris')
const altDetector = require('../modules/altDetector')
const crossServerBan = require('../modules/crossServerBan')
const serverTagGuard = require('../modules/serverTagGuard')
const tokenBombGuard = require('../modules/tokenBombGuard')
const securityShield = require('../modules/securityShield')
const altDB = require('../../db/interfaces/postgres/altDetection')
const serverTagRules = require('../../db/interfaces/postgres/serverTagRules')
const tokenBombSettings = require('../../db/interfaces/postgres/tokenBombSettings')
const securityShieldSettings = require('../../db/interfaces/postgres/securityShieldSettings')
const { EMBED_COLORS } = require('../utils/constants')
const { getEmbedFooter } = require('../utils/embeds')
const { isGatewayConfigured } = require('../utils/aiGateway')
const { isCreator } = require('../utils/creatorIds')
const { safePermissionsOf } = require('../utils/permissions')
const { highestRolePosition, hasDangerousRolePermissions } = require('../utils/moderationActions')
const { langOf, pick } = require('../utils/i18n')

const EPHEMERAL = Eris.Constants.MessageFlags.EPHEMERAL
const NO_PINGS = { everyone: false, roles: false, users: false }

function isPublicChannelInteraction (interaction, guild) {
  const ch = interaction?.channel || (interaction?.channelID && guild?.channels?.get?.(interaction.channelID)) || null
  if (!ch || !guild?.id || typeof ch.permissionsOf !== 'function') return false
  const everyonePerms = safePermissionsOf(ch, guild.id)?.json
  if (!everyonePerms) return false
  if (everyonePerms.viewChannel !== undefined) return Boolean(everyonePerms.viewChannel)
  if (everyonePerms.readMessages !== undefined) return Boolean(everyonePerms.readMessages)
  return false
}

function wrapEphemeralIfPublic (interaction, guild) {
  if (!isPublicChannelInteraction(interaction, guild)) return interaction
  return new Proxy(interaction, {
    get (target, prop, receiver) {
      if (prop === 'defer') {
        return function (flags) {
          return target.defer(flags ?? EPHEMERAL)
        }
      }
      if (prop === 'createMessage') {
        return function (payload, file) {
          if (payload && typeof payload === 'object' && payload.flags === undefined) {
            return target.createMessage({ ...payload, flags: EPHEMERAL }, file)
          }
          return target.createMessage(payload, file)
        }
      }
      const val = Reflect.get(target, prop, receiver)
      return typeof val === 'function' ? val.bind(target) : val
    }
  })
}

function memberHasGuildPerm (member, permName) {
  const perms = member?.permissions
  if (!perms) return false
  if (perms.json && (perms.json.administrator || perms.json[permName])) return true
  if (typeof perms.has === 'function') {
    try {
      return Boolean(perms.has('administrator') || perms.has(permName))
    } catch (_) {}
  }
  return false
}

function validatePunishmentRoleChoice (interaction, guild, roleID, lang) {
  if (!roleID) return null
  const role = guild?.roles?.get?.(String(roleID)) || null
  if (!role) {
    return lang === 'en'
      ? `Role \`${roleID}\` was not found in this server.`
      : `指定ロール \`${roleID}\` はこのサーバーに見つかりませんでした。`
  }
  if (role.managed) {
    return lang === 'en'
      ? `<@&${roleID}> is a managed/integration role and cannot be used as an automated punishment role.`
      : `<@&${roleID}> は連携/管理ロールのため処罰ロールに設定できません。`
  }
  if (hasDangerousRolePermissions(role)) {
    return lang === 'en'
      ? `<@&${roleID}> holds administrative or moderation permissions and cannot be used as an automated punishment role.`
      : `<@&${roleID}> には管理系権限（管理者・サーバー管理・ロール管理・BAN 等）が含まれるため、自動処罰ロールには設定できません。`
  }

  const member = interaction?.member
  const actorId = member?.user?.id || member?.id || interaction?.user?.id || null
  const isOwnerOrCreator = (actorId && isCreator(actorId)) || (guild?.ownerID && actorId && String(guild.ownerID) === String(actorId))
  if (!isOwnerOrCreator && member && (member.permissions != null || Array.isArray(member.roles))) {
    if (member.permissions != null && !memberHasGuildPerm(member, 'manageRoles')) {
      return lang === 'en'
        ? 'You need the server-wide **Manage Roles** permission to configure a punishment role.'
        : '処罰ロールを設定するには、サーバー全体の **ロールの管理** 権限が必要です。'
    }
    if (Array.isArray(member.roles) && typeof role.position === 'number') {
      const actorPos = highestRolePosition(guild, member)
      if (actorPos <= role.position) {
        return lang === 'en'
          ? `<@&${roleID}> is at or above your highest role position and cannot be configured by you.`
          : `<@&${roleID}> はあなたの最高ロールと同じか上位にあるため、処罰ロールに設定できません。`
      }
    }
  }
  return null
}

function parseUserID (raw) {
  if (!raw) return null
  const match = String(raw).trim().match(/^(?:<@!?)?(\d{15,22})>?$/)
  return match ? match[1] : null
}

function getSubcommand (interaction) {
  const opts = interaction.data?.options || []
  const { SUB_COMMAND, SUB_COMMAND_GROUP } = Eris.Constants.ApplicationCommandOptionTypes
  const sub = opts.find(o => o.type === SUB_COMMAND || o.type === SUB_COMMAND_GROUP || Array.isArray(o.options))
  return sub || null
}

function getOption (sub, name) {
  return sub?.options?.find(o => o.name === name)?.value
}

async function deferInteraction (interaction) {
  if (typeof interaction?.defer !== 'function') return false
  try {
    await interaction.defer()
    return true
  } catch (err) {
    global.logger?.warn?.(`[ALTCHECK]: defer failed: ${err?.message || err}`)
    return false
  }
}

async function sendReply (interaction, payload, deferred) {
  const safePayload = { allowedMentions: NO_PINGS, ...payload }
  if (deferred && typeof interaction.editOriginalMessage === 'function') {
    // PATCH @original cannot retroactively change flags (e.g. EPHEMERAL); strip them to avoid 400s.
    const { flags: _ignoredFlags, ...editPayload } = safePayload
    try {
      return await interaction.editOriginalMessage(editPayload)
    } catch (err) {
      global.logger?.warn?.(`[ALTCHECK]: editOriginalMessage failed: ${err?.message || err}`)
      const fallback = langOf(interaction) === 'en'
        ? '⚠️ Failed to display the response (Discord rejected the message format). Please try again.'
        : '⚠️ 結果の表示に失敗しました（Discord の送信エラー）。時間をおいて再度お試しください。'
      return interaction.editOriginalMessage({ content: fallback, embeds: [], components: [], allowedMentions: NO_PINGS }).catch(() => {})
    }
  }
  return interaction.createMessage(safePayload).catch(err => {
    global.logger?.warn?.(`[ALTCHECK]: createMessage failed: ${err?.message || err}`)
  })
}

const { clamp } = require('../utils/textClean')

function formatCandidateStatus (p, lang) {
  if (p?.crossGuild) {
    const g = p.guildName || p.guildID || (lang === 'en' ? 'other server' : '他鯖')
    return lang === 'en' ? `Banned in ${g}` : `他鯖「${g}」でBAN済み`
  }
  return lang === 'en' ? altDetector.statusLabelEn(p.status) : altDetector.statusLabelJa(p.status)
}

function formatCandidateSummary (item, rank, lang) {
  const p = item.candidateProfile
  const status = formatCandidateStatus(p, lang)
  const name = p.username ? `**${p.username}**` : (lang === 'en' ? 'Unknown' : '不明')
  const topSignals = item.heuristic.signals.slice(0, 2).join(' / ')
  const counter = item.heuristic.counterSignals[0] ? ` ⚠️ ${item.heuristic.counterSignals[0]}` : ''
  const scorePart = lang === 'en' ? `Score ${item.heuristic.score}/100` : `スコア ${item.heuristic.score}/100`
  return `${rank}. <@${p.userID}> (${name}・${status}) — **${scorePart}**${topSignals ? `\n   └ ${topSignals}` : ''}${counter ? `\n   └${counter}` : ''}`
}

async function handleFind (interaction, guild, sub) {
  const lang = langOf(interaction)
  const rawUser = getOption(sub, 'user')
  const userID = parseUserID(rawUser)
  if (!userID) {
    return interaction.createMessage({
      content: pick(interaction, {
        ja: '調査するユーザーを `user` で指定してください（BAN済みアカウントはユーザーIDをそのまま入力できます）。',
        en: 'Please specify a target user with `user` (you can paste a raw user ID for banned accounts).'
      }),
      flags: EPHEMERAL
    }).catch(() => {})
  }

  const deferred = await deferInteraction(interaction)

  const [res, otherBans] = await Promise.all([
    altDetector.investigateUser(guild, userID),
    crossServerBan.findOtherGuildBans(userID, guild.id, { includeLiveCheck: true }).catch(() => [])
  ])
  const chanNote = res.channelsScanned > 0
    ? (lang === 'en' ? ` / Scanned all ${res.channelsScanned} readable channel(s)` : ` ／ 全 ${res.channelsScanned} チャンネルを横断確認`)
    : ''
  const fields = [{
    name: lang === 'en' ? 'Target account' : '調査対象アカウント',
    value: clamp(`${altDetector.formatUserLine(res.suspectProfile, lang)}\n${lang === 'en' ? `Messages analyzed: ${res.suspectMessageCount}${chanNote}` : `分析対象のメッセージ数: ${res.suspectMessageCount} 件${chanNote}`}`, 1024)
  }]

  if (otherBans.length > 0) {
    fields.push({
      name: lang === 'en' ? `🚨 Banned in Other Server(s) (${otherBans.length})` : `🚨 他サーバーでのBAN履歴（${otherBans.length}件）`,
      value: clamp(otherBans.slice(0, 5).map(b => crossServerBan.formatBanLine(b, lang)).join('\n'), 1024)
    })
  }

  if (!res.candidates.length || res.topCandidate.heuristic.score === 0) {
    const embed = {
      title: lang === 'en' ? '🔍 Alt-Account Search Result' : '🔍 サブ垢候補の調査結果',
      color: otherBans.length > 0 ? EMBED_COLORS.RED : EMBED_COLORS.GREEN,
      description: lang === 'en'
        ? (otherBans.length > 0
            ? 'No same-server alt candidates were found, **but this user is banned in other server(s) listed below**.'
            : 'No suspicious matching accounts were found among recorded banned/kicked/left or active members.')
        : (otherBans.length > 0
            ? 'このサーバー内のサブ垢候補は見つかりませんでしたが、**他サーバーでのBAN履歴が検出されました。**'
            : '記録されている BAN・キック・違反者ロール・退出済みアカウントおよび全チャンネルの発言者の中に、一致度の高いサブ垢候補は見つかりませんでした。'),
      fields,
      footer: getEmbedFooter(global.bot.user),
      timestamp: new Date()
    }
    return sendReply(interaction, { embeds: [embed] }, deferred)
  }

  const top = res.topCandidate
  const ai = res.ai
  const color = (ai?.verdict === 'likely_alt' || otherBans.length > 0)
    ? EMBED_COLORS.RED
    : (ai?.verdict === 'possible_alt' || top.heuristic.score >= 50 ? EMBED_COLORS.YELLOW_ORANGE : EMBED_COLORS.PURPLED_BLUE)

  fields.push({
    name: lang === 'en' ? 'Top matching candidates (Stage 1)' : '一致候補ランキング（第1段階スコア）',
    value: clamp(res.candidates.map((c, idx) => formatCandidateSummary(c, idx + 1, lang)).join('\n'), 1024)
  })

  if (ai) {
    fields.push({
      name: lang === 'en' ? `AI Precision Review (Top #1: <@${top.candidateProfile.userID}>)` : 'AI 精密判定（1位候補との比較）',
      value: clamp([
        `${altDetector.verdictLabel(ai.verdict, lang)}（${lang === 'en' ? 'Confidence' : '確信度'}: **${ai.confidence}%**）`,
        ai.summary || '',
        ...(ai.matchingEvidence.length ? [lang === 'en' ? '**Evidence:**' : '**根拠:**', ...ai.matchingEvidence.map(e => `・${e}`)] : []),
        ...(ai.counterEvidence.length ? [lang === 'en' ? '**Caveats:**' : '**反証・注意点:**', ...ai.counterEvidence.map(e => `・${e}`)] : [])
      ].filter(Boolean).join('\n'), 1024)
    })
  } else if (!isGatewayConfigured()) {
    fields.push({
      name: lang === 'en' ? 'AI Precision Review' : 'AI 精密判定',
      value: lang === 'en'
        ? 'Skipped (Gemini API is not configured — showing Stage 1 heuristic results only).'
        : 'Gemini API が未設定のためスキップしました（第1段階のルール・文体スコアのみ表示）。'
    })
  }

  const embed = {
    title: lang === 'en' ? '🔍 Alt-Account Search Result' : '🔍 サブ垢候補の調査結果',
    color,
    description: lang === 'en'
      ? 'To inspect any pair in detail, run `/altcheck compare user1:<A> user2:<B>`.'
      : '特定の2アカウントを詳しく比較するには `/altcheck compare` を実行してください（自動処罰は行いません）。',
    fields,
    footer: getEmbedFooter(global.bot.user),
    timestamp: new Date()
  }
  return sendReply(interaction, { embeds: [embed] }, deferred)
}

async function handleScan (interaction, guild, sub) {
  const lang = langOf(interaction)
  const scope = getOption(sub, 'scope') || 'all'
  const rawLimit = Number(getOption(sub, 'limit'))
  const limit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 10 ? rawLimit : 5

  const deferred = await deferInteraction(interaction)

  const [res, crossBanHits] = await Promise.all([
    altDetector.scanServer(guild, { scope, limit, aiVerifyTop: 2 }),
    crossServerBan.scanGuildForCrossServerBans(guild, { limit: 10 }).catch(() => [])
  ])
  const scopeLabel = lang === 'en'
    ? ({ all: 'All (BAN/kick evasion + existing members)', ban_evasion: 'BAN/kick/leave evasion', members: 'Existing members' }[scope] || scope)
    : ({ all: 'すべて（BAN/キック/違反者回避＋既存メンバー同士）', ban_evasion: 'BAN・キック・違反者ロール・退出アカウントとの照合', members: '既存メンバー同士の同一人物チェック' }[scope] || scope)
  const chanPart = res.channelsScanned > 0
    ? (lang === 'en' ? ` across **${res.channelsScanned}** channel(s)` : `（全 **${res.channelsScanned}** チャンネルを横断確認）`)
    : ''

  const crossBanField = crossBanHits.length > 0
    ? {
        name: lang === 'en'
          ? `🚨 Members Banned in Other Server(s) (${crossBanHits.length})`
          : `🚨 他サーバーでBANされている在籍メンバー（${crossBanHits.length}人）`,
        value: clamp(crossBanHits.slice(0, 8).map(hit => {
          const uname = hit.member?.username || hit.member?.user?.username || hit.userID
          const servers = hit.bans.slice(0, 2).map(b => `${b.guildName}${b.reason ? ` (${b.reason.slice(0, 40)})` : ''}`).join(' / ')
          return `・<@${hit.userID}> (${uname}) — ${servers}`
        }).join('\n'), 1024)
      }
    : null

  const crossPart = res.scannedCrossGuildBanned > 0
    ? (lang === 'en' ? ` (incl. **${res.scannedCrossGuildBanned}** cross-server banned)` : `（うち他鯖BAN **${res.scannedCrossGuildBanned} 件**）`)
    : ''

  if (!res.pairs.length) {
    const fields = [{ name: lang === 'en' ? 'Scope' : 'スキャン対象', value: scopeLabel }]
    if (crossBanField) fields.push(crossBanField)
    const embed = {
      title: lang === 'en' ? '🔎 Server Alt-Account Scan' : '🔎 サーバー内サブ垢スキャン結果',
      color: crossBanField ? EMBED_COLORS.RED : EMBED_COLORS.GREEN,
      description: lang === 'en'
        ? `Scanned **${res.scannedProfiles}** profiles (${res.scannedActive} active, ${res.scannedFormer} former/restricted${crossPart}) and **${res.scannedActivePosters}** posters${chanPart}.\n${crossBanField ? 'No same-server alt pairs exceeded the threshold, **but members with BAN records in other servers were found**.' : 'No suspicious alt-account pairs exceeded the threshold.'}`
        : `**${res.scannedProfiles} 件**のプロフィール（在籍 ${res.scannedActive} ／ BAN・キック・違反者・退出 ${res.scannedFormer}${crossPart}）および発言者 **${res.scannedActivePosters} 人**をスキャンしました${chanPart}。\n${crossBanField ? 'サブ垢候補ペアは見つかりませんでしたが、**他サーバーでBANされている在籍メンバーが検出されました。**' : 'しきい値を超えるサブ垢候補ペアは見つかりませんでした。'}`,
      fields,
      footer: getEmbedFooter(global.bot.user),
      timestamp: new Date()
    }
    return sendReply(interaction, { embeds: [embed] }, deferred)
  }

  const hasLikely = res.pairs.some(p => p.ai?.verdict === 'likely_alt')
  const hasPossible = res.pairs.some(p => p.ai?.verdict === 'possible_alt' || p.heuristic.score >= 50)
  const color = (hasLikely || crossBanField) ? EMBED_COLORS.RED : (hasPossible ? EMBED_COLORS.YELLOW_ORANGE : EMBED_COLORS.PURPLED_BLUE)

  const fields = res.pairs.map((pair, idx) => {
    const a = pair.suspectProfile
    const b = pair.candidateProfile
    const statusB = formatCandidateStatus(b, lang)
    const lines = [
      `<@${a.userID}> (${a.username || '?'}) ⇄ <@${b.userID}> (${b.username || '?'}・${statusB})`,
      lang === 'en'
        ? `Stage 1 Score: **${pair.heuristic.score}/100**`
        : `第1段階スコア: **${pair.heuristic.score}/100**`
    ]
    if (pair.ai) {
      lines.push(`${altDetector.verdictLabel(pair.ai.verdict, lang)}（${lang === 'en' ? 'AI' : 'AI確信度'}: **${pair.ai.confidence}%**）`)
      if (pair.ai.summary) lines.push(pair.ai.summary)
    } else if (pair.heuristic.signals.length) {
      lines.push(...pair.heuristic.signals.slice(0, 3).map(s => `・${s}`))
    }
    if (pair.heuristic.counterSignals.length) {
      lines.push(`⚠️ ${pair.heuristic.counterSignals[0]}`)
    }
    return {
      name: lang === 'en' ? `#${idx + 1} Candidate Pair` : `候補ペア #${idx + 1}`,
      value: clamp(lines.join('\n'), 450)
    }
  })
  if (crossBanField) fields.unshift(crossBanField)

  const embed = {
    title: lang === 'en' ? '🔎 Server Alt-Account Scan' : '🔎 サーバー内サブ垢スキャン結果',
    color,
    description: lang === 'en'
      ? `Scope: **${scopeLabel}**\nScanned **${res.scannedProfiles}** profiles${crossPart} & **${res.scannedActivePosters}** posters${chanPart}. Top ${Math.min(2, res.pairs.length)} suspicious pair(s) were precision-reviewed by AI.\nRun \`/altcheck compare\` for a full breakdown of any pair.`
      : `対象: **${scopeLabel}**\n**${res.scannedProfiles} 件**のプロフィール${crossPart}と発言者 **${res.scannedActivePosters} 人**をスキャンし${chanPart}、上位候補を AI で精密判定しました。\n気になるペアは \`/altcheck compare\` で詳細比較できます（自動処罰は行いません）。`,
    fields,
    footer: getEmbedFooter(global.bot.user),
    timestamp: new Date()
  }
  return sendReply(interaction, { embeds: [embed] }, deferred)
}

async function handleCompare (interaction, guild, sub) {
  const lang = langOf(interaction)
  const id1 = parseUserID(getOption(sub, 'user1'))
  const id2 = parseUserID(getOption(sub, 'user2'))
  if (!id1 || !id2) {
    return interaction.createMessage({
      content: pick(interaction, {
        ja: '`user1` と `user2` に比較する2人のユーザーを指定してください（BAN済みアカウントはユーザーIDをそのまま入力できます）。',
        en: 'Please provide both `user1` and `user2` (raw user IDs work for banned accounts too).'
      }),
      flags: EPHEMERAL
    }).catch(() => {})
  }
  if (id1 === id2) {
    return interaction.createMessage({
      content: pick(interaction, {
        ja: '同じアカウント同士は比較できません。異なる2つのアカウントを指定してください。',
        en: 'Cannot compare an account with itself. Please choose two different accounts.'
      }),
      flags: EPHEMERAL
    }).catch(() => {})
  }

  const deferred = await deferInteraction(interaction)

  const res = await altDetector.compareUsers(guild, id1, id2)
  const chanNote = res.channelsScanned > 0
    ? (lang === 'en' ? ` across all **${res.channelsScanned}** readable channel(s)` : `（全 **${res.channelsScanned}** チャンネル横断）`)
    : ''
  const embed = altDetector.buildAlertEmbed({
    suspectProfile: res.suspectProfile,
    candidateProfile: res.candidateProfile,
    heuristic: res.heuristic,
    ai: res.ai,
    trigger: 'manual',
    lang
  })
  embed.title = lang === 'en' ? '⚖️ Alt-Account Comparison Result' : '⚖️ サブ垢比較・同一人物判定結果'
  embed.description = lang === 'en'
    ? `Compared **${res.suspectMessageCount}** message(s) of A vs **${res.candidateMessageCount}** message(s) of B${chanNote}. Results are advisory for staff review.`
    : `アカウント A（発言 ${res.suspectMessageCount} 件）とアカウント B（発言 ${res.candidateMessageCount} 件）を比較しました${chanNote}。スタッフ確認用の参考情報です（自動処罰なし）。`
  embed.footer = getEmbedFooter(global.bot.user)
  return sendReply(interaction, { embeds: [embed] }, deferred)
}

async function handleConfig (interaction, guild, sub) {
  const lang = langOf(interaction)
  const enabledOpt = getOption(sub, 'enabled')
  const [enabled, dest, activeTagRules, tokenCfg, shieldCfg] = await Promise.all([
    typeof enabledOpt === 'boolean'
      ? altDB.setAltDetection(guild.id, enabledOpt)
      : altDB.isAltDetectionEnabled(guild.id),
    altDetector.resolveAlertDestination(guild),
    serverTagGuard.getActiveRules(guild.id),
    tokenBombSettings.getSettings(guild.id),
    securityShieldSettings.getSettings(guild.id)
  ])
  const alertChannelId = dest?.channelID || null
  const destSourceLabel = dest?.source === 'public_updates'
    ? (lang === 'en' ? ' (from Discord Server Settings: Moderator-only / Community Updates channel)' : '（Discord サーバー設定「モデレーター専用チャンネル」から自動取得）')
    : dest?.source === 'safety_alerts'
      ? (lang === 'en' ? ' (from Discord Server Settings: Safety Alerts channel)' : '（Discord サーバー設定「セーフティ通知チャンネル」から自動取得）')
      : dest?.source === 'log_channel'
        ? (lang === 'en' ? ' (fallback: bot log channel)' : '（フォールバック: BOT ログチャンネル設定）')
        : ''
  const globalOff = !altDetector.isGlobalEnabled()
  const dailyCap = altDetector.maxDailyAutoAi()

  const statusText = enabled
    ? (lang === 'en' ? '✅ **Enabled**' : '✅ **有効（オン）**')
    : (lang === 'en' ? '⬜ **Disabled**' : '⬜ **無効（オフ）**')

  const offenderRoles = [...altDetector.offenderRoleIds()]
  const offenderRolesText = offenderRoles.length
    ? offenderRoles.map(id => `<@&${id}> (\`${id}\`)`).join(', ')
    : (lang === 'en' ? 'None' : 'なし')

  const tagGuardSummary = !serverTagGuard.isGloballyEnabled()
    ? (lang === 'en' ? '⬜ Globally disabled (`SERVER_TAG_GUARD=false`)' : '⬜ グローバル無効（`SERVER_TAG_GUARD=false`）')
    : activeTagRules.length > 0
      ? (lang === 'en'
          ? `✅ **${activeTagRules.length} active rule(s)** (view with \`/altcheck tagrule list\`)`
          : `✅ **有効ルール ${activeTagRules.length} 件**（詳細は \`/altcheck tagrule list\` または Web コンソールで確認）`)
      : (lang === 'en'
          ? '⬜ No rules configured yet (add via `/altcheck tagrule add` or Web Console)'
          : '⬜ ルール未設定（`/altcheck tagrule add` または Web コンソールで追加できます）')

  const tokenGuardSummary = !tokenBombGuard.isGloballyEnabled()
    ? (lang === 'en' ? '⬜ Globally disabled (`TOKEN_BOMB_GUARD=false`)' : '⬜ グローバル無効（`TOKEN_BOMB_GUARD=false`）')
    : tokenCfg.enabled
      ? (lang === 'en'
          ? `✅ **Enabled** (\`${tokenCfg.action}\`, burst >= ${tokenCfg.burstThreshold}/${tokenCfg.burstWindowSec}s, AutoMod: ${tokenCfg.automodRuleId ? 'synced' : 'not synced'})`
          : `✅ **有効**（${tokenBombGuard.actionLabelJa(tokenCfg.action)}／バースト ${tokenCfg.burstThreshold}件・${tokenCfg.burstWindowSec}秒／AutoMod: ${tokenCfg.automodRuleId ? '連携済' : '未設定'}）`)
      : (lang === 'en' ? '⬜ Disabled (`/altcheck tokenguard config enabled:True`)' : '⬜ 無効（`/altcheck tokenguard config enabled:True` で有効化）')

  const shieldActiveCount = [
    shieldCfg.dangerousAttachmentEnabled,
    shieldCfg.externalAppGuardEnabled,
    shieldCfg.editTrapAlertEnabled,
    shieldCfg.threadPollGuardEnabled,
    shieldCfg.aiModEnabled
  ].filter(Boolean).length
  const shieldSummary = !securityShield.isGloballyEnabled()
    ? (lang === 'en' ? '⬜ Globally disabled (`SECURITY_SHIELD=false`)' : '⬜ グローバル無効（`SECURITY_SHIELD=false`）')
    : (lang === 'en'
        ? `✅ **${shieldActiveCount}/5 defenses active** (Gemini Decision AI: ${shieldCfg.aiModEnabled ? `ON · \`${shieldCfg.aiModAction}\`` : 'OFF'} — \`/altcheck shield status\`)`
        : `✅ **${shieldActiveCount}/5 防御有効**（Gemini 判定AI: ${shieldCfg.aiModEnabled ? `有効・${securityShield.aiModActionLabelJa(shieldCfg.aiModAction)}` : '無効'} ／ 詳細は \`/altcheck shield status\`）`)

  const lines = [
    lang === 'en' ? `Automatic alt-account detection: ${statusText}` : `自動サブ垢検知: ${statusText}`,
    lang === 'en'
      ? `Alert destination: ${alertChannelId ? `<#${alertChannelId}>${destSourceLabel}` : '⚠️ Not configured (set a Moderator-only / Safety Alerts channel in Discord Server Settings, or run `/setup via_presets`)'}`
      : `アラート通知先: ${alertChannelId ? `<#${alertChannelId}>${destSourceLabel}` : '⚠️ 未設定（Discord サーバー設定で「モデレーター専用チャンネル」を設定するか、`/setup via_presets` を実行してください）'}`,
    lang === 'en'
      ? `Offender roles (treated like BAN/kick): ${offenderRolesText}`
      : `違反者扱いロール（BAN/キック同等に照合）: ${offenderRolesText}`,
    lang === 'en'
      ? `Watched Server Tag rules: ${tagGuardSummary}`
      : `サーバータグ監視ルール: ${tagGuardSummary}`,
    lang === 'en'
      ? `Token Bombing Raid Guard: ${tokenGuardSummary}`
      : `トークン爆撃荒らし対策: ${tokenGuardSummary}`,
    lang === 'en'
      ? `Security Shield: ${shieldSummary}`
      : `荒らし防御シールド: ${shieldSummary}`,
    lang === 'en'
      ? `AI precision review: ${isGatewayConfigured() ? `Available (2-stage hybrid — Stage 1 is 0 AI cost; auto AI cap: ${dailyCap === 0 ? 'unlimited' : `${dailyCap}/day`})` : 'Unavailable (heuristic-only fallback)'}`
      : `AI 精密判定: ${isGatewayConfigured() ? `利用可能（2段階方式: 第1段階はAIコスト0・自動AI上限 ${dailyCap === 0 ? '無制限' : `1日${dailyCap}回`}）` : '未接続（ルール判定フォールバックのみ）'}`,
    lang === 'en'
      ? 'Action on alt detection: **Alert only to moderator channel** (no automatic ban/kick/timeout; Server Tag, Token Bombing & Security Shield follow per-server settings).'
      : '検知時の動作: サブ垢検知は **モデレーター専用チャンネルへの通知のみ**（タグ監視・トークン爆撃対策・防御シールドはサーバー別設定に従って動作・自動BAN/Kickなし）'
  ]
  if (globalOff) {
    lines.push(lang === 'en'
      ? '⚠️ Global environment variable `ALT_DETECTION=false` is set by the bot operator.'
      : '⚠️ BOT 運営側で環境変数 `ALT_DETECTION=false` が設定されているため、自動検知は一時停止中です。')
  }

  const fields = []
  if (activeTagRules.length > 0) {
    fields.push({
      name: lang === 'en' ? `Active Server Tag Rules (${activeTagRules.length})` : `有効なサーバータグ監視ルール（${activeTagRules.length}件）`,
      value: clamp(activeTagRules.slice(0, 6).map(r => `・${serverTagGuard.formatRuleSummary(r, lang)}`).join('\n'), 1024)
    })
  }
  fields.push({
    name: lang === 'en' ? 'Available Commands' : '使えるコマンド',
    value: lang === 'en'
      ? [
          '・`/altcheck find user:<target>` — Search for alt candidates across all channels',
          '・`/altcheck scan` — Scan all channels for suspicious alt pairs',
          '・`/altcheck compare user1:<A> user2:<B>` — Directly compare two accounts',
          '・`/altcheck tagrule add|list|remove` — Manage Server Tag watch rules for this server',
          '・`/altcheck tagscan [enforce:True/False]` — Scan members matching Server Tag rules',
          '・`/altcheck tokenguard status|config|automod` — Configure Token Bombing Raid defense & AutoMod',
          '・`/altcheck audit` — Audit risky @everyone perms, blind-spot channels, NSFW & webhooks',
          '・`/altcheck shield status|config` — Configure Security Shield & Gemini Decision AI moderation',
          '・`/altcheck alerts` — View recent alert history',
          '・`/altcheck config enabled:<True/False>` — Toggle automatic alt detection'
        ].join('\n')
      : [
          '・`/altcheck find user:<対象>` — 全チャンネルを横断して特定ユーザーのサブ垢候補を探す',
          '・`/altcheck scan` — 全チャンネルを横断スキャンしてサブ垢候補ペアを探す',
          '・`/altcheck compare user1:<A> user2:<B>` — 全チャンネルの発言をもとに2つのアカウントを直接比較する',
          '・`/altcheck tagrule add|list|remove` — このサーバーのサーバータグ監視ルールを追加・一覧・削除する',
          '・`/altcheck tagscan [enforce:True/False]` — サーバータグ監視ルールに一致する在籍メンバーを一括スキャンする',
          '・`/altcheck tokenguard status|config|automod` — トークン爆撃荒らし対策の設定・Discord AutoMod 連携',
          '・`/altcheck audit` — 危険な権限・死角チャンネル・NSFW・Webhook のセキュリティ診断',
          '・`/altcheck shield status|config` — 荒らし防御シールド＆Gemini 判定用AIモデレーション設定',
          '・`/altcheck alerts` — 最近のアラート履歴を表示する',
          '・`/altcheck config enabled:<True/False>` — 自動サブ垢検知のオン／オフを切り替える'
        ].join('\n')
  })

  const embed = {
    title: lang === 'en' ? '🛡️ Alt-Account Detection Settings' : '🛡️ AI サブ垢検知・タグ監視の設定',
    color: enabled ? EMBED_COLORS.GREEN : EMBED_COLORS.PURPLED_BLUE,
    description: clamp(lines.join('\n'), 4000),
    fields,
    footer: getEmbedFooter(global.bot.user),
    timestamp: new Date()
  }
  return interaction.createMessage({ embeds: [embed], allowedMentions: NO_PINGS }).catch(() => {})
}

async function handleAlerts (interaction, guild, sub) {
  const lang = langOf(interaction)
  const rawLimit = Number(getOption(sub, 'limit'))
  const limit = Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 15 ? rawLimit : 10
  const alerts = await altDB.getRecentAlerts(guild.id, { limit })

  if (!alerts.length) {
    return interaction.createMessage({
      embeds: [{
        title: lang === 'en' ? '📜 Recent Alt-Account Alerts' : '📜 最近のサブ垢検知アラート',
        color: EMBED_COLORS.PURPLED_BLUE,
        description: lang === 'en'
          ? 'No alt-account alerts have been recorded in this server yet.'
          : 'このサーバーではまだサブ垢検知アラートの履歴がありません。',
        footer: getEmbedFooter(global.bot.user)
      }],
      allowedMentions: NO_PINGS
    }).catch(() => {})
  }

  const lines = alerts.map(a => {
    const ts = a.createdAt ? `<t:${Math.floor(a.createdAt.getTime() / 1000)}:R>` : ''
    const conf = a.aiConfidence != null ? `AI ${a.aiConfidence}% / ` : ''
    const summary = a.summary ? `\n   └ ${clamp(a.summary, 120)}` : ''
    return `• ${ts} ${altDetector.verdictLabel(a.verdict, lang)} (${conf}H:${a.heuristicScore})\n   <@${a.suspectUserID}> ⇄ <@${a.candidateUserID}> [${altDetector.triggerLabel(a.trigger, lang)}]${summary}`
  })

  return interaction.createMessage({
    embeds: [{
      title: lang === 'en' ? `📜 Recent Alt-Account Alerts (${alerts.length})` : `📜 最近のサブ垢検知アラート（直近 ${alerts.length} 件）`,
      color: EMBED_COLORS.YELLOW_ORANGE,
      description: clamp(lines.join('\n\n'), 4000),
      footer: getEmbedFooter(global.bot.user),
      timestamp: new Date()
    }],
    allowedMentions: NO_PINGS
  }).catch(() => {})
}

async function handleTagRule (interaction, guild, group) {
  const lang = langOf(interaction)
  const sub = group?.options?.[0]
  if (!sub) {
    return interaction.createMessage({
      content: pick(interaction, {
        ja: '`/altcheck tagrule add`・`list`・`remove` のいずれかを指定してください。',
        en: 'Please specify one of `/altcheck tagrule add`, `list`, or `remove`.'
      }),
      flags: EPHEMERAL
    }).catch(() => {})
  }

  if (sub.name === 'list') {
    const allRules = await serverTagRules.listRules(guild.id)

    if (!allRules.length) {
      return interaction.createMessage({
        embeds: [{
          title: lang === 'en' ? '🏷️ Server Tag Watch Rules' : '🏷️ サーバータグ監視ルール一覧',
          color: EMBED_COLORS.PURPLED_BLUE,
          description: lang === 'en'
            ? 'No Server Tag watch rules are configured for this server yet.\nAdd one with `/altcheck tagrule add target:<server_id_or_tag> [role:<@role>] [delay_min:30] [delay_max:300]` or in the Web Operations Console.'
            : 'このサーバーにはまだサーバータグ監視ルールが設定されていません。\n`/altcheck tagrule add target:<サーバーIDまたはタグ> [role:<@ロール>] [delay_min:30] [delay_max:300]` または Web 運用コンソールから追加できます。',
          footer: getEmbedFooter(global.bot.user),
          timestamp: new Date()
        }],
        allowedMentions: NO_PINGS
      }).catch(() => {})
    }

    const lines = allRules.map(r => `・${serverTagGuard.formatRuleSummary(r, lang)}`)
    return interaction.createMessage({
      embeds: [{
        title: lang === 'en' ? `🏷️ Server Tag Watch Rules (${allRules.length})` : `🏷️ サーバータグ監視ルール一覧（${allRules.length}件）`,
        color: EMBED_COLORS.GREEN,
        description: clamp(lines.join('\n'), 4000),
        footer: getEmbedFooter(global.bot.user),
        timestamp: new Date()
      }],
      allowedMentions: NO_PINGS
    }).catch(() => {})
  }

  if (sub.name === 'add') {
    const rawTarget = String(getOption(sub, 'target') || '').trim()
    const rawMatchType = getOption(sub, 'match_type')
    const matchType = rawMatchType || (serverTagRules.SNOWFLAKE_RE.test(rawTarget) ? 'guild_id' : 'tag_text')
    const roleId = getOption(sub, 'role') || null
    const rawAction = getOption(sub, 'action')
    const action = rawAction || (roleId ? 'role' : 'alert')
    const delayMinSec = getOption(sub, 'delay_min')
    const delayMaxSec = getOption(sub, 'delay_max')
    const note = getOption(sub, 'note')
    const actorId = interaction.member?.user?.id || interaction.member?.id || interaction.user?.id || null

    const validated = serverTagRules.validateRuleInput({
      matchType,
      matchValue: rawTarget,
      action,
      roleId,
      delayMinSec,
      delayMaxSec,
      note,
      enabled: true,
      updatedBy: actorId ? `discord:${actorId}` : null
    })
    if (validated.error) {
      return interaction.createMessage({
        content: lang === 'en'
          ? `❌ Invalid rule: ${validated.error}`
          : `❌ ルール設定エラー: ${validated.error}`,
        flags: EPHEMERAL
      }).catch(() => {})
    }

    if (validated.value.action === 'role') {
      const roleErr = validatePunishmentRoleChoice(interaction, guild, validated.value.roleId, lang)
      if (roleErr) {
        return interaction.createMessage({
          content: lang === 'en' ? `❌ Role rejected: ${roleErr}` : `❌ ロール設定エラー: ${roleErr}`,
          flags: EPHEMERAL
        }).catch(() => {})
      }
    }

    const saved = await serverTagRules.upsertRule(guild.id, validated.value)

    const descLines = [
      serverTagGuard.formatRuleSummary(saved, lang),
      lang === 'en'
        ? '\nRun `/altcheck tagscan` to scan existing members immediately.'
        : '\n既存メンバーにも適用する場合は `/altcheck tagscan` を実行してください。'
    ]

    return interaction.createMessage({
      embeds: [{
        title: lang === 'en' ? '✅ Server Tag Watch Rule Saved' : '✅ サーバータグ監視ルールを保存しました',
        color: EMBED_COLORS.GREEN,
        description: clamp(descLines.join('\n'), 4000),
        footer: getEmbedFooter(global.bot.user),
        timestamp: new Date()
      }],
      allowedMentions: NO_PINGS
    }).catch(() => {})
  }

  if (sub.name === 'remove') {
    const rawTarget = String(getOption(sub, 'target') || '').trim()
    let removed = null
    const idMatch = rawTarget.match(/^#?(\d{1,12})$/)
    if (idMatch) {
      removed = await serverTagRules.deleteRule(guild.id, Number(idMatch[1]))
    }
    if (!removed && serverTagRules.SNOWFLAKE_RE.test(rawTarget)) {
      removed = await serverTagRules.deleteRuleByMatch(guild.id, 'guild_id', rawTarget)
    }
    if (!removed && rawTarget) {
      removed = await serverTagRules.deleteRuleByMatch(guild.id, 'tag_text', rawTarget)
    }

    if (!removed) {
      return interaction.createMessage({
        content: lang === 'en'
          ? `No matching Server Tag rule was found for \`${rawTarget}\`. Run \`/altcheck tagrule list\` to view rule IDs.`
          : `\`${rawTarget}\` に一致するサーバータグ監視ルールは見つかりませんでした。\`/altcheck tagrule list\` でルールIDを確認してください。`,
        flags: EPHEMERAL
      }).catch(() => {})
    }

    return interaction.createMessage({
      embeds: [{
        title: lang === 'en' ? '🗑️ Server Tag Watch Rule Removed' : '🗑️ サーバータグ監視ルールを削除しました',
        color: EMBED_COLORS.YELLOW_ORANGE,
        description: serverTagGuard.formatRuleSummary(removed, lang),
        footer: getEmbedFooter(global.bot.user),
        timestamp: new Date()
      }],
      allowedMentions: NO_PINGS
    }).catch(() => {})
  }

  return interaction.createMessage({
    content: pick(interaction, {
      ja: '不明なサブコマンドです。`add`・`list`・`remove` のいずれかを指定してください。',
      en: 'Unknown subcommand. Please use `add`, `list`, or `remove`.'
    }),
    flags: EPHEMERAL
  }).catch(() => {})
}

async function handleTagScan (interaction, guild, sub) {
  const lang = langOf(interaction)
  const enforceOpt = getOption(sub, 'enforce')
  const enforce = typeof enforceOpt === 'boolean' ? enforceOpt : true

  const deferred = await deferInteraction(interaction)

  const activeRules = await serverTagGuard.getActiveRules(guild.id)
  if (!serverTagGuard.isGloballyEnabled() || !activeRules.length) {
    return sendReply(interaction, {
      embeds: [{
        title: lang === 'en' ? '🏷️ Watched Server Tag Scan' : '🏷️ 要注意サーバータグ一括スキャン',
        color: EMBED_COLORS.PURPLED_BLUE,
        description: lang === 'en'
          ? (!serverTagGuard.isGloballyEnabled()
              ? 'Server Tag Guard is globally disabled (`SERVER_TAG_GUARD=false`).'
              : 'No active Server Tag watch rules are configured for this server. Add one with `/altcheck tagrule add` or via the Web Operations Console.')
          : (!serverTagGuard.isGloballyEnabled()
              ? 'サーバータグ監視は環境変数 `SERVER_TAG_GUARD=false` により無効化されています。'
              : 'このサーバーには有効なサーバータグ監視ルールが設定されていません。`/altcheck tagrule add` または Web 運用コンソールからルールを追加してください。'),
        footer: getEmbedFooter(global.bot.user),
        timestamp: new Date()
      }]
    }, deferred)
  }

  const res = await serverTagGuard.scanGuildForWatchedTags(guild, { enforce, notify: enforce })
  const modeLabel = enforce
    ? (lang === 'en' ? 'Enforce per-rule action (random delay for role rules / immediate alert for alert rules)' : '各ルールに従って実行（ロール付与はランダム遅延予約／通知ルールは即時通知）')
    : (lang === 'en' ? 'Dry-run scan only (no roles modified)' : '確認のみ（ロール変更・通知なし）')

  if (!res.matches.length) {
    return sendReply(interaction, {
      embeds: [{
        title: lang === 'en' ? '🏷️ Watched Server Tag Scan' : '🏷️ 要注意サーバータグ一括スキャン結果',
        color: EMBED_COLORS.GREEN,
        description: lang === 'en'
          ? `Scanned **${res.scanned}** member(s) against **${activeRules.length}** active rule(s).\nNo non-exempt members are currently wearing a matching server tag.`
          : `在籍メンバー **${res.scanned} 人**を **${activeRules.length} 件**の有効ルールでスキャンしました。\n現在、該当するサーバータグを付けている対象メンバーは見つかりませんでした。`,
        fields: [{ name: lang === 'en' ? 'Mode' : 'モード', value: modeLabel }],
        footer: getEmbedFooter(global.bot.user),
        timestamp: new Date()
      }]
    }, deferred)
  }

  const matchLines = res.matches.slice(0, 15).map(m => {
    const tagPart = m.primaryGuild?.tag ? ` [${m.primaryGuild.tag}]` : ''
    const ruleTag = m.rule?.id ? `#${m.rule.id}` : (m.rule?.matchValue || '')
    let statusPart
    if (!enforce) statusPart = lang === 'en' ? 'detected (dry-run)' : '検知のみ'
    else if (m.scheduled) statusPart = lang === 'en' ? `scheduled (${serverTagGuard.formatDelayEn(m.delayMs)})` : `付与予約（${serverTagGuard.formatDelayJa(m.delayMs)}）`
    else if (m.roleResult?.status === 'applied') statusPart = lang === 'en' ? 'role applied' : '処罰ロール付与済み'
    else if (m.roleResult?.status === 'alert_only') statusPart = lang === 'en' ? 'alerted only' : '通知のみ実行'
    else if (m.roleResult?.status === 'already_has_role') statusPart = lang === 'en' ? 'already has role' : '既付与'
    else statusPart = lang === 'en' ? `skipped (${m.roleResult?.status || 'unknown'})` : `未付与（${m.roleResult?.status || '不明'}）`
    return `・<@${m.userID}> (${m.username}) — \`${m.primaryGuild?.guildID || m.rule?.matchValue}\`${tagPart} [rule ${ruleTag}] → **${statusPart}**`
  })
  if (res.matches.length > 15) {
    matchLines.push(lang === 'en' ? `…and ${res.matches.length - 15} more.` : `…他 ${res.matches.length - 15} 人`)
  }

  return sendReply(interaction, {
    embeds: [{
      title: lang === 'en' ? `🏷️ Watched Server Tag Scan (${res.matches.length} matched)` : `🏷️ 要注意サーバータグ一括スキャン結果（${res.matches.length} 人検出）`,
      color: EMBED_COLORS.RED,
      description: lang === 'en'
        ? `Scanned **${res.scanned}** member(s) against **${activeRules.length}** active rule(s).\nScheduled: **${res.scheduled}** / Applied: **${res.enforced}** / Alert-only: **${res.alertedOnly}** / Already restricted: **${res.alreadyRestricted}** / Failed: **${res.failed}**`
        : `在籍メンバー **${res.scanned} 人**を **${activeRules.length} 件**の有効ルールでスキャンしました。\nランダム遅延予約: **${res.scheduled} 人** ／ 即時付与: **${res.enforced} 人** ／ 通知のみ: **${res.alertedOnly} 人** ／ 既付与: **${res.alreadyRestricted} 人** ／ 未付与・失敗: **${res.failed} 人**`,
      fields: [
        { name: lang === 'en' ? 'Mode' : 'モード', value: modeLabel },
        { name: lang === 'en' ? 'Matched Members' : '検出メンバー一覧', value: clamp(matchLines.join('\n'), 1024) }
      ],
      footer: getEmbedFooter(global.bot.user),
      timestamp: new Date()
    }]
  }, deferred)
}

function buildTokenGuardStatusEmbed (guild, cfg, lang) {
  const burst = tokenBombGuard.getRecentBurstSummary(guild.id, cfg.burstWindowSec)
  const rolePart = cfg.roleId ? ` (<@&${cfg.roleId}>)` : ''
  const lines = lang === 'en'
    ? [
        `Real-time protection: ${cfg.enabled ? '✅ **Enabled**' : '⬜ **Disabled**'}`,
        `Action on detection: **\`${cfg.action}\`**${rolePart} (timeout: ${cfg.timeoutSec}s)`,
        `Burst/Raid escalation: **>= ${cfg.burstThreshold} hit(s) / ${cfg.burstWindowSec}s** → **\`${cfg.burstAction}\`**`,
        `Auto-pause invites & DMs on burst: ${cfg.pauseInvitesOnBurst ? '✅ Enabled (1h via Discord Incident Actions)' : '⬜ Disabled'}`,
        `Inspect text attachments: ${cfg.scanAttachments ? '✅ Enabled (<= 256 KB Discord CDN files)' : '⬜ Disabled'}`,
        `Discord Native AutoMod rule: ${cfg.automodRuleId ? `✅ Synced (\`${cfg.automodRuleId}\`)` : '⚠️ Not synced yet — run `/altcheck tokenguard automod` for pre-send blocking'}`,
        `Recent detections (${cfg.burstWindowSec}s): **${burst.count}** (${burst.uniqueUsers} user(s))`
      ]
    : [
        `リアルタイム監視: ${cfg.enabled ? '✅ **有効**' : '⬜ **無効**'}`,
        `検知時アクション: **${tokenBombGuard.actionLabelJa(cfg.action)}**${rolePart}（タイムアウト: ${tokenBombGuard.formatDurationJa(cfg.timeoutSec)}／自動BAN・Kickなし）`,
        `バースト（レイド）判定: **${cfg.burstWindowSec}秒以内に ${cfg.burstThreshold}件以上** → **${tokenBombGuard.burstActionLabelJa(cfg.burstAction)}**`,
        `バースト時の招待・DM自動停止: ${cfg.pauseInvitesOnBurst ? '✅ 有効（Discord Incident Actions で1時間一時停止）' : '⬜ 無効'}`,
        `添付テキストファイル検査: ${cfg.scanAttachments ? '✅ 有効（256KB以下のテキスト系添付）' : '⬜ 無効'}`,
        `Discord 公式 AutoMod 連携: ${cfg.automodRuleId ? `✅ 同期済み（ID: \`${cfg.automodRuleId}\`）` : '⚠️ 未設定 — `/altcheck tokenguard automod` で送信前ブロックを追加できます'}`,
        `直近 ${cfg.burstWindowSec}秒の検知数: **${burst.count}件**（${burst.uniqueUsers}アカウント）`
      ]
  if (!tokenBombGuard.isGloballyEnabled()) {
    lines.push(lang === 'en'
      ? '⚠️ Global `TOKEN_BOMB_GUARD=false` is set by the bot operator.'
      : '⚠️ BOT 運営側で `TOKEN_BOMB_GUARD=false` が設定されているため停止中です。')
  }
  return {
    title: lang === 'en' ? '🛡️ Token Bombing Raid Defense' : '🛡️ トークン爆撃荒らし対策（サーバー凍結防御）',
    color: cfg.enabled ? EMBED_COLORS.GREEN : EMBED_COLORS.PURPLED_BLUE,
    description: lines.join('\n'),
    footer: getEmbedFooter(global.bot.user),
    timestamp: new Date()
  }
}

async function handleTokenGuard (interaction, guild, group) {
  const lang = langOf(interaction)
  const sub = group?.options?.[0]
  if (!sub || sub.name === 'status') {
    const cfg = await tokenBombSettings.getSettings(guild.id)
    return interaction.createMessage({
      embeds: [buildTokenGuardStatusEmbed(guild, cfg, lang)],
      allowedMentions: NO_PINGS
    }).catch(() => {})
  }

  if (sub.name === 'config') {
    const actorId = interaction.member?.user?.id || interaction.member?.id || interaction.user?.id || null
    const patch = { updatedBy: actorId ? `discord:${actorId}` : null }
    const enabled = getOption(sub, 'enabled')
    const action = getOption(sub, 'action')
    const role = getOption(sub, 'role')
    const timeoutSec = getOption(sub, 'timeout_sec')
    const burstThreshold = getOption(sub, 'burst_threshold')
    const burstWindowSec = getOption(sub, 'burst_window_sec')
    const burstAction = getOption(sub, 'burst_action')
    const pauseInvites = getOption(sub, 'pause_invites')
    const scanAttachments = getOption(sub, 'scan_attachments')

    if (typeof enabled === 'boolean') patch.enabled = enabled
    if (action !== undefined) patch.action = action
    if (role !== undefined) patch.roleId = role
    if (timeoutSec !== undefined) patch.timeoutSec = timeoutSec
    if (burstThreshold !== undefined) patch.burstThreshold = burstThreshold
    if (burstWindowSec !== undefined) patch.burstWindowSec = burstWindowSec
    if (burstAction !== undefined) patch.burstAction = burstAction
    if (typeof pauseInvites === 'boolean') patch.pauseInvitesOnBurst = pauseInvites
    if (typeof scanAttachments === 'boolean') patch.scanAttachments = scanAttachments

    try {
      const currentCfg = await tokenBombSettings.getSettings(guild.id)
      const effectiveAction = patch.action ?? currentCfg.action
      const effectiveRoleId = patch.roleId !== undefined ? tokenBombSettings.parseRoleId(patch.roleId) : currentCfg.roleId
      if (effectiveAction === 'delete_role' || patch.roleId !== undefined) {
        if (effectiveRoleId) {
          const roleErr = validatePunishmentRoleChoice(interaction, guild, effectiveRoleId, lang)
          if (roleErr) {
            return interaction.createMessage({
              content: lang === 'en' ? `❌ Role rejected: ${roleErr}` : `❌ ロール設定エラー: ${roleErr}`,
              flags: EPHEMERAL
            }).catch(() => {})
          }
        }
      }
      const saved = await tokenBombSettings.upsertSettings(guild.id, patch)
      const embed = buildTokenGuardStatusEmbed(guild, saved, lang)
      embed.title = lang === 'en' ? '✅ Token Bombing Guard Settings Updated' : '✅ トークン爆撃荒らし対策の設定を保存しました'
      return interaction.createMessage({ embeds: [embed], allowedMentions: NO_PINGS }).catch(() => {})
    } catch (err) {
      return interaction.createMessage({
        content: lang === 'en' ? `❌ Invalid setting: ${err.message}` : `❌ 設定エラー: ${err.message}`,
        flags: EPHEMERAL
      }).catch(() => {})
    }
  }

  if (sub.name === 'automod') {
    const remove = getOption(sub, 'remove') === true
    const actorId = interaction.member?.user?.id || interaction.member?.id || interaction.user?.id || null
    const deferred = await deferInteraction(interaction)

    if (remove) {
      const res = await tokenBombGuard.removeAutoModRule(guild, { actorId })
      if (!res.ok) {
        return sendReply(interaction, {
          content: lang === 'en' ? `❌ Failed to remove AutoMod rule: ${res.error}` : `❌ AutoMod ルールの削除に失敗しました: ${res.error}`
        }, deferred)
      }
      return sendReply(interaction, {
        embeds: [{
          title: lang === 'en' ? '🗑️ AutoMod Token Rule Removed' : '🗑️ AutoMod トークンブロックルールを削除しました',
          color: EMBED_COLORS.YELLOW_ORANGE,
          description: lang === 'en'
            ? `Removed AutoMod rule \`${res.ruleId}\`. Real-time RoboPolice detection remains active per server settings.`
            : `AutoMod ルール（ID: \`${res.ruleId}\`）を削除しました。RoboPolice のリアルタイム監視は引き続き設定に従って動作します。`,
          footer: getEmbedFooter(global.bot.user),
          timestamp: new Date()
        }]
      }, deferred)
    }

    const res = await tokenBombGuard.syncAutoModRule(guild, { actorId })
    if (!res.ok) {
      return sendReply(interaction, {
        content: lang === 'en'
          ? `❌ Failed to sync Discord AutoMod rule: ${res.error}`
          : `❌ Discord AutoMod ルールの同期に失敗しました: ${res.error}`
      }, deferred)
    }
    return sendReply(interaction, {
      embeds: [{
        title: lang === 'en' ? '✅ Discord AutoMod Token Shield Synced' : '✅ Discord 公式 AutoMod にトークン爆撃ブロックを設定しました',
        color: EMBED_COLORS.GREEN,
        description: lang === 'en'
          ? [
              `Status: **${res.status}** (Rule ID: \`${res.ruleId}\`)`,
              'Discord will now **block messages containing Discord tokens BEFORE they are posted**.',
              res.alertChannelId ? `AutoMod Alert Channel: <#${res.alertChannelId}>` : 'AutoMod Alert Channel: not set (configure Community Moderator channel to receive AutoMod alerts)',
              res.hasTimeoutAction ? 'AutoMod Timeout Action: ✅ Enabled' : 'AutoMod Timeout Action: ⬜ Skipped (requires Moderate Members perm & `delete_timeout` mode)',
              'RoboPolice real-time guard also remains active to catch obfuscation, text attachments, and bursts.'
            ].join('\n')
          : [
              `ステータス: **${res.status === 'created' ? '新規作成' : '更新完了'}**（ルールID: \`${res.ruleId}\`）`,
              'Discord 側で **トークンを含むメッセージを送信前にブロック** するようになります。',
              res.alertChannelId ? `AutoMod 通知先チャンネル: <#${res.alertChannelId}>` : 'AutoMod 通知先: 未設定（サーバー設定のモデレーター専用チャンネルを設定後に再実行すると通知も連携されます）',
              res.hasTimeoutAction ? 'AutoMod タイムアウト連携: ✅ 有効' : 'AutoMod タイムアウト連携: ⬜ なし',
              '※AutoMod では検知できない添付ファイル・ゼロ幅文字難読化・バースト対策は引き続き RoboPolice 側でリアルタイム防御します。'
            ].join('\n'),
        footer: getEmbedFooter(global.bot.user),
        timestamp: new Date()
      }]
    }, deferred)
  }

  return interaction.createMessage({
    content: pick(interaction, {
      ja: '不明なサブコマンドです。`status`・`config`・`automod` のいずれかを指定してください。',
      en: 'Unknown subcommand. Please use `status`, `config`, or `automod`.'
    }),
    flags: EPHEMERAL
  }).catch(() => {})
}

async function buildShieldStatusEmbed (guild, cfg, lang, preloadedAiUsed = null) {
  const on = lang === 'en' ? '✅ ON' : '✅ 有効'
  const off = lang === 'en' ? '⬜ OFF' : '⬜ 無効'
  const aiUsed = preloadedAiUsed !== null ? preloadedAiUsed : await securityShield.getDailyAiUsage(guild.id)
  const capLabel = cfg.aiModDailyCap === 0
    ? (lang === 'en' ? 'unlimited' : '無制限')
    : `${aiUsed}/${cfg.aiModDailyCap}`

  const lines = lang === 'en'
    ? [
        `Dangerous executable attachment block (.exe/.scr/.bat/etc.): ${cfg.dangerousAttachmentEnabled ? on : off}`,
        `User-installed External App burst guard: ${cfg.externalAppGuardEnabled ? on : off} (>= ${cfg.externalAppThreshold} / ${cfg.externalAppWindowSec}s → delete + timeout invoker)`,
        `Edit-to-Ban entrapment alert (Gemini AI refined): ${cfg.editTrapAlertEnabled ? on : off} (edits >= ${cfg.editTrapMinAgeSec}s old, alert only)`,
        `Thread / Forum / Poll flood guard: ${cfg.threadPollGuardEnabled ? on : off} (>= ${cfg.threadPollThreshold} / ${cfg.threadPollWindowSec}s → timeout)`,
        `Gemini Decision AI moderation: ${cfg.aiModEnabled ? on : off} (images: ${cfg.aiModScanImages ? 'ON' : 'OFF'}, action: \`${cfg.aiModAction}\`, threshold: **${cfg.aiModThreshold}%**, today: ${capLabel})`,
        `Containment timeout duration: **${cfg.timeoutSec}s** (No automatic Kick/Ban)`
      ]
    : [
        `1. 危険な実行ファイル添付ブロック（.exe/.scr/.bat等）: ${cfg.dangerousAttachmentEnabled ? on : off}`,
        `2. ユーザー導入型外部アプリ連投防御（Wick貫通対策）: ${cfg.externalAppGuardEnabled ? on : off}（${cfg.externalAppWindowSec}秒で ${cfg.externalAppThreshold}件以上 → 削除＋実行者タイムアウト）`,
        `3. 過去メッセージ編集罠（Edit-to-Ban・Gemini AI精査付）: ${cfg.editTrapAlertEnabled ? on : off}（投稿から ${cfg.editTrapMinAgeSec}秒以上の編集・通知のみ）`,
        `4. スレッド・フォーラム・投票フラッド防御: ${cfg.threadPollGuardEnabled ? on : off}（${cfg.threadPollWindowSec}秒で ${cfg.threadPollThreshold}件以上 → タイムアウト）`,
        `5. Gemini 判定用AI（gemini-decision-1）自動審査: ${cfg.aiModEnabled ? on : off}（画像判定: ${cfg.aiModScanImages ? '有効' : '無効'}／処置: **${securityShield.aiModActionLabelJa(cfg.aiModAction)}**／しきい値: **${cfg.aiModThreshold}%**／本日: ${capLabel}）`,
        `処置タイムアウト時間: **${tokenBombGuard.formatDurationJa(cfg.timeoutSec)}**（自動BAN・Kickは一切行いません）`
      ]
  if (!securityShield.isGloballyEnabled()) {
    lines.push(lang === 'en'
      ? '⚠️ Global `SECURITY_SHIELD=false` is set by the bot operator.'
      : '⚠️ BOT 運営側で `SECURITY_SHIELD=false` が設定されているため停止中です。')
  }

  return {
    title: lang === 'en' ? '🛡️ Security Shield & Gemini Decision AI Settings' : '🛡️ 荒らし防御シールド＆Gemini 判定AI設定',
    color: EMBED_COLORS.GREEN,
    description: clamp(lines.join('\n'), 4000),
    footer: getEmbedFooter(global.bot.user),
    timestamp: new Date()
  }
}

async function handleAudit (interaction, guild) {
  const lang = langOf(interaction)
  const deferred = await deferInteraction(interaction)
  try {
    const audit = await securityShield.auditGuildSecurity(guild)
    const embed = securityShield.buildSecurityAuditEmbed(audit, lang)
    return await sendReply(interaction, { embeds: [embed] }, deferred)
  } catch (err) {
    // Never leave a deferred interaction stuck on "thinking…".
    global.logger?.warn?.(`[ALTCHECK]: audit failed in ${guild.id}: ${err?.stack || err?.message || err}`)
    return sendReply(interaction, {
      content: lang === 'en'
        ? '⚠️ The security audit failed. Please try again later.'
        : '⚠️ セキュリティ診断に失敗しました。時間をおいて再度お試しください。'
    }, deferred)
  }
}

async function handleShield (interaction, guild, group) {
  const lang = langOf(interaction)
  const sub = group?.options?.[0]
  if (!sub || sub.name === 'status') {
    const [cfg, aiUsed] = await Promise.all([
      securityShieldSettings.getSettings(guild.id),
      securityShield.getDailyAiUsage(guild.id)
    ])
    return interaction.createMessage({
      embeds: [await buildShieldStatusEmbed(guild, cfg, lang, aiUsed)],
      allowedMentions: NO_PINGS
    }).catch(() => {})
  }

  const actorId = interaction.member?.user?.id || interaction.member?.id || interaction.user?.id || null

  if (sub.name === 'config') {
    const patch = { updatedBy: actorId ? `discord:${actorId}` : null }
    const mapping = [
      ['dangerous_files', 'dangerousAttachmentEnabled'],
      ['external_apps', 'externalAppGuardEnabled'],
      ['edit_trap', 'editTrapAlertEnabled'],
      ['thread_poll', 'threadPollGuardEnabled'],
      ['timeout_sec', 'timeoutSec'],
      ['ai_mod', 'aiModEnabled'],
      ['ai_mod_images', 'aiModScanImages'],
      ['ai_mod_action', 'aiModAction'],
      ['ai_mod_threshold', 'aiModThreshold'],
      ['ai_mod_daily_cap', 'aiModDailyCap']
    ]
    for (const [optName, key] of mapping) {
      const val = getOption(sub, optName)
      if (val !== undefined) patch[key] = val
    }
    try {
      const saved = await securityShieldSettings.upsertSettings(guild.id, patch)
      const embed = await buildShieldStatusEmbed(guild, saved, lang)
      embed.title = lang === 'en' ? '✅ Security Shield Settings Updated' : '✅ 荒らし防御シールド設定を保存しました'
      return interaction.createMessage({ embeds: [embed], allowedMentions: NO_PINGS }).catch(() => {})
    } catch (err) {
      return interaction.createMessage({
        content: lang === 'en' ? `❌ Invalid setting: ${err.message}` : `❌ 設定エラー: ${err.message}`,
        flags: EPHEMERAL
      }).catch(() => {})
    }
  }

  return interaction.createMessage({
    content: pick(interaction, {
      ja: '不明なサブコマンドです。`status`・`config` のいずれかを指定してください。',
      en: 'Unknown subcommand. Please use `status` or `config`.'
    }),
    flags: EPHEMERAL
  }).catch(() => {})
}

module.exports = {
  name: 'altcheck',
  userPerms: ['banMembers'],
  subcommandPerms: {
    config: { userPerms: ['manageGuild'] },
    tagrule: { userPerms: ['manageGuild'] },
    tokenguard: { userPerms: ['manageGuild'] },
    audit: { userPerms: ['manageGuild'] },
    shield: { userPerms: ['manageGuild'] }
  },
  parseUserID,
  validatePunishmentRoleChoice,
  isPublicChannelInteraction,
  func: async rawInteraction => {
    const guild = global.bot?.guilds?.get?.(rawInteraction.guildID)
    if (!guild) {
      return rawInteraction.createMessage({
        content: pick(rawInteraction, {
          ja: 'サーバー情報を取得できませんでした。少し待ってから再度お試しください。',
          en: 'Could not load server information. Please try again shortly.'
        }),
        flags: EPHEMERAL
      }).catch(() => {})
    }
    const interaction = wrapEphemeralIfPublic(rawInteraction, guild)
    const sub = getSubcommand(interaction)
    switch (sub?.name) {
      case 'find':
        return handleFind(interaction, guild, sub)
      case 'scan':
        return handleScan(interaction, guild, sub)
      case 'compare':
        return handleCompare(interaction, guild, sub)
      case 'config':
        return handleConfig(interaction, guild, sub)
      case 'alerts':
        return handleAlerts(interaction, guild, sub)
      case 'tagrule':
        return handleTagRule(interaction, guild, sub)
      case 'tagscan':
        return handleTagScan(interaction, guild, sub)
      case 'tokenguard':
        return handleTokenGuard(interaction, guild, sub)
      case 'audit':
        return handleAudit(interaction, guild)
      case 'shield':
        return handleShield(interaction, guild, sub)
      default:
        return handleConfig(interaction, guild, sub)
    }
  }
}
