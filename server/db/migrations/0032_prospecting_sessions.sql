-- 0032_prospecting_sessions
--
-- Session de prospection d'un agent : objectif, pauses, débrief.
-- Les compteurs ne sont PAS stockés : ils sont recalculés depuis les
-- call_sessions terminées dans la fenêtre de la session (source de vérité).
--
-- Une seule session ouverte (active ou en pause) par agent est garantie par
-- l'index partiel, afin qu'un F5 ou deux onglets ne créent pas deux sessions.

CREATE TABLE IF NOT EXISTS prospecting_sessions (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'active',
  objective_calls INTEGER NOT NULL DEFAULT 15,
  objective_rdv INTEGER NOT NULL DEFAULT 2,
  queue_source TEXT NOT NULL DEFAULT 'queue',
  campaign_id INTEGER REFERENCES campaigns(id) ON DELETE SET NULL,
  language TEXT,
  started_at TIMESTAMP NOT NULL DEFAULT NOW(),
  paused_at TIMESTAMP,
  paused_seconds INTEGER NOT NULL DEFAULT 0,
  ended_at TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT prospecting_sessions_status_check
    CHECK (status IN ('active', 'paused', 'ended')),
  CONSTRAINT prospecting_sessions_objective_calls_check
    CHECK (objective_calls BETWEEN 0 AND 500),
  CONSTRAINT prospecting_sessions_objective_rdv_check
    CHECK (objective_rdv BETWEEN 0 AND 100),
  CONSTRAINT prospecting_sessions_queue_source_check
    CHECK (queue_source IN ('queue', 'portfolio', 'mixed')),
  CONSTRAINT prospecting_sessions_paused_seconds_check
    CHECK (paused_seconds >= 0)
);

CREATE UNIQUE INDEX IF NOT EXISTS prospecting_sessions_one_open_uq
  ON prospecting_sessions (user_id)
  WHERE status IN ('active', 'paused');

CREATE INDEX IF NOT EXISTS idx_prospecting_sessions_user_started
  ON prospecting_sessions (user_id, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_prospecting_sessions_status_started
  ON prospecting_sessions (status, started_at DESC);
