-- サーバー単位のセキュリティ防御設定（1サーバー1行）。
-- トークン爆撃防御（token_*）と荒らし防御シールド／Gemini 判定AI（その他の列）は
-- どちらもメッセージ受信のたびに参照される 1:1 設定のため、1 テーブルにまとめて
-- 1 回の主キー参照・1 つのキャッシュで両方を取得できるようにしている。
-- 自動 Kick/BAN は持たず、処置は削除・タイムアウト・指定ロール付与・通知に限る。
-- 列の DEFAULT はアプリ側の既定値（settingsStore のフィールド定義）と一致させる。

CREATE TABLE IF NOT EXISTS guild_security_settings (
  guild_id TEXT PRIMARY KEY REFERENCES guilds (id) ON DELETE CASCADE,

  token_guard_enabled          BOOLEAN NOT NULL DEFAULT true,
  token_action                 TEXT NOT NULL DEFAULT 'delete_timeout'
                               CHECK (token_action IN ('delete_only', 'delete_timeout', 'delete_role')),
  token_role_id                TEXT CHECK (token_role_id ~ '^[0-9]{15,22}$'),
  token_timeout_sec            INTEGER NOT NULL DEFAULT 86400 CHECK (token_timeout_sec BETWEEN 60 AND 2419200),
  token_burst_threshold        SMALLINT NOT NULL DEFAULT 3 CHECK (token_burst_threshold BETWEEN 2 AND 50),
  token_burst_window_sec       SMALLINT NOT NULL DEFAULT 60 CHECK (token_burst_window_sec BETWEEN 10 AND 3600),
  token_burst_action           TEXT NOT NULL DEFAULT 'timeout' CHECK (token_burst_action IN ('none', 'timeout')),
  token_pause_invites_on_burst BOOLEAN NOT NULL DEFAULT true,
  token_scan_attachments       BOOLEAN NOT NULL DEFAULT true,
  token_automod_rule_id        TEXT CHECK (token_automod_rule_id ~ '^[0-9]{15,22}$'),

  dangerous_attachment_enabled BOOLEAN NOT NULL DEFAULT true,
  external_app_guard_enabled   BOOLEAN NOT NULL DEFAULT true,
  external_app_threshold       SMALLINT NOT NULL DEFAULT 3 CHECK (external_app_threshold BETWEEN 2 AND 20),
  external_app_window_sec      SMALLINT NOT NULL DEFAULT 15 CHECK (external_app_window_sec BETWEEN 5 AND 300),
  edit_trap_alert_enabled      BOOLEAN NOT NULL DEFAULT true,
  edit_trap_min_age_sec        INTEGER NOT NULL DEFAULT 300 CHECK (edit_trap_min_age_sec BETWEEN 30 AND 86400),
  thread_poll_guard_enabled    BOOLEAN NOT NULL DEFAULT true,
  thread_poll_threshold        SMALLINT NOT NULL DEFAULT 4 CHECK (thread_poll_threshold BETWEEN 2 AND 30),
  thread_poll_window_sec       SMALLINT NOT NULL DEFAULT 30 CHECK (thread_poll_window_sec BETWEEN 5 AND 300),
  shield_timeout_sec           INTEGER NOT NULL DEFAULT 3600 CHECK (shield_timeout_sec BETWEEN 60 AND 2419200),
  ai_mod_enabled               BOOLEAN NOT NULL DEFAULT true,
  ai_mod_scan_images           BOOLEAN NOT NULL DEFAULT true,
  ai_mod_action                TEXT NOT NULL DEFAULT 'alert_only'
                               CHECK (ai_mod_action IN ('alert_only', 'delete_alert', 'delete_timeout')),
  ai_mod_threshold             SMALLINT NOT NULL DEFAULT 75 CHECK (ai_mod_threshold BETWEEN 50 AND 99),
  ai_mod_daily_cap             SMALLINT NOT NULL DEFAULT 500 CHECK (ai_mod_daily_cap BETWEEN 0 AND 10000),

  updated_by TEXT CHECK (char_length(updated_by) <= 64),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),

  CONSTRAINT guild_security_settings_token_role_required CHECK (token_action <> 'delete_role' OR token_role_id IS NOT NULL)
);

COMMENT ON TABLE guild_security_settings IS 'サーバー単位のセキュリティ防御設定（トークン爆撃防御・危険添付・外部アプリ連投・Edit-to-Ban罠編集・スレッド/投票爆撃・Gemini判定AIモデレーション、自動Kick/BANなし）';
COMMENT ON COLUMN guild_security_settings.guild_id IS '設定を適用するDiscordサーバーID';
COMMENT ON COLUMN guild_security_settings.token_guard_enabled IS 'Discord認証トークン投下（トークン爆撃）のリアルタイム検知・自動削除を有効にするか';
COMMENT ON COLUMN guild_security_settings.token_action IS 'トークン検知時の処置（delete_only: 削除＋通知のみ / delete_timeout: 削除＋タイムアウト / delete_role: 削除＋指定ロール付与）';
COMMENT ON COLUMN guild_security_settings.token_role_id IS 'token_action = delete_role のとき付与するDiscordロールID';
COMMENT ON COLUMN guild_security_settings.token_timeout_sec IS 'トークン投下者へのタイムアウト秒数（60〜2419200）';
COMMENT ON COLUMN guild_security_settings.token_burst_threshold IS 'token_burst_window_sec 内のトークン検知件数がこの値以上で集団レイド（バースト）とみなす（2〜50）';
COMMENT ON COLUMN guild_security_settings.token_burst_window_sec IS 'トークン爆撃バースト判定のスライディング時間窓（秒、10〜3600）';
COMMENT ON COLUMN guild_security_settings.token_burst_action IS 'バースト中の処置の昇格（none: 昇格なし / timeout: タイムアウトへ昇格）';
COMMENT ON COLUMN guild_security_settings.token_pause_invites_on_burst IS 'バースト中にDiscord公式Incident Actions APIで招待とDMを一時停止するか';
COMMENT ON COLUMN guild_security_settings.token_scan_attachments IS '小さなテキスト系添付ファイル（Discord CDN）内のトークンも検査するか';
COMMENT ON COLUMN guild_security_settings.token_automod_rule_id IS 'RoboPoliceが管理する送信前ブロック用Discord AutoModルールID';
COMMENT ON COLUMN guild_security_settings.dangerous_attachment_enabled IS '実行形式など危険な拡張子（.exe/.scr/.bat等）の添付を自動削除して通知するか';
COMMENT ON COLUMN guild_security_settings.external_app_guard_enabled IS 'ユーザーインストール型外部アプリの連投（interaction_metadata）を検知して実行者をタイムアウトするか';
COMMENT ON COLUMN guild_security_settings.external_app_threshold IS '外部アプリ連投とみなす実行者あたりの件数しきい値（2〜20）';
COMMENT ON COLUMN guild_security_settings.external_app_window_sec IS '外部アプリ連投判定のスライディング時間窓（秒、5〜300）';
COMMENT ON COLUMN guild_security_settings.edit_trap_alert_enabled IS '古いメッセージを冤罪通報用の語句へ書き換える罠編集（Edit-to-Ban）をGemini判定AIで精査して通知するか';
COMMENT ON COLUMN guild_security_settings.edit_trap_min_age_sec IS '罠編集として通知する対象メッセージの最小経過秒数（30〜86400）';
COMMENT ON COLUMN guild_security_settings.thread_poll_guard_enabled IS 'スレッド・フォーラム投稿・投票（Poll）の連続作成爆撃をタイムアウトで封じ込めるか';
COMMENT ON COLUMN guild_security_settings.thread_poll_threshold IS '時間窓内のユーザーあたりスレッド/投票作成数のしきい値（2〜30）';
COMMENT ON COLUMN guild_security_settings.thread_poll_window_sec IS 'スレッド/投票爆撃判定のスライディング時間窓（秒、5〜300）';
COMMENT ON COLUMN guild_security_settings.shield_timeout_sec IS '荒らし防御シールド（外部アプリ連投・スレッド/投票爆撃・Gemini判定AI）によるタイムアウト秒数（60〜2419200）';
COMMENT ON COLUMN guild_security_settings.ai_mod_enabled IS 'Gemini判定AIによる投稿内容の自動リスク判定を有効にするか';
COMMENT ON COLUMN guild_security_settings.ai_mod_scan_images IS 'Gemini判定AIが添付画像もマルチモーダルで判定するか';
COMMENT ON COLUMN guild_security_settings.ai_mod_action IS 'Gemini判定AIが高リスクと判定した際の処置（alert_only: 通知のみ / delete_alert: 高確信度のみ削除＋通知 / delete_timeout: 高確信度のみ削除＋タイムアウト）';
COMMENT ON COLUMN guild_security_settings.ai_mod_threshold IS 'Gemini判定AIが検知とみなす違反確率の最小パーセント（50〜99）';
COMMENT ON COLUMN guild_security_settings.ai_mod_daily_cap IS 'サーバーあたり1日（日本時間）のGemini判定AI実行上限（0は無制限、0〜10000）';
COMMENT ON COLUMN guild_security_settings.updated_by IS '最後に設定を更新した操作者（discord:<ユーザーID> または web-console）';
COMMENT ON COLUMN guild_security_settings.updated_at IS '設定の最終更新日時';
