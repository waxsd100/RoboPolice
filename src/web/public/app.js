/* eslint-env browser */
;(function () {
  'use strict'

  const ROUTES = {
    overview: { title: '概要', subtitle: 'モデレーション状況・AI利用状況・知識ベースのリアルタイム概要' },
    live: { title: 'ライブ司令室', subtitle: 'Zenoh イベントストリームと Rust 解析ワーカー稼働状況のリアルタイム監視' },
    alerts: { title: '別垢・BAN検知アラート', subtitle: 'AI・ルールによる別垢/BAN回避検知の精査、証拠確認、Wick処罰コマンド発行' },
    bans: { title: '他鯖BAN・要注意ユーザー', subtitle: 'サーバー横断のBANリスト・プロフィール・メッセージ＆削除スナップショット検索' },
    mentions: { title: 'AIメンションログ・コスト', subtitle: 'メンション返信履歴、プロンプト・ツール実行履歴、トークン消費・推定コスト集計' },
    knowledge: { title: '知識ベース', subtitle: 'Wiki・X・Discord・Web知識ファクト、サーバー内輪ネタ、YouTube動画要約、カスタム絵文字' },
    settings: { title: 'サーバー設定・AIモデル', subtitle: 'タスク別AIモデル、モデレーション・安全設定、トークン上限、監査ログ出力先の管理' }
  }

  const LIVE_KIND_LABEL = {
    'alt-alert': ['別垢検知', 'badge-danger'],
    'cross-ban': ['他鯖BAN', 'badge-danger'],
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
    unknown: ['削除/編集', 'badge-neutral']
  }

  const state = {
    route: parseRouteFromLocation(),
    guildId: localStorage.getItem('rp_guild_id') || '',
    meta: null,
    guilds: [],
    alertsFilter: { verdict: '', reviewStatus: '', trigger: '', q: '', offset: 0 },
    bansTab: 'banned',
    bansFilter: { q: '', authorId: '', offset: 0 },
    mentionsFilter: { days: 14, status: '', kind: '', model: '', q: '', offset: 0 },
    knowledgeTab: 'facts',
    knowledgeFilter: { source: '', hasSummary: '', q: '', offset: 0 },
    settingsGuildId: '',
    settingsData: null,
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

  function avatarHtml (url, name) {
    const safe = safeUrl(url)
    if (safe) {
      return `<img class="avatar" src="${escapeHtml(safe)}" alt="" loading="lazy">`
    }
    const ch = String(name || '?').trim().charAt(0).toUpperCase() || '?'
    return `<span class="avatar-fallback">${escapeHtml(ch)}</span>`
  }

  function userDisplayName (row, prefix = '') {
    const globalName = row[`${prefix}global_name`] || row.global_name
    const username = row[`${prefix}username`] || row.username
    const nick = row[`${prefix}nick`] || row.nick
    const id = row[`${prefix}user_id`] || row.user_id || row.author_id || ''
    return nick || globalName || username || id || '不明'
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
      headers: { Accept: 'application/json' }
    }
    if (options.body !== undefined) {
      init.headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(options.body)
    }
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
                <td><div class="user-cell">${avatarHtml(a.suspect_avatar_url, a.suspect_username)}<div class="user-meta"><span class="user-name truncate">${escapeHtml(a.suspect_global_name || a.suspect_username || a.suspect_user_id)}</span><span class="user-id">${escapeHtml(a.suspect_user_id)}</span></div></div></td>
                <td><div class="user-meta"><span class="user-name truncate">${escapeHtml(a.candidate_global_name || a.candidate_username || a.candidate_user_id)}</span><span class="user-id">${statusBadge(a.candidate_status)}</span></div></td>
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
                <td><div class="user-meta"><span class="user-name">${escapeHtml(m.user_name || m.user_id)}</span><span class="user-id">${fmtDate(m.created_at)}</span></div></td>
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
            <td>
              <div class="user-cell">
                ${avatarHtml(a.suspect_avatar_url, a.suspect_username)}
                <div class="user-meta">
                  <span class="user-name truncate">${escapeHtml(a.suspect_global_name || a.suspect_username || a.suspect_user_id)}</span>
                  <span class="user-id">${escapeHtml(a.suspect_user_id)}${a.suspect_other_bans > 0 ? ` ${badge(`他鯖BAN ${a.suspect_other_bans}`, 'badge-danger')}` : ''}</span>
                </div>
              </div>
            </td>
            <td>
              <div class="user-cell">
                ${avatarHtml(a.candidate_avatar_url, a.candidate_username)}
                <div class="user-meta">
                  <span class="user-name truncate">${escapeHtml(a.candidate_global_name || a.candidate_username || a.candidate_user_id)}</span>
                  <span class="user-id">${statusBadge(a.candidate_status)}${a.candidate_other_bans > 0 ? ` ${badge(`他鯖BAN ${a.candidate_other_bans}`, 'badge-danger')}` : ''}</span>
                </div>
              </div>
            </td>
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
    $('alert-filter-q').addEventListener('keydown', e => { if (e.key === 'Enter') apply() })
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
          <div class="user-cell" style="margin-bottom:8px">
            ${avatarHtml(p.avatar_url, p.username)}
            <div class="user-meta">
              <span class="small muted">${escapeHtml(title)}</span>
              <span class="user-name">${escapeHtml(p.global_name || p.username || userId)}</span>
              <span class="user-id">${escapeHtml(userId)}</span>
            </div>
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

      const renderSnapshots = (list, label) => list.length
        ? `<div class="drawer-section"><h3 class="drawer-section-title">${escapeHtml(label)} (${list.length})</h3><div class="msg-list">${list.map(s => {
            const [dLabel, dCls] = DELETED_BY_LABEL[s.deleted_by] || DELETED_BY_LABEL.unknown
            return `<div class="msg-item"><div class="msg-head"><span>${badge(s.event_type === 'edited' ? '編集前原文' : dLabel, s.event_type === 'edited' ? 'badge-info' : dCls)} #${escapeHtml(s.channel_name || s.channel_id || '不明')}</span><span class="mono">${fmtDate(s.event_ts)}</span></div><div class="msg-text">${escapeHtml(s.content)}</div></div>`
          }).join('')}</div></div>`
        : ''

      const renderMessages = (list, label) => list.length
        ? `<div class="drawer-section"><h3 class="drawer-section-title">${escapeHtml(label)} (${list.length})</h3><div class="msg-list">${list.slice(0, 12).map(m => `
            <div class="msg-item"><div class="msg-head"><span>#${escapeHtml(m.channel_name || m.channel_id || '不明')}${m.guild_name ? ` (${escapeHtml(m.guild_name)})` : ''}</span><span class="mono">${fmtDate(m.ts)}</span></div><div class="msg-text">${escapeHtml(m.content || '（添付のみ）')}</div></div>`).join('')}</div></div>`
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

        ${renderSnapshots(detail.suspect.snapshots, '被疑者の削除・編集前スナップショット')}
        ${renderSnapshots(detail.candidate.snapshots, '一致候補の削除・編集前スナップショット')}
        ${renderMessages(detail.suspect.messages, '被疑者の最近の発言')}
        ${renderMessages(detail.candidate.messages, '一致候補の最近の発言')}
      `

      openDrawer(`アラート #${a.id} · ${a.guild_name || a.guild_id}`, `検知日時: ${fmtDate(a.created_at)}`, html)

      const body = $('drawer-body')
      body.querySelectorAll('[data-copy]').forEach(btn => {
        btn.addEventListener('click', () => copyText(btn.dataset.copy))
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

    if (tab === 'messages' || tab === 'snapshots') {
      const data = await api(`/api/messages${qs({
        guildId: state.guildId,
        authorId: f.authorId,
        q: f.q,
        source: tab,
        limit: 50,
        offset: f.offset
      })}`)

      const rowsHtml = data.items.length
        ? data.items.map(m => {
          const isSnap = tab === 'snapshots'
          const [dLbl, dCls] = isSnap ? (DELETED_BY_LABEL[m.deleted_by] || DELETED_BY_LABEL.unknown) : ['', '']
          const ts = isSnap ? m.event_ts : m.ts
          return `
            <tr class="clickable" data-open-profile-guild="${escapeHtml(m.guild_id || '')}" data-open-profile-user="${escapeHtml(m.author_id || '')}">
              <td>
                <div class="user-meta">
                  <span class="user-name">${escapeHtml(m.author_global_name || m.author_username || m.author_id)}</span>
                  <span class="user-id">${escapeHtml(m.author_id)}</span>
                </div>
              </td>
              <td class="small">
                <div>${escapeHtml(m.guild_name || m.guild_id || '—')}</div>
                <div class="muted">#${escapeHtml(m.channel_name || m.channel_id || '不明')}</div>
              </td>
              ${isSnap ? `<td>${badge(m.event_type === 'edited' ? '編集前' : dLbl, m.event_type === 'edited' ? 'badge-info' : dCls)}${m.moderator_id ? `<div class="user-id">Mod: ${escapeHtml(m.moderator_id)}</div>` : ''}</td>` : ''}
              <td style="max-width:480px"><div class="msg-text">${escapeHtml((m.content || '').slice(0, 320))}</div></td>
              <td class="mono small muted">${fmtDate(ts)}</td>
            </tr>`
        }).join('')
        : `<tr><td colspan="${tab === 'snapshots' ? 5 : 4}"><div class="empty-state">該当するメッセージがありません</div></td></tr>`

      root.innerHTML = `${tabsHtml}
        <section class="panel">
          <div class="filter-bar">
            <input id="bans-q" class="text-input" type="search" placeholder="本文キーワードで検索…" value="${escapeHtml(f.q)}">
            <input id="bans-author" class="text-input" style="max-width:220px" type="text" placeholder="ユーザーID (任意)" value="${escapeHtml(f.authorId)}">
            <button id="bans-search-btn" class="primary-btn" type="button">検索</button>
          </div>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>発言者</th><th>サーバー / チャンネル</th>${tab === 'snapshots' ? '<th>削除主体</th>' : ''}<th>本文</th><th>日時</th></tr></thead>
              <tbody>${rowsHtml}</tbody>
            </table>
          </div>
          ${renderPagination(data.total, data.limit, data.offset, 'bans')}
        </section>`
    } else {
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
            <td>
              <div class="user-cell">
                ${avatarHtml(p.avatar_url, p.username)}
                <div class="user-meta">
                  <span class="user-name truncate">${escapeHtml(userDisplayName(p))}</span>
                  <span class="user-id">${escapeHtml(p.user_id)}${p.username ? ` (@${escapeHtml(p.username)})` : ''}</span>
                </div>
              </div>
            </td>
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
    }

    root.querySelectorAll('[data-bans-tab]').forEach(btn => {
      btn.addEventListener('click', () => {
        state.bansTab = btn.dataset.bansTab
        state.bansFilter.offset = 0
        renderBans(root)
      })
    })
    const runSearch = () => {
      state.bansFilter.q = $('bans-q').value.trim()
      if ($('bans-author')) state.bansFilter.authorId = $('bans-author').value.trim()
      state.bansFilter.offset = 0
      renderBans(root)
    }
    $('bans-search-btn').addEventListener('click', runSearch)
    $('bans-q').addEventListener('keydown', e => { if (e.key === 'Enter') runSearch() })
    if ($('bans-author')) $('bans-author').addEventListener('keydown', e => { if (e.key === 'Enter') runSearch() })
    bindPagination(root, 'bans', offset => { state.bansFilter.offset = offset; renderBans(root) })
    bindCommonClicks(root)
  }

  async function openProfileDrawer (guildId, userId) {
    if (!guildId || !userId) return
    openDrawer(`ユーザー調査 ${userId}`, '読み込み中…', '<div class="loading-state">プロフィールを読み込んでいます…</div>')
    try {
      const detail = await api(`/api/profiles/${encodeURIComponent(guildId)}/${encodeURIComponent(userId)}`)
      const p = detail.profile || detail.guildMemberships[0] || {}
      const html = `
        <div class="drawer-section">
          <div class="user-cell" style="margin-bottom:12px">
            ${avatarHtml(p.avatar_url, p.username)}
            <div class="user-meta">
              <span class="user-name" style="font-size:15px">${escapeHtml(userDisplayName(p))}</span>
              <span class="user-id">${escapeHtml(userId)}${p.username ? ` · @${escapeHtml(p.username)}` : ''}</span>
            </div>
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
              return `<div class="msg-item"><div class="msg-head"><span>${badge(s.event_type === 'edited' ? '編集前' : dLbl, s.event_type === 'edited' ? 'badge-info' : dCls)} #${escapeHtml(s.channel_name || s.channel_id || '不明')}</span><span class="mono">${fmtDate(s.event_ts)}</span></div><div class="msg-text">${escapeHtml(s.content)}</div></div>`
            }).join('')}
          </div>
        </div>`
: ''}

        <div class="drawer-section">
          <h3 class="drawer-section-title">最近の保存メッセージ (${detail.messages.length})</h3>
          <div class="msg-list">
            ${detail.messages.slice(0, 20).map(m => `
              <div class="msg-item"><div class="msg-head"><span>#${escapeHtml(m.channel_name || m.channel_id || '不明')}</span><span class="mono">${fmtDate(m.ts)}</span></div><div class="msg-text">${escapeHtml(m.content || '（添付のみ）')}</div></div>`).join('') || '<div class="small muted">保存メッセージなし</div>'}
          </div>
        </div>
      `
      openDrawer(`ユーザー調査 · ${userDisplayName(p)}`, `ID: ${userId}`, html)
      const body = $('drawer-body')
      body.querySelectorAll('[data-copy]').forEach(btn => btn.addEventListener('click', () => copyText(btn.dataset.copy)))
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
            <td>
              <div class="user-meta">
                <span class="user-name truncate">${escapeHtml(m.user_name || m.user_id)}</span>
                <span class="user-id">${escapeHtml(m.guild_name || m.guild_id)} ${m.channel_name ? `#${escapeHtml(m.channel_name)}` : ''}</span>
              </div>
            </td>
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
                  ${stats.topUsers.map(u => `<tr><td><div class="user-meta"><span class="user-name">${escapeHtml(u.userName)}</span><span class="user-id">${escapeHtml(u.userId)}</span></div></td><td class="mono">${fmtNum(u.count)}</td><td class="mono small">${fmtNum(u.tokens)}</td><td class="mono">${fmtUsd(u.usd)}</td></tr>`).join('') || '<tr><td colspan="4"><div class="empty-state">データなし</div></td></tr>'}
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
    $('mentions-q').addEventListener('keydown', e => { if (e.key === 'Enter') apply() })
    $('mentions-model').addEventListener('keydown', e => { if (e.key === 'Enter') apply() })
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
                <span class="kv-key">チャンネル</span><span class="kv-val">#${escapeHtml(l.channel_name || l.channel_id)}</span>
                <span class="kv-key">依頼者</span><span class="kv-val">${escapeHtml(l.user_name || l.user_id)} <span class="mono muted">(${escapeHtml(l.user_id)})</span></span>
                <span class="kv-key">トークン内訳</span><span class="kv-val mono">入力 ${fmtNum(l.prompt_tokens)} (キャッシュ ${fmtNum(l.cached_tokens)}) / 出力 ${fmtNum(l.output_tokens)} / 思考 ${fmtNum(l.thinking_tokens)} / API呼出 ${fmtNum(l.gemini_calls)}回</span>
                ${l.fallbacks ? `<span class="kv-key">フォールバック</span><span class="kv-val">${escapeHtml(l.fallbacks)}</span>` : ''}
                ${l.block_reason ? `<span class="kv-key">ブロック理由</span><span class="kv-val">${badge(l.block_reason, 'badge-danger')}</span>` : ''}
              </div>
            </div>
            <div class="drawer-section">
              <h3 class="drawer-section-title">ユーザーの依頼</h3>
              <pre class="code-block">${escapeHtml(l.request || '（本文なし）')}</pre>
            </div>
            <div class="drawer-section">
              <h3 class="drawer-section-title">Botの返答</h3>
              <pre class="code-block">${escapeHtml(l.response || '（返答なし）')}</pre>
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
                ${detail.thread.map(th => `<div class="msg-item clickable" data-open-mention="${th.mention_log_id}" style="cursor:pointer"><div class="msg-head"><span>#${th.mention_log_id} (depth ${th.depth}) · ${escapeHtml(th.user_name || '')}</span><span class="mono">${fmtDate(th.created_at)}</span></div><div class="small">${escapeHtml((th.request || '').slice(0, 140))}</div></div>`).join('')}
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
                  <td style="max-width:300px"><div>${url ? `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer" onclick="event.stopPropagation()"><strong>${escapeHtml(v.title || v.video_id)}</strong></a>` : `<strong>${escapeHtml(v.title || v.video_id)}</strong>`}</div><div class="small muted">${escapeHtml(v.channel_title || '外部チャンネル')} · <span class="mono">${escapeHtml(v.video_id)}</span></div></td>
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
    if ($('k-q')) $('k-q').addEventListener('keydown', e => { if (e.key === 'Enter') apply() })
    if ($('k-source')) $('k-source').addEventListener('change', apply)
    if ($('k-summary')) $('k-summary').addEventListener('change', apply)
    root.querySelectorAll('[data-open-video]').forEach(row => {
      row.addEventListener('click', () => {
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
    state.settingsData = data
    const s = data.settings
    const meta = state.meta
    const channels = data.channels || []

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

      <section class="panel">
        <div class="panel-header">
          <h2 class="panel-title">サーバータグ監視ルール（guild_server_tag_rules）</h2>
          <span class="small muted">BOT 未加入サーバーのタグも Discord API 経由で検知・ランダム遅延でロール付与または通知</span>
        </div>
        <div class="panel-body">
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin-bottom:14px;padding-bottom:14px;border-bottom:1px solid var(--border);align-items:end">
            <label class="field-group">
              <span class="field-label">照合方式</span>
              <select id="tagrule-match-type" class="select-input">
                <option value="guild_id">サーバーID一致 (guild_id)</option>
                <option value="tag_text">タグ文字列一致 (tag_text)</option>
              </select>
            </label>
            <label class="field-group">
              <span class="field-label">対象サーバーID / タグ文字列</span>
              <input id="tagrule-match-value" class="text-input mono" type="text" placeholder="例: 123456789012345678">
            </label>
            <label class="field-group">
              <span class="field-label">検知時アクション</span>
              <select id="tagrule-action" class="select-input">
                <option value="role">ランダム遅延後にロール付与 (role)</option>
                <option value="alert">要注意記録＋通知のみ (alert)</option>
              </select>
            </label>
            <label class="field-group">
              <span class="field-label">付与ロールID（action=role時）</span>
              <input id="tagrule-role-id" class="text-input mono" type="text" placeholder="15〜22桁のロールID">
            </label>
            <label class="field-group">
              <span class="field-label">遅延 最小〜最大（秒）</span>
              <div style="display:flex;gap:6px;align-items:center">
                <input id="tagrule-delay-min" class="text-input mono" type="number" min="0" max="86400" value="30" style="width:86px">
                <span class="muted">〜</span>
                <input id="tagrule-delay-max" class="text-input mono" type="number" min="0" max="86400" value="300" style="width:86px">
              </div>
            </label>
            <label class="field-group">
              <span class="field-label">メモ（任意）</span>
              <input id="tagrule-note" class="text-input" type="text" maxlength="200" placeholder="荒らし拠点タグ等">
            </label>
            <div>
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
                      <button class="danger-btn btn-sm" type="button" data-delete-tagrule="${escapeHtml(r.id)}">削除</button>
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
          <h2 class="panel-title">トークン爆撃荒らし対策（guild_token_bomb_settings）</h2>
          <div style="display:flex;gap:8px;align-items:center">
            ${tb.automodRuleId ? badge(`AutoMod連携済 #${tb.automodRuleId}`, 'badge-ok') : badge('AutoMod未設定 (/altcheck tokenguard automod)', 'badge-warn')}
            <button id="save-token-bomb-btn" class="primary-btn btn-sm" type="button">トークン対策を保存</button>
          </div>
        </div>
        <div class="panel-body">
          <p class="small muted" style="margin-top:0;margin-bottom:12px">Discord 認証トークンの大量投下によるサーバー凍結荒らしを即時削除・タイムアウト／処罰ロール・バースト時の招待自動停止で防御します（誤検知対策のため自動BAN・Kickなし／生トークンはログ・DB へ一切保存しません）。</p>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px;margin-bottom:12px">
            <label class="field-group">
              <span class="field-label">検知時アクション</span>
              <select id="tb-action" class="select-input">
                <option value="delete_only"${tb.action === 'delete_only' ? ' selected' : ''}>即時削除＋通知のみ (delete_only)</option>
                <option value="delete_timeout"${tb.action === 'delete_timeout' ? ' selected' : ''}>即時削除＋タイムアウト (delete_timeout)</option>
                <option value="delete_role"${tb.action === 'delete_role' ? ' selected' : ''}>即時削除＋処罰ロール付与 (delete_role)</option>
              </select>
            </label>
            <label class="field-group">
              <span class="field-label">処罰ロールID（delete_role時）</span>
              <input id="tb-role-id" class="text-input mono" type="text" value="${escapeHtml(tb.roleId || '')}" placeholder="15〜22桁のロールID">
            </label>
            <label class="field-group">
              <span class="field-label">タイムアウト秒数（60〜2419200）</span>
              <input id="tb-timeout-sec" class="text-input mono" type="number" min="60" max="2419200" value="${escapeHtml(tb.timeoutSec)}">
            </label>
            <label class="field-group">
              <span class="field-label">バースト判定件数（2〜50）</span>
              <input id="tb-burst-threshold" class="text-input mono" type="number" min="2" max="50" value="${escapeHtml(tb.burstThreshold)}">
            </label>
            <label class="field-group">
              <span class="field-label">バースト時間窓（10〜3600秒）</span>
              <input id="tb-burst-window" class="text-input mono" type="number" min="10" max="3600" value="${escapeHtml(tb.burstWindowSec)}">
            </label>
            <label class="field-group">
              <span class="field-label">バースト時の処置昇格</span>
              <select id="tb-burst-action" class="select-input">
                <option value="none"${tb.burstAction === 'none' ? ' selected' : ''}>昇格なし (none)</option>
                <option value="timeout"${tb.burstAction === 'timeout' ? ' selected' : ''}>タイムアウトへ昇格 (timeout)</option>
              </select>
            </label>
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
          redactDeleteLogImages: true,
          crossChannelSpamEnabled: true,
          crossChannelThreshold: 3,
          crossChannelWindowSec: 15,
          crossChannelAction: 'delete_timeout',
          dangerousAttachmentEnabled: true,
          externalAppGuardEnabled: true,
          externalAppThreshold: 3,
          externalAppWindowSec: 15,
          editTrapAlertEnabled: true,
          editTrapMinAgeSec: 300,
          joinRaidEnabled: true,
          joinRaidThreshold: 10,
          joinRaidWindowSec: 30,
          joinRaidPauseInvites: true,
          webhookGuardEnabled: true,
          webhookBurstThreshold: 5,
          webhookBurstWindowSec: 10,
          webhookAutoDelete: false,
          threadPollGuardEnabled: true,
          threadPollThreshold: 4,
          threadPollWindowSec: 30,
          punishRoleId: '',
          timeoutSec: 3600,
          trustRoleEnabled: false,
          trustRoleId: '',
          trustMinMemberDays: 3,
          trustMinAccountDays: 7,
          trustMinMessages: 10
        }
        return `
      <section class="panel">
        <div class="panel-header">
          <h2 class="panel-title">総合荒らし防御シールド（guild_security_shield_settings）</h2>
          <div style="display:flex;gap:8px;align-items:center">
            ${sh.trustRoleEnabled ? badge('信頼ロール自動付与 ON', 'badge-ok') : badge('信頼ロール未設定', 'badge-neutral')}
            <button id="save-security-shield-btn" class="primary-btn btn-sm" type="button">防御シールドを保存</button>
          </div>
        </div>
        <div class="panel-body">
          <p class="small muted" style="margin-top:0;margin-bottom:12px">削除ログの二次凍結防止・ユーザー導入外部アプリ連投（Wick貫通）・複数チャンネル乗っ取りスパム・危険実行ファイル添付・過去編集罠（Edit-to-Ban）・一斉参加レイド・外部Webhook乗っ取り・スレッド/投票フラッド・信頼ロール自動付与をサーバー別に制御します（自動BAN・Kickなし／権限監査は <code>/altcheck audit</code>）。</p>
          <div style="display:flex;flex-wrap:wrap;gap:14px;margin-bottom:14px">
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input id="sh-redact-images" type="checkbox"${sh.redactDeleteLogImages ? ' checked' : ''}> <span>削除ログの画像プレビューを遮断（二次凍結防止）</span></label>
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input id="sh-cross-spam" type="checkbox"${sh.crossChannelSpamEnabled ? ' checked' : ''}> <span>複数チャンネル連投スパム防御</span></label>
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input id="sh-dangerous-files" type="checkbox"${sh.dangerousAttachmentEnabled ? ' checked' : ''}> <span>危険実行ファイル添付削除（.exe/.scr等）</span></label>
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input id="sh-external-app" type="checkbox"${sh.externalAppGuardEnabled ? ' checked' : ''}> <span>ユーザー導入型外部アプリ連投防御</span></label>
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input id="sh-edit-trap" type="checkbox"${sh.editTrapAlertEnabled ? ' checked' : ''}> <span>過去編集罠（Edit-to-Ban）アラート</span></label>
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input id="sh-join-raid" type="checkbox"${sh.joinRaidEnabled ? ' checked' : ''}> <span>一斉参加（Mass-Join）レイド検知</span></label>
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input id="sh-join-pause" type="checkbox"${sh.joinRaidPauseInvites ? ' checked' : ''}> <span>一斉参加時に招待・DMを1時間自動停止</span></label>
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input id="sh-webhook-guard" type="checkbox"${sh.webhookGuardEnabled ? ' checked' : ''}> <span>外部Webhook暴走・乗っ取り監視</span></label>
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input id="sh-webhook-delete" type="checkbox"${sh.webhookAutoDelete ? ' checked' : ''}> <span>暴走Webhookを自動削除</span></label>
            <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input id="sh-thread-poll" type="checkbox"${sh.threadPollGuardEnabled ? ' checked' : ''}> <span>スレッド・フォーラム・投票フラッド防御</span></label>
          </div>
          <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(175px,1fr));gap:12px;margin-bottom:14px">
            <label class="field-group">
              <span class="field-label">複数ch連投アクション</span>
              <select id="sh-cross-action" class="select-input">
                <option value="delete_only"${sh.crossChannelAction === 'delete_only' ? ' selected' : ''}>一括削除＋通知のみ</option>
                <option value="delete_timeout"${sh.crossChannelAction === 'delete_timeout' ? ' selected' : ''}>一括削除＋タイムアウト</option>
                <option value="delete_role"${sh.crossChannelAction === 'delete_role' ? ' selected' : ''}>一括削除＋処罰ロール付与</option>
              </select>
            </label>
            <label class="field-group">
              <span class="field-label">処罰ロールID（delete_role時）</span>
              <input id="sh-punish-role-id" class="text-input mono" type="text" value="${escapeHtml(sh.punishRoleId || '')}" placeholder="15〜22桁のロールID">
            </label>
            <label class="field-group">
              <span class="field-label">タイムアウト秒数</span>
              <input id="sh-timeout-sec" class="text-input mono" type="number" min="60" max="2419200" value="${escapeHtml(sh.timeoutSec)}">
            </label>
            <label class="field-group">
              <span class="field-label">複数ch連投 (ch数 / 秒)</span>
              <div style="display:flex;gap:6px">
                <input id="sh-cross-threshold" class="text-input mono" type="number" min="2" max="20" value="${escapeHtml(sh.crossChannelThreshold)}">
                <input id="sh-cross-window" class="text-input mono" type="number" min="5" max="300" value="${escapeHtml(sh.crossChannelWindowSec)}">
              </div>
            </label>
            <label class="field-group">
              <span class="field-label">外部アプリ連投 (件数 / 秒)</span>
              <div style="display:flex;gap:6px">
                <input id="sh-ext-threshold" class="text-input mono" type="number" min="2" max="20" value="${escapeHtml(sh.externalAppThreshold)}">
                <input id="sh-ext-window" class="text-input mono" type="number" min="5" max="300" value="${escapeHtml(sh.externalAppWindowSec)}">
              </div>
            </label>
            <label class="field-group">
              <span class="field-label">一斉参加 (人数 / 秒)</span>
              <div style="display:flex;gap:6px">
                <input id="sh-join-threshold" class="text-input mono" type="number" min="3" max="200" value="${escapeHtml(sh.joinRaidThreshold)}">
                <input id="sh-join-window" class="text-input mono" type="number" min="5" max="600" value="${escapeHtml(sh.joinRaidWindowSec)}">
              </div>
            </label>
            <label class="field-group">
              <span class="field-label">Webhook暴走 (件数 / 秒)</span>
              <div style="display:flex;gap:6px">
                <input id="sh-wh-threshold" class="text-input mono" type="number" min="3" max="50" value="${escapeHtml(sh.webhookBurstThreshold)}">
                <input id="sh-wh-window" class="text-input mono" type="number" min="3" max="120" value="${escapeHtml(sh.webhookBurstWindowSec)}">
              </div>
            </label>
            <label class="field-group">
              <span class="field-label">スレッド/投票 (件数 / 秒)</span>
              <div style="display:flex;gap:6px">
                <input id="sh-tp-threshold" class="text-input mono" type="number" min="2" max="30" value="${escapeHtml(sh.threadPollThreshold)}">
                <input id="sh-tp-window" class="text-input mono" type="number" min="5" max="300" value="${escapeHtml(sh.threadPollWindowSec)}">
              </div>
            </label>
            <label class="field-group">
              <span class="field-label">編集罠 最小経過秒</span>
              <input id="sh-edit-age" class="text-input mono" type="number" min="30" max="86400" value="${escapeHtml(sh.editTrapMinAgeSec)}">
            </label>
          </div>
          <div style="padding-top:12px;border-top:1px solid var(--border)">
            <div style="display:flex;align-items:center;gap:12px;margin-bottom:10px;flex-wrap:wrap">
              <label style="display:flex;align-items:center;gap:8px;cursor:pointer"><input id="sh-trust-enabled" type="checkbox"${sh.trustRoleEnabled ? ' checked' : ''}> <strong>信頼ロール自動付与を有効化</strong></label>
              <span class="small muted">（@everyone のファイル添付・埋め込み・外部アプリをOFFにしても、条件達成メンバーへ安全に自動開放できます）</span>
            </div>
            <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(175px,1fr));gap:12px">
              <label class="field-group">
                <span class="field-label">信頼ロールID</span>
                <input id="sh-trust-role-id" class="text-input mono" type="text" value="${escapeHtml(sh.trustRoleId || '')}" placeholder="15〜22桁のロールID">
              </label>
              <label class="field-group">
                <span class="field-label">最低参加日数（0〜365）</span>
                <input id="sh-trust-member-days" class="text-input mono" type="number" min="0" max="365" value="${escapeHtml(sh.trustMinMemberDays)}">
              </label>
              <label class="field-group">
                <span class="field-label">最低アカウント日数（0〜3650）</span>
                <input id="sh-trust-account-days" class="text-input mono" type="number" min="0" max="3650" value="${escapeHtml(sh.trustMinAccountDays)}">
              </label>
              <label class="field-group">
                <span class="field-label">最低発言回数（1〜10000）</span>
                <input id="sh-trust-messages" class="text-input mono" type="number" min="1" max="10000" value="${escapeHtml(sh.trustMinMessages)}">
              </label>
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
    const syncTagRuleForm = () => {
      const isRole = $('tagrule-action').value === 'role'
      $('tagrule-role-id').disabled = !isRole
      $('tagrule-delay-min').disabled = !isRole
      $('tagrule-delay-max').disabled = !isRole
      $('tagrule-match-value').placeholder = $('tagrule-match-type').value === 'guild_id'
        ? '例: 123456789012345678'
        : '例: ABCD（大文字小文字無視）'
    }
    $('tagrule-action').addEventListener('change', syncTagRuleForm)
    $('tagrule-match-type').addEventListener('change', syncTagRuleForm)
    syncTagRuleForm()

    $('add-tagrule-btn').addEventListener('click', async () => {
      const action = $('tagrule-action').value
      const body = {
        matchType: $('tagrule-match-type').value,
        matchValue: $('tagrule-match-value').value.trim(),
        action,
        roleId: action === 'role' ? $('tagrule-role-id').value.trim() : null,
        delayMinSec: Number($('tagrule-delay-min').value || 0),
        delayMaxSec: Number($('tagrule-delay-max').value || 0),
        note: $('tagrule-note').value.trim() || null
      }
      try {
        await api(`/api/guilds/${encodeURIComponent(targetGuild)}/tag-rules`, { method: 'POST', body })
        toast('サーバータグ監視ルールを保存しました（全ワーカーへ即時反映）', 'ok')
        renderSettings(root)
      } catch (e) {
        toast(`保存失敗: ${e.message}`, 'error')
      }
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
      $('tb-role-id').disabled = $('tb-action').value !== 'delete_role'
    }
    $('tb-action').addEventListener('change', syncTokenBombForm)
    syncTokenBombForm()

    $('save-token-bomb-btn').addEventListener('click', async () => {
      const action = $('tb-action').value
      const body = {
        enabled: $('tb-enabled').checked,
        action,
        roleId: action === 'delete_role' ? $('tb-role-id').value.trim() : ($('tb-role-id').value.trim() || null),
        timeoutSec: Number($('tb-timeout-sec').value || 86400),
        burstThreshold: Number($('tb-burst-threshold').value || 3),
        burstWindowSec: Number($('tb-burst-window').value || 60),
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

    // Comprehensive Security Shield settings
    const syncShieldForm = () => {
      $('sh-punish-role-id').disabled = $('sh-cross-action').value !== 'delete_role'
      $('sh-trust-role-id').disabled = !$('sh-trust-enabled').checked
    }
    $('sh-cross-action').addEventListener('change', syncShieldForm)
    $('sh-trust-enabled').addEventListener('change', syncShieldForm)
    syncShieldForm()

    $('save-security-shield-btn').addEventListener('click', async () => {
      const crossChannelAction = $('sh-cross-action').value
      const trustRoleEnabled = $('sh-trust-enabled').checked
      const body = {
        redactDeleteLogImages: $('sh-redact-images').checked,
        crossChannelSpamEnabled: $('sh-cross-spam').checked,
        crossChannelThreshold: Number($('sh-cross-threshold').value || 3),
        crossChannelWindowSec: Number($('sh-cross-window').value || 15),
        crossChannelAction,
        dangerousAttachmentEnabled: $('sh-dangerous-files').checked,
        externalAppGuardEnabled: $('sh-external-app').checked,
        externalAppThreshold: Number($('sh-ext-threshold').value || 3),
        externalAppWindowSec: Number($('sh-ext-window').value || 15),
        editTrapAlertEnabled: $('sh-edit-trap').checked,
        editTrapMinAgeSec: Number($('sh-edit-age').value || 300),
        joinRaidEnabled: $('sh-join-raid').checked,
        joinRaidThreshold: Number($('sh-join-threshold').value || 10),
        joinRaidWindowSec: Number($('sh-join-window').value || 30),
        joinRaidPauseInvites: $('sh-join-pause').checked,
        webhookGuardEnabled: $('sh-webhook-guard').checked,
        webhookBurstThreshold: Number($('sh-wh-threshold').value || 5),
        webhookBurstWindowSec: Number($('sh-wh-window').value || 10),
        webhookAutoDelete: $('sh-webhook-delete').checked,
        threadPollGuardEnabled: $('sh-thread-poll').checked,
        threadPollThreshold: Number($('sh-tp-threshold').value || 4),
        threadPollWindowSec: Number($('sh-tp-window').value || 30),
        punishRoleId: crossChannelAction === 'delete_role' ? $('sh-punish-role-id').value.trim() : ($('sh-punish-role-id').value.trim() || null),
        timeoutSec: Number($('sh-timeout-sec').value || 3600),
        trustRoleEnabled,
        trustRoleId: trustRoleEnabled ? $('sh-trust-role-id').value.trim() : ($('sh-trust-role-id').value.trim() || null),
        trustMinMemberDays: Number($('sh-trust-member-days').value ?? 3),
        trustMinAccountDays: Number($('sh-trust-account-days').value ?? 7),
        trustMinMessages: Number($('sh-trust-messages').value || 10)
      }
      try {
        await api(`/api/guilds/${encodeURIComponent(targetGuild)}/security-shield`, { method: 'PATCH', body })
        toast('総合荒らし防御シールド設定を保存しました（全ワーカーへ即時反映）', 'ok')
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
  }

  // ==================== SHARED HELPERS ====================
  function renderPagination (total, limit, offset, key) {
    const start = total === 0 ? 0 : offset + 1
    const end = Math.min(total, offset + limit)
    const hasPrev = offset > 0
    const hasNext = offset + limit < total
    return `
      <div class="pagination-bar">
        <span class="mono">${fmtNum(start)}–${fmtNum(end)} / 全 ${fmtNum(total)} 件</span>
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
      if (navDot) navDot.className = 'live-nav-dot'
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
          <button type="button" class="btn btn-sm btn-ghost" data-live-nav="live">司令室を見る</button>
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
          <button type="button" class="btn btn-sm btn-ghost" data-live-nav="live">ライブ司令室へ</button>
        </div>
      `
    } else {
      const statusCls = state.live.connected ? 'badge-ok' : 'badge-warn'
      const statusText = state.live.connected ? 'LIVE' : '待機中'
      el.innerHTML = `
        <div class="live-ticker-inner">
          <span class="badge ${statusCls}">${statusText}</span>
          <span class="muted">Zenoh イベントストリーム接続済み — 新着イベントはここに即時表示されます</span>
          <button type="button" class="btn btn-sm btn-ghost" data-live-nav="live">ライブ司令室へ</button>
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
          ${targetRoute ? `<button type="button" class="btn btn-sm btn-ghost" data-live-route="${targetRoute}">${escapeHtml(targetLabel)}</button>` : ''}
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
          <div class="kpi-value">${state.live.enabled ? (state.live.connected ? '接続中' : '再接続待ち') : '無効'}</div>
          <div class="kpi-sub">Master SSE ストリーム (${state.live.paused ? '一時停止中' : '自動更新'})</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Rust 解析ワーカー</div>
          <div class="kpi-value">${state.live.enabled ? (workerOk ? 'オンライン' : 'オフライン') : '無効'}</div>
          <div class="kpi-sub">${workerOk ? `v${escapeHtml(worker?.version || '0.1.0')} / threads=${escapeHtml(String(worker?.threads ?? '—'))}` : 'JS フォールバックで継続'}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">Discord Bot ハートビート</div>
          <div class="kpi-value">${state.live.enabled ? (botOk ? 'オンライン' : '待機中') : 'N/A'}</div>
          <div class="kpi-sub">${bot?.ts ? `最終: ${escapeHtml(fmtDate(bot.ts))}` : 'ステータス未受信'}</div>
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
              <button type="button" class="btn btn-sm ${state.live.filterKind === k ? 'btn-primary' : 'btn-ghost'}" data-live-kind="${escapeHtml(k)}">${escapeHtml(label)}</button>
            `).join('')}
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button type="button" id="live-pause-btn" class="btn btn-sm btn-ghost">${state.live.paused ? '受信再開' : '一時停止'}</button>
            <button type="button" id="live-clear-btn" class="btn btn-sm btn-ghost">表示クリア</button>
            <button type="button" id="live-reconnect-btn" class="btn btn-sm btn-ghost">再接続</button>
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
          b.className = `btn btn-sm ${state.live.filterKind === (b.dataset.liveKind || '') ? 'btn-primary' : 'btn-ghost'}`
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
    document.querySelectorAll('.nav-item').forEach(btn => {
      btn.addEventListener('click', () => navigate(btn.dataset.route))
    })
    $('global-guild-select').addEventListener('change', e => {
      state.guildId = e.target.value
      if (state.guildId) localStorage.setItem('rp_guild_id', state.guildId)
      else localStorage.removeItem('rp_guild_id')
      state.alertsFilter.offset = 0
      state.bansFilter.offset = 0
      state.mentionsFilter.offset = 0
      state.knowledgeFilter.offset = 0
      updateAlertBadge()
      startLiveStream()
      renderCurrentView()
    })
    $('refresh-btn').addEventListener('click', async () => {
      await loadGuilds().catch(() => {})
      await checkHealth()
      await renderCurrentView()
    })
    $('drawer-close-btn').addEventListener('click', closeDrawer)
    $('drawer-backdrop').addEventListener('click', closeDrawer)
    $('sidebar-open-btn').addEventListener('click', openSidebar)
    $('sidebar-close-btn').addEventListener('click', closeSidebar)
    $('sidebar-backdrop').addEventListener('click', closeSidebar)
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape') {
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
