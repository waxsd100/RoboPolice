-- Consolidate 8 over-normalized satellite tables back into their parent tables (37 -> 29 tables)
-- with zero data loss and zero feature loss, eliminating extra INSERT round-trips, correlated
-- subqueries, and LATERAL joins across messages, knowledge, Steam, and mention logs:
--   1. message_replies + message_attachments -> messages (reply_to, attachment_urls)
--   2. knowledge_fact_aliases -> knowledge_facts (aliases TEXT[])
--   3. steam_apps -> steam_games (name, name_en)
--   4. mention_log_follow_ups + mention_log_tree + mention_log_events -> mention_logs
--      (parent_id, follow_up_message_ids, block_reason, fallbacks, events JSONB, updated_at, finished_at)
--   5. mention_ai_messages -> mention_ai_calls (messages JSONB)

-- ============================================================================
-- 1. Messages: message_replies + message_attachments -> messages
-- ============================================================================
-- Metadata-only nullable column additions on messages (no heap rewrite on large production tables).
ALTER TABLE messages
  ADD COLUMN IF NOT EXISTS reply_to TEXT,
  ADD COLUMN IF NOT EXISTS attachment_urls TEXT[];

UPDATE messages m
SET reply_to = r.reply_to
FROM message_replies r
WHERE m.id = r.message_id;

UPDATE messages m
SET attachment_urls = a.urls
FROM (
  SELECT message_id, array_agg(url ORDER BY position) AS urls
  FROM message_attachments
  GROUP BY message_id
) a
WHERE m.id = a.message_id;

CREATE INDEX IF NOT EXISTS messages_reply_to
  ON messages (reply_to)
  WHERE reply_to IS NOT NULL;

DROP VIEW IF EXISTS v_messages;
DROP TABLE message_replies, message_attachments;

COMMENT ON COLUMN messages.reply_to IS '返信先メッセージのDiscord ID（返信でないメッセージはNULL）';
COMMENT ON COLUMN messages.attachment_urls IS '添付画像URLの配列（並び順通り、添付なしはNULL）';

CREATE VIEW v_messages AS
SELECT
  m.id,
  m.guild_id,
  g.name AS guild_name,
  m.channel_id,
  c.name AS channel_name,
  m.author_id,
  m.content,
  COALESCE(m.attachment_urls, '{}') AS attachment_urls,
  m.reply_to,
  m.ts,
  (m.embedding IS NOT NULL) AS has_embedding,
  m.embedding_model::text AS embedding_model,
  m.embedding_batch
FROM messages m
LEFT JOIN guilds g ON g.id = m.guild_id
LEFT JOIN discord_channels c ON c.id = m.channel_id;

COMMENT ON VIEW v_messages IS '保存されたDiscordメッセージ一覧（サーバー名・チャンネル名・添付画像配列・返信先付き、ベクトル列除外）';
COMMENT ON COLUMN v_messages.id IS 'DiscordメッセージID';
COMMENT ON COLUMN v_messages.guild_id IS '投稿先DiscordサーバーID（DM等はNULL）';
COMMENT ON COLUMN v_messages.guild_name IS '投稿先Discordサーバー名';
COMMENT ON COLUMN v_messages.channel_id IS '投稿先DiscordチャンネルID';
COMMENT ON COLUMN v_messages.channel_name IS '投稿先Discordチャンネル名';
COMMENT ON COLUMN v_messages.author_id IS '投稿者のDiscordユーザーID';
COMMENT ON COLUMN v_messages.content IS '保存されているメッセージ本文';
COMMENT ON COLUMN v_messages.attachment_urls IS '添付画像URLの配列（並び順通り）';
COMMENT ON COLUMN v_messages.reply_to IS '返信先メッセージのDiscord ID（返信でない場合はNULL）';
COMMENT ON COLUMN v_messages.ts IS 'メッセージの投稿日時';
COMMENT ON COLUMN v_messages.has_embedding IS 'ベクトル埋め込みが生成済みかどうか';
COMMENT ON COLUMN v_messages.embedding_model IS '埋め込み処理に使用したモデル名';
COMMENT ON COLUMN v_messages.embedding_batch IS '処理中の埋め込みバッチジョブ名';

-- ============================================================================
-- 2. Knowledge: knowledge_fact_aliases -> knowledge_facts.aliases
-- ============================================================================
ALTER TABLE knowledge_facts
  ADD COLUMN IF NOT EXISTS aliases TEXT[] NOT NULL DEFAULT '{}';

UPDATE knowledge_facts f
SET aliases = a.aliases
FROM (
  SELECT fact_id, array_agg(alias ORDER BY alias_position) AS aliases
  FROM knowledge_fact_aliases
  GROUP BY fact_id
) a
WHERE f.id = a.fact_id;

DROP VIEW IF EXISTS v_knowledge_facts;
DROP TABLE knowledge_fact_aliases;

COMMENT ON COLUMN knowledge_facts.aliases IS '別名・表記ゆれの配列（抽出順）';

CREATE VIEW v_knowledge_facts AS
SELECT
  f.id,
  f.source,
  f.kind,
  f.name,
  f.aliases,
  f.content,
  f.url,
  p.title AS page_title,
  f.position,
  s.heading,
  (f.embedding IS NOT NULL) AS has_embedding,
  f.embedding_model::text AS embedding_model
FROM knowledge_facts f
JOIN knowledge_sections s ON s.source = f.source AND s.url = f.url AND s.position = f.position
JOIN knowledge_pages p ON p.source = f.source AND p.url = f.url;

COMMENT ON VIEW v_knowledge_facts IS '知識セクションから抽出された構造化ファクト一覧（ページタイトル・見出し・別名配列付き、ベクトル列除外）';
COMMENT ON COLUMN v_knowledge_facts.id IS '知識ファクトID';
COMMENT ON COLUMN v_knowledge_facts.source IS '知識ソース種別（wiki / x / discord / web / youtube）';
COMMENT ON COLUMN v_knowledge_facts.kind IS 'ファクト分類（character / term / episode等）';
COMMENT ON COLUMN v_knowledge_facts.name IS 'ファクトの名称・見出し語';
COMMENT ON COLUMN v_knowledge_facts.aliases IS '別名・表記ゆれの配列';
COMMENT ON COLUMN v_knowledge_facts.content IS 'ファクトの説明内容';
COMMENT ON COLUMN v_knowledge_facts.url IS '抽出元ページのURL';
COMMENT ON COLUMN v_knowledge_facts.page_title IS '抽出元ページのタイトル';
COMMENT ON COLUMN v_knowledge_facts.position IS '抽出元セクションの並び順';
COMMENT ON COLUMN v_knowledge_facts.heading IS '抽出元セクションの見出し';
COMMENT ON COLUMN v_knowledge_facts.has_embedding IS 'ベクトル埋め込みが生成済みかどうか';
COMMENT ON COLUMN v_knowledge_facts.embedding_model IS '埋め込み生成に使用したモデル名';

-- ============================================================================
-- 3. Steam: steam_apps -> steam_games (name, name_en)
-- ============================================================================
ALTER TABLE steam_games
  ADD COLUMN IF NOT EXISTS name TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS name_en TEXT;

UPDATE steam_games g
SET name = a.name,
    name_en = a.name_en
FROM steam_apps a
WHERE g.app_id = a.app_id;

UPDATE steam_games
SET name = 'App ' || app_id::text
WHERE name = '';

DROP VIEW IF EXISTS v_steam_games;
ALTER TABLE steam_games DROP CONSTRAINT IF EXISTS steam_games_app_fkey;
DROP TABLE steam_apps;

COMMENT ON COLUMN steam_games.app_id IS 'SteamアプリケーションID';
COMMENT ON COLUMN steam_games.name IS 'ゲームの日本語タイトル（未取得時は App <app_id>）';
COMMENT ON COLUMN steam_games.name_en IS 'ゲームの英語タイトル（日本語名と同一または未取得時はNULL）';

CREATE VIEW v_steam_games AS
SELECT
  g.steam_id,
  p.account_ref,
  p.persona_name,
  g.app_id,
  g.name AS app_name,
  g.name_en AS app_name_en,
  g.owned,
  g.playtime_hours,
  g.recent_hours,
  g.first_played_at,
  g.last_played_at,
  g.wishlisted,
  g.wishlist_priority,
  g.wishlisted_at,
  (g.review_content IS NOT NULL) AS has_review,
  g.review_recommended,
  g.review_hours,
  g.review_posted,
  g.review_content,
  g.review_url,
  g.review_position
FROM steam_games g
JOIN steam_profiles p ON p.steam_id = g.steam_id;

COMMENT ON VIEW v_steam_games IS 'フォロー中のSteamアカウントの所持ゲーム・プレイ時間・ウィッシュリスト・レビュー統合一覧（ゲーム名付き）';
COMMENT ON COLUMN v_steam_games.steam_id IS '64bit Steam ID';
COMMENT ON COLUMN v_steam_games.account_ref IS '設定されたSteamアカウント識別子';
COMMENT ON COLUMN v_steam_games.persona_name IS 'Steamプロフィール表示名';
COMMENT ON COLUMN v_steam_games.app_id IS 'SteamアプリケーションID';
COMMENT ON COLUMN v_steam_games.app_name IS 'ゲームの日本語タイトル（またはデフォルト名）';
COMMENT ON COLUMN v_steam_games.app_name_en IS 'ゲームの英語タイトル';
COMMENT ON COLUMN v_steam_games.owned IS '所持またはプレイ履歴があるゲームかどうか';
COMMENT ON COLUMN v_steam_games.playtime_hours IS '累計プレイ時間（時間単位）';
COMMENT ON COLUMN v_steam_games.recent_hours IS '直近2週間のプレイ時間（時間単位）';
COMMENT ON COLUMN v_steam_games.first_played_at IS 'Botが最初にプレイを確認した日時';
COMMENT ON COLUMN v_steam_games.last_played_at IS 'Botが最後にプレイ増加を確認した日時';
COMMENT ON COLUMN v_steam_games.wishlisted IS 'ウィッシュリストに登録されているかどうか';
COMMENT ON COLUMN v_steam_games.wishlist_priority IS 'ウィッシュリスト内の優先順位';
COMMENT ON COLUMN v_steam_games.wishlisted_at IS 'ウィッシュリストへの追加日時';
COMMENT ON COLUMN v_steam_games.has_review IS 'レビューが投稿されているかどうか';
COMMENT ON COLUMN v_steam_games.review_recommended IS 'レビュー評価（true: おすすめ / false: おすすめしない）';
COMMENT ON COLUMN v_steam_games.review_hours IS 'レビュー投稿時点のプレイ時間（時間単位）';
COMMENT ON COLUMN v_steam_games.review_posted IS 'レビュー投稿日の表示テキスト';
COMMENT ON COLUMN v_steam_games.review_content IS 'レビュー本文テキスト';
COMMENT ON COLUMN v_steam_games.review_url IS 'SteamレビューページのURL';
COMMENT ON COLUMN v_steam_games.review_position IS 'プロフィール上のレビュー並び順（0始まり）';

-- ============================================================================
-- 4. Mention logs: mention_log_follow_ups + mention_log_tree + mention_log_events -> mention_logs
-- ============================================================================
ALTER TABLE mention_logs
  ADD COLUMN IF NOT EXISTS parent_id BIGINT REFERENCES mention_logs(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS follow_up_message_ids TEXT[],
  ADD COLUMN IF NOT EXISTS block_reason TEXT,
  ADD COLUMN IF NOT EXISTS fallbacks TEXT,
  ADD COLUMN IF NOT EXISTS events JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN IF NOT EXISTS finished_at TIMESTAMPTZ;

UPDATE mention_logs l
SET parent_id = t.ancestor_id
FROM mention_log_tree t
WHERE t.descendant_id = l.id AND t.depth = 1;

UPDATE mention_logs l
SET follow_up_message_ids = f.ids
FROM (
  SELECT mention_log_id, array_agg(message_id ORDER BY seq) AS ids
  FROM mention_log_follow_ups
  GROUP BY mention_log_id
) f
WHERE l.id = f.mention_log_id;

UPDATE mention_logs l
SET
  block_reason = ev.block_reason,
  fallbacks = ev.fallbacks,
  finished_at = ev.finished_at,
  updated_at = GREATEST(l.created_at, COALESCE(ev.max_at, l.created_at)),
  events = COALESCE(ev.events, '[]'::jsonb)
FROM (
  SELECT
    mention_log_id,
    (array_agg(detail ORDER BY id DESC) FILTER (WHERE event = 'refused'))[1] AS block_reason,
    string_agg(detail, '; ' ORDER BY id) FILTER (WHERE event = 'fallback') AS fallbacks,
    max(at) FILTER (WHERE event = 'status' AND detail IN ('done', 'failed')) AS finished_at,
    max(at) AS max_at,
    jsonb_agg(jsonb_build_object('at', at, 'event', event, 'detail', detail) ORDER BY id) AS events
  FROM mention_log_events
  GROUP BY mention_log_id
) ev
WHERE l.id = ev.mention_log_id;

CREATE INDEX IF NOT EXISTS mention_logs_parent ON mention_logs (parent_id);
CREATE INDEX IF NOT EXISTS mention_logs_follow_ups
  ON mention_logs USING gin (follow_up_message_ids)
  WHERE follow_up_message_ids IS NOT NULL;

COMMENT ON COLUMN mention_logs.parent_id IS 'このメンションが返信した先のメンション（mention_logs.id、返信でなければNULL）';
COMMENT ON COLUMN mention_logs.follow_up_message_ids IS 'BOTの返事が複数メッセージに分かれたときの2つ目以降のメッセージID配列（1つ目は reply_message_id、分割なしはNULL）';
COMMENT ON COLUMN mention_logs.block_reason IS 'Googleが依頼を拒否したときの理由（SAFETY / PROHIBITED_CONTENT等、拒否なしはNULL）';
COMMENT ON COLUMN mention_logs.fallbacks IS '処理中に実行したモデル切替・リトライ等の履歴（"; "区切り、なしはNULL）';
COMMENT ON COLUMN mention_logs.events IS '処理中の状態遷移・切替・拒否イベントの時系列JSON配列（[{at, event, detail}]）';
COMMENT ON COLUMN mention_logs.updated_at IS '状態・イベントを最後に更新した日時';
COMMENT ON COLUMN mention_logs.finished_at IS '処理が完了またはエラー終了した日時（進行中はNULL）';
COMMENT ON COLUMN mention_logs.status IS '今の状態（received: 受付 / generating: 生成中 / waiting: 応答待ち / done: 完了 / failed: エラー）。履歴は events';

-- ============================================================================
-- 5. Mention AI transcript: mention_ai_messages -> mention_ai_calls.messages JSONB
-- ============================================================================
ALTER TABLE mention_ai_calls
  ADD COLUMN IF NOT EXISTS messages JSONB NOT NULL DEFAULT '[]'::jsonb;

UPDATE mention_ai_calls a
SET messages = m.items
FROM (
  SELECT
    call_id,
    jsonb_agg(
      jsonb_build_object(
        'seq', seq,
        'direction', direction,
        'turn', turn,
        'role', role,
        'kind', kind,
        'name', name,
        'content', content
      ) ORDER BY seq
    ) AS items
  FROM mention_ai_messages
  GROUP BY call_id
) m
WHERE a.id = m.call_id;

COMMENT ON COLUMN mention_ai_calls.messages IS 'AI呼び出しで送受信したメッセージのJSON配列（[{seq, direction, turn, role, kind, name, content}]）';

-- Drop dependent views before dropping consolidated tables, then recreate all 5 mention views cleanly.
DROP VIEW IF EXISTS v_mention_ai_messages;
DROP VIEW IF EXISTS v_mention_ai_calls;
DROP VIEW IF EXISTS v_mention_log_events;
DROP VIEW IF EXISTS v_mention_threads;
DROP VIEW IF EXISTS v_mention_logs;

DROP TABLE mention_ai_messages, mention_log_events, mention_log_follow_ups, mention_log_tree;

-- ============================================================================
-- Recreated Views: v_mention_logs, v_mention_log_events, v_mention_threads,
--                  v_mention_ai_calls, v_mention_ai_messages
-- ============================================================================
CREATE VIEW v_mention_logs AS
SELECT
  l.id,
  l.guild_id,
  g.name AS guild_name,
  l.channel_id,
  c.name AS channel_name,
  l.message_id,
  l.reply_message_id,
  l.follow_up_message_ids,
  l.parent_id,
  l.user_id,
  l.user_name,
  CASE WHEN l.status NOT IN ('done', 'failed') AND t.updated_at < now() - INTERVAL '30 minutes' THEN 'interrupted' ELSE l.status END AS status,
  l.kind,
  l.model,
  l.request,
  l.prompt,
  l.response,
  l.block_reason,
  l.fallbacks,
  l.context,
  l.prompt_tokens,
  l.cached_tokens,
  l.output_tokens,
  l.thinking_tokens,
  (l.prompt_tokens + l.output_tokens + l.thinking_tokens) AS total_tokens,
  l.gemini_calls,
  t.ai_calls,
  l.created_at,
  t.updated_at,
  l.finished_at,
  EXTRACT(EPOCH FROM (COALESCE(l.finished_at, t.updated_at) - l.created_at))::numeric(10, 1) AS seconds
FROM mention_logs l
LEFT JOIN guilds g ON g.id = l.guild_id
LEFT JOIN discord_channels c ON c.id = l.channel_id
LEFT JOIN LATERAL (
  SELECT
    count(*) AS ai_calls,
    GREATEST(l.created_at, l.updated_at, COALESCE(max(a.called_at), l.created_at)) AS updated_at
  FROM mention_ai_calls a
  WHERE a.mention_log_id = l.id
) t ON true;

COMMENT ON VIEW v_mention_logs IS 'メンションごとの一覧（今の状態・結果・拒否の理由・途中の切り替え・トークン数・かかった時間。サーバー名・チャンネル名付き）';
COMMENT ON COLUMN v_mention_logs.id IS 'メンションログID（mention_logs.id）';
COMMENT ON COLUMN v_mention_logs.guild_id IS 'DiscordサーバーID';
COMMENT ON COLUMN v_mention_logs.guild_name IS 'Discordサーバー名';
COMMENT ON COLUMN v_mention_logs.channel_id IS 'DiscordチャンネルID';
COMMENT ON COLUMN v_mention_logs.channel_name IS 'Discordチャンネル名';
COMMENT ON COLUMN v_mention_logs.message_id IS 'メンバーが送ったメンションのメッセージID';
COMMENT ON COLUMN v_mention_logs.reply_message_id IS 'BOT の返事のメッセージID（分かれたときは1つ目）';
COMMENT ON COLUMN v_mention_logs.follow_up_message_ids IS '返事が分かれたときの2つ目以降のメッセージID配列（なければ NULL）';
COMMENT ON COLUMN v_mention_logs.parent_id IS '返信した先のメンション（mention_logs.parent_id。返信でなければ NULL。会話全体は v_mention_threads）';
COMMENT ON COLUMN v_mention_logs.user_id IS '依頼したメンバーのDiscordユーザーID';
COMMENT ON COLUMN v_mention_logs.user_name IS '依頼したメンバーのユーザー名';
COMMENT ON COLUMN v_mention_logs.status IS '今の状態（received・generating・waiting・done・failed。終わらないまま 30 分以上何も記録されていなければ interrupted）';
COMMENT ON COLUMN v_mention_logs.kind IS '結果の種類（chat / event / forum / message / error / refused / cancelled）。終わるまでは NULL';
COMMENT ON COLUMN v_mention_logs.model IS '応答に使った AI モデル（引き継いだときは矢印区切り）';
COMMENT ON COLUMN v_mention_logs.request IS 'メンバーが書いた依頼文（メンション部分を除く）';
COMMENT ON COLUMN v_mention_logs.prompt IS 'AI に送った依頼の本文すべて（サーバーの情報・最近の会話・返信先・依頼文など）';
COMMENT ON COLUMN v_mention_logs.response IS 'BOT が返した内容。終わるまでは NULL';
COMMENT ON COLUMN v_mention_logs.block_reason IS 'Google が拒否したときの理由（拒否されていなければ NULL）';
COMMENT ON COLUMN v_mention_logs.fallbacks IS '途中で切り替えたこと（聞き直し・引き継ぎなど。なければ NULL）';
COMMENT ON COLUMN v_mention_logs.context IS '依頼と一緒に Gemini へ送ったもの';
COMMENT ON COLUMN v_mention_logs.prompt_tokens IS '入力トークン数（合計）';
COMMENT ON COLUMN v_mention_logs.cached_tokens IS '入力トークンのうちキャッシュから使った数';
COMMENT ON COLUMN v_mention_logs.output_tokens IS '出力トークン数';
COMMENT ON COLUMN v_mention_logs.thinking_tokens IS '思考トークン数';
COMMENT ON COLUMN v_mention_logs.total_tokens IS '総トークン数（入力＋出力＋思考）';
COMMENT ON COLUMN v_mention_logs.gemini_calls IS 'AI に送ったリクエストの数（送り直しを含む。v_mention_ai_calls の attempts の合計）';
COMMENT ON COLUMN v_mention_logs.ai_calls IS 'AI を呼んだ回数（送り直しは1回と数える。中身は v_mention_ai_calls・v_mention_ai_messages）';
COMMENT ON COLUMN v_mention_logs.created_at IS 'メンションが届いた日時';
COMMENT ON COLUMN v_mention_logs.updated_at IS '最後に何か（状態・切り替え・AI の呼び出し）が記録された日時';
COMMENT ON COLUMN v_mention_logs.finished_at IS '終わった日時（終わっていなければ NULL）';
COMMENT ON COLUMN v_mention_logs.seconds IS '届いてから終わるまで（終わっていなければ最後の記録まで）の秒数';

CREATE VIEW v_mention_log_events AS
SELECT
  l.id AS mention_log_id,
  l.request,
  e.ord::bigint AS event_id,
  (e.item->>'at')::timestamptz AS at,
  e.item->>'event' AS event,
  e.item->>'detail' AS detail,
  EXTRACT(EPOCH FROM ((e.item->>'at')::timestamptz - l.created_at))::numeric(10, 1) AS seconds
FROM mention_logs l
CROSS JOIN LATERAL jsonb_array_elements(l.events) WITH ORDINALITY AS e(item, ord);

COMMENT ON VIEW v_mention_log_events IS 'メンションを処理する間に起きたことの流れ（状態の移り変わり・途中の切り替え・拒否）。mention_log_id・event_id の順に読む';
COMMENT ON COLUMN v_mention_log_events.mention_log_id IS 'メンションログID（mention_logs.id）';
COMMENT ON COLUMN v_mention_log_events.request IS 'メンバーが書いた依頼文';
COMMENT ON COLUMN v_mention_log_events.event_id IS 'イベント連番（起きた順、1始まり）';
COMMENT ON COLUMN v_mention_log_events.at IS '起きた日時';
COMMENT ON COLUMN v_mention_log_events.event IS '何が起きたか（status・fallback・refused）';
COMMENT ON COLUMN v_mention_log_events.detail IS '新しい状態、切り替えの内容、または拒否の理由';
COMMENT ON COLUMN v_mention_log_events.seconds IS 'メンションが届いてからの秒数';

CREATE VIEW v_mention_threads AS
WITH RECURSIVE tree AS (
  SELECT id AS thread_id, 0 AS depth, id AS mention_log_id
  FROM mention_logs
  WHERE parent_id IS NULL
  UNION ALL
  SELECT t.thread_id, t.depth + 1, l.id
  FROM mention_logs l
  JOIN tree t ON l.parent_id = t.mention_log_id
  WHERE t.depth < 100
)
SELECT
  t.thread_id,
  t.depth,
  l.id AS mention_log_id,
  l.parent_id,
  l.created_at,
  l.guild_id,
  g.name AS guild_name,
  l.channel_id,
  l.user_name,
  l.status,
  l.kind,
  l.request,
  l.response,
  l.block_reason,
  l.model,
  (SELECT count(*) FROM mention_ai_calls a WHERE a.mention_log_id = l.id) AS ai_calls
FROM tree t
JOIN mention_logs l ON l.id = t.mention_log_id
LEFT JOIN guilds g ON g.id = l.guild_id;

COMMENT ON VIEW v_mention_threads IS '返信でつながったメンションの会話（thread_id が最初のメンション。thread_id・depth・created_at の順に読むと会話の流れになる。枝分かれしたときは同じ depth に複数）';
COMMENT ON COLUMN v_mention_threads.thread_id IS '会話の最初のメンション（mention_logs.id）';
COMMENT ON COLUMN v_mention_threads.depth IS '最初のメンションから何段下か（最初は 0）';
COMMENT ON COLUMN v_mention_threads.mention_log_id IS 'メンションログID（mention_logs.id）';
COMMENT ON COLUMN v_mention_threads.parent_id IS '返信した先のメンション（mention_logs.id。最初のメンションは NULL）';
COMMENT ON COLUMN v_mention_threads.created_at IS 'メンションが届いた日時';
COMMENT ON COLUMN v_mention_threads.guild_id IS 'DiscordサーバーID';
COMMENT ON COLUMN v_mention_threads.guild_name IS 'Discordサーバー名';
COMMENT ON COLUMN v_mention_threads.channel_id IS 'DiscordチャンネルID';
COMMENT ON COLUMN v_mention_threads.user_name IS '依頼したメンバーの名前';
COMMENT ON COLUMN v_mention_threads.status IS '今の状態（received・generating・waiting・done・failed）';
COMMENT ON COLUMN v_mention_threads.kind IS '結果の種類（chat・refused など）。終わるまでは NULL';
COMMENT ON COLUMN v_mention_threads.request IS 'メンバーが書いた依頼文';
COMMENT ON COLUMN v_mention_threads.response IS 'BOT が返した内容';
COMMENT ON COLUMN v_mention_threads.block_reason IS 'Google が拒否したときの理由';
COMMENT ON COLUMN v_mention_threads.model IS '応答に使った AI モデル';
COMMENT ON COLUMN v_mention_threads.ai_calls IS 'AI を呼んだ回数（中身は v_mention_ai_calls・v_mention_ai_messages）';

CREATE VIEW v_mention_ai_calls AS
SELECT
  a.mention_log_id,
  l.created_at AS mention_at,
  l.guild_id,
  g.name AS guild_name,
  l.user_name,
  l.request,
  l.kind AS mention_kind,
  a.seq,
  a.id AS call_id,
  a.called_at,
  a.model,
  a.purpose,
  a.finish_reason,
  a.block_reason,
  COALESCE(
    (SELECT string_agg(r->>'category' || ':' || COALESCE(r->>'probability', '?'), ', ')
       FROM jsonb_array_elements(COALESCE(a.safety_ratings, '[]'::jsonb)) r
       WHERE (r->>'blocked')::boolean IS TRUE),
    CASE WHEN a.finish_reason = 'SAFETY' THEN
      (SELECT string_agg(r->>'category' || ':' || (r->>'probability'), ', ')
         FROM jsonb_array_elements(COALESCE(a.safety_ratings, '[]'::jsonb)) r
         JOIN jsonb_array_elements(COALESCE(a.safety_settings, '[]'::jsonb)) s ON s->>'category' = r->>'category'
         WHERE (CASE r->>'probability' WHEN 'LOW' THEN 1 WHEN 'MEDIUM' THEN 2 WHEN 'HIGH' THEN 3 ELSE 0 END)
            >= (CASE s->>'threshold' WHEN 'BLOCK_LOW_AND_ABOVE' THEN 1 WHEN 'BLOCK_MEDIUM_AND_ABOVE' THEN 2 WHEN 'BLOCK_ONLY_HIGH' THEN 3 ELSE 99 END))
    END
  ) AS blocked_by,
  a.safety_ratings,
  a.safety_settings,
  array_length(a.tools, 1) AS tool_count,
  a.tools,
  (SELECT count(*) FROM jsonb_array_elements(a.messages) m WHERE m->>'direction' = 'sent') AS sent_messages,
  (SELECT string_agg((m->>'kind') || COALESCE('(' || (m->>'name') || ')', '') || ': ' || left(m->>'content', 200), E'\n' ORDER BY (m->>'seq')::integer)
     FROM jsonb_array_elements(a.messages) m WHERE m->>'direction' = 'received') AS received,
  a.system_hash,
  left(s.text, 200) AS system_head,
  a.cached_content,
  a.generation_config,
  a.usage,
  a.error,
  a.attempts
FROM mention_ai_calls a
JOIN mention_logs l ON l.id = a.mention_log_id
LEFT JOIN guilds g ON g.id = l.guild_id
LEFT JOIN mention_ai_systems s ON s.hash = a.system_hash;

COMMENT ON VIEW v_mention_ai_calls IS 'メンションのために AI を呼んだ1回ごとの一覧（どのメンションか・止まった理由と安全判定・返ってきた内容の先頭）。mention_log_id・seq の順に読む';
COMMENT ON COLUMN v_mention_ai_calls.mention_log_id IS 'メンションログID（mention_logs.id）';
COMMENT ON COLUMN v_mention_ai_calls.mention_at IS 'メンションの日時';
COMMENT ON COLUMN v_mention_ai_calls.guild_id IS 'DiscordサーバーID';
COMMENT ON COLUMN v_mention_ai_calls.guild_name IS 'Discordサーバー名';
COMMENT ON COLUMN v_mention_ai_calls.user_name IS '依頼したメンバーの名前';
COMMENT ON COLUMN v_mention_ai_calls.request IS 'メンバーが書いた依頼文';
COMMENT ON COLUMN v_mention_ai_calls.mention_kind IS 'メンションの結果（chat・refused など）';
COMMENT ON COLUMN v_mention_ai_calls.seq IS 'そのメンションの中での呼び出しの順番（0 から）';
COMMENT ON COLUMN v_mention_ai_calls.call_id IS '呼び出しID（mention_ai_calls.id。v_mention_ai_messages.call_id と同じ）';
COMMENT ON COLUMN v_mention_ai_calls.called_at IS '呼び出した日時';
COMMENT ON COLUMN v_mention_ai_calls.model IS '呼び出した AI モデル';
COMMENT ON COLUMN v_mention_ai_calls.purpose IS '何のための呼び出しか（mention・uncensored・embedding・cache など）';
COMMENT ON COLUMN v_mention_ai_calls.finish_reason IS '返事が終わった理由（STOP・SAFETY など）';
COMMENT ON COLUMN v_mention_ai_calls.block_reason IS '依頼そのものが拒否されたときの理由';
COMMENT ON COLUMN v_mention_ai_calls.blocked_by IS '止めた安全カテゴリと確率（例: HARM_CATEGORY_HARASSMENT:MEDIUM）。Google が blocked を付けていればそれ、なければ SAFETY で終わった呼び出しの、送った閾値以上と判定されたカテゴリ';
COMMENT ON COLUMN v_mention_ai_calls.safety_ratings IS '安全判定の内訳すべて';
COMMENT ON COLUMN v_mention_ai_calls.safety_settings IS '送った安全設定（カテゴリごとの閾値）';
COMMENT ON COLUMN v_mention_ai_calls.tool_count IS '渡したツールの数';
COMMENT ON COLUMN v_mention_ai_calls.tools IS '渡したツールの名前';
COMMENT ON COLUMN v_mention_ai_calls.sent_messages IS 'この呼び出しで新しく送ったメッセージの数';
COMMENT ON COLUMN v_mention_ai_calls.received IS '返ってきた内容（種類と先頭 200 文字、1行1つ）';
COMMENT ON COLUMN v_mention_ai_calls.system_hash IS 'システム指示（mention_ai_systems.hash）';
COMMENT ON COLUMN v_mention_ai_calls.system_head IS 'システム指示の先頭 200 文字（全文は mention_ai_systems.text）';
COMMENT ON COLUMN v_mention_ai_calls.cached_content IS '使った Gemini のキャッシュの名前';
COMMENT ON COLUMN v_mention_ai_calls.generation_config IS '送った生成の設定';
COMMENT ON COLUMN v_mention_ai_calls.usage IS 'トークン数';
COMMENT ON COLUMN v_mention_ai_calls.error IS '呼び出しが失敗したときのエラー';
COMMENT ON COLUMN v_mention_ai_calls.attempts IS '送った回数（送り直した分を含む）';

CREATE VIEW v_mention_ai_messages AS
SELECT
  a.mention_log_id,
  a.seq AS call_seq,
  (m->>'seq')::integer AS seq,
  a.id AS call_id,
  a.model,
  a.purpose,
  m->>'direction' AS direction,
  (m->>'turn')::integer AS turn,
  m->>'role' AS role,
  m->>'kind' AS kind,
  m->>'name' AS name,
  length(m->>'content') AS length,
  m->>'content' AS content
FROM mention_ai_calls a
CROSS JOIN LATERAL jsonb_array_elements(a.messages) AS m;

COMMENT ON VIEW v_mention_ai_messages IS 'AI に送ったメッセージと返ってきたメッセージを1件ずつ（mention_log_id・call_seq・seq の順に読むと、やり取りの流れになる。送った分は前の呼び出しから増えた分だけ）';
COMMENT ON COLUMN v_mention_ai_messages.mention_log_id IS 'メンションログID（mention_logs.id）';
COMMENT ON COLUMN v_mention_ai_messages.call_seq IS 'そのメンションの中での呼び出しの順番';
COMMENT ON COLUMN v_mention_ai_messages.seq IS 'その呼び出しの中での順番';
COMMENT ON COLUMN v_mention_ai_messages.call_id IS '呼び出しID（v_mention_ai_calls.call_id）';
COMMENT ON COLUMN v_mention_ai_messages.model IS '呼び出した AI モデル';
COMMENT ON COLUMN v_mention_ai_messages.purpose IS '何のための呼び出しか';
COMMENT ON COLUMN v_mention_ai_messages.direction IS 'sent: AI に送った / received: AI から返ってきた';
COMMENT ON COLUMN v_mention_ai_messages.turn IS '会話の中での番号（送ったメッセージだけ。0 が最初の依頼）';
COMMENT ON COLUMN v_mention_ai_messages.role IS '話し手（user・model・system・assistant・tool）';
COMMENT ON COLUMN v_mention_ai_messages.kind IS '種類（text・thought・function_call・function_response・picture）';
COMMENT ON COLUMN v_mention_ai_messages.name IS 'ツールの名前';
COMMENT ON COLUMN v_mention_ai_messages.length IS '本文の文字数';
COMMENT ON COLUMN v_mention_ai_messages.content IS '本文（ツールの引数・結果は JSON、画像は種類と大きさだけ）';
