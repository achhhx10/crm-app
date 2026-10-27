-- 0035_chat_leave_requests
--
-- Un agent ajouté à un fil custom ne peut pas le quitter seul : il dépose une
-- demande, l'admin créateur du fil l'approuve ou la refuse. Une seule demande
-- pending par (canal, agent). L'historique du fil n'est jamais supprimé.

CREATE TABLE IF NOT EXISTS chat_leave_requests (
  id SERIAL PRIMARY KEY,
  channel_id INTEGER NOT NULL REFERENCES chat_channels(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  decided_at TIMESTAMP,
  decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT chat_leave_requests_status_check
    CHECK (status IN ('pending', 'approved', 'rejected'))
);

CREATE UNIQUE INDEX IF NOT EXISTS chat_leave_requests_one_pending_uq
  ON chat_leave_requests (channel_id, user_id)
  WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS idx_chat_leave_requests_channel
  ON chat_leave_requests (channel_id, status);
