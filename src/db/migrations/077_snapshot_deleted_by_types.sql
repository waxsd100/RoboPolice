-- Expands `alt_message_snapshots.deleted_by` so Bot auto-moderation (`bot`),
-- RoboPolice search/word purge (`purge`), and Discord bulk deletion (`bulk`)
-- are stored and displayed distinctly from human moderator deletions (`moderator`)
-- and self-deletions (`self`).

ALTER TABLE alt_message_snapshots
  DROP CONSTRAINT IF EXISTS alt_message_snapshots_deleted_by_check;

ALTER TABLE alt_message_snapshots
  ADD CONSTRAINT alt_message_snapshots_deleted_by_check
  CHECK (deleted_by IN ('self', 'moderator', 'bot', 'purge', 'bulk', 'unknown'))
  NOT VALID;

ALTER TABLE alt_message_snapshots
  VALIDATE CONSTRAINT alt_message_snapshots_deleted_by_check;

COMMENT ON COLUMN alt_message_snapshots.deleted_by IS '削除主体（self: 本人削除 / moderator: モデレーター削除 / bot: Bot削除 / purge: 検索削除 / bulk: 一括削除 / unknown: 不明または編集）';
