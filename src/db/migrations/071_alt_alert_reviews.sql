-- Review workflow fields on alt_alerts (open / confirmed / false_positive / resolved + memo)
-- for the RoboPolice Web dashboard and staff triage.

ALTER TABLE alt_alerts
  ADD COLUMN IF NOT EXISTS review_status TEXT NOT NULL DEFAULT 'open'
    CHECK (review_status IN ('open', 'confirmed', 'false_positive', 'resolved')),
  ADD COLUMN IF NOT EXISTS review_note TEXT,
  ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS alt_alerts_guild_review_created
  ON alt_alerts (guild_id, review_status, created_at DESC);

COMMENT ON COLUMN alt_alerts.review_status IS 'モデレーターの確認ステータス（open: 未確認 / confirmed: 別垢確定 / false_positive: 誤検知 / resolved: 対応済み）';
COMMENT ON COLUMN alt_alerts.review_note IS 'モデレーターがWeb画面等から残した確認メモ';
COMMENT ON COLUMN alt_alerts.reviewed_at IS '確認ステータスやメモを最後に更新した日時';

CREATE OR REPLACE VIEW v_alt_alerts AS
SELECT
  a.id,
  a.guild_id,
  g.name AS guild_name,
  a.suspect_user_id,
  sp.username AS suspect_username,
  a.candidate_user_id,
  cp.username AS candidate_username,
  cp.status AS candidate_status,
  a.trigger,
  a.heuristic_score,
  a.ai_confidence,
  a.verdict,
  a.summary,
  a.created_at,
  a.review_status,
  a.review_note,
  a.reviewed_at
FROM alt_alerts a
JOIN guilds g ON g.id = a.guild_id
LEFT JOIN member_activity_profiles sp ON sp.guild_id = a.guild_id AND sp.user_id = a.suspect_user_id
LEFT JOIN member_activity_profiles cp ON cp.guild_id = a.guild_id AND cp.user_id = a.candidate_user_id;

COMMENT ON VIEW v_alt_alerts IS 'AIサブ垢検知のアラート・調査結果一覧（サーバー名・ユーザー名・候補ステータス・確認状態付き）';
COMMENT ON COLUMN v_alt_alerts.id IS 'アラート連番ID';
COMMENT ON COLUMN v_alt_alerts.guild_id IS 'DiscordサーバーID';
COMMENT ON COLUMN v_alt_alerts.guild_name IS 'Discordサーバー名';
COMMENT ON COLUMN v_alt_alerts.suspect_user_id IS '調査対象のDiscordユーザーID';
COMMENT ON COLUMN v_alt_alerts.suspect_username IS '調査対象の記録時点ユーザー名';
COMMENT ON COLUMN v_alt_alerts.candidate_user_id IS '同一人物候補のDiscordユーザーID';
COMMENT ON COLUMN v_alt_alerts.candidate_username IS '同一人物候補の記録時点ユーザー名';
COMMENT ON COLUMN v_alt_alerts.candidate_status IS '同一人物候補の状態（active / left / kicked / banned）';
COMMENT ON COLUMN v_alt_alerts.trigger IS '検知トリガー（join / messages / manual）';
COMMENT ON COLUMN v_alt_alerts.heuristic_score IS 'ルール・特徴量スコア（0〜100）';
COMMENT ON COLUMN v_alt_alerts.ai_confidence IS 'AI判定確信度（0〜100）';
COMMENT ON COLUMN v_alt_alerts.verdict IS '総合判定（likely_alt / possible_alt / unlikely / insufficient）';
COMMENT ON COLUMN v_alt_alerts.summary IS '判定根拠の要約';
COMMENT ON COLUMN v_alt_alerts.created_at IS 'アラート記録日時';
COMMENT ON COLUMN v_alt_alerts.review_status IS 'モデレーターの確認ステータス（open / confirmed / false_positive / resolved）';
COMMENT ON COLUMN v_alt_alerts.review_note IS 'モデレーターの確認メモ';
COMMENT ON COLUMN v_alt_alerts.reviewed_at IS '確認ステータスを最後に更新した日時';
