-- サーバー単位の Discord サーバータグ（User.primary_guild）監視ルール。
-- 各サーバーが任意のタグ（タグ元サーバーID または 表示タグ文字列）を監視し、
-- ルールごとに「ランダム遅延後のロール付与」または「モデレーター通知のみ」を選べる（自動 Kick/BAN なし）。
-- 照合値・ロールIDの形式やアクションとロールの整合性は DB 側の CHECK でも保証し、
-- アプリ側の検証漏れがあっても不正な行が残らないようにする。

CREATE TABLE IF NOT EXISTS guild_server_tag_rules (
  id BIGSERIAL PRIMARY KEY,
  guild_id TEXT NOT NULL REFERENCES guilds (id) ON DELETE CASCADE,
  match_type TEXT NOT NULL CHECK (match_type IN ('guild_id', 'tag_text')),
  match_value TEXT NOT NULL,
  action TEXT NOT NULL DEFAULT 'role' CHECK (action IN ('role', 'alert')),
  role_id TEXT CHECK (role_id ~ '^[0-9]{15,22}$'),
  delay_min_sec INTEGER NOT NULL DEFAULT 30 CHECK (delay_min_sec BETWEEN 0 AND 86400),
  delay_max_sec INTEGER NOT NULL DEFAULT 300 CHECK (delay_max_sec BETWEEN 0 AND 86400),
  note TEXT CHECK (char_length(note) <= 200),
  enabled BOOLEAN NOT NULL DEFAULT true,
  updated_by TEXT CHECK (char_length(updated_by) <= 64),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT guild_server_tag_rules_delay_range CHECK (delay_min_sec <= delay_max_sec),
  CONSTRAINT guild_server_tag_rules_role_matches_action CHECK ((action = 'role') = (role_id IS NOT NULL)),
  CONSTRAINT guild_server_tag_rules_match_value_format CHECK (
    (match_type = 'guild_id' AND match_value ~ '^[0-9]{15,22}$') OR
    (match_type = 'tag_text' AND char_length(match_value) BETWEEN 1 AND 16 AND match_value = lower(match_value) AND match_value !~ '[[:space:][:cntrl:]]')
  ),
  -- 先頭列 guild_id により guild_id 外部キー／サーバー単位の一覧取得もこの一意索引で賄う。
  CONSTRAINT guild_server_tag_rules_guild_match UNIQUE (guild_id, match_type, match_value)
);

COMMENT ON TABLE guild_server_tag_rules IS 'サーバー単位のDiscordサーバータグ（User.primary_guild）監視ルール（ランダム遅延後のロール付与またはモデレーター通知のみ、自動Kick/BANなし）';
COMMENT ON COLUMN guild_server_tag_rules.id IS 'ルール連番ID';
COMMENT ON COLUMN guild_server_tag_rules.guild_id IS 'ルールを適用するDiscordサーバーID';
COMMENT ON COLUMN guild_server_tag_rules.match_type IS '照合方法（guild_id: タグ元サーバーIDで照合 / tag_text: 表示タグ文字列で大文字小文字を区別せず照合）';
COMMENT ON COLUMN guild_server_tag_rules.match_value IS '正規化済みの照合値（guild_id はタグ元サーバーの数字ID、tag_text は小文字化した1〜16文字のタグ文字列）';
COMMENT ON COLUMN guild_server_tag_rules.action IS '一致時の処置（role: ランダム遅延後に role_id を付与し通知 / alert: 要注意記録と通知のみ）';
COMMENT ON COLUMN guild_server_tag_rules.role_id IS 'action = role のとき付与するDiscordロールID（alert ルールは必ずNULL）';
COMMENT ON COLUMN guild_server_tag_rules.delay_min_sec IS 'ロール付与までのランダム遅延の最小秒数（0〜86400）';
COMMENT ON COLUMN guild_server_tag_rules.delay_max_sec IS 'ロール付与までのランダム遅延の最大秒数（0〜86400、delay_min_sec 以上）';
COMMENT ON COLUMN guild_server_tag_rules.note IS 'このタグを監視する理由などのスタッフ用メモ（200文字以内）';
COMMENT ON COLUMN guild_server_tag_rules.enabled IS 'このルールが現在有効かどうか';
COMMENT ON COLUMN guild_server_tag_rules.updated_by IS 'ルールを最後に作成・更新した操作者（discord:<ユーザーID> または web-console）';
COMMENT ON COLUMN guild_server_tag_rules.created_at IS 'ルールの作成日時';
COMMENT ON COLUMN guild_server_tag_rules.updated_at IS 'ルールの最終更新日時';
