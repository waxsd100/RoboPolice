/* eslint-env browser */
;(function () {
  'use strict'

  const ROUTES = {
    overview: { title: '概要', subtitle: 'モデレーション状況・AI利用状況・知識ベースのリアルタイム概要' },
    live: { title: 'ライブ司令室', subtitle: 'Zenoh イベントストリームと Rust 解析ワーカー稼働状況のリアルタイム監視' },
    alerts: { title: '別垢・BAN検知アラート', subtitle: 'AI・ルールによる別垢/BAN回避検知の精査、証拠確認、Wick処罰コマンド発行' },
    bans: { title: '他鯖BAN・要注意ユーザー', subtitle: 'サーバー横断のBANリスト・プロフィール・メッセージ＆削除スナップショット検索' },
    messages: { title: 'メッセージ検索・単語削除', subtitle: '特定の単語を含むメッセージを検索・プレビュー確認し、選択削除や一括削除を実行' },
    send: { title: 'メッセージ送信', subtitle: '指定したサーバー・チャンネルへ Bot としてメッセージを送信（返信・Embed・メンション制御対応）' },
    mentions: { title: 'AIメンションログ・コスト', subtitle: 'メンション返信履歴、プロンプト・ツール実行履歴、トークン消費・推定コスト集計' },
    knowledge: { title: '知識ベース', subtitle: 'Wiki・X・Discord・Web知識ファクト、サーバー内輪ネタ、YouTube動画要約、カスタム絵文字' },
    settings: { title: 'サーバー設定・AIモデル', subtitle: 'タスク別AIモデル、モデレーション・安全設定、トークン上限、監査ログ出力先の管理' }
  }

  const LIVE_KIND_LABEL = {
    'alt-alert': ['別垢検知', 'badge-danger'],
    'cross-ban': ['他鯖BAN', 'badge-danger'],
    security: ['セキュリティ防御', 'badge-danger'],
    'ai-log': ['AIログ', 'badge-info'],
    member: ['メンバー', 'badge-warn'],
    live: ['配信', 'badge-ok']
  }

  const VERDICT_LABEL = {
    likely_alt: ['高確率で別垢', 'badge-danger'],
    possible_alt: ['別垢の疑い', 'badge-warn'],
    unlikely: ['可能性低', 'badge-neutral'],
    insufficient: ['情報不足', 'badge-neutral']
  }

  const REVIEW_LABEL = {
    open: ['未確認', 'badge-info'],
    confirmed: ['別垢確定', 'badge-danger'],
    false_positive: ['誤検知', 'badge-warn'],
    resolved: ['対応済み', 'badge-ok']
  }

  const PROFILE_STATUS_LABEL = {
    active: ['在籍中', 'badge-ok'],
    restricted: ['制限中', 'badge-warn'],
    left: ['退出済み', 'badge-neutral'],
    kicked: ['キック済み', 'badge-warn'],
    banned: ['BAN済み', 'badge-danger']
  }

  const TRIGGER_LABEL = {
    join: '参加時',
    messages: '発言蓄積',
    manual: '手動調査'
  }

  const DELETED_BY_LABEL = {
    self: ['本人削除', 'badge-warn'],
    moderator: ['モデレーター削除', 'badge-danger'],
    bot: ['Bot削除', 'badge-info'],
    purge: ['検索削除', 'badge-accent'],
    bulk: ['一括削除', 'badge-accent'],
    unknown: ['削除/編集', 'badge-neutral']
  }

  const MATCH_MODE_LABEL = {
    contains: '部分一致',
    word: '単語一致',
    exact: '完全一致'
  }

  const BULK_AGE_MS = (14 * 24 * 60 * 60 * 1000) - (5 * 60 * 1000)

  const state = {
    route: parseRouteFromLocation(),
    guildId: localStorage.getItem('rp_guild_id') || '',
    meta: null,
    guilds: [],
    channelsByGuild: {},
    liveChannelsByGuild: {},
    alertsFilter: { verdict: '', reviewStatus: '', trigger: '', q: '', offset: 0 },
    bansTab: 'banned',
    bansFilter: { q: '', authorId: '', channelId: '', days: '', matchMode: 'contains', includeLive: false, purgeLimit: 50, offset: 0 },
    messagesTab: 'messages',
    messagesFilter: { q: '', authorId: '', channelId: '', days: '', matchMode: 'contains', includeLive: false, purgeLimit: 50, offset: 0 },
    sendForm: {
      guildId: '',
      channelId: '',
      manualChannelId: '',
      channelQuery: '',
      content: '',
      replyToMessageId: '',
      useEmbed: false,
      embedTitle: '',
      embedDescription: '',
      embedColor: '#14b8a6',
      embedUrl: '',
      embedFooter: '',
      allowUsers: false,
      allowRoles: false,
      allowEveryone: false,
      pingRepliedUser: false,
      suppressNotifications: false,
      suppressEmbeds: false,
      confirmBeforeSend: true
    },
    sendHistory: [],
    mentionsFilter: { days: 14, status: '', kind: '', model: '', q: '', offset: 0 },
    knowledgeTab: 'facts',
    knowledgeFilter: { source: '', hasSummary: '', q: '', offset: 0 },
    settingsGuildId: '',
    live: {
      enabled: false,
      connected: false,
      paused: false,
      filterKind: '',
      feed: [],
      statuses: { bot: null, worker: null },
      eventSource: null
    }
  }

  let messagesReqSeq = 0
  let messagesAbortCtrl = null

  const $ = id => document.getElementById(id)

  function parseRouteFromLocation () {
    const seg = window.location.pathname.replace(/^\/+|\/+$/g, '').split('/')[0]
    return ROUTES[seg] ? seg : 'overview'
  }

  function escapeHtml (v) {
    return String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;')
  }

  function safeUrl (raw) {
    const s = String(raw || '').trim()
    return /^https?:\/\//i.test(s) ? s : ''
  }

  function fmtDate (iso) {
    if (!iso) return '—'
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return '—'
    return d.toLocaleString('ja-JP', {
      timeZone: 'Asia/Tokyo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    })
  }

  function fmtNum (n) {
    const v = Number(n)
    return Number.isFinite(v) ? v.toLocaleString('ja-JP') : '0'
  }

  function fmtUsd (n) {
    const v = Number(n) || 0
    if (v === 0) return '$0.00'
    if (v < 0.01) return `$${v.toFixed(4)}`
    return `$${v.toFixed(2)}`
  }

  function badge (text, cls = 'badge-neutral') {
    return `<span class="badge ${cls}">${escapeHtml(text)}</span>`
  }

  function verdictBadge (v) {
    const [label, cls] = VERDICT_LABEL[v] || [v || '不明', 'badge-neutral']
    return badge(label, cls)
  }

  function reviewBadge (v) {
    const [label, cls] = REVIEW_LABEL[v] || [v || '未確認', 'badge-info']
    return badge(label, cls)
  }

  function statusBadge (v) {
    const [label, cls] = PROFILE_STATUS_LABEL[v] || [v || '不明', 'badge-neutral']
    return badge(label, cls)
  }

  function discordDefaultAvatarUrl (userId) {
    const uid = String(userId || '').trim()
    if (!/^\d{15,25}$/.test(uid)) return null
    try {
      const idx = Number((window.BigInt(uid) >> 22n) % 6n)
      return `https://cdn.discordapp.com/embed/avatars/${idx}.png`
    } catch (_) {
      return 'https://cdn.discordapp.com/embed/avatars/0.png'
    }
  }

  function avatarHtml (url, name, { userId = '', size = 'md' } = {}) {
    const sizeCls = size === 'sm' ? ' avatar-sm' : (size === 'lg' ? ' avatar-lg' : ' avatar-md')
    const raw = String(url || '').trim()
    const safe = raw === '/favicon.svg' ? '/favicon.svg' : safeUrl(raw)
    const allowedRemote = safe && /^https:\/\/(?:cdn\.discordapp\.com|media\.discordapp\.net)\//i.test(safe)
    const fallbackCdn = discordDefaultAvatarUrl(userId)
    const src = (safe === '/favicon.svg' || allowedRemote) ? safe : fallbackCdn
    const ch = String(name || '?').trim().charAt(0).toUpperCase() || '?'
    if (src) {
      const nextFallback = (fallbackCdn && src !== fallbackCdn) ? fallbackCdn : ''
      return `<img class="avatar${sizeCls}" src="${escapeHtml(src)}" alt="" loading="lazy" data-avatar-size="${escapeHtml(size)}" data-fallback-src="${escapeHtml(nextFallback)}" data-fallback-initial="${escapeHtml(ch)}">`
    }
    return `<span class="avatar-fallback${sizeCls}" aria-hidden="true">${escapeHtml(ch)}</span>`
  }

  function initAvatarFallbackHandler () {
    document.addEventListener('error', e => {
      const el = e.target
      if (!el || el.tagName !== 'IMG' || !el.classList.contains('avatar')) return
      const fallbackSrc = el.dataset.fallbackSrc
      if (fallbackSrc && el.src !== fallbackSrc) {
        el.dataset.fallbackSrc = ''
        el.src = fallbackSrc
        return
      }
      const span = document.createElement('span')
      const size = el.dataset.avatarSize || 'md'
      const sizeCls = size === 'sm' ? ' avatar-sm' : (size === 'lg' ? ' avatar-lg' : ' avatar-md')
      span.className = `avatar-fallback${sizeCls}`
      span.setAttribute('aria-hidden', 'true')
      span.textContent = el.dataset.fallbackInitial || '?'
      el.replaceWith(span)
    }, true)
  }

  function readableRoleColor (hex) {
    const raw = String(hex || '').trim()
    if (!/^#[0-9a-f]{6}$/i.test(raw)) return null
    const r = parseInt(raw.slice(1, 3), 16)
    const g = parseInt(raw.slice(3, 5), 16)
    const b = parseInt(raw.slice(5, 7), 16)
    const luma = (0.299 * r + 0.587 * g + 0.114 * b) / 255
    const isLight = document.documentElement.dataset.theme === 'light'
    if (isLight && luma > 0.72) return null
    if (!isLight && luma < 0.22) return null
    return raw
  }

  function userDisplayName (row, prefix = '') {
    if (!row || typeof row !== 'object') return '不明'
    const nick = row[`${prefix}nick`] || (!prefix ? row.nick : null)
    const globalName = row[`${prefix}global_name`] || row[`${prefix}globalName`] || (!prefix ? (row.global_name || row.globalName) : null)
    const username = row[`${prefix}username`] || (!prefix ? row.username : null)
    const fallbackName = row[`${prefix}name`] || (!prefix ? (row.user_name || row.userName) : null)
    const id = row[`${prefix}user_id`] || row[`${prefix}id`] || row.user_id || row.author_id || row.userId || ''
    return nick || globalName || username || fallbackName || id || '不明'
  }

  function discordAuthorInfo (row, prefix = '') {
    const r = row && typeof row === 'object' ? row : {}
    const userId = String(
      r[`${prefix}user_id`] ||
      (prefix === 'author_' ? r.author_id : '') ||
      r[`${prefix}id`] ||
      (!prefix ? (r.user_id || r.author_id || r.userId || '') : '')
    ).trim()
    const nick = r[`${prefix}nick`] || (!prefix ? r.nick : null) || null
    const globalName = r[`${prefix}global_name`] || r[`${prefix}globalName`] || (!prefix ? (r.global_name || r.globalName) : null) || null
    const username = r[`${prefix}username`] || (!prefix ? r.username : null) || null
    const fallbackName = r[`${prefix}name`] || (!prefix ? (r.user_name || r.userName) : null) || null
    const avatarUrl = r[`${prefix}avatar_url`] || r[`${prefix}avatarUrl`] || (!prefix ? (r.avatar_url || r.avatarUrl) : null) || null
    const bot = Boolean(r[`${prefix}bot`] || (!prefix ? r.bot : false))
    const roleColor = readableRoleColor(r[`${prefix}role_color`] || r[`${prefix}roleColor`] || (!prefix ? (r.role_color || r.roleColor) : null))
    const displayName = String(nick || globalName || username || fallbackName || userId || '不明')
    return { userId, nick, globalName, username, fallbackName, avatarUrl, bot, roleColor, displayName }
  }

  function discordAuthorHtml (row, { prefix = '', size = 'md', sublineHtml = '', showId = true, showHandle = true, compact = false, titlePrefix = '' } = {}) {
    const info = discordAuthorInfo(row, prefix)
    const colorStyle = info.roleColor ? ` style="color:${escapeHtml(info.roleColor)}"` : ''
    const hasDistinctHandle = Boolean(showHandle && info.username)
    const showIdToken = Boolean(showId && info.userId && info.displayName !== info.userId)
    const tooltipParts = [info.displayName]
    if (info.username) tooltipParts.push(`@${info.username}`)
    if (info.userId) tooltipParts.push(`ID: ${info.userId}`)
    const tooltip = tooltipParts.join(' · ')
    const subParts = []
    if (hasDistinctHandle) subParts.push(`<span class="discord-author-handle">@${escapeHtml(info.username)}</span>`)
    if (showIdToken) subParts.push(`<span class="discord-author-id">${escapeHtml(info.userId)}</span>`)
    if (sublineHtml) subParts.push(sublineHtml)
    return `
      <div class="discord-author${compact ? ' compact' : ''}" title="${escapeHtml(tooltip)}">
        ${avatarHtml(info.avatarUrl, info.displayName, { userId: info.userId, size })}
        <div class="discord-author-meta">
          ${titlePrefix ? `<span class="small muted">${escapeHtml(titlePrefix)}</span>` : ''}
          <div class="discord-author-line">
            <span class="discord-author-name truncate"${colorStyle}>${escapeHtml(info.displayName)}</span>
            ${info.bot ? '<span class="discord-bot-tag">APP</span>' : ''}
          </div>
          ${subParts.length ? `<div class="discord-author-sub">${subParts.join('')}</div>` : ''}
        </div>
      </div>`
  }

  function botAuthorObject () {
    return {
      user_id: state.meta?.botId || '',
      global_name: state.meta?.botName || 'RoboPolice',
      username: state.meta?.botUsername || null,
      avatar_url: state.meta?.botAvatarUrl || '/favicon.svg',
      bot: true
    }
  }

  function discordMessageCardHtml ({
    author = null,
    prefix = '',
    timestamp = '',
    channelLabel = '',
    guildLabel = '',
    badgesHtml = '',
    actionsHtml = '',
    bodyHtml = '',
    extraHtml = '',
    attrs = '',
    avatarSize = 'md'
  } = {}) {
    const info = discordAuthorInfo(author, prefix)
    const colorStyle = info.roleColor ? ` style="color:${escapeHtml(info.roleColor)}"` : ''
    const handleHtml = info.username && info.username.toLowerCase() !== info.displayName.toLowerCase()
      ? `<span class="discord-author-handle small">@${escapeHtml(info.username)}</span>`
      : ''
    const placeLabel = channelLabel
      ? (guildLabel ? `${guildLabel} · ${channelLabel}` : channelLabel)
      : guildLabel
    return `
      <div class="discord-msg-card${attrs ? ' clickable' : ''}"${attrs ? ` ${attrs}` : ''}>
        <div class="discord-msg-avatar">${avatarHtml(info.avatarUrl, info.displayName, { userId: info.userId, size: avatarSize })}</div>
        <div class="discord-msg-main">
          <div class="discord-msg-head">
            <div class="discord-msg-head-left">
              <span class="discord-author-name"${colorStyle}>${escapeHtml(info.displayName)}</span>
              ${info.bot ? '<span class="discord-bot-tag">APP</span>' : ''}
              ${handleHtml}
              ${badgesHtml}
              ${timestamp ? `<span class="discord-msg-timestamp">${escapeHtml(timestamp)}</span>` : ''}
              ${placeLabel ? `<span class="discord-channel-pill">${escapeHtml(placeLabel)}</span>` : ''}
            </div>
            ${actionsHtml ? `<div class="row-actions">${actionsHtml}</div>` : ''}
          </div>
          ${bodyHtml ? `<div class="discord-msg-body">${bodyHtml}</div>` : ''}
          ${extraHtml}
        </div>
      </div>`
  }

  function toast (message, kind = 'info') {
    const wrap = $('toast-container')
    const el = document.createElement('div')
    el.className = `toast ${kind}`
    el.textContent = message
    wrap.appendChild(el)
    setTimeout(() => { el.remove() }, 3200)
  }

  async function copyText (text) {
    try {
      await navigator.clipboard.writeText(text)
      toast('クリップボードにコピーしました', 'ok')
    } catch (_) {
      const ta = document.createElement('textarea')
      ta.value = text
      document.body.appendChild(ta)
      ta.select()
      document.execCommand('copy')
      ta.remove()
      toast('クリップボードにコピーしました', 'ok')
    }
  }

  async function api (path, options = {}) {
    const init = {
      method: options.method || 'GET',
      headers: {
        Accept: 'application/json',
        'X-Requested-With': 'RoboPoliceConsole'
      }
    }
    if (options.body !== undefined) {
      init.headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(options.body)
    }
    if (options.signal) init.signal = options.signal
    const res = await fetch(path, init)
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      throw new Error(data.error || `HTTP ${res.status}`)
    }
    return data
  }

  function qs (obj) {
    const params = new URLSearchParams()
    for (const [k, v] of Object.entries(obj)) {
      if (v !== undefined && v !== null && v !== '') params.set(k, String(v))
    }
    const s = params.toString()
    return s ? `?${s}` : ''
  }

  function setUpdatedNow () {
    $('last-updated').textContent = `更新 ${new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', second: '2-digit' })}`
  }

  // Theme management
  function initTheme () {
    const saved = localStorage.getItem('rp_theme') || 'dark'
    applyTheme(saved)
    $('theme-toggle-btn').addEventListener('click', () => {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'
      localStorage.setItem('rp_theme', next)
      applyTheme(next)
    })
  }

  function applyTheme (theme) {
    document.documentElement.dataset.theme = theme === 'light' ? 'light' : 'dark'
    $('theme-toggle-btn').textContent = theme === 'light' ? 'ダーク表示' : 'ライト表示'
  }

  // Drawer management
  function openDrawer (title, subtitle, html) {
    $('drawer-title').textContent = title
    $('drawer-subtitle').textContent = subtitle || ''
    $('drawer-body').innerHTML = html
    $('drawer-backdrop').classList.remove('hidden')
    $('detail-drawer').classList.remove('hidden')
    $('drawer-body').scrollTop = 0
  }

  function closeDrawer () {
    $('drawer-backdrop').classList.add('hidden')
    $('detail-drawer').classList.add('hidden')
  }

  // Confirmation modal management
  function closeConfirmModal () {
    const backdrop = $('modal-backdrop')
    const modal = $('confirm-modal')
    if (backdrop) backdrop.classList.add('hidden')
    if (modal) modal.classList.add('hidden')
  }

  function openConfirmModal ({ title, subtitle = '', bodyHtml, confirmLabel = '削除を実行', confirmClass = 'danger-btn', onConfirm }) {
    $('modal-title').textContent = title || '確認'
    $('modal-subtitle').textContent = subtitle || ''
    $('modal-body').innerHTML = bodyHtml || ''
    $('modal-footer').innerHTML = `
      <button id="modal-cancel-btn" class="secondary-btn" type="button">キャンセル</button>
      <button id="modal-confirm-btn" class="${escapeHtml(confirmClass)}" type="button">${escapeHtml(confirmLabel)}</button>`
    $('modal-backdrop').classList.remove('hidden')
    $('confirm-modal').classList.remove('hidden')
    $('modal-body').scrollTop = 0

    $('modal-cancel-btn').addEventListener('click', closeConfirmModal)
    const confirmBtn = $('modal-confirm-btn')
    confirmBtn.addEventListener('click', async () => {
      if (confirmBtn.disabled) return
      confirmBtn.disabled = true
      const cancelBtn = $('modal-cancel-btn')
      if (cancelBtn) cancelBtn.disabled = true
      const origLabel = confirmBtn.textContent
      confirmBtn.textContent = '実行中…'
      try {
        await onConfirm()
        closeConfirmModal()
      } catch (e) {
        toast(`実行に失敗しました: ${e.message}`, 'error')
        confirmBtn.disabled = false
        if (cancelBtn) cancelBtn.disabled = false
        confirmBtn.textContent = origLabel
      }
    })
  }

  function escapeRegExp (text) {
    return String(text || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }

  // Safely highlights keyword matches by escaping every plain segment before wrapping hits.
  function highlightSnippet (rawText, query, matchMode = 'contains', maxLen = 320) {
    const text = String(rawText || '').slice(0, maxLen)
    const q = String(query || '').trim()
    if (!q || !text) return escapeHtml(text)
    if (matchMode === 'exact') {
      return text.trim().toLowerCase() === q.toLowerCase()
        ? `<mark class="search-hit">${escapeHtml(text)}</mark>`
        : escapeHtml(text)
    }
    let re
    try {
      const escaped = escapeRegExp(q)
      if (matchMode === 'word') {
        const chars = Array.from(q)
        const first = chars[0] || ''
        const last = chars[chars.length - 1] || ''
        const left = /^[A-Za-z0-9_]$/.test(first) ? '(?<![A-Za-z0-9_])' : (/^[\p{L}\p{N}]$/u.test(first) ? '(?<=^|[\\s\\p{P}\\p{S}])' : '')
        const right = /^[A-Za-z0-9_]$/.test(last) ? '(?![A-Za-z0-9_])' : (/^[\p{L}\p{N}]$/u.test(last) ? '(?=$|[\\s\\p{P}\\p{S}])' : '')
        re = new RegExp(`${left}${escaped}${right}`, 'giu')
      } else {
        re = new RegExp(escaped, 'gi')
      }
    } catch (_) {
      return escapeHtml(text)
    }
    let out = ''
    let lastIndex = 0
    let match
    while ((match = re.exec(text)) !== null) {
      if (match[0].length === 0) {
        re.lastIndex++
        continue
      }
      out += escapeHtml(text.slice(lastIndex, match.index))
      out += `<mark class="search-hit">${escapeHtml(match[0])}</mark>`
      lastIndex = match.index + match[0].length
    }
    out += escapeHtml(text.slice(lastIndex))
    return out
  }

  async function loadGuildChannels (guildId) {
    if (!guildId) return []
    if (state.channelsByGuild[guildId]) return state.channelsByGuild[guildId]
    try {
      const data = await api(`/api/channels${qs({ guildId })}`)
      state.channelsByGuild[guildId] = Array.isArray(data.items) ? data.items : []
    } catch (_) {
      state.channelsByGuild[guildId] = []
    }
    return state.channelsByGuild[guildId]
  }

  async function loadLiveGuildChannels (guildId, { force = false } = {}) {
    if (!guildId) return []
    if (!force && state.liveChannelsByGuild[guildId]) return state.liveChannelsByGuild[guildId]
    try {
      const data = await api(`/api/channels${qs({ guildId, live: 1 })}`)
      state.liveChannelsByGuild[guildId] = Array.isArray(data.items) ? data.items : []
    } catch (_) {
      state.liveChannelsByGuild[guildId] = []
    }
    return state.liveChannelsByGuild[guildId]
  }

  function parseDiscordMessageLink (raw) {
    const str = String(raw || '').trim()
    if (!str) return { messageId: '', channelId: '', guildId: '' }
    if (/^\d{15,25}$/.test(str)) return { messageId: str, channelId: '', guildId: '' }
    const m = str.match(/^https?:\/\/(?:(?:ptb|canary)\.)?discord(?:app)?\.com\/channels\/(\d{15,25})\/(\d{15,25})\/(\d{15,25})(?:[/?#].*)?$/i)
    if (m) return { guildId: m[1], channelId: m[2], messageId: m[3] }
    return { messageId: str, channelId: '', guildId: '' }
  }

  function channelTypePrefix (ch) {
    if (!ch) return '#'
    if (ch.is_thread || ch.type === 10 || ch.type === 11 || ch.type === 12) return '🧵 '
    if (ch.type === 5) return '📢 '
    if (ch.type === 2 || ch.type === 13) return '🔊 '
    return '#'
  }

  function isEnterSubmit (e) {
    return e.key === 'Enter' && !e.isComposing && e.keyCode !== 229
  }

  // Handles IME-safe Enter, native <input type="search"> × button ('search' event), and
  // clearing the input to empty via Backspace/Delete so empty inputs never stay stuck on old results.
  function bindClearableSearch (inputEl, getCommittedValue, onSearch) {
    if (!inputEl) return
    inputEl.addEventListener('keydown', e => {
      if (isEnterSubmit(e)) {
        e.preventDefault()
        onSearch()
      }
    })
    inputEl.addEventListener('search', () => {
      if (inputEl.value.trim() !== String(getCommittedValue() || '')) onSearch()
    })
    inputEl.addEventListener('input', () => {
      if (inputEl.value.trim() === '' && String(getCommittedValue() || '') !== '') onSearch()
    })
  }

  function formatDeleteResultToast (res) {
    const parts = [`削除 ${fmtNum(res.deleted || 0)}件`]
    if (res.alreadyDeleted > 0) parts.push(`既に削除済 ${fmtNum(res.alreadyDeleted)}件`)
    if (res.missingPermission > 0) parts.push(`権限不足 ${fmtNum(res.missingPermission)}件`)
    if (res.failed > 0) parts.push(`失敗 ${fmtNum(res.failed)}件`)
    const kind = (res.failed > 0 || res.missingPermission > 0) ? 'warn' : 'ok'
    return { text: `削除完了: ${parts.join(' / ')}`, kind }
  }

  function confirmDeleteMessages (items, { title, guildId = null, highlightQuery = '', matchMode = 'contains', onDeleted } = {}) {
    if (!Array.isArray(items) || items.length === 0) return
    const oldCount = items.filter(m => m.ts && (Date.now() - Date.parse(m.ts)) >= BULK_AGE_MS).length
    const previewItems = items.slice(0, 8)
    const bodyHtml = `
      <div class="modal-warning-box">
        <strong>Discord 上のメッセージ（${fmtNum(items.length)}件）と保存履歴から削除します。</strong>
        この操作は取り消せません（削除前スナップショットはモデレーション用に保持されます）。
        ${oldCount > 0 ? `<div style="margin-top:6px">※ うち <strong>${fmtNum(oldCount)}件</strong> は14日以上前のため、1件ずつ削除されます。</div>` : ''}
      </div>
      <div class="modal-preview-list">
        ${previewItems.map(m => discordMessageCardHtml({
          author: m,
          prefix: 'author_',
          timestamp: fmtDate(m.ts),
          channelLabel: `#${m.channel_name || m.channel_id || '不明'}`,
          bodyHtml: highlightSnippet(m.content || '（本文なし）', highlightQuery, matchMode, 180)
        })).join('')}
        ${items.length > previewItems.length ? `<div class="small muted">…ほか ${fmtNum(items.length - previewItems.length)} 件</div>` : ''}
      </div>
      <div class="field-group">
        <label for="modal-delete-reason" class="field-label">監査ログの理由（任意）</label>
        <input id="modal-delete-reason" class="text-input" type="text" maxlength="200" placeholder="例: 禁止ワード・スパム対応">
      </div>`

    openConfirmModal({
      title: title || 'メッセージの削除を確認',
      subtitle: `対象 ${fmtNum(items.length)}件`,
      bodyHtml,
      confirmLabel: `${fmtNum(items.length)}件を削除する`,
      onConfirm: async () => {
        const reason = ($('modal-delete-reason')?.value || '').trim()
        const targetGuildId = guildId || state.guildId ||
          (items.every(m => m.guild_id && m.guild_id === items[0]?.guild_id) ? items[0]?.guild_id : null) ||
          (state.guilds.length === 1 ? state.guilds[0]?.id : null)
        if (!targetGuildId) {
          toast('複数サーバーにまたがる同時削除はできません。上部のサーバー選択で絞り込んでください', 'warn')
          return
        }
        const res = await api('/api/messages/delete', {
          method: 'POST',
          body: {
            guildId: targetGuildId,
            messageIds: items.map(m => String(m.id)),
            targets: items.map(m => ({ id: String(m.id), channelId: m.channel_id || null, guildId: m.guild_id || null })),
            reason
          }
        })
        const t = formatDeleteResultToast(res)
        toast(t.text, t.kind)
        if (typeof onDeleted === 'function') await onDeleted(res)
      }
    })
  }

  // Sidebar mobile toggle
  function closeSidebar () {
    $('sidebar').classList.remove('open')
    $('sidebar-backdrop').classList.add('hidden')
  }

  function openSidebar () {
    $('sidebar').classList.add('open')
    $('sidebar-backdrop').classList.remove('hidden')
  }

  function updateAlertBadge () {
    const openTotal = state.guilds.reduce((sum, g) => {
      if (state.guildId && g.id !== state.guildId) return sum
      return sum + (Number(g.open_alert_count) || 0)
    }, 0)
    const el = $('nav-alert-badge')
    if (openTotal > 0) {
      el.textContent = String(openTotal)
      el.classList.remove('hidden')
    } else {
      el.classList.add('hidden')
    }
  }

  function renderGuildSelector () {
    const sel = $('global-guild-select')
    const options = ['<option value="">すべてのサーバー</option>']
    for (const g of state.guilds) {
      const name = g.name || g.id
      const open = Number(g.open_alert_count) || 0
      const label = open > 0 ? `${name}（未確認 ${open}）` : name
      const selected = g.id === state.guildId ? ' selected' : ''
      options.push(`<option value="${escapeHtml(g.id)}"${selected}>${escapeHtml(label)}</option>`)
    }
    sel.innerHTML = options.join('')
    updateAlertBadge()
  }

  function navigate (route, { push = true } = {}) {
    if (!ROUTES[route]) route = 'overview'
    state.route = route
    if (push) {
      const target = route === 'overview' ? '/' : `/${route}`
      if (window.location.pathname !== target) window.history.pushState({ route }, '', target)
    }
    for (const btn of document.querySelectorAll('.nav-item')) {
      btn.classList.toggle('active', btn.dataset.route === route)
    }
    $('page-title').textContent = ROUTES[route].title
    $('page-subtitle').textContent = ROUTES[route].subtitle
    closeSidebar()
    renderCurrentView()
  }

  async function renderCurrentView () {
    const root = $('view-root')
    root.innerHTML = '<div class="loading-state">データを読み込んでいます…</div>'
    try {
      if (state.route === 'overview') await renderOverview(root)
      else if (state.route === 'live') await renderLive(root)
      else if (state.route === 'alerts') await renderAlerts(root)
      else if (state.route === 'bans') await renderBans(root)
      else if (state.route === 'messages') await renderMessagesPage(root)
      else if (state.route === 'send') await renderSendPage(root)
      else if (state.route === 'mentions') await renderMentions(root)
      else if (state.route === 'knowledge') await renderKnowledge(root)
      else if (state.route === 'settings') await renderSettings(root)
      setUpdatedNow()
    } catch (e) {
      root.innerHTML = `<div class="panel"><div class="panel-body"><p class="badge badge-danger">読み込みエラー</p><p style="margin-top:8px">${escapeHtml(e.message)}</p></div></div>`
    }
  }

  // ==================== 1. OVERVIEW ====================
  function renderDailyBarSvg (rows) {
    if (!rows || !rows.length) return '<div class="empty-state">直近14日間のメンションデータがありません</div>'
    const maxVal = Math.max(...rows.map(r => r.mentions), 1)
    const width = Math.max(460, rows.length * 42)
    const height = 185
    const padTop = 18
    const padBottom = 30
    const chartH = height - padTop - padBottom
    const barW = Math.min(26, Math.floor((width - 24) / rows.length) - 8)
    const step = (width - 24) / rows.length

    const bars = rows.map((r, i) => {
      const x = 12 + i * step + (step - barW) / 2
      const h = Math.max(3, Math.round((r.mentions / maxVal) * chartH))
      const y = padTop + chartH - h
      const failH = r.failed > 0 ? Math.max(2, Math.round((r.failed / maxVal) * chartH)) : 0
      const label = r.day.slice(5)
      return `
        <g>
          <title>${escapeHtml(r.day)}: ${fmtNum(r.mentions)}件（失敗 ${fmtNum(r.failed)}） / ${fmtNum(r.tokens)} tokens</title>
          <rect x="${x}" y="${y}" width="${barW}" height="${h}" rx="3" fill="var(--accent)" opacity="0.88" />
          ${failH > 0 ? `<rect x="${x}" y="${padTop + chartH - failH}" width="${barW}" height="${failH}" rx="2" fill="var(--danger)" />` : ''}
          <text x="${x + barW / 2}" y="${y - 5}" text-anchor="middle" fill="var(--text-secondary)" font-size="10" font-family="var(--font-mono)">${r.mentions}</text>
          <text x="${x + barW / 2}" y="${height - 10}" text-anchor="middle" fill="var(--text-muted)" font-size="10" font-family="var(--font-mono)">${escapeHtml(label)}</text>
        </g>`
    }).join('')

    return `<div class="chart-wrap"><svg class="bar-chart-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none">${bars}</svg></div>`
  }

  async function renderOverview (root) {
    const data = await api(`/api/overview${qs({ guildId: state.guildId })}`)
    const maxModelCount = Math.max(...(data.modelBreakdown || []).map(m => m.count), 1)

    const modelBars = (data.modelBreakdown || []).length
      ? `<div class="model-bar-list">${data.modelBreakdown.map(m => `
          <div class="model-bar-item">
            <div class="model-bar-head">
              <span class="mono">${escapeHtml(m.model)}</span>
              <span class="mono muted">${fmtNum(m.count)}回 · ${fmtUsd(m.usd)}</span>
            </div>
            <div class="model-bar-track"><div class="model-bar-fill" style="width:${Math.max(4, Math.round((m.count / maxModelCount) * 100))}%"></div></div>
          </div>`).join('')}</div>`
      : '<div class="empty-state">利用データなし</div>'

    const alertRows = (data.recentAlerts || []).length
      ? `<table class="data-table">
          <thead><tr><th>被疑者</th><th>一致候補</th><th>判定</th><th>状態</th><th>日時</th></tr></thead>
          <tbody>
            ${data.recentAlerts.map(a => `
              <tr class="clickable" data-open-alert="${a.id}">
                <td>${discordAuthorHtml(a, { prefix: 'suspect_', size: 'sm', compact: true })}</td>
                <td>${discordAuthorHtml(a, { prefix: 'candidate_', size: 'sm', compact: true, showId: false, sublineHtml: statusBadge(a.candidate_status) })}</td>
                <td>${verdictBadge(a.verdict)} <span class="mono small muted">${a.ai_confidence ?? a.heuristic_score}%</span></td>
                <td>${reviewBadge(a.review_status)}</td>
                <td class="mono small muted">${fmtDate(a.created_at)}</td>
              </tr>`).join('')}
          </tbody>
        </table>`
      : '<div class="empty-state">アラートはありません</div>'

    const issueRows = (data.recentIssues || []).length
      ? `<table class="data-table">
          <thead><tr><th>ユーザー</th><th>状態</th><th>モデル / 理由</th><th>依頼</th></tr></thead>
          <tbody>
            ${data.recentIssues.map(m => `
              <tr class="clickable" data-open-mention="${m.id}">
                <td>${discordAuthorHtml(m, { size: 'sm', compact: true, showId: false, sublineHtml: `<span class="mono">${fmtDate(m.created_at)}</span>` })}</td>
                <td>${badge(m.kind === 'refused' ? '拒否' : m.status, m.kind === 'refused' ? 'badge-warn' : 'badge-danger')}</td>
                <td class="small"><span class="mono">${escapeHtml(m.model || '—')}</span>${m.block_reason ? `<div class="muted">${escapeHtml(m.block_reason)}</div>` : ''}</td>
                <td class="small truncate" style="max-width:240px">${escapeHtml((m.request || '').slice(0, 80))}</td>
              </tr>`).join('')}
          </tbody>
        </table>`
      : '<div class="empty-state">直近のエラー・拒否はありません</div>'

    root.innerHTML = `
      <div id="overview-live-ticker" class="live-ticker-bar"></div>
      <section class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label">未確認アラート</div>
          <div class="kpi-value" style="color:${data.alerts.open_count > 0 ? 'var(--danger)' : 'var(--ok)'}">${fmtNum(data.alerts.open_count)}</div>
          <div class="kpi-meta"><span>高リスク未確認: ${fmtNum(data.alerts.high_risk_open)}</span><span>確定累計: ${fmtNum(data.alerts.confirmed_count)}</span></div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">記録済みBAN / 要注意</div>
          <div class="kpi-value">${fmtNum(data.bans.banned_count)}</div>
          <div class="kpi-meta"><span>ユニークBAN: ${fmtNum(data.bans.unique_banned_users)}人</span><span>要注意計: ${fmtNum(data.bans.flagged_count)}</span></div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">AIメンション（14日）</div>
          <div class="kpi-value">${fmtNum(data.mentions.mentions14d)}</div>
          <div class="kpi-meta"><span>24h: ${fmtNum(data.mentions.mentions24h)}件 (${fmtUsd(data.mentions.usd24h)})</span><span>14日計: ${fmtUsd(data.mentions.usd14d)}</span></div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">キャッシュ率 / 知識DB</div>
          <div class="kpi-value">${data.mentions.cacheHitRate}%</div>
          <div class="kpi-meta"><span>知識: ${fmtNum(data.knowledge.fact_count)}</span><span>内輪ネタ: ${fmtNum(data.knowledge.lore_count)}</span><span>動画要約: ${fmtNum(data.knowledge.video_summary_count)}</span></div>
        </div>
      </section>

      <div class="two-col-wide">
        <section class="panel">
          <div class="panel-header">
            <h2 class="panel-title">日別AIメンション推移（過去14日間・JST）</h2>
            <span class="small muted mono">総トークン: ${fmtNum(data.mentions.totalTokens)}</span>
          </div>
          <div class="panel-body">${renderDailyBarSvg(data.dailyMentions)}</div>
        </section>
        <section class="panel">
          <div class="panel-header">
            <h2 class="panel-title">モデル別利用・推定コスト（14日）</h2>
          </div>
          <div class="panel-body">${modelBars}</div>
        </section>
      </div>

      <div class="two-col">
        <section class="panel">
          <div class="panel-header">
            <h2 class="panel-title">要確認・最新の別垢検知アラート</h2>
            <button class="ghost-btn btn-sm" type="button" data-go-route="alerts">一覧を見る →</button>
          </div>
          <div class="panel-body flush"><div class="table-wrap">${alertRows}</div></div>
        </section>
        <section class="panel">
          <div class="panel-header">
            <h2 class="panel-title">最近のAIエラー・ブロック履歴</h2>
            <button class="ghost-btn btn-sm" type="button" data-go-route="mentions">ログ一覧 →</button>
          </div>
          <div class="panel-body flush"><div class="table-wrap">${issueRows}</div></div>
        </section>
      </div>
    `

    bindCommonClicks(root)
    updateOverviewTicker()
  }

  // ==================== 2. ALERTS ====================
  async function renderAlerts (root) {
    const f = state.alertsFilter
    const data = await api(`/api/alerts${qs({
      guildId: state.guildId,
      verdict: f.verdict,
      reviewStatus: f.reviewStatus,
      trigger: f.trigger,
      q: f.q,
      limit: 50,
      offset: f.offset
    })}`)

    const rowsHtml = data.items.length
      ? data.items.map(a => {
        const scoreClass = a.heuristic_score >= 70 ? 'high' : (a.heuristic_score >= 45 ? 'med' : '')
        const aiClass = (a.ai_confidence || 0) >= 75 ? 'high' : ((a.ai_confidence || 0) >= 50 ? 'med' : '')
        return `
          <tr class="clickable" data-open-alert="${a.id}">
            <td class="mono small muted">#${a.id}</td>
            <td>${discordAuthorHtml(a, { prefix: 'suspect_', size: 'md', sublineHtml: a.suspect_other_bans > 0 ? badge(`他鯖BAN ${a.suspect_other_bans}`, 'badge-danger') : '' })}</td>
            <td>${discordAuthorHtml(a, { prefix: 'candidate_', size: 'md', showId: false, sublineHtml: `${statusBadge(a.candidate_status)}${a.candidate_other_bans > 0 ? ` ${badge(`他鯖BAN ${a.candidate_other_bans}`, 'badge-danger')}` : ''}` })}</td>
            <td>
              <div class="score-pair">
                <div class="score-row"><span>R:${a.heuristic_score}</span><div class="score-track"><div class="score-fill ${scoreClass}" style="width:${a.heuristic_score}%"></div></div></div>
                ${a.ai_confidence != null ? `<div class="score-row"><span>AI:${a.ai_confidence}</span><div class="score-track"><div class="score-fill ${aiClass}" style="width:${a.ai_confidence}%"></div></div></div>` : '<span class="small muted">AI未使用</span>'}
              </div>
            </td>
            <td>
              <div style="display:flex;flex-direction:column;gap:4px;align-items:flex-start">
                ${verdictBadge(a.verdict)}
                ${reviewBadge(a.review_status)}
              </div>
            </td>
            <td class="small">
              <div class="truncate" style="max-width:260px">${escapeHtml(a.summary || '—')}</div>
              <div class="muted">${escapeHtml(a.guild_name || a.guild_id)} · ${escapeHtml(TRIGGER_LABEL[a.trigger] || a.trigger)}</div>
            </td>
            <td class="mono small muted">${fmtDate(a.created_at)}</td>
          </tr>`
      }).join('')
      : '<tr><td colspan="7"><div class="empty-state">条件に一致するアラートがありません</div></td></tr>'

    root.innerHTML = `
      <section class="panel">
        <div class="filter-bar">
          <select id="alert-filter-review" class="select-input">
            <option value="">確認状態: すべて</option>
            <option value="open"${f.reviewStatus === 'open' ? ' selected' : ''}>未確認</option>
            <option value="confirmed"${f.reviewStatus === 'confirmed' ? ' selected' : ''}>別垢確定</option>
            <option value="false_positive"${f.reviewStatus === 'false_positive' ? ' selected' : ''}>誤検知</option>
            <option value="resolved"${f.reviewStatus === 'resolved' ? ' selected' : ''}>対応済み</option>
          </select>
          <select id="alert-filter-verdict" class="select-input">
            <option value="">AI判定: すべて</option>
            <option value="likely_alt"${f.verdict === 'likely_alt' ? ' selected' : ''}>高確率で別垢</option>
            <option value="possible_alt"${f.verdict === 'possible_alt' ? ' selected' : ''}>別垢の疑い</option>
            <option value="unlikely"${f.verdict === 'unlikely' ? ' selected' : ''}>可能性低</option>
            <option value="insufficient"${f.verdict === 'insufficient' ? ' selected' : ''}>情報不足</option>
          </select>
          <select id="alert-filter-trigger" class="select-input">
            <option value="">トリガー: すべて</option>
            <option value="join"${f.trigger === 'join' ? ' selected' : ''}>参加時</option>
            <option value="messages"${f.trigger === 'messages' ? ' selected' : ''}>発言蓄積</option>
            <option value="manual"${f.trigger === 'manual' ? ' selected' : ''}>手動調査</option>
          </select>
          <input id="alert-filter-q" class="text-input" type="search" placeholder="ユーザー名 / ID / 要約で検索…" value="${escapeHtml(f.q)}">
          <button id="alert-filter-apply" class="primary-btn" type="button">絞り込み</button>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr><th>ID</th><th>被疑者</th><th>一致候補</th><th>スコア</th><th>判定 / 状態</th><th>要約・サーバー</th><th>検知日時</th></tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
        ${renderPagination(data.total, data.limit, data.offset, 'alerts')}
      </section>
    `

    const apply = () => {
      state.alertsFilter = {
        reviewStatus: $('alert-filter-review').value,
        verdict: $('alert-filter-verdict').value,
        trigger: $('alert-filter-trigger').value,
        q: $('alert-filter-q').value.trim(),
        offset: 0
      }
      renderAlerts(root)
    }
    $('alert-filter-apply').addEventListener('click', apply)
    $('alert-filter-review').addEventListener('change', apply)
    $('alert-filter-verdict').addEventListener('change', apply)
    $('alert-filter-trigger').addEventListener('change', apply)
    bindClearableSearch($('alert-filter-q'), () => state.alertsFilter.q, apply)
    bindPagination(root, 'alerts', offset => { state.alertsFilter.offset = offset; renderAlerts(root) })
    bindCommonClicks(root)
  }

  async function openAlertDrawer (alertId) {
    openDrawer(`アラート #${alertId}`, '読み込み中…', '<div class="loading-state">詳細を読み込んでいます…</div>')
    try {
      const detail = await api(`/api/alerts/${alertId}`)
      const a = detail.alert
      const sp = detail.suspect.profile || {}
      const cp = detail.candidate.profile || {}
      const signals = Array.isArray(a.signals) ? a.signals : []

      const profileCard = (title, userId, p, history) => `
        <div class="compare-box">
          <div style="margin-bottom:10px">
            ${discordAuthorHtml({ ...p, user_id: userId }, { size: 'lg', titlePrefix: title })}
          </div>
          <div class="kv-list">
            <span class="kv-key">状態</span><span class="kv-val">${statusBadge(p.status || 'unknown')}</span>
            <span class="kv-key">ユーザー名</span><span class="kv-val mono">${escapeHtml(p.username || '—')}</span>
            <span class="kv-key">ニックネーム</span><span class="kv-val">${escapeHtml(p.nick || '—')}</span>
            <span class="kv-key">アカウント作成</span><span class="kv-val mono">${fmtDate(p.account_created_at)}</span>
            <span class="kv-key">参加日時</span><span class="kv-val mono">${fmtDate(p.joined_at)}</span>
            <span class="kv-key">招待コード</span><span class="kv-val mono">${escapeHtml(p.invite_code || '—')}</span>
            ${p.moderation_reason ? `<span class="kv-key">処罰理由</span><span class="kv-val">${escapeHtml(p.moderation_reason)}</span>` : ''}
          </div>
          ${history.length ? `<div style="margin-top:10px"><div class="small muted" style="margin-bottom:4px">処罰履歴（全サーバー）</div>${history.map(h => `<div class="small" style="margin-bottom:3px">${statusBadge(h.status)} <strong>${escapeHtml(h.guild_name || h.guild_id)}</strong> ${escapeHtml(h.moderation_reason || '')} <span class="muted mono">${fmtDate(h.status_at)}</span></div>`).join('')}</div>` : ''}
        </div>`

      const renderSnapshots = (list, label, userId, profileObj) => list.length
        ? `<div class="drawer-section"><h3 class="drawer-section-title">${escapeHtml(label)} (${list.length})</h3><div class="msg-list">${list.map(s => {
            const [dLabel, dCls] = DELETED_BY_LABEL[s.deleted_by] || DELETED_BY_LABEL.unknown
            return discordMessageCardHtml({
              author: { ...profileObj, user_id: s.author_id || userId },
              timestamp: fmtDate(s.event_ts),
              channelLabel: `#${s.channel_name || s.channel_id || '不明'}`,
              badgesHtml: badge(s.event_type === 'edited' ? '編集前原文' : dLabel, s.event_type === 'edited' ? 'badge-info' : dCls),
              bodyHtml: escapeHtml(s.content || '（本文なし）')
            })
          }).join('')}</div></div>`
        : ''

      const drawerMsgMap = new Map()
      const renderMessages = (list, label, fallbackGuildId, authorId, profileObj) => list.length
        ? `<div class="drawer-section"><h3 class="drawer-section-title">${escapeHtml(label)} (${list.length})</h3><div class="msg-list">${list.slice(0, 12).map(m => {
            const norm = {
              ...m,
              guild_id: m.guild_id || fallbackGuildId,
              author_id: m.author_id || authorId,
              author_username: profileObj?.username || m.author_username || null,
              author_global_name: profileObj?.global_name || m.author_global_name || null,
              author_nick: profileObj?.nick || m.author_nick || null,
              author_avatar_url: profileObj?.avatar_url || m.author_avatar_url || null
            }
            if (m.id) drawerMsgMap.set(String(m.id), norm)
            return discordMessageCardHtml({
              author: norm,
              prefix: 'author_',
              timestamp: fmtDate(m.ts),
              channelLabel: `#${m.channel_name || m.channel_id || '不明'}`,
              guildLabel: m.guild_name || '',
              actionsHtml: m.id && m.channel_id ? `<button class="danger-btn btn-sm" type="button" data-drawer-delete-msg="${escapeHtml(m.id)}">削除</button>` : '',
              bodyHtml: escapeHtml(m.content || '（添付のみ）')
            })
          }).join('')}</div></div>`
        : ''

      const html = `
        <div class="drawer-section">
          <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:10px">
            ${verdictBadge(a.verdict)}
            ${reviewBadge(a.review_status)}
            ${badge(`ルールスコア ${a.heuristic_score}`, 'badge-neutral')}
            ${a.ai_confidence != null ? badge(`AI確信度 ${a.ai_confidence}%`, 'badge-accent') : ''}
            ${badge(TRIGGER_LABEL[a.trigger] || a.trigger, 'badge-neutral')}
          </div>
          <p style="margin:0 0 12px">${escapeHtml(a.summary || '要約なし')}</p>
          <div class="review-bar" id="alert-review-buttons">
            ${['open', 'confirmed', 'false_positive', 'resolved'].map(st => {
              const [lbl] = REVIEW_LABEL[st]
              const cls = a.review_status === st ? `review-btn active-${st}` : 'review-btn'
              return `<button type="button" class="${cls}" data-set-review="${st}">${escapeHtml(lbl)}</button>`
            }).join('')}
          </div>
          <div style="display:flex;gap:8px;align-items:flex-start">
            <textarea id="alert-review-note" class="textarea-input" placeholder="モデレーター確認メモ（任意）…">${escapeHtml(a.review_note || '')}</textarea>
            <button id="alert-save-note" class="primary-btn" type="button">メモ保存</button>
          </div>
        </div>

        <div class="drawer-section">
          <h3 class="drawer-section-title">被疑者 vs 一致候補</h3>
          <div class="compare-grid">
            ${profileCard('被疑者 (Suspect)', detail.suspect.userId, sp, detail.suspect.moderationHistory)}
            ${profileCard('一致候補 (Candidate)', detail.candidate.userId, cp, detail.candidate.moderationHistory)}
          </div>
        </div>

        ${signals.length
? `
        <div class="drawer-section">
          <h3 class="drawer-section-title">検知シグナル (${signals.length})</h3>
          <div class="msg-list">
            ${signals.map(sig => `<div class="msg-item"><div class="msg-head"><strong>${escapeHtml(sig.label || sig.name || sig.key || 'signal')}</strong>${sig.weight != null || sig.score != null ? `<span class="mono">+${escapeHtml(sig.weight ?? sig.score)}</span>` : ''}</div><div class="small muted">${escapeHtml(typeof sig === 'string' ? sig : (sig.detail || sig.reason || JSON.stringify(sig)))}</div></div>`).join('')}
          </div>
        </div>`
: ''}

        <div class="drawer-section">
          <h3 class="drawer-section-title">Wick Bot V5 処罰コマンド（コピペ対応）</h3>
          <div class="wick-list">
            ${detail.wickCommands.map(c => `
              <div class="wick-row">
                <span class="wick-label">${escapeHtml(c.label)}</span>
                <code class="wick-code">${escapeHtml(c.command)}</code>
                <button class="secondary-btn btn-sm" type="button" data-copy="${escapeHtml(c.command)}">コピー</button>
              </div>`).join('')}
          </div>
        </div>

        ${renderSnapshots(detail.suspect.snapshots, '被疑者の削除・編集前スナップショット', detail.suspect.userId, sp)}
        ${renderSnapshots(detail.candidate.snapshots, '一致候補の削除・編集前スナップショット', detail.candidate.userId, cp)}
        ${renderMessages(detail.suspect.messages, '被疑者の最近の発言', a.guild_id, detail.suspect.userId, sp)}
        ${renderMessages(detail.candidate.messages, '一致候補の最近の発言', a.guild_id, detail.candidate.userId, cp)}
      `

      openDrawer(`アラート #${a.id} · ${a.guild_name || a.guild_id}`, `検知日時: ${fmtDate(a.created_at)}`, html)

      const body = $('drawer-body')
      body.querySelectorAll('[data-copy]').forEach(btn => {
        btn.addEventListener('click', () => copyText(btn.dataset.copy))
      })
      body.querySelectorAll('[data-drawer-delete-msg]').forEach(btn => {
        btn.addEventListener('click', () => {
          const item = drawerMsgMap.get(btn.dataset.drawerDeleteMsg)
          if (!item) return
          confirmDeleteMessages([item], {
            title: 'メッセージの削除を確認',
            onDeleted: () => openAlertDrawer(a.id)
          })
        })
      })
      body.querySelectorAll('[data-set-review]').forEach(btn => {
        btn.addEventListener('click', async () => {
          try {
            const nextStatus = btn.dataset.setReview
            const note = $('alert-review-note').value
            await api(`/api/alerts/${a.id}`, { method: 'PATCH', body: { reviewStatus: nextStatus, reviewNote: note } })
            toast(`確認状態を「${REVIEW_LABEL[nextStatus][0]}」に更新しました`, 'ok')
            await loadGuilds()
            await openAlertDrawer(a.id)
            if (state.route === 'alerts' || state.route === 'overview') renderCurrentView()
          } catch (e) {
            toast(`更新失敗: ${e.message}`, 'error')
          }
        })
      })
      $('alert-save-note').addEventListener('click', async () => {
        try {
          const note = $('alert-review-note').value
          await api(`/api/alerts/${a.id}`, { method: 'PATCH', body: { reviewNote: note } })
          toast('確認メモを保存しました', 'ok')
        } catch (e) {
          toast(`保存失敗: ${e.message}`, 'error')
        }
      })
    } catch (e) {
      openDrawer(`アラート #${alertId}`, 'エラー', `<div class="empty-state">${escapeHtml(e.message)}</div>`)
    }
  }

  // ==================== 3. BANS, PROFILES & MESSAGES ====================
  async function renderMessagesPanel (root, { tab, filter, tabsHtml, onTabClick, reload, pageKey }) {
    const isSnap = tab === 'snapshots'
    const colCount = isSnap ? 5 : 6
    const reqSeq = ++messagesReqSeq
    if (messagesAbortCtrl) {
      try { messagesAbortCtrl.abort() } catch (_) {}
    }
    const abortCtrl = typeof AbortController === 'function' ? new AbortController() : null
    messagesAbortCtrl = abortCtrl

    const existingTbody = root.querySelector('#msg-table-body')
    const existingSearchBtn = $('msg-search-btn')
    if (existingSearchBtn) {
      existingSearchBtn.disabled = true
      existingSearchBtn.textContent = '検索中…'
    }
    if (existingTbody) {
      existingTbody.innerHTML = `<tr><td colspan="${colCount}"><div class="loading-state">メッセージを検索しています…</div></td></tr>`
    }

    let data
    let channels
    try {
      ;[data, channels] = await Promise.all([
        api(`/api/messages${qs({
          guildId: state.guildId,
          authorId: filter.authorId,
          channelId: filter.channelId,
          q: filter.q,
          days: filter.days,
          matchMode: filter.matchMode,
          includeLive: (!isSnap && filter.channelId && filter.includeLive) ? '1' : '',
          source: tab,
          limit: 50,
          offset: filter.offset
        })}`, { signal: abortCtrl ? abortCtrl.signal : undefined }),
        state.guildId ? loadGuildChannels(state.guildId) : Promise.resolve([])
      ])
    } catch (e) {
      if (e?.name === 'AbortError' || reqSeq !== messagesReqSeq) return
      toast(`メッセージ取得失敗: ${e.message}`, 'error')
      if (existingSearchBtn) {
        existingSearchBtn.disabled = false
        existingSearchBtn.textContent = '検索'
      }
      if (existingTbody) {
        existingTbody.innerHTML = `<tr><td colspan="${colCount}"><div class="empty-state">読み込みエラー: ${escapeHtml(e.message)}</div></td></tr>`
      } else {
        root.innerHTML = `${tabsHtml}<section class="panel"><div class="panel-body"><p class="badge badge-danger">読み込みエラー</p><p style="margin-top:8px">${escapeHtml(e.message)}</p></div></section>`
        onTabClick(root)
      }
      return
    }

    if (reqSeq !== messagesReqSeq) return
    if (messagesAbortCtrl === abortCtrl) messagesAbortCtrl = null

    const itemsById = new Map()
    for (const m of data.items) itemsById.set(String(m.id), m)

    const channelFilterHtml = (state.guildId && channels.length > 0)
      ? `<select id="msg-channel" class="select-input" style="max-width:220px">
          <option value="">すべてのチャンネル</option>
          ${channels.map(c => `<option value="${escapeHtml(c.id)}"${filter.channelId === c.id ? ' selected' : ''}>#${escapeHtml(c.name || c.id)}${c.ignored ? ' (除外)' : ''}</option>`).join('')}
          ${filter.channelId && !channels.some(c => c.id === filter.channelId) ? `<option value="${escapeHtml(filter.channelId)}" selected>#${escapeHtml(filter.channelId)}</option>` : ''}
        </select>`
      : `<input id="msg-channel" class="text-input" style="max-width:200px" type="text" placeholder="チャンネルID (任意)" value="${escapeHtml(filter.channelId)}">`

    const hasAnyFilter = Boolean(filter.q || filter.channelId || filter.authorId || filter.days || filter.matchMode !== 'contains' || filter.includeLive)

    const activeFilterChips = [
      filter.q ? `検索語: ${filter.q}` : null,
      filter.matchMode && filter.matchMode !== 'contains' ? `一致: ${MATCH_MODE_LABEL[filter.matchMode] || filter.matchMode}` : null,
      filter.channelId ? `チャンネル: #${channels.find(c => c.id === filter.channelId)?.name || filter.channelId}` : null,
      filter.authorId ? `ユーザーID: ${filter.authorId}` : null,
      filter.days ? `期間: 過去${filter.days}日` : null
    ].filter(Boolean)

    const emptyHtml = `
      <div class="empty-state">
        <div>該当するメッセージがありません</div>
        ${activeFilterChips.length ? `<div class="small muted" style="margin-top:6px">現在の条件: ${activeFilterChips.map(c => badge(c, 'badge-neutral')).join(' ')}</div>` : ''}
        <div style="margin-top:10px;display:flex;flex-wrap:wrap;justify-content:center;gap:8px">
          ${hasAnyFilter ? '<button id="msg-empty-reset-btn" class="secondary-btn btn-sm" type="button">検索条件をすべてクリアして再表示</button>' : ''}
          ${(!isSnap && filter.channelId && !filter.includeLive) ? '<button id="msg-empty-live-btn" class="secondary-btn btn-sm" type="button">Discord最新履歴も含めて再検索</button>' : ''}
        </div>
      </div>`

    const rowsHtml = data.items.length
      ? data.items.map(m => {
        if (isSnap) {
          const [dLbl, dCls] = DELETED_BY_LABEL[m.deleted_by] || DELETED_BY_LABEL.unknown
          const actorIdPrefix = m.deleted_by === 'bot' ? 'Bot' : ((m.deleted_by === 'purge' || m.deleted_by === 'bulk') ? '実行' : 'Mod')
          return `
            <tr class="clickable" data-open-profile-guild="${escapeHtml(m.guild_id || '')}" data-open-profile-user="${escapeHtml(m.author_id || '')}">
              <td>${discordAuthorHtml(m, { prefix: 'author_', size: 'md' })}</td>
              <td class="small">
                <div>${escapeHtml(m.guild_name || m.guild_id || '—')}</div>
                <div class="muted">#${escapeHtml(m.channel_name || m.channel_id || '不明')}</div>
              </td>
              <td>${badge(m.event_type === 'edited' ? '編集前' : dLbl, m.event_type === 'edited' ? 'badge-info' : dCls)}${m.moderator_id ? `<div class="user-id">${actorIdPrefix}: ${escapeHtml(m.moderator_id)}</div>` : ''}</td>
              <td style="max-width:480px"><div class="msg-text">${highlightSnippet(m.content || '', filter.q, filter.matchMode)}</div></td>
              <td class="mono small muted">${fmtDate(m.event_ts)}</td>
            </tr>`
        }

        const isOld = m.ts ? (Date.now() - Date.parse(m.ts)) >= BULK_AGE_MS : false
        const canDelete = Boolean(m.channel_id)
        const jumpUrl = (m.guild_id && m.channel_id && m.id)
          ? `https://discord.com/channels/${encodeURIComponent(m.guild_id)}/${encodeURIComponent(m.channel_id)}/${encodeURIComponent(m.id)}`
          : ''
        const attachCount = Array.isArray(m.attachment_urls) ? m.attachment_urls.length : 0
        return `
          <tr>
            <td style="width:36px">
              <input type="checkbox" class="msg-checkbox" data-msg-select="${escapeHtml(m.id)}" ${canDelete ? '' : 'disabled title="チャンネルID不明のため削除不可"'}>
            </td>
            <td class="clickable" data-open-profile-guild="${escapeHtml(m.guild_id || '')}" data-open-profile-user="${escapeHtml(m.author_id || '')}">
              ${discordAuthorHtml(m, { prefix: 'author_', size: 'md' })}
            </td>
            <td class="small">
              <div>${escapeHtml(m.guild_name || m.guild_id || '—')}</div>
              <div class="muted">#${escapeHtml(m.channel_name || m.channel_id || '不明')}${m.from_live_scan ? ` ${badge('Discord直接取得', 'badge-info')}` : ''}</div>
            </td>
            <td style="max-width:460px">
              <div class="msg-text">${highlightSnippet(m.content || '', filter.q, filter.matchMode) || '<span class="muted">（本文なし）</span>'}</div>
              ${attachCount > 0 ? `<div style="margin-top:4px">${badge(`添付 ${attachCount}件`, 'badge-neutral')}</div>` : ''}
            </td>
            <td class="mono small muted">
              <div>${fmtDate(m.ts)}</div>
              ${isOld ? `<div style="margin-top:4px">${badge('14日超', 'badge-warn')}</div>` : ''}
            </td>
            <td>
              <div class="row-actions">
                ${jumpUrl ? `<a class="ghost-btn btn-sm" href="${jumpUrl}" target="_blank" rel="noopener noreferrer">開く</a>` : ''}
                ${canDelete && m.guild_id ? `<button class="ghost-btn btn-sm" type="button" data-reply-msg="${escapeHtml(m.id)}">返信</button>` : ''}
                <button class="danger-btn btn-sm" type="button" data-delete-msg="${escapeHtml(m.id)}" ${canDelete ? '' : 'disabled title="チャンネルID不明のため削除不可"'}>削除</button>
              </div>
            </td>
          </tr>`
      }).join('')
      : `<tr><td colspan="${colCount}">${emptyHtml}</td></tr>`

    const canPurgeWord = Boolean(filter.q)
    const purgeHint = !filter.q
      ? '単語を入力すると一括削除できます'
      : (!state.guildId ? '全サーバー対象（確認画面で対象内訳を確認できます）' : '')

    const liveToggleHtml = (!isSnap && filter.channelId)
      ? `<label class="msg-select-label" title="DBに未保存の最新メッセージもDiscordから直接取得して検索します（最大500件）">
          <input type="checkbox" id="msg-include-live" class="msg-checkbox"${filter.includeLive ? ' checked' : ''}>
          <span>Discord最新履歴も含める</span>
        </label>`
      : ''

    const hitLabel = (data.totalExact === false && data.hasMore)
      ? `${fmtNum(data.total)}+`
      : fmtNum(data.total)

    const actionBarHtml = isSnap
      ? ''
      : `
        <div class="msg-action-bar">
          <div class="msg-action-group">
            <label class="msg-select-label">
              <input type="checkbox" id="msg-select-all" class="msg-checkbox">
              <span>表示中を全選択</span>
            </label>
            <button id="msg-delete-selected-btn" class="danger-btn btn-sm" type="button" disabled>選択した 0 件を削除</button>
            <span class="small muted">ヒット: <strong class="mono">${hitLabel}</strong> 件${data.liveScanned ? '（Discord最新履歴含む）' : ''}</span>
          </div>
          <div class="msg-action-group">
            ${liveToggleHtml}
            ${purgeHint ? `<span id="msg-purge-hint" class="purge-hint">${escapeHtml(purgeHint)}</span>` : '<span id="msg-purge-hint" class="purge-hint"></span>'}
            <select id="msg-purge-limit" class="select-input" style="width:auto" aria-label="一括削除の上限件数">
              <option value="25"${Number(filter.purgeLimit) === 25 ? ' selected' : ''}>最大 25件</option>
              <option value="50"${Number(filter.purgeLimit) === 50 || !filter.purgeLimit ? ' selected' : ''}>最大 50件</option>
              <option value="100"${Number(filter.purgeLimit) === 100 ? ' selected' : ''}>最大 100件</option>
            </select>
            <button id="msg-purge-word-btn" class="danger-btn btn-sm" type="button"${canPurgeWord ? '' : ' disabled'}>検索単語で一括削除</button>
          </div>
        </div>`

    const idxStatus = data.searchIndex || null
    const progressSuffix = idxStatus?.building
      ? `（${escapeHtml(idxStatus.buildingIndex || 'messages')}${idxStatus.progressPct != null ? `: ${idxStatus.progressPct}%` : ''}）`
      : ''
    let searchNoticeHtml = ''
    if (!isSnap && data.fallbackDays) {
      searchNoticeHtml = `<div class="small" style="padding:8px 14px;border-bottom:1px solid var(--border);background:rgba(245,158,11,0.12);color:var(--text)">${badge(`直近 ${data.fallbackDays} 日に自動フォールバック`, 'badge-warn')} 全期間の検索がタイムアウトしたため直近 ${fmtNum(data.fallbackDays)} 日間から表示しています。${idxStatus?.building ? `現在、高速検索インデックスを構築中${progressSuffix}のため、完了後は全期間が高速に検索できます。` : '期間・チャンネルを絞るとさらに高速に検索できます。'}</div>`
    } else if (!isSnap && idxStatus?.building && !idxStatus.ready) {
      searchNoticeHtml = `<div class="small muted" style="padding:8px 14px;border-bottom:1px solid var(--border);background:rgba(59,130,246,0.08)">${badge('検索インデックス構築中', 'badge-info')} バックグラウンドで高速検索インデックスを構築しています${progressSuffix}。${idxStatus.trgmReady ? '3文字以上は既に高速検索に対応済みです（2文字用を仕上げ中）。' : '完了すると全期間の検索が大幅に高速化されます。'}</div>`
    }

    root.innerHTML = `${tabsHtml}
      <section class="panel">
        <div class="filter-bar">
          <input id="msg-q" class="text-input" type="search" placeholder="本文の単語・フレーズで検索…" value="${escapeHtml(filter.q)}">
          <select id="msg-match-mode" class="select-input" style="max-width:140px" aria-label="一致方式">
            <option value="contains"${filter.matchMode === 'contains' ? ' selected' : ''}>部分一致</option>
            <option value="word"${filter.matchMode === 'word' ? ' selected' : ''}>単語一致</option>
            <option value="exact"${filter.matchMode === 'exact' ? ' selected' : ''}>完全一致</option>
          </select>
          ${channelFilterHtml}
          <input id="msg-author" class="text-input" style="max-width:200px" type="text" placeholder="ユーザーID (任意)" value="${escapeHtml(filter.authorId)}">
          <select id="msg-days" class="select-input" style="max-width:145px" aria-label="対象期間">
            <option value=""${!filter.days ? ' selected' : ''}>全期間</option>
            <option value="1"${String(filter.days) === '1' ? ' selected' : ''}>過去 24時間</option>
            <option value="7"${String(filter.days) === '7' ? ' selected' : ''}>過去 7日</option>
            <option value="14"${String(filter.days) === '14' ? ' selected' : ''}>過去 14日</option>
            <option value="30"${String(filter.days) === '30' ? ' selected' : ''}>過去 30日</option>
            <option value="90"${String(filter.days) === '90' ? ' selected' : ''}>過去 90日</option>
          </select>
          <button id="msg-search-btn" class="primary-btn" type="button">検索</button>
          ${hasAnyFilter ? '<button id="msg-reset-btn" class="ghost-btn" type="button">クリア</button>' : ''}
        </div>
        ${actionBarHtml}
        ${searchNoticeHtml}
        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                ${isSnap ? '' : '<th style="width:36px"></th>'}
                <th>発言者</th>
                <th>サーバー / チャンネル</th>
                ${isSnap ? '<th>削除主体</th>' : ''}
                <th>本文</th>
                <th>日時</th>
                ${isSnap ? '' : '<th>操作</th>'}
              </tr>
            </thead>
            <tbody id="msg-table-body">${rowsHtml}</tbody>
          </table>
        </div>
        ${renderPagination(data.total, data.limit, data.offset, pageKey, { hasMore: data.hasMore ?? null, totalExact: data.totalExact !== false })}
      </section>`

    onTabClick(root)

    const resetFilters = () => {
      filter.q = ''
      filter.matchMode = 'contains'
      filter.channelId = ''
      filter.authorId = ''
      filter.days = ''
      filter.includeLive = false
      filter.offset = 0
      reload()
    }

    const runSearch = () => {
      filter.q = $('msg-q').value.trim()
      filter.matchMode = $('msg-match-mode').value || 'contains'
      filter.channelId = $('msg-channel').value.trim()
      filter.authorId = $('msg-author').value.trim()
      filter.days = $('msg-days').value
      if (!filter.channelId) filter.includeLive = false
      filter.offset = 0
      reload()
    }

    $('msg-search-btn').addEventListener('click', runSearch)
    bindClearableSearch($('msg-q'), () => filter.q, runSearch)
    bindClearableSearch($('msg-author'), () => filter.authorId, runSearch)
    if ($('msg-channel').tagName === 'INPUT') {
      bindClearableSearch($('msg-channel'), () => filter.channelId, runSearch)
    } else {
      $('msg-channel').addEventListener('change', runSearch)
    }
    $('msg-match-mode').addEventListener('change', runSearch)
    $('msg-days').addEventListener('change', runSearch)
    if ($('msg-reset-btn')) $('msg-reset-btn').addEventListener('click', resetFilters)
    if ($('msg-empty-reset-btn')) $('msg-empty-reset-btn').addEventListener('click', resetFilters)
    if ($('msg-empty-live-btn')) {
      $('msg-empty-live-btn').addEventListener('click', () => {
        filter.includeLive = true
        filter.offset = 0
        reload()
      })
    }

    if (!isSnap) {
      if ($('msg-include-live')) {
        $('msg-include-live').addEventListener('change', e => {
          filter.includeLive = Boolean(e.target.checked)
          filter.offset = 0
          reload()
        })
      }

      const purgeWordBtn = $('msg-purge-word-btn')
      const purgeHintEl = $('msg-purge-hint')
      $('msg-q').addEventListener('input', () => {
        const typed = $('msg-q').value.trim()
        purgeWordBtn.disabled = !typed
        if (purgeHintEl) {
          purgeHintEl.textContent = !typed
            ? '単語を入力すると一括削除できます'
            : (!state.guildId ? '全サーバー対象（確認画面で対象内訳を確認できます）' : '')
        }
      })

      const selectedIds = new Set()
      const rowCheckboxes = [...root.querySelectorAll('[data-msg-select]:not(:disabled)')]
      const selectAllEl = $('msg-select-all')
      const deleteSelectedBtn = $('msg-delete-selected-btn')

      const updateSelectionUi = () => {
        const count = selectedIds.size
        deleteSelectedBtn.textContent = `選択した ${count} 件を削除`
        deleteSelectedBtn.disabled = count === 0
        if (rowCheckboxes.length === 0) {
          selectAllEl.checked = false
          selectAllEl.indeterminate = false
        } else {
          selectAllEl.checked = count === rowCheckboxes.length
          selectAllEl.indeterminate = count > 0 && count < rowCheckboxes.length
        }
      }

      rowCheckboxes.forEach(cb => {
        cb.addEventListener('change', () => {
          const id = cb.dataset.msgSelect
          if (cb.checked) selectedIds.add(id)
          else selectedIds.delete(id)
          updateSelectionUi()
        })
      })

      selectAllEl.addEventListener('change', () => {
        selectedIds.clear()
        rowCheckboxes.forEach(cb => {
          cb.checked = selectAllEl.checked
          if (selectAllEl.checked) selectedIds.add(cb.dataset.msgSelect)
        })
        updateSelectionUi()
      })

      $('msg-purge-limit').addEventListener('change', e => {
        filter.purgeLimit = Number(e.target.value) || 50
      })

      root.querySelectorAll('[data-reply-msg]').forEach(btn => {
        btn.addEventListener('click', () => {
          const item = itemsById.get(btn.dataset.replyMsg)
          if (!item || !item.guild_id || !item.channel_id) return
          state.sendForm.guildId = String(item.guild_id)
          state.sendForm.channelId = String(item.channel_id)
          state.sendForm.manualChannelId = ''
          state.sendForm.channelQuery = ''
          state.sendForm.replyToMessageId = String(item.id)
          navigate('send')
        })
      })

      root.querySelectorAll('[data-delete-msg]').forEach(btn => {
        btn.addEventListener('click', () => {
          const item = itemsById.get(btn.dataset.deleteMsg)
          if (!item) return
          confirmDeleteMessages([item], {
            title: 'メッセージの削除を確認',
            highlightQuery: filter.q,
            matchMode: filter.matchMode,
            onDeleted: reload
          })
        })
      })

      deleteSelectedBtn.addEventListener('click', () => {
        const items = [...selectedIds].map(id => itemsById.get(id)).filter(Boolean)
        if (!items.length) return
        confirmDeleteMessages(items, {
          title: `選択した ${fmtNum(items.length)} 件の削除を確認`,
          highlightQuery: filter.q,
          matchMode: filter.matchMode,
          onDeleted: reload
        })
      })

      purgeWordBtn.addEventListener('click', async () => {
        const word = ($('msg-q')?.value || filter.q || '').trim()
        if (!word) return
        const origText = purgeWordBtn.textContent
        purgeWordBtn.disabled = true
        purgeWordBtn.textContent = '集計中…'
        try {
          const purgeLimit = Number($('msg-purge-limit').value) || 50
          const channelId = ($('msg-channel')?.value || '').trim() || null
          const authorId = ($('msg-author')?.value || '').trim() || null
          const daysVal = $('msg-days')?.value || ''
          const matchMode = $('msg-match-mode')?.value || 'contains'
          const targetGuildId = state.guildId || (state.guilds.length === 1 ? state.guilds[0]?.id : null)
          if (!targetGuildId) {
            toast('誤削除防止のため、上部のサーバー選択から削除対象サーバーを選択してください', 'warn')
            return
          }
          filter.purgeLimit = purgeLimit
          const payload = {
            guildId: targetGuildId,
            word,
            channelId,
            authorId,
            days: daysVal ? Number(daysVal) : null,
            matchMode,
            limit: purgeLimit,
            includeLive: Boolean(channelId && filter.includeLive)
          }
          const preview = await api('/api/messages/purge', {
            method: 'POST',
            body: { ...payload, dryRun: true }
          })
          if (!preview.targetCount) {
            toast('削除対象のメッセージが見つかりませんでした', 'warn')
            return
          }
          const guildChips = (!state.guildId && Array.isArray(preview.guildBreakdown) && preview.guildBreakdown.length > 0)
            ? preview.guildBreakdown.slice(0, 10).map(g => badge(`${g.guildName || g.guildID} (${g.count}件)`, 'badge-info')).join(' ')
            : ''
          const chChips = (preview.channelBreakdown || [])
            .slice(0, 12)
            .map(c => badge(`#${c.channelName || c.channelID} (${c.count}件)`, 'badge-neutral'))
            .join(' ')
          const bodyHtml = `
            <div class="modal-warning-box">
              <strong>単語「${escapeHtml(preview.word)}」（${escapeHtml(MATCH_MODE_LABEL[preview.matchMode] || preview.matchMode)}）に一致する ${fmtNum(preview.targetCount)}件 を Discord から削除します。</strong>
              この操作は取り消せません（削除前スナップショットはモデレーション用に保持されます）。
              ${preview.truncated ? `<div style="margin-top:6px">${preview.totalExact === false ? `<strong>${fmtNum(preview.total)}件以上</strong>` : `全 <strong>${fmtNum(preview.total)}件</strong>`} ヒットしましたが、安全上限（${fmtNum(purgeLimit)}件）により新しい順に ${fmtNum(preview.targetCount)}件 のみ削除されます。</div>` : ''}
              ${preview.oldMessageCount > 0 ? `<div style="margin-top:6px">※ うち <strong>${fmtNum(preview.oldMessageCount)}件</strong> は14日以上前のため、1件ずつ削除され時間がかかる場合があります。</div>` : ''}
            </div>
            ${guildChips ? `<div><div class="small muted" style="margin-bottom:6px">対象サーバー内訳</div><div style="display:flex;flex-wrap:wrap;gap:6px">${guildChips}</div></div>` : ''}
            ${chChips ? `<div><div class="small muted" style="margin-bottom:6px">対象チャンネル内訳</div><div style="display:flex;flex-wrap:wrap;gap:6px">${chChips}</div></div>` : ''}
            <div>
              <div class="small muted" style="margin-bottom:6px">削除対象プレビュー（最新 ${Math.min((preview.preview || []).length, 10)} 件）</div>
              <div class="modal-preview-list">
                ${(preview.preview || []).map(m => discordMessageCardHtml({
                  author: m,
                  prefix: 'author_',
                  timestamp: fmtDate(m.ts),
                  channelLabel: `#${m.channel_name || m.channel_id || '不明'}`,
                  bodyHtml: highlightSnippet(m.content || '（本文なし）', preview.word, preview.matchMode, 160)
                })).join('')}
              </div>
            </div>
            <div class="field-group">
              <label for="modal-purge-reason" class="field-label">監査ログの理由（任意）</label>
              <input id="modal-purge-reason" class="text-input" type="text" maxlength="200" placeholder="例: 禁止ワード一括削除">
            </div>`

          openConfirmModal({
            title: `「${preview.word}」の一括削除を確認`,
            subtitle: `対象 ${fmtNum(preview.targetCount)}件 / 全ヒット ${fmtNum(preview.total)}${preview.totalExact === false ? '+' : ''}件`,
            bodyHtml,
            confirmLabel: `${fmtNum(preview.targetCount)}件を一括削除`,
            onConfirm: async () => {
              const reason = ($('modal-purge-reason')?.value || '').trim()
              const res = await api('/api/messages/purge', {
                method: 'POST',
                body: { ...payload, dryRun: false, reason }
              })
              const t = formatDeleteResultToast(res)
              toast(t.text, t.kind)
              filter.q = word
              filter.offset = 0
              await reload()
            }
          })
        } catch (e) {
          toast(`プレビュー取得失敗: ${e.message}`, 'error')
        } finally {
          purgeWordBtn.disabled = !($('msg-q')?.value || filter.q || '').trim()
          purgeWordBtn.textContent = origText
        }
      })
    }

    bindPagination(root, pageKey, offset => { filter.offset = offset; reload() })
    bindCommonClicks(root)
  }

  async function renderMessagesPage (root) {
    const tab = state.messagesTab
    const tabsHtml = `
      <div class="subtabs">
        <button class="subtab-btn ${tab === 'messages' ? 'active' : ''}" data-messages-tab="messages" type="button">保存メッセージ検索・削除</button>
        <button class="subtab-btn ${tab === 'snapshots' ? 'active' : ''}" data-messages-tab="snapshots" type="button">削除・編集スナップショット</button>
      </div>`

    await renderMessagesPanel(root, {
      tab,
      filter: state.messagesFilter,
      tabsHtml,
      pageKey: 'messages',
      reload: () => renderMessagesPage(root),
      onTabClick: container => {
        container.querySelectorAll('[data-messages-tab]').forEach(btn => {
          btn.addEventListener('click', () => {
            state.messagesTab = btn.dataset.messagesTab
            state.messagesFilter.offset = 0
            renderMessagesPage(root)
          })
        })
      }
    })
  }

  // ==================== 3.5. CHANNEL MESSAGE SENDER ====================
  function buildChannelSelectOptionsHtml (channels, { selectedId = '', query = '' } = {}) {
    const q = String(query || '').trim().toLowerCase()
    const filtered = q
      ? channels.filter(ch => {
        const hay = [ch.name, ch.category_name, ch.parent_name, ch.id].filter(Boolean).join(' ').toLowerCase()
        return hay.includes(q)
      })
      : channels

    if (!filtered.length) {
      return '<option value="">（該当するチャンネルがありません）</option>'
    }

    const groups = new Map()
    for (const ch of filtered) {
      const groupName = ch.is_thread
        ? 'アクティブなスレッド'
        : (ch.category_name || (ch.type === 2 || ch.type === 13 ? 'ボイス・ステージテキスト' : 'カテゴリなし / テキストチャンネル'))
      if (!groups.has(groupName)) groups.set(groupName, [])
      groups.get(groupName).push(ch)
    }

    const parts = ['<option value="">チャンネルを選択してください…</option>']
    for (const [label, items] of groups.entries()) {
      parts.push(`<optgroup label="${escapeHtml(label)}">`)
      for (const ch of items) {
        const prefix = channelTypePrefix(ch)
        const parentTag = ch.is_thread && ch.parent_name ? ` (#${ch.parent_name})` : ''
        const ignoredTag = ch.ignored ? ' [監査外]' : ''
        const sel = String(ch.id) === String(selectedId) ? ' selected' : ''
        parts.push(`<option value="${escapeHtml(ch.id)}"${sel}>${escapeHtml(`${prefix}${ch.name || ch.id}${parentTag}${ignoredTag}`)}</option>`)
      }
      parts.push('</optgroup>')
    }
    return parts.join('')
  }

  async function renderSendPage (root, { forceReloadChannels = false } = {}) {
    if (!state.guilds.length) {
      root.innerHTML = '<section class="panel"><div class="panel-body"><div class="empty-state">送信対象のサーバーが見つかりません。Bot がサーバーに参加していることを確認してください。</div></div></section>'
      return
    }

    const f = state.sendForm
    const validGuildIds = new Set(state.guilds.map(g => String(g.id)))
    if (!f.guildId || !validGuildIds.has(String(f.guildId))) {
      f.guildId = (state.guildId && validGuildIds.has(String(state.guildId)))
        ? String(state.guildId)
        : String(state.guilds[0].id)
    }

    const channels = await loadLiveGuildChannels(f.guildId, { force: forceReloadChannels })
    const channelById = new Map(channels.map(c => [String(c.id), c]))
    if (f.channelId && !channelById.has(String(f.channelId)) && !f.manualChannelId) {
      f.manualChannelId = String(f.channelId)
      f.channelId = ''
    }

    const isLiveDiscord = channels.some(c => c.source === 'discord')
    const sourceBadge = channels.length
      ? (isLiveDiscord ? badge('Discord最新チャンネル', 'badge-ok') : badge('DB保存チャンネル', 'badge-neutral'))
      : badge('チャンネル未取得（ID直入力可）', 'badge-warn')

    const guildOptionsHtml = state.guilds.map(g => {
      const sel = String(g.id) === String(f.guildId) ? ' selected' : ''
      return `<option value="${escapeHtml(g.id)}"${sel}>${escapeHtml(g.name || g.id)}</option>`
    }).join('')

    const channelOptionsHtml = buildChannelSelectOptionsHtml(channels, {
      selectedId: f.channelId,
      query: f.channelQuery
    })

    const safePickerHex = /^#[0-9a-f]{6}$/i.test(String(f.embedColor || '').trim())
      ? String(f.embedColor).trim()
      : '#14b8a6'

    root.innerHTML = `
      <div class="two-col-wide">
        <section class="panel">
          <div class="panel-header">
            <h2 class="panel-title">送信先・メッセージ作成</h2>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
              ${sourceBadge}
              <button id="send-reload-channels-btn" class="secondary-btn btn-sm" type="button">チャンネル再読込</button>
            </div>
          </div>
          <div class="panel-body">
            <form id="send-message-form" class="send-form-stack" novalidate>
              <div class="send-channel-row">
                <div class="field-group">
                  <label for="send-guild" class="field-label">送信先サーバー</label>
                  <select id="send-guild" class="select-input">${guildOptionsHtml}</select>
                </div>
                <div class="field-group">
                  <label for="send-channel" class="field-label">送信先チャンネル</label>
                  <div class="send-channel-tools">
                    <input id="send-channel-filter" class="text-input" type="search" placeholder="チャンネル名・カテゴリで絞り込み…" value="${escapeHtml(f.channelQuery)}" aria-label="チャンネル絞り込み">
                  </div>
                  <select id="send-channel" class="select-input">${channelOptionsHtml}</select>
                  <div id="send-channel-topic" class="send-channel-topic hidden"></div>
                </div>
              </div>

              <div class="form-grid">
                <div class="field-group">
                  <label for="send-channel-manual" class="field-label">チャンネルIDを直接指定（任意・優先）</label>
                  <input id="send-channel-manual" class="text-input mono" type="text" inputmode="numeric" placeholder="例: 123456789012345678（一覧に無いチャンネル・スレッド用）" value="${escapeHtml(f.manualChannelId)}">
                </div>
                <div class="field-group">
                  <label for="send-reply-id" class="field-label">返信先メッセージID / リンク（任意）</label>
                  <input id="send-reply-id" class="text-input mono" type="text" placeholder="メッセージID または DiscordメッセージURL" value="${escapeHtml(f.replyToMessageId)}">
                </div>
              </div>

              <div class="field-group">
                <div class="send-label-row">
                  <label for="send-content" class="field-label">メッセージ本文（Discord Markdown 対応）</label>
                  <span id="send-char-count" class="send-char-count">0 / 2000</span>
                </div>
                <textarea id="send-content" class="textarea-input" rows="6" maxlength="2500" placeholder="チャンネルに送信する本文を入力してください…（Ctrl+Enter で送信確認）">${escapeHtml(f.content)}</textarea>
              </div>

              <div>
                <label class="msg-select-label">
                  <input type="checkbox" id="send-use-embed" class="msg-checkbox"${f.useEmbed ? ' checked' : ''}>
                  <span>埋め込み（Embed）を添付する</span>
                </label>
              </div>

              <div id="send-embed-fields" class="send-embed-box${f.useEmbed ? '' : ' hidden'}">
                <div class="form-grid">
                  <div class="field-group">
                    <label for="send-embed-title" class="field-label">Embed タイトル（最大256文字）</label>
                    <input id="send-embed-title" class="text-input" type="text" maxlength="256" placeholder="例: お知らせ" value="${escapeHtml(f.embedTitle)}">
                  </div>
                  <div class="field-group">
                    <label for="send-embed-color" class="field-label">アクセントカラー</label>
                    <div class="send-color-row">
                      <input id="send-embed-color-picker" class="send-color-picker" type="color" value="${escapeHtml(safePickerHex)}" aria-label="カラーピッカー">
                      <input id="send-embed-color" class="text-input mono" type="text" maxlength="7" placeholder="#14b8a6" value="${escapeHtml(f.embedColor)}">
                    </div>
                  </div>
                </div>
                <div class="field-group">
                  <label for="send-embed-description" class="field-label">Embed 説明文（最大4096文字）</label>
                  <textarea id="send-embed-description" class="textarea-input" rows="4" maxlength="4096" placeholder="埋め込みカードの本文を入力…">${escapeHtml(f.embedDescription)}</textarea>
                </div>
                <div class="form-grid">
                  <div class="field-group">
                    <label for="send-embed-url" class="field-label">タイトルリンク URL（任意）</label>
                    <input id="send-embed-url" class="text-input" type="url" maxlength="2048" placeholder="https://example.com" value="${escapeHtml(f.embedUrl)}">
                  </div>
                  <div class="field-group">
                    <label for="send-embed-footer" class="field-label">フッター（任意・最大2048文字）</label>
                    <input id="send-embed-footer" class="text-input" type="text" maxlength="2048" placeholder="例: RoboPolice 運営コンソール" value="${escapeHtml(f.embedFooter)}">
                  </div>
                </div>
              </div>

              <div class="field-group">
                <span class="field-label">メンション・通知オプション（安全のため初期値はすべて通知OFF）</span>
                <div class="send-options-grid">
                  <label class="msg-select-label">
                    <input type="checkbox" id="send-allow-users" class="msg-checkbox"${f.allowUsers ? ' checked' : ''}>
                    <span>ユーザーメンション (@user) を通知</span>
                  </label>
                  <label class="msg-select-label">
                    <input type="checkbox" id="send-allow-roles" class="msg-checkbox"${f.allowRoles ? ' checked' : ''}>
                    <span>ロールメンション (@role) を通知</span>
                  </label>
                  <label class="msg-select-label">
                    <input type="checkbox" id="send-allow-everyone" class="msg-checkbox"${f.allowEveryone ? ' checked' : ''}>
                    <span>@everyone / @here を通知 ${badge('全体通知', 'badge-danger')}</span>
                  </label>
                  <label class="msg-select-label">
                    <input type="checkbox" id="send-ping-replied" class="msg-checkbox"${f.pingRepliedUser ? ' checked' : ''}>
                    <span>返信先のユーザーに通知</span>
                  </label>
                  <label class="msg-select-label">
                    <input type="checkbox" id="send-suppress-notifications" class="msg-checkbox"${f.suppressNotifications ? ' checked' : ''}>
                    <span>サイレント送信（通知音なし）</span>
                  </label>
                  <label class="msg-select-label">
                    <input type="checkbox" id="send-suppress-embeds" class="msg-checkbox"${f.suppressEmbeds ? ' checked' : ''}>
                    <span>URL 自動埋め込みを無効化</span>
                  </label>
                </div>
              </div>

              <div class="send-submit-bar">
                <label class="msg-select-label">
                  <input type="checkbox" id="send-confirm-toggle" class="msg-checkbox"${f.confirmBeforeSend ? ' checked' : ''}>
                  <span>送信前に確認ダイアログを表示する</span>
                </label>
                <div class="send-submit-actions">
                  <button id="send-clear-btn" class="ghost-btn" type="button">入力をクリア</button>
                  <button id="send-submit-btn" class="primary-btn" type="submit">メッセージを送信</button>
                </div>
              </div>
            </form>
          </div>
        </section>

        <div>
          <section class="panel">
            <div class="panel-header">
              <h2 class="panel-title">送信プレビュー</h2>
              <span id="send-target-badge" class="small muted mono"></span>
            </div>
            <div class="panel-body">
              <div id="send-preview-box"></div>
            </div>
          </section>

          <section class="panel">
            <div class="panel-header">
              <h2 class="panel-title">このセッションの送信履歴</h2>
              <span id="send-history-count" class="small muted mono">${fmtNum(state.sendHistory.length)} 件</span>
            </div>
            <div class="panel-body" id="send-history-root"></div>
          </section>
        </div>
      </div>
    `

    const guildEl = $('send-guild')
    const chFilterEl = $('send-channel-filter')
    const chSelectEl = $('send-channel')
    const chManualEl = $('send-channel-manual')
    const chTopicEl = $('send-channel-topic')
    const replyEl = $('send-reply-id')
    const contentEl = $('send-content')
    const charCountEl = $('send-char-count')
    const useEmbedEl = $('send-use-embed')
    const embedFieldsEl = $('send-embed-fields')
    const embedTitleEl = $('send-embed-title')
    const embedDescEl = $('send-embed-description')
    const embedColorPickerEl = $('send-embed-color-picker')
    const embedColorEl = $('send-embed-color')
    const embedUrlEl = $('send-embed-url')
    const embedFooterEl = $('send-embed-footer')
    const allowUsersEl = $('send-allow-users')
    const allowRolesEl = $('send-allow-roles')
    const allowEveryoneEl = $('send-allow-everyone')
    const pingRepliedEl = $('send-ping-replied')
    const suppressNotifEl = $('send-suppress-notifications')
    const suppressEmbedsEl = $('send-suppress-embeds')
    const confirmToggleEl = $('send-confirm-toggle')
    const submitBtn = $('send-submit-btn')

    const activeGuildObj = () => state.guilds.find(g => String(g.id) === String(f.guildId)) || null
    const resolvedChannelId = () => (f.manualChannelId || '').trim() || (f.channelId || '').trim()
    const resolvedChannelObj = () => channelById.get(resolvedChannelId()) || null

    const syncStateFromDom = () => {
      f.channelId = chSelectEl.value
      f.manualChannelId = chManualEl.value.trim()
      f.content = contentEl.value
      f.replyToMessageId = replyEl.value.trim()
      f.useEmbed = useEmbedEl.checked
      f.embedTitle = embedTitleEl.value
      f.embedDescription = embedDescEl.value
      f.embedColor = embedColorEl.value.trim()
      f.embedUrl = embedUrlEl.value.trim()
      f.embedFooter = embedFooterEl.value
      f.allowUsers = allowUsersEl.checked
      f.allowRoles = allowRolesEl.checked
      f.allowEveryone = allowEveryoneEl.checked
      f.pingRepliedUser = pingRepliedEl.checked
      f.suppressNotifications = suppressNotifEl.checked
      f.suppressEmbeds = suppressEmbedsEl.checked
      f.confirmBeforeSend = confirmToggleEl.checked
    }

    const updatePreview = () => {
      syncStateFromDom()
      const len = f.content.length
      charCountEl.textContent = `${fmtNum(len)} / 2000`
      charCountEl.className = `send-char-count${len > 2000 ? ' over' : (len >= 1800 ? ' warn' : '')}`

      const chId = resolvedChannelId()
      const chObj = resolvedChannelObj()
      const gObj = activeGuildObj()
      const chLabel = chObj
        ? `${channelTypePrefix(chObj)}${chObj.name}`
        : (chId ? `ID: ${chId}` : '未選択')
      $('send-target-badge').textContent = `${gObj?.name || f.guildId} · ${chLabel}`

      if (chObj?.topic) {
        chTopicEl.textContent = `トピック: ${chObj.topic}`
        chTopicEl.classList.remove('hidden')
      } else {
        chTopicEl.textContent = ''
        chTopicEl.classList.add('hidden')
      }

      const parsedReply = parseDiscordMessageLink(f.replyToMessageId)
      pingRepliedEl.disabled = !parsedReply.messageId

      const hasContent = Boolean(f.content.trim())
      const hasEmbed = f.useEmbed && Boolean(f.embedTitle.trim() || f.embedDescription.trim())
      const hexColor = /^#[0-9a-f]{6}$/i.test(f.embedColor) ? f.embedColor : '#14b8a6'
      const validEmbedUrl = safeUrl(f.embedUrl)

      const flagBadges = []
      if (!f.allowUsers && !f.allowRoles && !f.allowEveryone) {
        flagBadges.push(badge('メンション通知OFF', 'badge-ok'))
      } else {
        if (f.allowUsers) flagBadges.push(badge('@user 通知ON', 'badge-info'))
        if (f.allowRoles) flagBadges.push(badge('@role 通知ON', 'badge-warn'))
        if (f.allowEveryone) flagBadges.push(badge('@everyone / @here 通知ON', 'badge-danger'))
      }
      if (parsedReply.messageId) {
        flagBadges.push(badge(f.pingRepliedUser ? '返信先へ通知ON' : '返信先へ通知OFF', f.pingRepliedUser ? 'badge-info' : 'badge-neutral'))
      }
      if (f.suppressNotifications) flagBadges.push(badge('サイレント送信', 'badge-neutral'))
      if (f.suppressEmbeds) flagBadges.push(badge(hasEmbed ? 'Embed展開OFF（添付Embedも非表示）' : 'URL展開OFF', hasEmbed ? 'badge-warn' : 'badge-neutral'))

      const botAuthor = botAuthorObject()
      const botName = botAuthor.global_name || 'RoboPolice'
      const nowTime = new Date().toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
      const embedPreviewHtml = hasEmbed
        ? `<div class="discord-embed-preview" style="border-left-color:${escapeHtml(hexColor)}">
            ${f.embedTitle.trim() ? `<div class="discord-embed-title">${validEmbedUrl ? `<a href="${escapeHtml(validEmbedUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(f.embedTitle.trim())}</a>` : escapeHtml(f.embedTitle.trim())}</div>` : ''}
            ${f.embedDescription.trim() ? `<div class="discord-embed-desc">${escapeHtml(f.embedDescription.trim())}</div>` : ''}
            ${f.embedFooter.trim() ? `<div class="discord-embed-footer">${escapeHtml(f.embedFooter.trim())}</div>` : ''}
          </div>`
        : ''

      $('send-preview-box').innerHTML = `
        <div class="discord-preview-card">
          ${parsedReply.messageId ? `<div class="discord-reply-banner">↩ 返信先メッセージ: <span class="mono">${escapeHtml(parsedReply.messageId)}</span></div>` : ''}
          <div class="discord-preview-row">
            <div class="discord-msg-avatar">${avatarHtml(botAuthor.avatar_url, botName, { userId: botAuthor.user_id, size: 'lg' })}</div>
            <div class="discord-preview-main">
              <div class="discord-preview-head">
                <strong class="discord-author-name">${escapeHtml(botName)}</strong>
                <span class="discord-bot-tag">APP</span>
                <span class="discord-msg-timestamp">今日 ${escapeHtml(nowTime)}</span>
                <span class="discord-channel-pill">${escapeHtml(chLabel)}</span>
              </div>
              ${hasContent
                ? `<div class="discord-preview-body">${escapeHtml(f.content)}</div>`
                : (!hasEmbed ? '<div class="small muted">本文または Embed を入力するとここにプレビューが表示されます。</div>' : '')}
              ${embedPreviewHtml}
            </div>
          </div>
          <div class="send-preview-flags">${flagBadges.join('')}</div>
        </div>`
    }

    const renderHistory = () => {
      const box = $('send-history-root')
      const countEl = $('send-history-count')
      if (countEl) countEl.textContent = `${fmtNum(state.sendHistory.length)} 件`
      if (!state.sendHistory.length) {
        box.innerHTML = '<div class="empty-state" style="padding:20px 10px">まだ送信履歴がありません</div>'
        return
      }
      const botAuthor = botAuthorObject()
      box.innerHTML = `
        <div class="msg-list">
          ${state.sendHistory.map((item, idx) => discordMessageCardHtml({
            author: {
              ...botAuthor,
              username: item.author_username || botAuthor.username,
              avatar_url: item.author_avatar_url || botAuthor.avatar_url
            },
            timestamp: fmtDate(item.ts),
            guildLabel: item.guild_name || item.guild_id,
            channelLabel: `#${item.channel_name || item.channel_id}`,
            bodyHtml: escapeHtml(item.content || '（Embedのみ）'),
            extraHtml: `
              ${item.embeds?.length ? `<div style="margin-top:4px">${badge(`Embed: ${item.embeds[0].title || '埋め込みあり'}`, 'badge-info')}</div>` : ''}
              <div class="row-actions" style="margin-top:6px">
                ${safeUrl(item.jumpUrl) ? `<a class="ghost-btn btn-sm" href="${escapeHtml(safeUrl(item.jumpUrl))}" target="_blank" rel="noopener noreferrer">Discordで開く</a>` : ''}
                <button class="secondary-btn btn-sm" type="button" data-send-reuse="${idx}">再入力</button>
                <button class="danger-btn btn-sm" type="button" data-send-delete="${idx}">削除</button>
              </div>`
          })).join('')}
        </div>`

      box.querySelectorAll('[data-send-reuse]').forEach(btn => {
        btn.addEventListener('click', () => {
          const item = state.sendHistory[Number(btn.dataset.sendReuse)]
          if (!item) return
          f.guildId = String(item.guild_id)
          f.channelId = String(item.channel_id)
          f.manualChannelId = ''
          f.content = item.content || ''
          f.replyToMessageId = item.replyToMessageId || ''
          const emb = item.embeds?.[0] || null
          f.useEmbed = Boolean(emb)
          f.embedTitle = emb?.title || ''
          f.embedDescription = emb?.description || ''
          f.embedUrl = emb?.url || ''
          f.embedFooter = emb?.footer?.text || ''
          f.embedColor = typeof emb?.color === 'number'
            ? `#${emb.color.toString(16).padStart(6, '0')}`
            : '#14b8a6'
          renderSendPage(root)
        })
      })

      box.querySelectorAll('[data-send-delete]').forEach(btn => {
        btn.addEventListener('click', () => {
          const idx = Number(btn.dataset.sendDelete)
          const item = state.sendHistory[idx]
          if (!item) return
          confirmDeleteMessages([item], {
            title: '送信したメッセージの削除を確認',
            guildId: item.guild_id,
            onDeleted: () => {
              state.sendHistory = state.sendHistory.filter(x => x.id !== item.id)
              renderHistory()
            }
          })
        })
      })
    }

    const executeSend = async payload => {
      submitBtn.disabled = true
      const origLabel = submitBtn.textContent
      submitBtn.textContent = '送信中…'
      try {
        const sent = await api('/api/messages/send', { method: 'POST', body: payload })
        const gObj = activeGuildObj()
        const botAuthor = botAuthorObject()
        state.sendHistory.unshift({
          id: sent.id,
          guild_id: sent.guildId,
          guild_name: gObj?.name || sent.guildId,
          channel_id: sent.channelId,
          channel_name: sent.channelName || resolvedChannelObj()?.name || sent.channelId,
          author_id: botAuthor.user_id || null,
          author_username: botAuthor.username || botAuthor.global_name || 'RoboPolice',
          author_global_name: botAuthor.global_name || 'RoboPolice',
          author_avatar_url: botAuthor.avatar_url || null,
          author_bot: true,
          content: sent.content,
          embeds: sent.embeds || [],
          jumpUrl: sent.jumpUrl,
          replyToMessageId: sent.replyToMessageId || null,
          ts: sent.timestamp
        })
        if (state.sendHistory.length > 20) state.sendHistory.length = 20

        toast(`#${sent.channelName || sent.channelId} にメッセージを送信しました`, 'ok')
        f.content = ''
        f.replyToMessageId = ''
        f.embedTitle = ''
        f.embedDescription = ''
        f.embedUrl = ''
        f.embedFooter = ''
        contentEl.value = ''
        replyEl.value = ''
        embedTitleEl.value = ''
        embedDescEl.value = ''
        embedUrlEl.value = ''
        embedFooterEl.value = ''
        updatePreview()
        renderHistory()
      } finally {
        submitBtn.disabled = false
        submitBtn.textContent = origLabel
      }
    }

    const handleSubmit = async () => {
      syncStateFromDom()
      const chId = resolvedChannelId()
      if (!f.guildId) {
        toast('送信先サーバーを選択してください', 'warn')
        return
      }
      if (!/^\d{15,25}$/.test(chId)) {
        toast('送信先チャンネルを選択するか、有効なチャンネルID（15〜25桁の数字）を入力してください', 'warn')
        return
      }
      if (f.content.length > 2000) {
        toast(`メッセージ本文は 2000 文字以内にしてください（現在 ${f.content.length} 文字）`, 'warn')
        return
      }

      let embedPayload = null
      if (f.useEmbed) {
        const hasEmbedFields = Boolean(f.embedTitle.trim() || f.embedDescription.trim() || f.embedFooter.trim() || f.embedUrl.trim())
        if (hasEmbedFields) {
          if (!f.embedTitle.trim() && !f.embedDescription.trim()) {
            toast('Embed を使う場合はタイトルまたは説明文を入力してください', 'warn')
            return
          }
          if (f.embedColor && !/^#?[0-9a-f]{6}$/i.test(f.embedColor)) {
            toast('Embed の色は #RRGGBB 形式で指定してください（例: #14b8a6）', 'warn')
            return
          }
          if (f.embedUrl && !safeUrl(f.embedUrl)) {
            toast('Embed の URL は http:// または https:// で始めてください', 'warn')
            return
          }
          embedPayload = {
            title: f.embedTitle.trim(),
            description: f.embedDescription.trim(),
            color: f.embedColor || null,
            url: f.embedUrl.trim() || null,
            footer: f.embedFooter.trim() || null
          }
        }
      }

      if (!f.content.trim() && !embedPayload) {
        toast('メッセージ本文または Embed の内容を入力してください', 'warn')
        return
      }

      const parsedReply = parseDiscordMessageLink(f.replyToMessageId)
      if (parsedReply.messageId && !/^\d{15,25}$/.test(parsedReply.messageId)) {
        toast('返信先メッセージIDが不正です（15〜25桁の数字またはDiscordメッセージURL）', 'warn')
        return
      }

      const payload = {
        guildId: f.guildId,
        channelId: chId,
        content: f.content,
        embed: embedPayload,
        replyToMessageId: parsedReply.messageId || null,
        allowMentions: {
          users: f.allowUsers,
          roles: f.allowRoles,
          everyone: f.allowEveryone
        },
        pingRepliedUser: f.pingRepliedUser,
        suppressNotifications: f.suppressNotifications,
        suppressEmbeds: f.suppressEmbeds
      }

      const mustConfirm = f.confirmBeforeSend || f.allowEveryone
      if (!mustConfirm) {
        try {
          await executeSend(payload)
        } catch (e) {
          toast(`送信に失敗しました: ${e.message}`, 'error')
        }
        return
      }

      const gObj = activeGuildObj()
      const chObj = resolvedChannelObj()
      const chLabel = chObj ? `${channelTypePrefix(chObj)}${chObj.name}` : `ID: ${chId}`
      const bodyHtml = `
        ${f.allowEveryone || f.allowRoles
          ? `<div class="modal-warning-box"><strong>${f.allowEveryone ? '@everyone / @here の全体通知が有効です。' : 'ロールメンション通知が有効です。'}</strong> 対象チャンネルのメンバーに通知が届きます。送信先をよく確認してください。</div>`
          : ''}
        <div class="kv-list">
          <span class="kv-key">送信先サーバー</span><span class="kv-val"><strong>${escapeHtml(gObj?.name || f.guildId)}</strong> <span class="mono small muted">(${escapeHtml(f.guildId)})</span></span>
          <span class="kv-key">送信先チャンネル</span><span class="kv-val"><strong>${escapeHtml(chLabel)}</strong> <span class="mono small muted">(${escapeHtml(chId)})</span></span>
          ${parsedReply.messageId ? `<span class="kv-key">返信先メッセージ</span><span class="kv-val mono">${escapeHtml(parsedReply.messageId)}</span>` : ''}
        </div>
        <div class="msg-item">
          <div class="msg-text">${escapeHtml(f.content || '（本文なし・Embedのみ）')}</div>
          ${embedPayload ? `<div style="margin-top:8px">${badge(`Embed: ${embedPayload.title || embedPayload.description.slice(0, 40)}`, 'badge-info')}</div>` : ''}
        </div>`

      openConfirmModal({
        title: 'メッセージの送信を確認',
        subtitle: `${gObj?.name || f.guildId} · ${chLabel}`,
        bodyHtml,
        confirmLabel: 'このチャンネルに送信する',
        confirmClass: f.allowEveryone ? 'danger-btn' : 'primary-btn',
        onConfirm: () => executeSend(payload)
      })
    }

    guildEl.addEventListener('change', () => {
      f.guildId = guildEl.value
      f.channelId = ''
      f.manualChannelId = ''
      f.channelQuery = ''
      renderSendPage(root)
    })

    $('send-reload-channels-btn').addEventListener('click', () => {
      renderSendPage(root, { forceReloadChannels: true })
    })

    chFilterEl.addEventListener('input', () => {
      f.channelQuery = chFilterEl.value
      chSelectEl.innerHTML = buildChannelSelectOptionsHtml(channels, {
        selectedId: f.channelId,
        query: f.channelQuery
      })
      updatePreview()
    })

    chSelectEl.addEventListener('change', () => {
      if (chSelectEl.value) {
        chManualEl.value = ''
      }
      updatePreview()
    })

    chManualEl.addEventListener('input', updatePreview)

    replyEl.addEventListener('input', () => {
      const parsed = parseDiscordMessageLink(replyEl.value)
      if (parsed.channelId && parsed.messageId) {
        replyEl.value = parsed.messageId
        if (!parsed.guildId || parsed.guildId === String(f.guildId)) {
          if (channelById.has(parsed.channelId)) {
            chSelectEl.value = parsed.channelId
            chManualEl.value = ''
          } else {
            chManualEl.value = parsed.channelId
          }
          toast('DiscordリンクからチャンネルとメッセージIDを反映しました', 'info')
        }
      }
      updatePreview()
    })

    useEmbedEl.addEventListener('change', () => {
      embedFieldsEl.classList.toggle('hidden', !useEmbedEl.checked)
      updatePreview()
    })

    embedColorPickerEl.addEventListener('input', () => {
      embedColorEl.value = embedColorPickerEl.value
      updatePreview()
    })

    embedColorEl.addEventListener('input', () => {
      const val = embedColorEl.value.trim()
      if (/^#[0-9a-f]{6}$/i.test(val)) embedColorPickerEl.value = val
      updatePreview()
    })

    for (const el of [contentEl, embedTitleEl, embedDescEl, embedUrlEl, embedFooterEl]) {
      el.addEventListener('input', updatePreview)
    }
    for (const el of [allowUsersEl, allowRolesEl, allowEveryoneEl, pingRepliedEl, suppressNotifEl, suppressEmbedsEl, confirmToggleEl]) {
      el.addEventListener('change', updatePreview)
    }

    for (const ta of [contentEl, embedDescEl]) {
      ta.addEventListener('keydown', e => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault()
          handleSubmit()
        }
      })
    }

    $('send-clear-btn').addEventListener('click', () => {
      f.content = ''
      f.replyToMessageId = ''
      f.embedTitle = ''
      f.embedDescription = ''
      f.embedUrl = ''
      f.embedFooter = ''
      f.allowUsers = false
      f.allowRoles = false
      f.allowEveryone = false
      f.pingRepliedUser = false
      f.suppressNotifications = false
      f.suppressEmbeds = false
      renderSendPage(root)
    })

    $('send-message-form').addEventListener('submit', e => {
      e.preventDefault()
      handleSubmit()
    })

    updatePreview()
    renderHistory()
  }

  async function renderBans (root) {
    const tab = state.bansTab
    const f = state.bansFilter
    const tabsHtml = `
      <div class="subtabs">
        <button class="subtab-btn ${tab === 'banned' ? 'active' : ''}" data-bans-tab="banned" type="button">BAN済み一覧</button>
        <button class="subtab-btn ${tab === 'flagged' ? 'active' : ''}" data-bans-tab="flagged" type="button">要注意（BAN/キック/制限）</button>
        <button class="subtab-btn ${tab === 'all' ? 'active' : ''}" data-bans-tab="all" type="button">全メンバープロフィール</button>
        <button class="subtab-btn ${tab === 'messages' ? 'active' : ''}" data-bans-tab="messages" type="button">保存メッセージ検索</button>
        <button class="subtab-btn ${tab === 'snapshots' ? 'active' : ''}" data-bans-tab="snapshots" type="button">削除・編集スナップショット</button>
      </div>`

    const bindBansTabs = container => {
      container.querySelectorAll('[data-bans-tab]').forEach(btn => {
        btn.addEventListener('click', () => {
          state.bansTab = btn.dataset.bansTab
          state.bansFilter.offset = 0
          renderBans(root)
        })
      })
    }

    if (tab === 'messages' || tab === 'snapshots') {
      await renderMessagesPanel(root, {
        tab,
        filter: f,
        tabsHtml,
        pageKey: 'bans',
        reload: () => renderBans(root),
        onTabClick: bindBansTabs
      })
      return
    }

    const data = await api(`/api/bans${qs({
      guildId: state.guildId,
      status: tab,
      q: f.q,
      limit: 50,
      offset: f.offset
    })}`)

    const rowsHtml = data.items.length
      ? data.items.map(p => `
        <tr class="clickable" data-open-profile-guild="${escapeHtml(p.guild_id)}" data-open-profile-user="${escapeHtml(p.user_id)}">
          <td>${discordAuthorHtml(p, { size: 'md' })}</td>
          <td class="small">${escapeHtml(p.guild_name || p.guild_id)}</td>
          <td>
            <div style="display:flex;flex-wrap:wrap;gap:4px">
              ${statusBadge(p.status)}
              ${p.other_banned_guilds > 0 ? badge(`他鯖BAN ${p.other_banned_guilds}`, 'badge-danger') : ''}
              ${p.status === 'banned' && p.other_active_guilds > 0 ? badge(`別鯖に在籍中 ${p.other_active_guilds}`, 'badge-warn') : ''}
              ${p.alert_count > 0 ? badge(`アラート ${p.alert_count}`, 'badge-info') : ''}
            </div>
          </td>
          <td class="small" style="max-width:280px"><div class="truncate">${escapeHtml(p.moderation_reason || '—')}</div></td>
          <td class="mono small muted">${fmtDate(p.account_created_at)}</td>
          <td class="mono small muted">${fmtDate(p.status_at || p.joined_at || p.updated_at)}</td>
        </tr>`).join('')
      : '<tr><td colspan="6"><div class="empty-state">該当するユーザーがありません</div></td></tr>'

    root.innerHTML = `${tabsHtml}
      <section class="panel">
        <div class="filter-bar">
          <input id="bans-q" class="text-input" type="search" placeholder="ユーザー名 / ID / 招待コード / 処罰理由で検索…" value="${escapeHtml(f.q)}">
          <button id="bans-search-btn" class="primary-btn" type="button">検索</button>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>ユーザー</th><th>サーバー</th><th>状態・横断フラグ</th><th>理由</th><th>アカウント作成</th><th>更新/処罰日時</th></tr></thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
        ${renderPagination(data.total, data.limit, data.offset, 'bans')}
      </section>`

    bindBansTabs(root)
    const runSearch = () => {
      state.bansFilter.q = $('bans-q').value.trim()
      state.bansFilter.offset = 0
      renderBans(root)
    }
    $('bans-search-btn').addEventListener('click', runSearch)
    bindClearableSearch($('bans-q'), () => state.bansFilter.q, runSearch)
    bindPagination(root, 'bans', offset => { state.bansFilter.offset = offset; renderBans(root) })
    bindCommonClicks(root)
  }

  async function openProfileDrawer (guildId, userId) {
    if (!guildId || !userId) return
    openDrawer(`ユーザー調査 ${userId}`, '読み込み中…', '<div class="loading-state">プロフィールを読み込んでいます…</div>')
    try {
      const detail = await api(`/api/profiles/${encodeURIComponent(guildId)}/${encodeURIComponent(userId)}`)
      const p = detail.profile || detail.guildMemberships[0] || {}
      const profileAuthor = { ...p, user_id: userId }
      const profileMsgMap = new Map()
      for (const m of detail.messages) {
        if (m.id) {
          profileMsgMap.set(String(m.id), {
            ...m,
            guild_id: m.guild_id || guildId,
            author_id: userId,
            author_global_name: p.global_name,
            author_username: p.username,
            author_nick: p.nick,
            author_avatar_url: p.avatar_url,
            author_bot: Boolean(p.bot),
            author_role_color: p.role_color || null
          })
        }
      }
      const html = `
        <div class="drawer-section">
          <div style="margin-bottom:12px">
            ${discordAuthorHtml(profileAuthor, { size: 'lg' })}
          </div>
          <div class="kv-list">
            <span class="kv-key">アカウント作成</span><span class="kv-val mono">${fmtDate(p.account_created_at)}</span>
            <span class="kv-key">参加日時</span><span class="kv-val mono">${fmtDate(p.joined_at)}</span>
            <span class="kv-key">招待コード</span><span class="kv-val mono">${escapeHtml(p.invite_code || '—')}</span>
          </div>
        </div>

        <div class="drawer-section">
          <h3 class="drawer-section-title">サーバー横断ステータス (${detail.guildMemberships.length})</h3>
          <div class="msg-list">
            ${detail.guildMemberships.map(m => `
              <div class="msg-item">
                <div class="msg-head">
                  <span><strong>${escapeHtml(m.guild_name || m.guild_id)}</strong> ${statusBadge(m.status)}</span>
                  <span class="mono">${fmtDate(m.status_at || m.joined_at || m.updated_at)}</span>
                </div>
                ${m.moderation_reason ? `<div class="small">理由: ${escapeHtml(m.moderation_reason)}</div>` : ''}
              </div>`).join('') || '<div class="small muted">記録なし</div>'}
          </div>
        </div>

        <div class="drawer-section">
          <h3 class="drawer-section-title">Wick Bot V5 処罰コマンド</h3>
          <div class="wick-list">
            ${detail.wickCommands.map(c => `
              <div class="wick-row">
                <span class="wick-label">${escapeHtml(c.label)}</span>
                <code class="wick-code">${escapeHtml(c.command)}</code>
                <button class="secondary-btn btn-sm" type="button" data-copy="${escapeHtml(c.command)}">コピー</button>
              </div>`).join('')}
          </div>
        </div>

        ${detail.alerts.length
? `
        <div class="drawer-section">
          <h3 class="drawer-section-title">関連する別垢アラート (${detail.alerts.length})</h3>
          <div class="msg-list">
            ${detail.alerts.map(a => `
              <div class="msg-item clickable" data-open-alert="${a.id}" style="cursor:pointer">
                <div class="msg-head"><span>#${a.id} ${verdictBadge(a.verdict)} ${reviewBadge(a.review_status)}</span><span class="mono">${fmtDate(a.created_at)}</span></div>
                <div class="small">${escapeHtml(a.summary || '')}</div>
              </div>`).join('')}
          </div>
        </div>`
: ''}

        ${detail.snapshots.length
? `
        <div class="drawer-section">
          <h3 class="drawer-section-title">削除・編集前スナップショット (${detail.snapshots.length})</h3>
          <div class="msg-list">
            ${detail.snapshots.map(s => {
              const [dLbl, dCls] = DELETED_BY_LABEL[s.deleted_by] || DELETED_BY_LABEL.unknown
              return discordMessageCardHtml({
                author: profileAuthor,
                timestamp: fmtDate(s.event_ts),
                channelLabel: `#${s.channel_name || s.channel_id || '不明'}`,
                badgesHtml: badge(s.event_type === 'edited' ? '編集前' : dLbl, s.event_type === 'edited' ? 'badge-info' : dCls),
                bodyHtml: escapeHtml(s.content || '（本文なし）')
              })
            }).join('')}
          </div>
        </div>`
: ''}

        <div class="drawer-section">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px">
            <h3 class="drawer-section-title" style="margin:0">最近の保存メッセージ (${detail.messages.length})</h3>
            <button id="profile-search-messages-btn" class="secondary-btn btn-sm" type="button">このユーザーの発言を検索・削除</button>
          </div>
          <div class="msg-list">
            ${detail.messages.slice(0, 20).map(m => discordMessageCardHtml({
              author: profileAuthor,
              timestamp: fmtDate(m.ts),
              channelLabel: `#${m.channel_name || m.channel_id || '不明'}`,
              actionsHtml: m.id && m.channel_id ? `<button class="danger-btn btn-sm" type="button" data-profile-delete-msg="${escapeHtml(m.id)}">削除</button>` : '',
              bodyHtml: escapeHtml(m.content || '（添付のみ）')
            })).join('') || '<div class="small muted">保存メッセージなし</div>'}
          </div>
        </div>
      `
      openDrawer(`ユーザー調査 · ${userDisplayName(p)}`, `ID: ${userId}`, html)
      const body = $('drawer-body')
      body.querySelectorAll('[data-copy]').forEach(btn => btn.addEventListener('click', () => copyText(btn.dataset.copy)))
      body.querySelectorAll('[data-profile-delete-msg]').forEach(btn => {
        btn.addEventListener('click', () => {
          const item = profileMsgMap.get(btn.dataset.profileDeleteMsg)
          if (!item) return
          confirmDeleteMessages([item], {
            title: 'メッセージの削除を確認',
            onDeleted: () => openProfileDrawer(guildId, userId)
          })
        })
      })
      if ($('profile-search-messages-btn')) {
        $('profile-search-messages-btn').addEventListener('click', () => {
          state.messagesTab = 'messages'
          state.messagesFilter = { q: '', authorId: String(userId), channelId: '', days: '', matchMode: 'contains', includeLive: false, purgeLimit: 50, offset: 0 }
          closeDrawer()
          navigate('messages')
        })
      }
      bindCommonClicks(body)
    } catch (e) {
      openDrawer(`ユーザー調査 ${userId}`, 'エラー', `<div class="empty-state">${escapeHtml(e.message)}</div>`)
    }
  }

  // ==================== 4. AI MENTIONS & COST ====================
  async function renderMentions (root) {
    const f = state.mentionsFilter
    const [stats, list] = await Promise.all([
      api(`/api/mentions/stats${qs({ guildId: state.guildId, days: f.days })}`),
      api(`/api/mentions${qs({
        guildId: state.guildId,
        status: f.status,
        kind: f.kind,
        model: f.model,
        q: f.q,
        limit: 50,
        offset: f.offset
      })}`)
    ])

    const t = stats.totals
    const rowsHtml = list.items.length
      ? list.items.map(m => {
        const stCls = m.status === 'done' ? 'badge-ok' : (m.status === 'failed' || m.status === 'interrupted' ? 'badge-danger' : 'badge-info')
        return `
          <tr class="clickable" data-open-mention="${m.id}">
            <td class="mono small muted">#${m.id}</td>
            <td>${discordAuthorHtml(m, {
              size: 'md',
              showId: false,
              sublineHtml: `<span class="discord-channel-pill">${escapeHtml(m.guild_name || m.guild_id)}${m.channel_name ? ` #${escapeHtml(m.channel_name)}` : ''}</span>`
            })}</td>
            <td>
              <div style="display:flex;gap:4px;flex-wrap:wrap">
                ${badge(m.status, stCls)}
                ${m.kind ? badge(m.kind, m.kind === 'error' ? 'badge-danger' : (m.kind === 'refused' ? 'badge-warn' : 'badge-neutral')) : ''}
              </div>
            </td>
            <td class="mono small">${escapeHtml(m.model || '—')}</td>
            <td class="small" style="max-width:300px">
              <div class="truncate">${escapeHtml(m.request_preview || '（本文なし）')}</div>
              ${m.response_preview ? `<div class="muted truncate">↳ ${escapeHtml(m.response_preview)}</div>` : ''}
            </td>
            <td class="mono small">
              <div>${fmtNum(m.total_tokens)} tok</div>
              <div class="muted">${fmtUsd(m.estimated_usd)} · ${m.seconds ?? '—'}s</div>
            </td>
            <td class="mono small muted">${fmtDate(m.created_at)}</td>
          </tr>`
      }).join('')
      : '<tr><td colspan="7"><div class="empty-state">条件に一致するメンションログがありません</div></td></tr>'

    root.innerHTML = `
      <section class="kpi-grid">
        <div class="kpi-card">
          <div class="kpi-label">メンション数（${stats.days}日）</div>
          <div class="kpi-value">${fmtNum(t.mentions)}</div>
          <div class="kpi-meta"><span>失敗: ${fmtNum(t.failed)}</span><span>拒否: ${fmtNum(t.refused)}</span></div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">推定コスト（${stats.days}日）</div>
          <div class="kpi-value">${fmtUsd(t.usd)}</div>
          <div class="kpi-meta"><span>出力: ${fmtNum(t.outputTokens)}</span><span>思考: ${fmtNum(t.thinkingTokens)}</span></div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">総トークン / キャッシュ率</div>
          <div class="kpi-value">${t.cacheHitRate}%</div>
          <div class="kpi-meta"><span>入力: ${fmtNum(t.promptTokens)}</span><span>キャッシュ: ${fmtNum(t.cachedTokens)}</span></div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">集計期間</div>
          <div style="margin-top:8px">
            <select id="mentions-days" class="select-input">
              ${[7, 14, 30, 90].map(d => `<option value="${d}"${stats.days === d ? ' selected' : ''}>過去 ${d} 日間</option>`).join('')}
            </select>
          </div>
          <div class="kpi-meta"><span>トップモデル: ${escapeHtml(stats.models[0]?.model || '—')}</span></div>
        </div>
      </section>

      <div class="two-col">
        <section class="panel">
          <div class="panel-header"><h2 class="panel-title">モデル別トークン・コスト内訳</h2></div>
          <div class="panel-body flush">
            <div class="table-wrap">
              <table class="data-table">
                <thead><tr><th>モデル</th><th>回数</th><th>入力(うちキャッシュ)</th><th>出力+思考</th><th>推定コスト</th></tr></thead>
                <tbody>
                  ${stats.models.map(m => `<tr><td class="mono small">${escapeHtml(m.model)}</td><td class="mono">${fmtNum(m.count)}</td><td class="mono small">${fmtNum(m.promptTokens)} (${fmtNum(m.cachedTokens)})</td><td class="mono small">${fmtNum(m.outputTokens + m.thinkingTokens)}</td><td class="mono">${fmtUsd(m.usd)}</td></tr>`).join('') || '<tr><td colspan="5"><div class="empty-state">データなし</div></td></tr>'}
                </tbody>
              </table>
            </div>
          </div>
        </section>
        <section class="panel">
          <div class="panel-header"><h2 class="panel-title">トークン消費上位ユーザー</h2></div>
          <div class="panel-body flush">
            <div class="table-wrap">
              <table class="data-table">
                <thead><tr><th>ユーザー</th><th>回数</th><th>総トークン</th><th>推定コスト</th></tr></thead>
                <tbody>
                  ${stats.topUsers.map(u => `<tr><td>${discordAuthorHtml(u, { size: 'sm', compact: true })}</td><td class="mono">${fmtNum(u.count)}</td><td class="mono small">${fmtNum(u.tokens)}</td><td class="mono">${fmtUsd(u.usd)}</td></tr>`).join('') || '<tr><td colspan="4"><div class="empty-state">データなし</div></td></tr>'}
                </tbody>
              </table>
            </div>
          </div>
        </section>
      </div>

      <section class="panel">
        <div class="filter-bar">
          <select id="mentions-status" class="select-input">
            <option value="">状態: すべて</option>
            ${['done', 'failed', 'interrupted', 'generating', 'waiting'].map(s => `<option value="${s}"${f.status === s ? ' selected' : ''}>${s}</option>`).join('')}
          </select>
          <select id="mentions-kind" class="select-input">
            <option value="">種別: すべて</option>
            ${['chat', 'event', 'forum', 'message', 'refused', 'error', 'cancelled'].map(k => `<option value="${k}"${f.kind === k ? ' selected' : ''}>${k}</option>`).join('')}
          </select>
          <input id="mentions-model" class="text-input" style="max-width:200px" type="text" placeholder="モデル名で絞り込み" value="${escapeHtml(f.model)}">
          <input id="mentions-q" class="text-input" type="search" placeholder="ユーザー・依頼文・返答を検索…" value="${escapeHtml(f.q)}">
          <button id="mentions-apply" class="primary-btn" type="button">絞り込み</button>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>ID</th><th>依頼者 / 場所</th><th>状態 / 種別</th><th>モデル</th><th>依頼 / 返答</th><th>トークン / コスト</th><th>日時</th></tr></thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
        ${renderPagination(list.total, list.limit, list.offset, 'mentions')}
      </section>
    `

    const apply = () => {
      state.mentionsFilter = {
        days: Number($('mentions-days').value) || 14,
        status: $('mentions-status').value,
        kind: $('mentions-kind').value,
        model: $('mentions-model').value.trim(),
        q: $('mentions-q').value.trim(),
        offset: 0
      }
      renderMentions(root)
    }
    $('mentions-days').addEventListener('change', apply)
    $('mentions-status').addEventListener('change', apply)
    $('mentions-kind').addEventListener('change', apply)
    $('mentions-apply').addEventListener('click', apply)
    bindClearableSearch($('mentions-q'), () => state.mentionsFilter.q, apply)
    bindClearableSearch($('mentions-model'), () => state.mentionsFilter.model, apply)
    bindPagination(root, 'mentions', offset => { state.mentionsFilter.offset = offset; renderMentions(root) })
    bindCommonClicks(root)
  }

  async function openMentionDrawer (mentionId) {
    openDrawer(`メンションログ #${mentionId}`, '読み込み中…', '<div class="loading-state">詳細を読み込んでいます…</div>')
    try {
      const detail = await api(`/api/mentions/${mentionId}`)
      const l = detail.log
      let activeTab = 'summary'

      const renderTab = () => {
        const tabs = `
          <div class="subtabs">
            <button class="subtab-btn ${activeTab === 'summary' ? 'active' : ''}" data-mtab="summary" type="button">依頼・返答</button>
            <button class="subtab-btn ${activeTab === 'calls' ? 'active' : ''}" data-mtab="calls" type="button">AI呼び出し・ツール (${detail.aiCalls.length})</button>
            <button class="subtab-btn ${activeTab === 'prompt' ? 'active' : ''}" data-mtab="prompt" type="button">送信プロンプト</button>
            <button class="subtab-btn ${activeTab === 'events' ? 'active' : ''}" data-mtab="events" type="button">タイムライン / スレッド (${detail.events.length})</button>
          </div>`

        let content = ''
        if (activeTab === 'summary') {
          const chLbl = `#${l.channel_name || l.channel_id || '不明'}`
          content = `
            <div class="drawer-section">
              <div style="display:flex;flex-wrap:wrap;gap:6px;margin-bottom:12px">
                ${badge(l.status, l.status === 'done' ? 'badge-ok' : 'badge-danger')}
                ${l.kind ? badge(l.kind, 'badge-neutral') : ''}
                ${badge(l.model || '不明モデル', 'badge-accent')}
                ${badge(`${fmtNum(l.total_tokens)} tok (${fmtUsd(l.estimated_usd)})`, 'badge-info')}
                ${l.seconds != null ? badge(`${l.seconds}秒`, 'badge-neutral') : ''}
              </div>
              <div class="kv-list" style="margin-bottom:14px">
                <span class="kv-key">サーバー</span><span class="kv-val">${escapeHtml(l.guild_name || l.guild_id)}</span>
                <span class="kv-key">チャンネル</span><span class="kv-val">${escapeHtml(chLbl)}</span>
                <span class="kv-key">依頼者</span><span class="kv-val">${discordAuthorHtml(l, { size: 'sm', compact: true })}</span>
                <span class="kv-key">トークン内訳</span><span class="kv-val mono">入力 ${fmtNum(l.prompt_tokens)} (キャッシュ ${fmtNum(l.cached_tokens)}) / 出力 ${fmtNum(l.output_tokens)} / 思考 ${fmtNum(l.thinking_tokens)} / API呼出 ${fmtNum(l.gemini_calls)}回</span>
                ${l.fallbacks ? `<span class="kv-key">フォールバック</span><span class="kv-val">${escapeHtml(l.fallbacks)}</span>` : ''}
                ${l.block_reason ? `<span class="kv-key">ブロック理由</span><span class="kv-val">${badge(l.block_reason, 'badge-danger')}</span>` : ''}
              </div>
            </div>
            <div class="drawer-section">
              <h3 class="drawer-section-title">ユーザーの依頼</h3>
              ${discordMessageCardHtml({
                author: l,
                avatarSize: 'lg',
                timestamp: fmtDate(l.created_at),
                channelLabel: chLbl,
                bodyHtml: escapeHtml(l.request || '（本文なし）')
              })}
            </div>
            <div class="drawer-section">
              <h3 class="drawer-section-title">Botの返答</h3>
              ${discordMessageCardHtml({
                author: botAuthorObject(),
                avatarSize: 'lg',
                timestamp: fmtDate(l.finished_at || l.created_at),
                channelLabel: chLbl,
                bodyHtml: escapeHtml(l.response || '（返答なし）')
              })}
            </div>`
        } else if (activeTab === 'calls') {
          content = detail.aiCalls.length
            ? detail.aiCalls.map(c => `
                <div class="drawer-section">
                  <div class="msg-item">
                    <div class="msg-head">
                      <span><strong>Call #${c.seq + 1}</strong> · <span class="mono">${escapeHtml(c.model || '')}</span> · ${badge(c.purpose || 'call', 'badge-info')}${c.finish_reason ? ` ${badge(c.finish_reason, 'badge-neutral')}` : ''}${c.error ? ` ${badge('ERROR', 'badge-danger')}` : ''}</span>
                      <span class="mono">${fmtDate(c.called_at)}</span>
                    </div>
                    ${c.error ? `<pre class="code-block" style="margin-bottom:8px;border-color:var(--danger)">${escapeHtml(c.error)}</pre>` : ''}
                    ${c.generation_config ? `<div class="small muted mono" style="margin-bottom:8px">config: ${escapeHtml(typeof c.generation_config === 'string' ? c.generation_config : JSON.stringify(c.generation_config))}</div>` : ''}
                    <div class="msg-list">
                      ${(c.messages || []).map(msg => `
                        <div class="msg-item" style="background:var(--bg-input)">
                          <div class="msg-head">
                            <span>${badge(msg.direction === 'sent' ? '送信' : '受信', msg.direction === 'sent' ? 'badge-neutral' : 'badge-accent')} ${badge(msg.kind, msg.kind === 'function_call' ? 'badge-info' : (msg.kind === 'thought' ? 'badge-warn' : 'badge-neutral'))} ${msg.name ? `<strong class="mono">${escapeHtml(msg.name)}</strong>` : ''}</span>
                            <span class="mono">${escapeHtml(msg.role)}</span>
                          </div>
                          <pre class="code-block" style="max-height:220px;border:none;padding:4px 0">${escapeHtml(msg.content || '')}</pre>
                        </div>`).join('')}
                    </div>
                  </div>
                </div>`).join('')
            : '<div class="empty-state">保存されたAI呼び出し履歴がありません</div>'
        } else if (activeTab === 'prompt') {
          content = `
            <div class="drawer-section">
              <h3 class="drawer-section-title">AIへ送った入力プロンプト</h3>
              <pre class="code-block" style="max-height:520px">${escapeHtml(l.prompt || '（記録なし）')}</pre>
            </div>
            ${l.context ? `<div class="drawer-section"><h3 class="drawer-section-title">コンテキスト</h3><pre class="code-block">${escapeHtml(l.context)}</pre></div>` : ''}`
        } else {
          content = `
            <div class="drawer-section">
              <h3 class="drawer-section-title">処理イベントタイムライン</h3>
              <div class="msg-list">
                ${detail.events.map(ev => `<div class="msg-item"><div class="msg-head"><span>${badge(ev.event, ev.event === 'refused' ? 'badge-danger' : (ev.event === 'fallback' ? 'badge-warn' : 'badge-info'))} <strong>${escapeHtml(ev.detail)}</strong></span><span class="mono">+${ev.seconds}s · ${fmtDate(ev.at)}</span></div></div>`).join('') || '<div class="small muted">イベントなし</div>'}
              </div>
            </div>
            ${detail.thread.length > 1
? `
            <div class="drawer-section">
              <h3 class="drawer-section-title">会話スレッド (${detail.thread.length})</h3>
              <div class="msg-list">
                ${detail.thread.map(th => discordMessageCardHtml({
                  author: th,
                  timestamp: fmtDate(th.created_at),
                  badgesHtml: badge(`#${th.mention_log_id} · depth ${th.depth}`, 'badge-neutral'),
                  attrs: `data-open-mention="${escapeHtml(th.mention_log_id)}"`,
                  bodyHtml: escapeHtml((th.request || '').slice(0, 140) || '（本文なし）')
                })).join('')}
              </div>
            </div>`
: ''}`
        }

        openDrawer(`メンションログ #${l.id}`, `${fmtDate(l.created_at)} · ${l.guild_name || l.guild_id}`, `${tabs}${content}`)
        const body = $('drawer-body')
        body.querySelectorAll('[data-mtab]').forEach(btn => {
          btn.addEventListener('click', () => { activeTab = btn.dataset.mtab; renderTab() })
        })
        bindCommonClicks(body)
      }

      renderTab()
    } catch (e) {
      openDrawer(`メンションログ #${mentionId}`, 'エラー', `<div class="empty-state">${escapeHtml(e.message)}</div>`)
    }
  }

  // ==================== 5. KNOWLEDGE BASE ====================
  async function renderKnowledge (root) {
    const tab = state.knowledgeTab
    const f = state.knowledgeFilter
    const tabsHtml = `
      <div class="subtabs">
        <button class="subtab-btn ${tab === 'facts' ? 'active' : ''}" data-ktab="facts" type="button">知識ファクト (Wiki/X/Discord/Web)</button>
        <button class="subtab-btn ${tab === 'lore' ? 'active' : ''}" data-ktab="lore" type="button">サーバー内輪ネタ・文体</button>
        <button class="subtab-btn ${tab === 'youtube' ? 'active' : ''}" data-ktab="youtube" type="button">YouTube動画要約</button>
        <button class="subtab-btn ${tab === 'emojis' ? 'active' : ''}" data-ktab="emojis" type="button">カスタム絵文字</button>
      </div>`

    let bodyHtml = ''
    let paginationHtml = ''

    if (tab === 'facts') {
      const data = await api(`/api/knowledge/facts${qs({ source: f.source, q: f.q, limit: 50, offset: f.offset })}`)
      bodyHtml = `
        <div class="filter-bar">
          <select id="k-source" class="select-input">
            <option value="">ソース: すべて</option>
            ${['wiki', 'x', 'discord', 'web', 'youtube'].map(s => `<option value="${s}"${f.source === s ? ' selected' : ''}>${s}</option>`).join('')}
          </select>
          <input id="k-q" class="text-input" type="search" placeholder="用語名・別名・説明を検索…" value="${escapeHtml(f.q)}">
          <button id="k-apply" class="primary-btn" type="button">検索</button>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>ソース / 分類</th><th>名前・別名</th><th>内容</th><th>出典</th></tr></thead>
            <tbody>
              ${data.items.map(it => {
                const url = safeUrl(it.url)
                const aliases = Array.isArray(it.aliases) && it.aliases.length ? `<div class="small muted">別名: ${escapeHtml(it.aliases.join(', '))}</div>` : ''
                return `<tr><td>${badge(it.source, 'badge-info')} ${badge(it.kind, 'badge-neutral')}</td><td><strong>${escapeHtml(it.name)}</strong>${aliases}</td><td class="small" style="max-width:460px">${escapeHtml(it.content)}</td><td class="small">${url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(it.page_title || 'リンク')}</a>` : escapeHtml(it.page_title || '—')}</td></tr>`
              }).join('') || '<tr><td colspan="4"><div class="empty-state">知識ファクトがありません</div></td></tr>'}
            </tbody>
          </table>
        </div>`
      paginationHtml = renderPagination(data.total, data.limit, data.offset, 'knowledge')
    } else if (tab === 'lore') {
      const data = await api(`/api/knowledge/lore${qs({ guildId: state.guildId, q: f.q, limit: 50, offset: f.offset })}`)
      const stylesBox = (data.styles || []).length
        ? `<div class="panel-body" style="border-bottom:1px solid var(--border)"><div class="drawer-section-title">サーバーの雰囲気・話し方要約</div><div class="msg-list">${data.styles.map(s => `<div class="msg-item"><div class="msg-head"><strong>${escapeHtml(s.name || s.id)}</strong><span class="mono">${fmtDate(s.lore_updated_at)}</span></div><div class="msg-text">${escapeHtml(s.lore_style)}</div></div>`).join('')}</div></div>`
        : ''
      bodyHtml = `${stylesBox}
        <div class="filter-bar">
          <input id="k-q" class="text-input" type="search" placeholder="内輪ネタ・用語を検索…" value="${escapeHtml(f.q)}">
          <button id="k-apply" class="primary-btn" type="button">検索</button>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>サーバー / 週</th><th>分類</th><th>見出し</th><th>内容</th></tr></thead>
            <tbody>
              ${data.items.map(it => `<tr><td class="small"><div>${escapeHtml(it.guild_name || it.guild_id)}</div><div class="muted mono">${escapeHtml(String(it.week || '').slice(0, 10))}</div></td><td>${badge(it.kind, 'badge-neutral')}</td><td><strong>${escapeHtml(it.name)}</strong></td><td class="small" style="max-width:480px">${escapeHtml(it.content)}</td></tr>`).join('') || '<tr><td colspan="4"><div class="empty-state">内輪ネタがありません</div></td></tr>'}
            </tbody>
          </table>
        </div>`
      paginationHtml = renderPagination(data.total, data.limit, data.offset, 'knowledge')
    } else if (tab === 'youtube') {
      const data = await api(`/api/knowledge/youtube${qs({ hasSummary: f.hasSummary, q: f.q, limit: 50, offset: f.offset })}`)
      bodyHtml = `
        <div class="filter-bar">
          <select id="k-summary" class="select-input">
            <option value="">要約: すべて</option>
            <option value="true"${f.hasSummary === 'true' ? ' selected' : ''}>要約ありのみ</option>
            <option value="false"${f.hasSummary === 'false' ? ' selected' : ''}>未要約のみ</option>
          </select>
          <input id="k-q" class="text-input" type="search" placeholder="タイトル・チャンネル・要約本文を検索…" value="${escapeHtml(f.q)}">
          <button id="k-apply" class="primary-btn" type="button">検索</button>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>動画 / チャンネル</th><th>状態</th><th>要約プレビュー</th><th>公開日</th></tr></thead>
            <tbody>
              ${data.items.map((v, idx) => {
                const url = safeUrl(v.url)
                return `<tr class="clickable" data-open-video="${idx}">
                  <td style="max-width:300px"><div>${url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer"><strong>${escapeHtml(v.title || v.video_id)}</strong></a>` : `<strong>${escapeHtml(v.title || v.video_id)}</strong>`}</div><div class="small muted">${escapeHtml(v.channel_title || '外部チャンネル')} · <span class="mono">${escapeHtml(v.video_id)}</span></div></td>
                  <td>${v.has_summary ? badge('要約済', 'badge-ok') : badge('未要約', 'badge-neutral')}</td>
                  <td class="small" style="max-width:420px"><div class="truncate">${escapeHtml((v.summary || '—').slice(0, 140))}</div></td>
                  <td class="mono small muted">${fmtDate(v.published_at || v.scheduled_start)}</td>
                </tr>`
              }).join('') || '<tr><td colspan="4"><div class="empty-state">動画がありません</div></td></tr>'}
            </tbody>
          </table>
        </div>`
      paginationHtml = renderPagination(data.total, data.limit, data.offset, 'knowledge')
      root._videos = data.items
    } else {
      const data = await api(`/api/knowledge/emojis${qs({ guildId: state.guildId, q: f.q, limit: 100, offset: f.offset })}`)
      bodyHtml = `
        <div class="filter-bar">
          <input id="k-q" class="text-input" type="search" placeholder="絵文字名・説明を検索…" value="${escapeHtml(f.q)}">
          <button id="k-apply" class="primary-btn" type="button">検索</button>
        </div>
        <div class="table-wrap">
          <table class="data-table">
            <thead><tr><th>絵文字名</th><th>サーバー</th><th>AI説明文</th><th>埋め込み</th></tr></thead>
            <tbody>
              ${data.items.map(e => `<tr><td class="mono">:${escapeHtml(e.name)}:</td><td class="small">${escapeHtml(e.guild_name || e.guild_id)}</td><td class="small" style="max-width:480px">${escapeHtml(e.description || '（未生成）')}</td><td>${e.has_embedding ? badge('済', 'badge-ok') : badge('未', 'badge-neutral')}</td></tr>`).join('') || '<tr><td colspan="4"><div class="empty-state">絵文字がありません</div></td></tr>'}
            </tbody>
          </table>
        </div>`
      paginationHtml = renderPagination(data.total, data.limit, data.offset, 'knowledge')
    }

    root.innerHTML = `${tabsHtml}<section class="panel">${bodyHtml}${paginationHtml}</section>`

    root.querySelectorAll('[data-ktab]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.knowledgeTab = btn.dataset.ktab
        state.knowledgeFilter.offset = 0
        renderKnowledge(root)
      })
    })
    const apply = () => {
      state.knowledgeFilter.q = $('k-q').value.trim()
      if ($('k-source')) state.knowledgeFilter.source = $('k-source').value
      if ($('k-summary')) state.knowledgeFilter.hasSummary = $('k-summary').value
      state.knowledgeFilter.offset = 0
      renderKnowledge(root)
    }
    if ($('k-apply')) $('k-apply').addEventListener('click', apply)
    bindClearableSearch($('k-q'), () => state.knowledgeFilter.q, apply)
    if ($('k-source')) $('k-source').addEventListener('change', apply)
    if ($('k-summary')) $('k-summary').addEventListener('change', apply)
    root.querySelectorAll('[data-open-video]').forEach(row => {
      row.addEventListener('click', event => {
        if (event.target?.closest?.('a')) return
        const v = (root._videos || [])[Number(row.dataset.openVideo)]
        if (!v) return
        const url = safeUrl(v.url)
        openDrawer(v.title || v.video_id, `${v.channel_title || '外部'} · ${fmtDate(v.published_at)}`, `
          <div class="drawer-section">
            ${url ? `<p style="margin-top:0"><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(url)}</a></p>` : ''}
            <div class="kv-list">
              <span class="kv-key">再生数</span><span class="kv-val mono">${fmtNum(v.view_count)}</span>
              <span class="kv-key">高評価</span><span class="kv-val mono">${fmtNum(v.like_count)}</span>
              <span class="kv-key">要約日時</span><span class="kv-val mono">${fmtDate(v.summary_created_at)}</span>
            </div>
          </div>
          <div class="drawer-section">
            <h3 class="drawer-section-title">AI動画要約</h3>
            <pre class="code-block" style="max-height:560px">${escapeHtml(v.summary || '（未要約）')}</pre>
          </div>`)
      })
    })
    bindPagination(root, 'knowledge', offset => { state.knowledgeFilter.offset = offset; renderKnowledge(root) })
  }

  // ==================== 6. SERVER & AI SETTINGS ====================
  async function renderSettings (root) {
    if (!state.guilds.length) {
      root.innerHTML = '<div class="panel"><div class="panel-body"><div class="empty-state">登録されているサーバーがありません</div></div></div>'
      return
    }
    const targetGuild = state.guildId || state.settingsGuildId || state.guilds[0].id
    state.settingsGuildId = targetGuild

    const data = await api(`/api/guilds/${encodeURIComponent(targetGuild)}/settings`)
    const s = data.settings
    const meta = state.meta
    const channels = data.channels || []
    const omikujiDraws = Array.isArray(data.omikujiDraws) ? data.omikujiDraws : []

    const triSelect = (id, val, eff) => `
      <select id="${id}" class="select-input">
        <option value=""${val === null ? ' selected' : ''}>既定（現在: ${eff ? 'ON' : 'OFF'}）</option>
        <option value="true"${val === true ? ' selected' : ''}>ON</option>
        <option value="false"${val === false ? ' selected' : ''}>OFF</option>
      </select>`

    const switchRow = (id, name, desc, checked) => `
      <div class="setting-row">
        <div class="setting-info"><div class="setting-name">${escapeHtml(name)}</div><div class="setting-desc">${escapeHtml(desc)}</div></div>
        <div class="setting-control"><label class="switch"><input id="${id}" type="checkbox"${checked ? ' checked' : ''}><span class="switch-slider"></span></label></div>
      </div>`

    const channelOptions = (selectedId) => {
      const opts = ['<option value="">（無効 / 出力しない）</option>']
      let found = !selectedId
      for (const c of channels) {
        if (c.id === selectedId) found = true
        opts.push(`<option value="${escapeHtml(c.id)}"${c.id === selectedId ? ' selected' : ''}>#${escapeHtml(c.name || c.id)} (${escapeHtml(c.id)})</option>`)
      }
      if (selectedId && !found) {
        opts.push(`<option value="${escapeHtml(selectedId)}" selected>#${escapeHtml(selectedId)}</option>`)
      }
      return opts.join('')
    }

    const aiCardsHtml = meta.aiTasks.map(t => {
      const cfg = data.aiTasks[t.id]
      const effModelInfo = meta.replyModels.find(m => m.id === cfg.effective.model)
      const clampNote = (cfg.effective.thinking === 'minimal' && effModelInfo && !effModelInfo.supportsMinimal)
        ? `<div class="small" style="color:var(--warn)">※ ${escapeHtml(cfg.effective.model)} は minimal 非対応のため実行時は low に自動補正されます</div>`
        : ''
      return `
        <div class="task-card" data-ai-task="${escapeHtml(t.id)}">
          <div class="task-card-head">
            <div>
              <strong class="mono">${escapeHtml(t.id)}</strong>
              <div class="small muted">${escapeHtml(t.label)}</div>
            </div>
            <button class="ghost-btn btn-sm" type="button" data-reset-task="${escapeHtml(t.id)}">既定に戻す</button>
          </div>
          <div class="task-fields">
            <div>
              <label class="field-label">モデル</label>
              <select class="select-input" data-task-field="model">
                <option value="">既定 (${escapeHtml(cfg.defaults.model)})</option>
                ${meta.replyModels.map(m => `<option value="${escapeHtml(m.id)}"${cfg.override.model === m.id ? ' selected' : ''}>${escapeHtml(m.id)}</option>`).join('')}
              </select>
            </div>
            <div>
              <label class="field-label">思考レベル</label>
              <select class="select-input" data-task-field="thinking">
                <option value="">既定 (${escapeHtml(cfg.defaults.thinking)})</option>
                ${meta.thinkingLevels.map(lv => `<option value="${escapeHtml(lv)}"${cfg.override.thinking === lv ? ' selected' : ''}>${escapeHtml(lv)}</option>`).join('')}
              </select>
            </div>
            <div>
              <label class="field-label">推論ティア</label>
              <select class="select-input" data-task-field="tier">
                <option value="">既定 (${escapeHtml(cfg.defaults.tier)})</option>
                ${meta.serviceTiers.map(tr => `<option value="${escapeHtml(tr)}"${cfg.override.tier === tr ? ' selected' : ''}>${escapeHtml(tr)}</option>`).join('')}
              </select>
            </div>
          </div>
          ${clampNote}
          <div class="task-actions">
            <span class="small muted mono">適用中: ${escapeHtml(cfg.effective.model)} / ${escapeHtml(cfg.effective.thinking)} / ${escapeHtml(cfg.effective.tier)}</span>
            <button class="primary-btn btn-sm" type="button" data-save-task="${escapeHtml(t.id)}">保存</button>
          </div>
        </div>`
    }).join('')

    root.innerHTML = `
      ${!state.guildId
? `
      <section class="panel">
        <div class="panel-body" style="display:flex;align-items:center;gap:12px;flex-wrap:wrap">
          <label for="settings-guild-picker" class="field-label" style="margin:0">編集するサーバー</label>
          <select id="settings-guild-picker" class="select-input" style="max-width:340px">
            ${state.guilds.map(g => `<option value="${escapeHtml(g.id)}"${g.id === targetGuild ? ' selected' : ''}>${escapeHtml(g.name || g.id)} (${escapeHtml(g.id)})</option>`).join('')}
          </select>
        </div>
      </section>`
: ''}

      <section class="panel">
        <div class="panel-header">
          <div>
            <h2 class="panel-title">タスク別 AI モデル設定（%replymodel 相当）</h2>
            <div class="small muted">変更はDBに保存され、稼働中の全ワーカーへ即時反映されます</div>
          </div>
        </div>
        <div class="panel-body">
          <div class="task-card-grid">${aiCardsHtml}</div>
        </div>
      </section>

      <section class="panel">
        <div class="panel-header">
          <h2 class="panel-title">サーバー基本・応答・モデレーション・トークン上限設定</h2>
          <button id="save-guild-settings-btn" class="primary-btn" type="button">設定を保存</button>
        </div>
        <div class="panel-body">
          <div class="settings-grid">
            ${switchRow('set-alt-detection', '別垢・BAN回避自動検知', '新規参加・発言蓄積時のAIサブ垢自動アラートを有効化', s.altDetection)}
            ${switchRow('set-streamer-persona', '配信者ペルソナ応答', 'ONで配信者の口調、OFFで通常のAIアシスタント口調で返答', s.streamerPersona)}
            ${switchRow('set-log-bots', 'Botの操作を監査ログに記録', '他Botのメッセージ削除や操作もログ出力対象にする', s.logBots)}
            ${switchRow('set-yt-events', 'YouTube配信イベント自動作成', 'フォロー中チャンネルの配信予定をDiscordイベントに自動登録', s.youtubeLiveEvents)}
            ${switchRow('set-debug-footer', '応答デバッグフッター', 'メンション返信の末尾にモデル名・トークン数を表示', s.debugFooter)}
            ${switchRow('set-congestion-fast-reply', '混雑時にFlex・深い思考を解除して即答', 'AI混雑（429/503）で再試行待ちが発生したとき、Flex推論と深い思考をやめて通常モード・最小思考ですぐ返答します', s.congestionFastReply !== false)}
            ${switchRow('set-token-unlimited', 'トークン上限を無制限にする', 'メンバーごとの5時間/週間トークン制限を免除', s.tokenLimits.unlimited)}

            <div class="setting-row">
              <div class="setting-info"><div class="setting-name">返信の長さ</div><div class="setting-desc">/replylength 相当の標準ボリューム</div></div>
              <div class="setting-control">
                <select id="set-reply-length" class="select-input">
                  <option value=""${s.replyLength === null ? ' selected' : ''}>既定 (long)</option>
                  ${meta.replyLengths.map(l => `<option value="${escapeHtml(l)}"${s.replyLength === l ? ' selected' : ''}>${escapeHtml(l)}</option>`).join('')}
                </select>
              </div>
            </div>

            <div class="setting-row">
              <div class="setting-info"><div class="setting-name">セーフティフィルター</div><div class="setting-desc">Gemini 側の安全ブロック閾値（中以上でブロック）</div></div>
              <div class="setting-control">${triSelect('set-safety-filter', s.safety.filter, s.safetyFilterEffective)}</div>
            </div>

            <div class="setting-row">
              <div class="setting-info"><div class="setting-name">無検閲R18フォールバック</div><div class="setting-desc">Google拒否時や成人向け創作依頼時のフォールバック許可</div></div>
              <div class="setting-control">${triSelect('set-uncensored-r18', s.safety.uncensored, s.uncensoredR18Effective)}</div>
            </div>

            <div class="setting-row">
              <div class="setting-info"><div class="setting-name">メッセージ埋め込み検索</div><div class="setting-desc">過去メッセージのベクトル化・意味検索</div></div>
              <div class="setting-control">${triSelect('set-embed-messages', s.embeddings.messages, s.embedMessagesEffective)}</div>
            </div>

            <div class="setting-row">
              <div class="setting-info"><div class="setting-name">カスタム絵文字埋め込み</div><div class="setting-desc">サーバー絵文字のAI説明・ベクトル検索</div></div>
              <div class="setting-control">${triSelect('set-embed-emojis', s.embeddings.emojis, s.embedEmojisEffective)}</div>
            </div>

            <div class="setting-row">
              <div class="setting-info"><div class="setting-name">トークン上限（5h / 週間 / Flex切替%）</div><div class="setting-desc">空欄で既定値を使用</div></div>
              <div style="display:flex;gap:6px;max-width:280px">
                <input id="set-limit-5h" class="text-input mono" type="number" min="0" placeholder="5h" value="${s.tokenLimits['5h'] ?? ''}">
                <input id="set-limit-week" class="text-input mono" type="number" min="0" placeholder="week" value="${s.tokenLimits.week ?? ''}">
                <input id="set-limit-flex" class="text-input mono" type="number" min="0" max="100" placeholder="flex%" value="${s.tokenLimits.flexAt ?? ''}">
              </div>
            </div>
          </div>
        </div>
      </section>

      <section class="panel" id="omikuji-panel">
        <div class="panel-header">
          <div>
            <h2 class="panel-title">おみくじ履歴・リセット（omikuji_draws） ${badge(`${fmtNum(omikujiDraws.length)}件`, omikujiDraws.length > 0 ? 'badge-info' : 'badge-neutral')}</h2>
            <div class="small muted">誤検知や年越しなどで引き直せるようにしたい場合、ユーザー単位またはサーバー全員分をリセットできます</div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
            <input id="omikuji-reset-user-id" class="text-input mono" style="width:210px" type="text" placeholder="ユーザーIDで個別リセット">
            <button id="omikuji-reset-user-btn" class="secondary-btn btn-sm" type="button">IDでリセット</button>
            <button id="omikuji-reset-all-btn" class="danger-btn btn-sm" type="button"${omikujiDraws.length === 0 ? ' disabled' : ''}>このサーバー全員をリセット</button>
          </div>
        </div>
        ${omikujiDraws.length > 0
          ? `<div class="filter-bar">
              <input id="omikuji-filter-q" class="text-input" type="search" placeholder="ユーザー名・ID・運勢（大吉/末吉など）で絞り込み…">
            </div>`
          : ''}
        <div class="panel-body flush">
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>ユーザー</th><th>おみくじ結果（原文）</th><th>引いた日時</th><th>操作</th></tr></thead>
              <tbody id="omikuji-draws-tbody"></tbody>
            </table>
          </div>
        </div>
      </section>

      <section class="panel">
        <div class="panel-header">
          <h2 class="panel-title">サーバータグ監視ルール（guild_server_tag_rules）</h2>
          <span class="small muted">BOT 未加入サーバーのタグも Discord API 経由で検知・ランダム遅延でロール付与または通知</span>
        </div>
        <div class="panel-body">
          <div id="tagrule-edit-banner" class="edit-banner hidden">
            <span id="tagrule-edit-label">ルールを編集中</span>
            <button id="cancel-tagrule-edit-btn" class="secondary-btn btn-sm" type="button">編集をキャンセル</button>
          </div>
          <div class="form-grid" style="margin-bottom:14px;padding-bottom:14px;border-bottom:1px solid var(--border)">
            <div class="field-group">
              <label class="field-label" for="tagrule-match-type">照合方式</label>
              <select id="tagrule-match-type" class="select-input">
                <option value="guild_id">サーバーID一致 (guild_id)</option>
                <option value="tag_text">タグ文字列一致 (tag_text)</option>
              </select>
            </div>
            <div class="field-group">
              <label class="field-label" for="tagrule-match-value">対象サーバーID / タグ文字列</label>
              <input id="tagrule-match-value" class="text-input mono" type="text" placeholder="例: 123456789012345678">
            </div>
            <div class="field-group">
              <label class="field-label" for="tagrule-action">検知時アクション</label>
              <select id="tagrule-action" class="select-input">
                <option value="role">ランダム遅延後にロール付与 (role)</option>
                <option value="alert">要注意記録＋通知のみ (alert)</option>
              </select>
            </div>
            <div class="field-group">
              <label class="field-label" for="tagrule-role-id">付与ロールID（role時）</label>
              <input id="tagrule-role-id" class="text-input mono" type="text" placeholder="15〜22桁のロールID">
            </div>
            <div class="field-group">
              <span class="field-label">遅延 最小〜最大（秒）</span>
              <div class="range-inputs">
                <input id="tagrule-delay-min" class="text-input mono" type="number" min="0" max="86400" value="30" aria-label="最小遅延秒数">
                <span class="muted">〜</span>
                <input id="tagrule-delay-max" class="text-input mono" type="number" min="0" max="86400" value="300" aria-label="最大遅延秒数">
              </div>
            </div>
            <div class="field-group">
              <label class="field-label" for="tagrule-note">メモ（任意）</label>
              <input id="tagrule-note" class="text-input" type="text" maxlength="200" placeholder="荒らし拠点タグ等">
            </div>
            <div class="field-group">
              <button id="add-tagrule-btn" class="primary-btn" type="button" style="width:100%">ルールを追加 / 更新</button>
            </div>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>ID</th><th>照合条件</th><th>アクション / ロールID</th><th>ランダム遅延</th><th>メモ</th><th>有効</th><th>操作</th></tr></thead>
              <tbody>
                ${(data.serverTagRules || []).map(r => `
                  <tr>
                    <td class="mono small">#${escapeHtml(r.id)}</td>
                    <td>${r.matchType === 'guild_id' ? badge('サーバーID', 'badge-info') : badge('タグ文字列', 'badge-warn')} <span class="mono">${escapeHtml(r.matchValue)}</span></td>
                    <td>${r.action === 'role' ? `${badge('ロール付与', 'badge-danger')} <span class="mono small">${escapeHtml(r.roleId || '')}</span>` : badge('通知のみ', 'badge-neutral')}</td>
                    <td class="mono small">${r.action === 'role' ? `${escapeHtml(r.delayMinSec)}〜${escapeHtml(r.delayMaxSec)}秒` : '即時'}</td>
                    <td class="small muted">${escapeHtml(r.note || '—')}</td>
                    <td>
                      <label class="switch">
                        <input type="checkbox" data-toggle-tagrule="${escapeHtml(r.id)}"${r.enabled ? ' checked' : ''}>
                        <span class="switch-slider"></span>
                      </label>
                    </td>
                    <td>
                      <div class="action-group">
                        <button class="secondary-btn btn-sm" type="button" data-edit-tagrule="${escapeHtml(r.id)}">編集</button>
                        <button class="danger-btn btn-sm" type="button" data-delete-tagrule="${escapeHtml(r.id)}">削除</button>
                      </div>
                    </td>
                  </tr>`).join('') || '<tr><td colspan="7"><div class="empty-state">このサーバーのサーバータグ監視ルールはまだ登録されていません</div></td></tr>'}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      ${(() => {
        const tb = data.tokenBombSettings || {
          enabled: true,
          action: 'delete_timeout',
          roleId: '',
          timeoutSec: 86400,
          burstThreshold: 3,
          burstWindowSec: 60,
          burstAction: 'timeout',
          pauseInvitesOnBurst: true,
          scanAttachments: true,
          automodRuleId: null
        }
        return `
      <section class="panel">
        <div class="panel-header">
          <h2 class="panel-title">トークン爆撃荒らし対策（guild_security_settings.token_*）</h2>
          <div style="display:flex;gap:8px;align-items:center">
            ${tb.automodRuleId ? badge(`AutoMod連携済 #${tb.automodRuleId}`, 'badge-ok') : badge('AutoMod未設定 (/altcheck tokenguard automod)', 'badge-warn')}
            <button id="save-token-bomb-btn" class="primary-btn btn-sm" type="button">トークン対策を保存</button>
          </div>
        </div>
        <div class="panel-body">
          <p class="small muted" style="margin-top:0;margin-bottom:12px">Discord 認証トークンの大量投下によるサーバー凍結荒らしを即時削除・タイムアウト／処罰ロール・バースト時の招待自動停止で防御します（誤検知対策のため自動BAN・Kickなし／生トークンはログ・DB へ一切保存しません）。</p>
          <div class="form-grid" style="margin-bottom:12px">
            <div class="field-group">
              <label class="field-label" for="tb-action">検知時アクション</label>
              <select id="tb-action" class="select-input">
                <option value="delete_only"${tb.action === 'delete_only' ? ' selected' : ''}>即時削除＋通知のみ (delete_only)</option>
                <option value="delete_timeout"${tb.action === 'delete_timeout' ? ' selected' : ''}>即時削除＋タイムアウト (delete_timeout)</option>
                <option value="delete_role"${tb.action === 'delete_role' ? ' selected' : ''}>即時削除＋処罰ロール付与 (delete_role)</option>
              </select>
            </div>
            <div class="field-group">
              <label class="field-label" for="tb-role-id">処罰ロールID（delete_role時）</label>
              <input id="tb-role-id" class="text-input mono" type="text" value="${escapeHtml(tb.roleId || '')}" placeholder="15〜22桁のロールID">
            </div>
            <div class="field-group">
              <label class="field-label" for="tb-timeout-sec">タイムアウト秒数（60〜2419200）</label>
              <input id="tb-timeout-sec" class="text-input mono" type="number" min="60" max="2419200" value="${escapeHtml(tb.timeoutSec)}">
            </div>
            <div class="field-group">
              <label class="field-label" for="tb-burst-threshold">バースト判定件数（2〜50）</label>
              <input id="tb-burst-threshold" class="text-input mono" type="number" min="2" max="50" value="${escapeHtml(tb.burstThreshold)}">
            </div>
            <div class="field-group">
              <label class="field-label" for="tb-burst-window">バースト時間窓（10〜3600秒）</label>
              <input id="tb-burst-window" class="text-input mono" type="number" min="10" max="3600" value="${escapeHtml(tb.burstWindowSec)}">
            </div>
            <div class="field-group">
              <label class="field-label" for="tb-burst-action">バースト時の処置昇格</label>
              <select id="tb-burst-action" class="select-input">
                <option value="none"${tb.burstAction === 'none' ? ' selected' : ''}>昇格なし (none)</option>
                <option value="timeout"${tb.burstAction === 'timeout' ? ' selected' : ''}>タイムアウトへ昇格 (timeout)</option>
              </select>
            </div>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:16px">
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input id="tb-enabled" type="checkbox"${tb.enabled ? ' checked' : ''}> <span>リアルタイム監視を有効化</span></label>
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input id="tb-pause-invites" type="checkbox"${tb.pauseInvitesOnBurst ? ' checked' : ''}> <span>バースト時に招待・DMを1時間自動停止</span></label>
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input id="tb-scan-attachments" type="checkbox"${tb.scanAttachments ? ' checked' : ''}> <span>テキスト添付ファイルも検査</span></label>
          </div>
        </div>
      </section>`
      })()}

      ${(() => {
        const sh = data.securityShieldSettings || {
          dangerousAttachmentEnabled: true,
          externalAppGuardEnabled: true,
          externalAppThreshold: 3,
          externalAppWindowSec: 15,
          editTrapAlertEnabled: true,
          editTrapMinAgeSec: 300,
          threadPollGuardEnabled: true,
          threadPollThreshold: 4,
          threadPollWindowSec: 30,
          timeoutSec: 3600,
          aiModEnabled: true,
          aiModScanImages: true,
          aiModAction: 'alert_only',
          aiModThreshold: 75,
          aiModDailyCap: 500
        }
        return `
      <section class="panel">
        <div class="panel-header">
          <h2 class="panel-title">荒らし防御シールド＆Gemini 判定用AI（guild_security_settings）</h2>
          <div style="display:flex;gap:8px;align-items:center">
            ${sh.aiModEnabled ? badge(`Gemini判定AI ON (${sh.aiModThreshold}%)`, 'badge-ok') : badge('Gemini判定AI OFF', 'badge-neutral')}
            <button id="save-security-shield-btn" class="primary-btn btn-sm" type="button">防御シールドを保存</button>
          </div>
        </div>
        <div class="panel-body">
          <p class="small muted" style="margin-top:0;margin-bottom:12px">Wick や Discord 公式機能でカバーできない死角（ユーザー導入型外部アプリ連投・危険実行ファイル添付・過去編集罠・スレッド/投票フラッド）と、Gemini 判定用AI（<code>gemini-decision-1</code>）によるテキスト＋画像アウト判定をサーバー別に制御します（自動BAN・Kickなし／権限監査は <code>/altcheck audit</code>）。</p>
          <div style="display:flex;flex-wrap:wrap;gap:14px;margin-bottom:14px">
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input id="sh-dangerous-files" type="checkbox"${sh.dangerousAttachmentEnabled ? ' checked' : ''}> <span>危険実行ファイル添付削除（.exe/.scr/.bat等）</span></label>
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input id="sh-external-app" type="checkbox"${sh.externalAppGuardEnabled ? ' checked' : ''}> <span>ユーザー導入型外部アプリ連投防御（Wick貫通対策）</span></label>
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input id="sh-edit-trap" type="checkbox"${sh.editTrapAlertEnabled ? ' checked' : ''}> <span>過去編集罠（Edit-to-Ban・Gemini AI精査付）アラート</span></label>
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input id="sh-thread-poll" type="checkbox"${sh.threadPollGuardEnabled ? ' checked' : ''}> <span>スレッド・フォーラム・投票フラッド防御</span></label>
          </div>
          <div class="form-grid" style="margin-bottom:14px">
            <div class="field-group">
              <label class="field-label" for="sh-timeout-sec">タイムアウト秒数</label>
              <input id="sh-timeout-sec" class="text-input mono" type="number" min="60" max="2419200" value="${escapeHtml(sh.timeoutSec)}">
            </div>
            <div class="field-group">
              <span class="field-label">外部アプリ連投 (件数 / 秒)</span>
              <div class="range-inputs">
                <input id="sh-ext-threshold" class="text-input mono" type="number" min="2" max="20" value="${escapeHtml(sh.externalAppThreshold)}" aria-label="外部アプリ連投件数">
                <input id="sh-ext-window" class="text-input mono" type="number" min="5" max="300" value="${escapeHtml(sh.externalAppWindowSec)}" aria-label="外部アプリ連投時間窓秒">
              </div>
            </div>
            <div class="field-group">
              <span class="field-label">スレッド/投票 (件数 / 秒)</span>
              <div class="range-inputs">
                <input id="sh-tp-threshold" class="text-input mono" type="number" min="2" max="30" value="${escapeHtml(sh.threadPollThreshold)}" aria-label="スレッド/投票フラッド件数">
                <input id="sh-tp-window" class="text-input mono" type="number" min="5" max="300" value="${escapeHtml(sh.threadPollWindowSec)}" aria-label="スレッド/投票フラッド時間窓秒">
              </div>
            </div>
            <div class="field-group">
              <label class="field-label" for="sh-edit-age">編集罠 最小経過秒</label>
              <input id="sh-edit-age" class="text-input mono" type="number" min="30" max="86400" value="${escapeHtml(sh.editTrapMinAgeSec)}">
            </div>
          </div>
          <div style="padding-top:12px;border-top:1px solid var(--border)">
            <div style="display:flex;align-items:center;gap:14px;margin-bottom:10px;flex-wrap:wrap">
              <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input id="sh-ai-mod" type="checkbox"${sh.aiModEnabled ? ' checked' : ''}> <strong>Gemini 判定用AI（gemini-decision-1）自動アウト判定を有効化</strong></label>
              <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input id="sh-ai-images" type="checkbox"${sh.aiModScanImages ? ' checked' : ''}> <span>添付画像も判定（マルチモーダル）</span></label>
            </div>
            <div class="form-grid">
              <div class="field-group">
                <label class="field-label" for="sh-ai-action">AIアウト検知時の処置</label>
                <select id="sh-ai-action" class="select-input">
                  <option value="alert_only"${sh.aiModAction === 'alert_only' ? ' selected' : ''}>モデレーター通知のみ（推奨）</option>
                  <option value="delete_alert"${sh.aiModAction === 'delete_alert' ? ' selected' : ''}>高確信度のみ即時削除＋通知</option>
                  <option value="delete_timeout"${sh.aiModAction === 'delete_timeout' ? ' selected' : ''}>高確信度のみ即時削除＋タイムアウト</option>
                </select>
              </div>
              <div class="field-group">
                <label class="field-label" for="sh-ai-threshold">違反しきい値％（50〜99）</label>
                <input id="sh-ai-threshold" class="text-input mono" type="number" min="50" max="99" value="${escapeHtml(sh.aiModThreshold)}">
              </div>
              <div class="field-group">
                <label class="field-label" for="sh-ai-cap">1日の上限回数（0=無制限）</label>
                <input id="sh-ai-cap" class="text-input mono" type="number" min="0" max="10000" value="${escapeHtml(sh.aiModDailyCap)}">
              </div>
            </div>
          </div>
        </div>
      </section>`
      })()}

      <section class="panel">
        <div class="panel-header">
          <h2 class="panel-title">監査ログ出力先チャンネル（guild_event_logs）</h2>
          <button id="clear-event-logs-btn" class="danger-btn btn-sm" type="button">すべての出力先を解除</button>
        </div>
        <div class="panel-body">
          <div style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:14px;padding-bottom:14px;border-bottom:1px solid var(--border)">
            <select id="preset-select" class="select-input" style="max-width:190px">
              ${Object.keys(meta.presetEventMap).map(k => `<option value="${escapeHtml(k)}">プリセット: ${escapeHtml(k)}</option>`).join('')}
            </select>
            <input id="preset-channel-id" class="text-input mono" style="max-width:250px" type="text" placeholder="出力先チャンネルID（空欄で解除）" list="guild-channel-datalist">
            <datalist id="guild-channel-datalist">
              ${channels.map(c => `<option value="${escapeHtml(c.id)}">#${escapeHtml(c.name || c.id)}</option>`).join('')}
            </datalist>
            <button id="apply-preset-btn" class="secondary-btn" type="button">プリセットを一括適用</button>
          </div>
          <div class="event-grid">
            ${meta.allEvents.map(ev => `
              <div class="event-row">
                <span class="event-name" title="${escapeHtml(meta.eventHelp[ev] || '')}">${escapeHtml(ev)}</span>
                <select class="select-input" data-event-select="${escapeHtml(ev)}">${channelOptions(data.eventLogs[ev] || '')}</select>
              </div>`).join('')}
          </div>
        </div>
      </section>

      <section class="panel">
        <div class="panel-header">
          <h2 class="panel-title">監査除外チャンネル（discord_channels）</h2>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <input id="add-ignore-channel-id" class="text-input mono" style="width:220px" type="text" placeholder="チャンネルIDを入力して除外追加">
            <button id="add-ignore-channel-btn" class="secondary-btn btn-sm" type="button">除外追加</button>
            <button id="clear-ignored-btn" class="danger-btn btn-sm" type="button">すべて解除</button>
          </div>
        </div>
        <div class="panel-body flush">
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>チャンネル</th><th>ID</th><th>過去ログ読込</th><th>監査除外</th></tr></thead>
              <tbody>
                ${channels.map(c => `
                  <tr>
                    <td>#${escapeHtml(c.name || c.id)}</td>
                    <td class="mono small muted">${escapeHtml(c.id)}</td>
                    <td class="mono small">${fmtNum(c.msg_read_count)}件 ${c.msg_done ? badge('完了', 'badge-ok') : ''}</td>
                    <td>
                      <label class="switch">
                        <input type="checkbox" data-ignore-channel="${escapeHtml(c.id)}"${c.ignored ? ' checked' : ''}>
                        <span class="switch-slider"></span>
                      </label>
                    </td>
                  </tr>`).join('') || '<tr><td colspan="4"><div class="empty-state">記録されているチャンネルがありません</div></td></tr>'}
              </tbody>
            </table>
          </div>
        </div>
      </section>
    `

    if ($('settings-guild-picker')) {
      $('settings-guild-picker').addEventListener('change', e => {
        state.settingsGuildId = e.target.value
        renderSettings(root)
      })
    }

    // Save / Reset AI tasks
    root.querySelectorAll('[data-save-task]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const task = btn.dataset.saveTask
        const card = btn.closest('[data-ai-task]')
        const body = {
          model: card.querySelector('[data-task-field="model"]').value || null,
          thinking: card.querySelector('[data-task-field="thinking"]').value || null,
          tier: card.querySelector('[data-task-field="tier"]').value || null
        }
        try {
          await api(`/api/guilds/${encodeURIComponent(targetGuild)}/ai-models/${encodeURIComponent(task)}`, { method: 'PUT', body })
          toast(`AIタスク「${task}」を保存しました`, 'ok')
          await loadGuilds()
          renderSettings(root)
        } catch (e) {
          toast(`保存失敗: ${e.message}`, 'error')
        }
      })
    })
    root.querySelectorAll('[data-reset-task]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const task = btn.dataset.resetTask
        try {
          await api(`/api/guilds/${encodeURIComponent(targetGuild)}/ai-models/${encodeURIComponent(task)}`, { method: 'PUT', body: { reset: true } })
          toast(`AIタスク「${task}」を既定に戻しました`, 'ok')
          await loadGuilds()
          renderSettings(root)
        } catch (e) {
          toast(`リセット失敗: ${e.message}`, 'error')
        }
      })
    })

    // Save guild settings
    $('save-guild-settings-btn').addEventListener('click', async () => {
      const parseTri = id => {
        const v = $(id).value
        return v === '' ? null : v === 'true'
      }
      const parseIntOrNull = id => {
        const v = $(id).value.trim()
        return v === '' ? null : Number(v)
      }
      const body = {
        altDetection: $('set-alt-detection').checked,
        streamerPersona: $('set-streamer-persona').checked,
        logBots: $('set-log-bots').checked,
        youtubeLiveEvents: $('set-yt-events').checked,
        debugFooter: $('set-debug-footer').checked,
        congestionFastReply: $('set-congestion-fast-reply').checked,
        replyLength: $('set-reply-length').value || null,
        safetyFilter: parseTri('set-safety-filter'),
        uncensoredR18: parseTri('set-uncensored-r18'),
        embedMessages: parseTri('set-embed-messages'),
        embedEmojis: parseTri('set-embed-emojis'),
        tokenLimits: {
          unlimited: $('set-token-unlimited').checked,
          '5h': parseIntOrNull('set-limit-5h'),
          week: parseIntOrNull('set-limit-week'),
          flexAt: parseIntOrNull('set-limit-flex')
        }
      }
      try {
        await api(`/api/guilds/${encodeURIComponent(targetGuild)}/settings`, { method: 'PATCH', body })
        toast('サーバー設定を保存しました（全ワーカーへ即時反映）', 'ok')
        await loadGuilds()
        renderSettings(root)
      } catch (e) {
        toast(`保存失敗: ${e.message}`, 'error')
      }
    })

    // Server Tag watch rules
    const normalizeSnowflake = raw => {
      const ascii = String(raw ?? '').trim().replace(/[０-９]/g, c => String.fromCharCode(c.charCodeAt(0) - 0xFEE0))
      const mention = ascii.match(/^<@(?:&|!)?(\d{15,22})>$/)
      return mention ? mention[1] : ascii
    }

    let editingTagRuleId = null
    const syncTagRuleForm = () => {
      const isRole = $('tagrule-action').value === 'role'
      $('tagrule-role-id').disabled = !isRole
      $('tagrule-delay-min').disabled = !isRole
      $('tagrule-delay-max').disabled = !isRole
      $('tagrule-role-id').placeholder = isRole ? '15〜22桁のロールID' : '通知のみのため入力不要'
      $('tagrule-match-value').placeholder = $('tagrule-match-type').value === 'guild_id'
        ? '例: 123456789012345678'
        : '例: ABCD（大文字小文字無視）'
    }
    const resetTagRuleForm = () => {
      editingTagRuleId = null
      $('tagrule-edit-banner').classList.add('hidden')
      $('tagrule-match-type').value = 'guild_id'
      $('tagrule-match-value').value = ''
      $('tagrule-action').value = 'role'
      $('tagrule-role-id').value = ''
      $('tagrule-delay-min').value = '30'
      $('tagrule-delay-max').value = '300'
      $('tagrule-note').value = ''
      $('add-tagrule-btn').textContent = 'ルールを追加 / 更新'
      syncTagRuleForm()
    }
    $('tagrule-action').addEventListener('change', syncTagRuleForm)
    $('tagrule-match-type').addEventListener('change', syncTagRuleForm)
    $('cancel-tagrule-edit-btn').addEventListener('click', resetTagRuleForm)
    syncTagRuleForm()

    const parseNumInput = (id, fallback) => {
      const raw = String($(id)?.value ?? '').trim()
      return raw === '' ? fallback : Number(raw)
    }

    $('add-tagrule-btn').addEventListener('click', async () => {
      const matchType = $('tagrule-match-type').value
      const action = $('tagrule-action').value
      const rawMatchValue = $('tagrule-match-value').value.trim()
      const body = {
        matchType,
        matchValue: matchType === 'guild_id' ? normalizeSnowflake(rawMatchValue) : rawMatchValue,
        action,
        roleId: action === 'role' ? normalizeSnowflake($('tagrule-role-id').value) : null,
        delayMinSec: parseNumInput('tagrule-delay-min', 0),
        delayMaxSec: parseNumInput('tagrule-delay-max', 0),
        note: $('tagrule-note').value.trim() || null
      }
      try {
        if (editingTagRuleId !== null) {
          await api(`/api/guilds/${encodeURIComponent(targetGuild)}/tag-rules/${encodeURIComponent(editingTagRuleId)}`, { method: 'PATCH', body })
          toast(`サーバータグ監視ルール #${editingTagRuleId} を更新しました（全ワーカーへ即時反映）`, 'ok')
        } else {
          await api(`/api/guilds/${encodeURIComponent(targetGuild)}/tag-rules`, { method: 'POST', body })
          toast('サーバータグ監視ルールを保存しました（全ワーカーへ即時反映）', 'ok')
        }
        renderSettings(root)
      } catch (e) {
        toast(`保存失敗: ${e.message}`, 'error')
      }
    })

    const tagRulesById = new Map((data.serverTagRules || []).map(r => [String(r.id), r]))
    root.querySelectorAll('[data-edit-tagrule]').forEach(btn => {
      btn.addEventListener('click', () => {
        const rule = tagRulesById.get(String(btn.dataset.editTagrule))
        if (!rule) return
        editingTagRuleId = rule.id
        $('tagrule-match-type').value = rule.matchType || 'guild_id'
        $('tagrule-match-value').value = rule.matchValue || ''
        $('tagrule-action').value = rule.action || 'role'
        $('tagrule-role-id').value = rule.roleId || ''
        $('tagrule-delay-min').value = String(rule.delayMinSec ?? 30)
        $('tagrule-delay-max').value = String(rule.delayMaxSec ?? 300)
        $('tagrule-note').value = rule.note || ''
        $('tagrule-edit-label').textContent = `ルール #${rule.id} を編集中（値を変更して「ルール #${rule.id} を更新」を押してください）`
        $('tagrule-edit-banner').classList.remove('hidden')
        $('add-tagrule-btn').textContent = `ルール #${rule.id} を更新`
        syncTagRuleForm()
        $('tagrule-edit-banner').scrollIntoView({ behavior: 'smooth', block: 'nearest' })
        $('tagrule-match-value').focus()
      })
    })

    root.querySelectorAll('[data-toggle-tagrule]').forEach(cb => {
      cb.addEventListener('change', async () => {
        const ruleId = cb.dataset.toggleTagrule
        try {
          await api(`/api/guilds/${encodeURIComponent(targetGuild)}/tag-rules/${encodeURIComponent(ruleId)}`, {
            method: 'PATCH',
            body: { enabled: cb.checked }
          })
          toast(cb.checked ? `ルール #${ruleId} を有効化しました` : `ルール #${ruleId} を無効化しました`, 'ok')
        } catch (e) {
          cb.checked = !cb.checked
          toast(`更新失敗: ${e.message}`, 'error')
        }
      })
    })

    root.querySelectorAll('[data-delete-tagrule]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const ruleId = btn.dataset.deleteTagrule
        if (!window.confirm(`サーバータグ監視ルール #${ruleId} を削除しますか？`)) return
        try {
          await api(`/api/guilds/${encodeURIComponent(targetGuild)}/tag-rules/${encodeURIComponent(ruleId)}`, { method: 'DELETE' })
          toast(`ルール #${ruleId} を削除しました`, 'ok')
          renderSettings(root)
        } catch (e) {
          toast(`削除失敗: ${e.message}`, 'error')
        }
      })
    })

    // Token Bombing Guard settings
    const syncTokenBombForm = () => {
      const isRole = $('tb-action').value === 'delete_role'
      $('tb-role-id').placeholder = isRole ? '必須: 15〜22桁のロールID' : '任意: delete_role 選択時に使用'
    }
    $('tb-action').addEventListener('change', syncTokenBombForm)
    syncTokenBombForm()

    $('save-token-bomb-btn').addEventListener('click', async () => {
      const action = $('tb-action').value
      const roleVal = normalizeSnowflake($('tb-role-id').value)
      const body = {
        enabled: $('tb-enabled').checked,
        action,
        roleId: action === 'delete_role' ? roleVal : (roleVal || null),
        timeoutSec: parseNumInput('tb-timeout-sec', 86400),
        burstThreshold: parseNumInput('tb-burst-threshold', 3),
        burstWindowSec: parseNumInput('tb-burst-window', 60),
        burstAction: $('tb-burst-action').value,
        pauseInvitesOnBurst: $('tb-pause-invites').checked,
        scanAttachments: $('tb-scan-attachments').checked
      }
      try {
        await api(`/api/guilds/${encodeURIComponent(targetGuild)}/token-bomb-settings`, { method: 'PATCH', body })
        toast('トークン爆撃荒らし対策の設定を保存しました（全ワーカーへ即時反映）', 'ok')
        renderSettings(root)
      } catch (e) {
        toast(`保存失敗: ${e.message}`, 'error')
      }
    })

    // Security Shield & Gemini Decision AI settings
    $('save-security-shield-btn').addEventListener('click', async () => {
      const body = {
        dangerousAttachmentEnabled: $('sh-dangerous-files').checked,
        externalAppGuardEnabled: $('sh-external-app').checked,
        externalAppThreshold: parseNumInput('sh-ext-threshold', 3),
        externalAppWindowSec: parseNumInput('sh-ext-window', 15),
        editTrapAlertEnabled: $('sh-edit-trap').checked,
        editTrapMinAgeSec: parseNumInput('sh-edit-age', 300),
        threadPollGuardEnabled: $('sh-thread-poll').checked,
        threadPollThreshold: parseNumInput('sh-tp-threshold', 4),
        threadPollWindowSec: parseNumInput('sh-tp-window', 30),
        timeoutSec: parseNumInput('sh-timeout-sec', 3600),
        aiModEnabled: $('sh-ai-mod').checked,
        aiModScanImages: $('sh-ai-images').checked,
        aiModAction: $('sh-ai-action').value,
        aiModThreshold: parseNumInput('sh-ai-threshold', 75),
        aiModDailyCap: parseNumInput('sh-ai-cap', 500)
      }
      try {
        await api(`/api/guilds/${encodeURIComponent(targetGuild)}/security-shield`, { method: 'PATCH', body })
        toast('荒らし防御シールド・Gemini 判定AI設定を保存しました（全ワーカーへ即時反映）', 'ok')
        renderSettings(root)
      } catch (e) {
        toast(`保存失敗: ${e.message}`, 'error')
      }
    })

    // Event logs
    $('apply-preset-btn').addEventListener('click', async () => {
      const preset = $('preset-select').value
      const channelId = $('preset-channel-id').value.trim()
      try {
        await api(`/api/guilds/${encodeURIComponent(targetGuild)}/event-logs`, { method: 'PUT', body: { preset, channelId } })
        toast(`プリセット「${preset}」を適用しました`, 'ok')
        renderSettings(root)
      } catch (e) {
        toast(`適用失敗: ${e.message}`, 'error')
      }
    })
    $('clear-event-logs-btn').addEventListener('click', async () => {
      if (!window.confirm('このサーバーのすべての監査ログ出力先設定を解除しますか？')) return
      try {
        await api(`/api/guilds/${encodeURIComponent(targetGuild)}/event-logs`, { method: 'PUT', body: { clearAll: true } })
        toast('監査ログ出力先をすべて解除しました', 'ok')
        renderSettings(root)
      } catch (e) {
        toast(`解除失敗: ${e.message}`, 'error')
      }
    })
    root.querySelectorAll('[data-event-select]').forEach(sel => {
      sel.addEventListener('change', async () => {
        const ev = sel.dataset.eventSelect
        try {
          await api(`/api/guilds/${encodeURIComponent(targetGuild)}/event-logs`, { method: 'PUT', body: { events: [ev], channelId: sel.value } })
          toast(`${ev} の出力先を更新しました`, 'ok')
        } catch (e) {
          toast(`更新失敗: ${e.message}`, 'error')
        }
      })
    })

    // Ignored channels
    root.querySelectorAll('[data-ignore-channel]').forEach(cb => {
      cb.addEventListener('change', async () => {
        try {
          await api(`/api/guilds/${encodeURIComponent(targetGuild)}/ignored-channels`, {
            method: 'POST',
            body: { channelId: cb.dataset.ignoreChannel, ignored: cb.checked }
          })
          toast(cb.checked ? '除外チャンネルに追加しました' : '除外を解除しました', 'ok')
        } catch (e) {
          cb.checked = !cb.checked
          toast(`更新失敗: ${e.message}`, 'error')
        }
      })
    })
    $('add-ignore-channel-btn').addEventListener('click', async () => {
      const channelId = $('add-ignore-channel-id').value.trim()
      if (!channelId) return
      try {
        await api(`/api/guilds/${encodeURIComponent(targetGuild)}/ignored-channels`, { method: 'POST', body: { channelId, ignored: true } })
        toast('除外チャンネルを追加しました', 'ok')
        renderSettings(root)
      } catch (e) {
        toast(`追加失敗: ${e.message}`, 'error')
      }
    })
    $('clear-ignored-btn').addEventListener('click', async () => {
      if (!window.confirm('すべての除外チャンネル設定を解除しますか？')) return
      try {
        await api(`/api/guilds/${encodeURIComponent(targetGuild)}/ignored-channels`, { method: 'POST', body: { clearAll: true } })
        toast('除外チャンネルをすべて解除しました', 'ok')
        renderSettings(root)
      } catch (e) {
        toast(`解除失敗: ${e.message}`, 'error')
      }
    })

    // Omikuji draws management & reset
    const omikujiTbody = $('omikuji-draws-tbody')
    const confirmResetOmikujiUser = (userId, label = '') => {
      const cleanUid = String(userId || '').trim()
      if (!/^\d{15,25}$/.test(cleanUid)) {
        toast('有効なユーザーID（15〜25桁の数字）を入力してください', 'warn')
        return
      }
      const display = label ? `${label} (${cleanUid})` : cleanUid
      openConfirmModal({
        title: 'おみくじ履歴のリセットを確認',
        subtitle: `${data.guild?.name || targetGuild} · ${display}`,
        bodyHtml: `<div class="modal-warning-box"><strong>${escapeHtml(display)}</strong> のおみくじ履歴をリセットします。このユーザーはこのサーバーでもう一度おみくじを引けるようになります。</div>`,
        confirmLabel: 'このユーザーをリセット',
        onConfirm: async () => {
          await api(`/api/guilds/${encodeURIComponent(targetGuild)}/omikuji/${encodeURIComponent(cleanUid)}`, { method: 'DELETE' })
          toast(`${display} のおみくじ履歴をリセットしました`, 'ok')
          await renderSettings(root)
        }
      })
    }

    const renderOmikujiRows = (query = '') => {
      if (!omikujiTbody) return
      const q = String(query || '').trim().toLowerCase()
      const filtered = q
        ? omikujiDraws.filter(d => {
          const hay = [d.user_id, d.username, d.global_name, d.nick, d.result].filter(Boolean).join(' ').toLowerCase()
          return hay.includes(q)
        })
        : omikujiDraws

      if (!filtered.length) {
        omikujiTbody.innerHTML = `<tr><td colspan="4"><div class="empty-state">${omikujiDraws.length ? '条件に一致するおみくじ履歴がありません' : 'このサーバーでおみくじを引いた履歴はまだありません'}</div></td></tr>`
        return
      }

      omikujiTbody.innerHTML = filtered.map(d => {
        const name = userDisplayName(d)
        const jumpUrl = safeUrl(d.message_url)
        const cleanResult = String(d.result || '').replace(/\*\*/g, '').trim()
        return `
          <tr>
            <td>${discordAuthorHtml(d, { size: 'md' })}</td>
            <td style="max-width:440px"><div class="msg-text small">${escapeHtml(cleanResult || '—')}</div></td>
            <td class="mono small muted">${fmtDate(d.drawn_at)}</td>
            <td>
              <div class="row-actions">
                ${jumpUrl ? `<a class="ghost-btn btn-sm" href="${escapeHtml(jumpUrl)}" target="_blank" rel="noopener noreferrer">開く</a>` : ''}
                <button class="danger-btn btn-sm" type="button" data-reset-omikuji-user="${escapeHtml(d.user_id)}" data-reset-omikuji-name="${escapeHtml(name)}">リセット</button>
              </div>
            </td>
          </tr>`
      }).join('')

      omikujiTbody.querySelectorAll('[data-reset-omikuji-user]').forEach(btn => {
        btn.addEventListener('click', () => {
          confirmResetOmikujiUser(btn.dataset.resetOmikujiUser, btn.dataset.resetOmikujiName)
        })
      })
    }

    renderOmikujiRows('')

    if ($('omikuji-filter-q')) {
      $('omikuji-filter-q').addEventListener('input', e => renderOmikujiRows(e.target.value))
    }

    if ($('omikuji-reset-user-btn')) {
      $('omikuji-reset-user-btn').addEventListener('click', () => {
        const uid = normalizeSnowflake($('omikuji-reset-user-id').value)
        confirmResetOmikujiUser(uid)
      })
    }

    if ($('omikuji-reset-all-btn')) {
      $('omikuji-reset-all-btn').addEventListener('click', () => {
        if (!omikujiDraws.length) return
        openConfirmModal({
          title: 'サーバー全員のおみくじリセットを確認',
          subtitle: `${data.guild?.name || targetGuild} · 全 ${fmtNum(omikujiDraws.length)} 件`,
          bodyHtml: `<div class="modal-warning-box"><strong>このサーバーの ${fmtNum(omikujiDraws.length)} 人分のおみくじ履歴をすべて削除します。</strong> リセット後、すべてのメンバーがもう一度おみくじを引けるようになります。</div>`,
          confirmLabel: `${fmtNum(omikujiDraws.length)}件をすべてリセット`,
          onConfirm: async () => {
            const res = await api(`/api/guilds/${encodeURIComponent(targetGuild)}/omikuji`, { method: 'DELETE' })
            toast(`おみくじ履歴を ${fmtNum(res.deletedCount ?? omikujiDraws.length)} 件リセットしました`, 'ok')
            await renderSettings(root)
          }
        })
      })
    }
  }

  // ==================== SHARED HELPERS ====================
  function renderPagination (total, limit, offset, key, { hasMore = null, totalExact = true } = {}) {
    const start = total === 0 || offset >= total ? 0 : offset + 1
    const end = start === 0 ? 0 : Math.min(total, offset + limit)
    const hasPrev = offset > 0
    const hasNext = hasMore !== null ? Boolean(hasMore) : (offset + limit < total)
    const summaryText = totalExact
      ? `${fmtNum(start)}–${fmtNum(end)} / 全 ${fmtNum(total)} 件`
      : (start === 0 ? '0 件' : `${fmtNum(start)}–${fmtNum(end)} 件${hasNext ? '（さらにあり）' : ''}`)
    return `
      <div class="pagination-bar">
        <span class="mono">${summaryText}</span>
        <div class="pagination-btns">
          <button class="secondary-btn btn-sm" type="button" data-page-prev="${key}" data-offset="${Math.max(0, offset - limit)}"${hasPrev ? '' : ' disabled'}>前へ</button>
          <button class="secondary-btn btn-sm" type="button" data-page-next="${key}" data-offset="${offset + limit}"${hasNext ? '' : ' disabled'}>次へ</button>
        </div>
      </div>`
  }

  function bindPagination (root, key, onMove) {
    const prev = root.querySelector(`[data-page-prev="${key}"]`)
    const next = root.querySelector(`[data-page-next="${key}"]`)
    if (prev) prev.addEventListener('click', () => onMove(Number(prev.dataset.offset)))
    if (next) next.addEventListener('click', () => onMove(Number(next.dataset.offset)))
  }

  function bindCommonClicks (container) {
    container.querySelectorAll('[data-open-alert]').forEach(el => {
      el.addEventListener('click', () => openAlertDrawer(Number(el.dataset.openAlert)))
    })
    container.querySelectorAll('[data-open-mention]').forEach(el => {
      el.addEventListener('click', () => openMentionDrawer(Number(el.dataset.openMention)))
    })
    container.querySelectorAll('[data-open-profile-user]').forEach(el => {
      el.addEventListener('click', () => openProfileDrawer(el.dataset.openProfileGuild, el.dataset.openProfileUser))
    })
    container.querySelectorAll('[data-go-route]').forEach(el => {
      el.addEventListener('click', () => navigate(el.dataset.goRoute))
    })
  }

  async function loadGuilds () {
    const res = await api('/api/guilds')
    state.guilds = res.items || []
    if (state.guildId && !state.guilds.some(g => g.id === state.guildId)) {
      state.guildId = ''
      localStorage.removeItem('rp_guild_id')
    }
    renderGuildSelector()
  }

  function isStatusFresh (st, maxAgeMs = 60000) {
    if (!st || typeof st !== 'object' || st.online === false) return false
    if (!st.ts) return true
    const age = Date.now() - Date.parse(st.ts)
    return Number.isFinite(age) && age <= maxAgeMs
  }

  function matchesCurrentGuild (ev) {
    if (!state.guildId) return true
    if (!ev || !ev.guildId || ev.guildId === 'global') return true
    return ev.guildId === state.guildId
  }

  function updateRealtimeIndicators () {
    const zDot = $('zenoh-dot')
    const zLabel = $('zenoh-label')
    const wDot = $('worker-dot')
    const wLabel = $('worker-label')
    const navDot = $('nav-live-dot')

    if (!state.live.enabled) {
      if (zDot) zDot.className = 'status-dot'
      if (zLabel) zLabel.textContent = 'Zenoh: 無効'
      if (navDot) navDot.className = 'live-nav-dot hidden'
      if (wDot) wDot.className = 'status-dot'
      if (wLabel) wLabel.textContent = 'Rust Worker: 無効'
      return
    }

    if (state.live.connected) {
      if (zDot) zDot.className = 'status-dot online'
      if (zLabel) zLabel.textContent = 'Zenoh: ライブ接続中'
      if (navDot) navDot.className = 'live-nav-dot online'
    } else {
      if (zDot) zDot.className = 'status-dot warn'
      if (zLabel) zLabel.textContent = 'Zenoh: 再接続待ち'
      if (navDot) navDot.className = 'live-nav-dot warn'
    }

    const workerOk = isStatusFresh(state.live.statuses.worker)
    if (wDot) wDot.className = workerOk ? 'status-dot online' : 'status-dot warn'
    if (wLabel) wLabel.textContent = workerOk ? 'Rust Worker: 稼働中' : 'Rust Worker: JSフォールバック'
  }

  function updateOverviewTicker () {
    const el = $('overview-live-ticker')
    if (!el) return
    const items = state.live.feed.filter(matchesCurrentGuild)
    if (!state.live.enabled) {
      el.innerHTML = `
        <div class="live-ticker-inner muted">
          <span>Zenoh リアルタイム配信は未設定です（<code>ZENOH_REST_URL</code> 未設定）</span>
          <button type="button" class="secondary-btn btn-sm live-ticker-btn" data-live-nav="live">司令室を見る</button>
        </div>
      `
    } else if (items.length > 0) {
      const latest = items[0]
      const [kindLabel, kindCls] = LIVE_KIND_LABEL[latest.kind] || [latest.kind || 'イベント', 'badge-neutral']
      const statusCls = state.live.connected ? 'badge-ok' : 'badge-warn'
      const statusText = state.live.connected ? 'LIVE' : '再接続中'
      el.innerHTML = `
        <div class="live-ticker-inner">
          <span class="badge ${statusCls}">${statusText}</span>
          ${badge(kindLabel, kindCls)}
          <strong class="live-ticker-title">${escapeHtml(latest.title || '')}</strong>
          <span class="muted live-ticker-time">${escapeHtml(fmtDate(latest.ts))}</span>
          <button type="button" class="secondary-btn btn-sm live-ticker-btn" data-live-nav="live">ライブ司令室へ</button>
        </div>
      `
    } else {
      const statusCls = state.live.connected ? 'badge-ok' : 'badge-warn'
      const statusText = state.live.connected ? 'LIVE' : '待機中'
      el.innerHTML = `
        <div class="live-ticker-inner">
          <span class="badge ${statusCls}">${statusText}</span>
          <span class="muted">Zenoh イベントストリーム接続済み — 新着イベントはここに即時表示されます</span>
          <button type="button" class="secondary-btn btn-sm live-ticker-btn" data-live-nav="live">ライブ司令室へ</button>
        </div>
      `
    }
    const navBtn = el.querySelector('[data-live-nav]')
    if (navBtn) navBtn.addEventListener('click', () => navigate('live'))
  }

  function formatMetaChips (meta) {
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return ''
    const chips = []
    for (const [k, v] of Object.entries(meta)) {
      if (v === null || v === undefined || v === '' || typeof v === 'object') continue
      chips.push(`<span class="live-meta-chip">${escapeHtml(k)}: ${escapeHtml(String(v))}</span>`)
      if (chips.length >= 6) break
    }
    return chips.join('')
  }

  function liveItemHtml (ev) {
    const [kindLabel, kindCls] = LIVE_KIND_LABEL[ev.kind] || [ev.kind || 'イベント', 'badge-neutral']
    const sevCls = ev.severity === 'high'
      ? 'sev-high'
      : ev.severity === 'warn'
        ? 'sev-warn'
        : ev.severity === 'ok'
          ? 'sev-ok'
          : 'sev-info'
    const guildObj = state.guilds.find(g => g.id === ev.guildId)
    const guildLabel = ev.guildId === 'global' ? '全体' : (guildObj?.name || ev.guildId || '不明')
    const metaHtml = formatMetaChips(ev.meta)
    let targetRoute = ''
    let targetLabel = ''
    if (ev.kind === 'alt-alert') {
      targetRoute = 'alerts'
      targetLabel = 'アラート確認'
    } else if (ev.kind === 'cross-ban') {
      targetRoute = 'bans'
      targetLabel = 'BAN一覧'
    } else if (ev.kind === 'ai-log') {
      targetRoute = 'mentions'
      targetLabel = 'AIログ'
    }

    return `
      <div class="live-item ${sevCls}">
        <div class="live-item-head">
          <div class="live-item-badges">
            ${badge(kindLabel, kindCls)}
            <span class="muted">${escapeHtml(guildLabel)}</span>
          </div>
          <span class="muted mono">${escapeHtml(fmtDate(ev.ts))}</span>
        </div>
        <div class="live-item-title">${escapeHtml(ev.title || kindLabel)}</div>
        ${ev.summary ? `<div class="live-item-summary">${escapeHtml(ev.summary)}</div>` : ''}
        <div class="live-item-foot">
          <div class="live-item-meta">${metaHtml}</div>
          ${targetRoute ? `<button type="button" class="ghost-btn btn-sm" data-live-route="${targetRoute}">${escapeHtml(targetLabel)}</button>` : ''}
        </div>
      </div>
    `
  }

  function updateLiveStatusSummary () {
    const el = $('live-status-summary')
    if (!el) return
    const worker = state.live.statuses.worker
    const bot = state.live.statuses.bot
    const workerOk = isStatusFresh(worker)
    const botOk = isStatusFresh(bot)
    el.innerHTML = `
      <div class="live-status-cards">
        <div class="kpi-card">
          <div class="kpi-label">Zenoh ブローカー</div>
          <div class="kpi-value ${state.live.enabled ? (state.live.connected ? 'live-val-ok' : 'live-val-warn') : 'muted'}">${state.live.enabled ? (state.live.connected ? '接続中' : '再接続待ち') : '無効'}</div>
          <div class="kpi-meta">Master SSE ストリーム (${state.live.paused ? '一時停止中' : '自動更新'})</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Rust 解析ワーカー</div>
          <div class="kpi-value ${state.live.enabled ? (workerOk ? 'live-val-ok' : 'live-val-warn') : 'muted'}">${state.live.enabled ? (workerOk ? 'オンライン' : 'オフライン') : '無効'}</div>
          <div class="kpi-meta">${workerOk ? `v${escapeHtml(worker?.version || '0.1.0')} / threads=${escapeHtml(String(worker?.threads ?? '—'))}` : 'JS フォールバックで継続'}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Discord Bot ハートビート</div>
          <div class="kpi-value ${state.live.enabled ? (botOk ? 'live-val-ok' : 'live-val-warn') : 'muted'}">${state.live.enabled ? (botOk ? 'オンライン' : '待機中') : 'N/A'}</div>
          <div class="kpi-meta">${bot?.ts ? `最終: ${escapeHtml(fmtDate(bot.ts))}` : 'ステータス未受信'}</div>
        </div>
      </div>
    `
  }

  function updateLiveDom () {
    updateLiveStatusSummary()
    const timeline = $('live-timeline')
    if (!timeline) return
    const filtered = state.live.feed.filter(ev => {
      if (!matchesCurrentGuild(ev)) return false
      if (state.live.filterKind && ev.kind !== state.live.filterKind) return false
      return true
    })
    if (filtered.length === 0) {
      timeline.innerHTML = `
        <div class="empty-state">
          ${state.live.enabled ? '一致するリアルタイムイベントはまだありません。イベント発生時に自動追加されます。' : '<code>ZENOH_REST_URL</code> が未設定のため Zenoh ストリームは無効です。'}
        </div>
      `
      return
    }
    timeline.innerHTML = filtered.map(liveItemHtml).join('')
    timeline.querySelectorAll('[data-live-route]').forEach(btn => {
      btn.addEventListener('click', () => navigate(btn.dataset.liveRoute))
    })
  }

  async function renderLive (root) {
    try {
      const rt = await api('/api/realtime/status')
      state.live.enabled = Boolean(rt.enabled)
      state.live.connected = Boolean(rt.enabled && rt.connected)
      if (rt.bot) state.live.statuses.bot = rt.bot
      if (rt.worker) state.live.statuses.worker = rt.worker
      updateRealtimeIndicators()
    } catch (_) {}

    const kinds = [
      ['', 'すべて'],
      ['alt-alert', '別垢検知'],
      ['cross-ban', '他鯖BAN'],
      ['security', 'セキュリティ防御'],
      ['ai-log', 'AIログ'],
      ['member', 'メンバー'],
      ['live', '配信']
    ]

    root.innerHTML = `
      <div id="live-status-summary"></div>
      <section class="panel" style="margin-top:16px">
        <div class="panel-header live-controls">
          <div class="live-filter-pills">
            ${kinds.map(([k, label]) => `
              <button type="button" class="${state.live.filterKind === k ? 'primary-btn' : 'ghost-btn'} btn-sm" data-live-kind="${escapeHtml(k)}">${escapeHtml(label)}</button>
            `).join('')}
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button type="button" id="live-pause-btn" class="secondary-btn btn-sm">${state.live.paused ? '受信再開' : '一時停止'}</button>
            <button type="button" id="live-clear-btn" class="secondary-btn btn-sm">表示クリア</button>
            <button type="button" id="live-reconnect-btn" class="secondary-btn btn-sm">再接続</button>
          </div>
        </div>
        <div class="panel-body">
          <div id="live-timeline" class="live-timeline"></div>
        </div>
      </section>
    `

    root.querySelectorAll('[data-live-kind]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.live.filterKind = btn.dataset.liveKind || ''
        root.querySelectorAll('[data-live-kind]').forEach(b => {
          b.className = `${state.live.filterKind === (b.dataset.liveKind || '') ? 'primary-btn' : 'ghost-btn'} btn-sm`
        })
        updateLiveDom()
      })
    })
    $('live-pause-btn').addEventListener('click', () => {
      state.live.paused = !state.live.paused
      $('live-pause-btn').textContent = state.live.paused ? '受信再開' : '一時停止'
      updateLiveStatusSummary()
    })
    $('live-clear-btn').addEventListener('click', () => {
      state.live.feed = []
      updateOverviewTicker()
      updateLiveDom()
    })
    $('live-reconnect-btn').addEventListener('click', () => {
      startLiveStream()
    })

    updateLiveDom()
  }

  function startLiveStream () {
    if (state.live.eventSource) {
      try { state.live.eventSource.close() } catch (_) {}
      state.live.eventSource = null
    }
    if (typeof window.EventSource !== 'function') return

    const url = `/api/events/stream${qs({ guildId: state.guildId })}`
    const es = new window.EventSource(url)
    state.live.eventSource = es

    es.addEventListener('snapshot', e => {
      let data
      try { data = JSON.parse(e.data) } catch (_) { return }
      state.live.enabled = Boolean(data.enabled)
      state.live.connected = Boolean(data.enabled && data.connected)
      if (data.statuses && typeof data.statuses === 'object') {
        if (data.statuses.bot) state.live.statuses.bot = data.statuses.bot
        if (data.statuses.worker) state.live.statuses.worker = data.statuses.worker
      }
      if (Array.isArray(data.feed)) {
        state.live.feed = data.feed.slice(0, 100)
      }
      updateRealtimeIndicators()
      updateOverviewTicker()
      updateLiveDom()
      if (!data.enabled) {
        try { es.close() } catch (_) {}
        if (state.live.eventSource === es) state.live.eventSource = null
      }
    })

    es.addEventListener('rp-event', e => {
      let ev
      try { ev = JSON.parse(e.data) } catch (_) { return }
      state.live.enabled = true
      state.live.connected = true
      if (!state.live.paused) {
        const key = ev.id || `${ev.ts}:${ev.kind}:${ev.title}`
        const deduped = state.live.feed.filter(x => (x.id || `${x.ts}:${x.kind}:${x.title}`) !== key)
        state.live.feed = [ev, ...deduped].slice(0, 100)
      }
      updateRealtimeIndicators()
      updateOverviewTicker()
      updateLiveDom()
      if (ev.kind === 'alt-alert') loadGuilds().catch(() => {})
    })

    es.addEventListener('status', e => {
      let data
      try { data = JSON.parse(e.data) } catch (_) { return }
      state.live.enabled = true
      state.live.connected = true
      if (data.statuses && typeof data.statuses === 'object') {
        if (data.statuses.bot) state.live.statuses.bot = data.statuses.bot
        if (data.statuses.worker) state.live.statuses.worker = data.statuses.worker
      } else if (data.name && data.status) {
        state.live.statuses[data.name] = data.status
      }
      updateRealtimeIndicators()
      updateLiveStatusSummary()
    })

    es.onerror = () => {
      state.live.connected = false
      updateRealtimeIndicators()
      updateLiveStatusSummary()
    }
  }

  async function checkHealth () {
    try {
      const h = await api('/healthz')
      $('health-dot').className = 'status-dot online'
      $('health-label').textContent = h.websub ? '稼働中 (WebSub有効)' : '稼働中'
      if (h.zenoh && typeof h.zenoh === 'object') {
        state.live.enabled = Boolean(h.zenoh.enabled)
        state.live.connected = Boolean(h.zenoh.connected)
        if (h.zenoh.bot) state.live.statuses.bot = h.zenoh.bot
        if (h.zenoh.worker) state.live.statuses.worker = h.zenoh.worker
        updateRealtimeIndicators()
      }
    } catch (_) {
      $('health-dot').className = 'status-dot error'
      $('health-label').textContent = '接続エラー'
    }
  }

  async function boot () {
    initTheme()
    initAvatarFallbackHandler()
    document.querySelectorAll('.nav-item').forEach(btn => {
      btn.addEventListener('click', () => navigate(btn.dataset.route))
    })
    $('global-guild-select').addEventListener('change', e => {
      state.guildId = e.target.value
      if (state.guildId) localStorage.setItem('rp_guild_id', state.guildId)
      else localStorage.removeItem('rp_guild_id')
      state.alertsFilter.offset = 0
      state.bansFilter.offset = 0
      state.bansFilter.channelId = ''
      state.bansFilter.includeLive = false
      state.messagesFilter.offset = 0
      state.messagesFilter.channelId = ''
      state.messagesFilter.includeLive = false
      if (state.guildId) {
        state.sendForm.guildId = state.guildId
        state.sendForm.channelId = ''
        state.sendForm.manualChannelId = ''
        state.sendForm.channelQuery = ''
      }
      state.mentionsFilter.offset = 0
      state.knowledgeFilter.offset = 0
      updateAlertBadge()
      startLiveStream()
      renderCurrentView()
    })
    $('refresh-btn').addEventListener('click', async () => {
      state.channelsByGuild = {}
      state.liveChannelsByGuild = {}
      await loadGuilds().catch(() => {})
      await checkHealth()
      await renderCurrentView()
    })
    $('drawer-close-btn').addEventListener('click', closeDrawer)
    $('drawer-backdrop').addEventListener('click', closeDrawer)
    if ($('modal-close-btn')) $('modal-close-btn').addEventListener('click', closeConfirmModal)
    if ($('modal-backdrop')) $('modal-backdrop').addEventListener('click', closeConfirmModal)
    $('sidebar-open-btn').addEventListener('click', openSidebar)
    $('sidebar-close-btn').addEventListener('click', closeSidebar)
    $('sidebar-backdrop').addEventListener('click', closeSidebar)
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
        closeConfirmModal()
        closeDrawer()
        closeSidebar()
      }
    })
    window.addEventListener('popstate', () => navigate(parseRouteFromLocation(), { push: false }))

    try {
      const [meta] = await Promise.all([api('/api/meta'), loadGuilds(), checkHealth()])
      state.meta = meta
      if (meta.botName) $('brand-name').textContent = meta.botName
    } catch (e) {
      toast(`初期データの取得に失敗しました: ${e.message}`, 'error')
    }
    updateRealtimeIndicators()
    startLiveStream()
    navigate(state.route, { push: false })
  }

  boot()
})()
