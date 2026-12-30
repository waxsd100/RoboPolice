-- Stores each member's omikuji draw per server (one draw per guild + user, matching omikuji_discord).
CREATE TABLE IF NOT EXISTS omikuji_draws (
  guild_id    TEXT NOT NULL REFERENCES guilds (id) ON DELETE CASCADE,
  user_id     TEXT NOT NULL,
  result      TEXT NOT NULL,
  message_url TEXT NOT NULL,
  drawn_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (guild_id, user_id)
);

COMMENT ON TABLE omikuji_draws IS 'サーバーごとのメンバー別おみくじ結果キャッシュ（1サーバーにつき1人1回まで）';
COMMENT ON COLUMN omikuji_draws.guild_id IS 'おみくじを引いたDiscordサーバーID（guilds.id）';
COMMENT ON COLUMN omikuji_draws.user_id IS 'おみくじを引いたメンバーのDiscordユーザーID';
COMMENT ON COLUMN omikuji_draws.result IS 'おみくじAPIから取得し整形した原文結果';
COMMENT ON COLUMN omikuji_draws.message_url IS 'おみくじ結果を返信したDiscordメッセージのURL';
COMMENT ON COLUMN omikuji_draws.drawn_at IS 'おみくじを引いた日時';
