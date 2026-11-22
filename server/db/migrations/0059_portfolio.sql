-- ===========================================================================
-- 0059 — PORTEFEUILLES, LOTS À ÉCHÉANCE ET CONGÉS
-- ===========================================================================
--
-- Trois ajouts ADDITIFS, aucun backfill destructif :
--
--   1. `contact_assignment_batches` devient un vrai LOT de portefeuille :
--      `due_at` (échéance), `kind` (assignment | batch), `note`, et les
--      marqueurs de clôture (`closed_at`, `closed_reason`). Les lots
--      historiques restent lisibles : `due_at` NULL = pas d'échéance.
--
--   2. `contacts.portfolio_batch_id` + `contacts.assigned_at` : le contact
--      pointe vers SON lot courant et la date à laquelle il a été attribué.
--      C'est cette date qui borne la couverture (« appels depuis
--      l'attribution ») et empêche qu'un appel antérieur compte.
--
--   3. `leave_requests` : demande de congé, validée par le manager ou
--      l'admin. Pendant un congé validé, les compteurs des règles R1/R2/R4
--      sont gelés et l'échéance du lot est repoussée.
--
-- Idempotent : CREATE TABLE/INDEX IF NOT EXISTS, ADD COLUMN IF NOT EXISTS.
-- Aucune ligne existante n'est réécrite ni supprimée.

CREATE TABLE IF NOT EXISTS leave_requests (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decided_at TIMESTAMPTZ,
  decision_note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT leave_requests_range_check CHECK (end_date >= start_date),
  CONSTRAINT leave_requests_status_check
    CHECK (status IN ('pending', 'approved', 'refused', 'cancelled')),
  CONSTRAINT leave_requests_decision_check
    CHECK ((status = 'pending') = (decided_at IS NULL))
);

CREATE INDEX IF NOT EXISTS idx_leave_requests_user_dates
  ON leave_requests (user_id, start_date, end_date);
CREATE INDEX IF NOT EXISTS idx_leave_requests_status
  ON leave_requests (status, start_date);

ALTER TABLE contact_assignment_batches
  ADD COLUMN IF NOT EXISTS due_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'assignment',
  ADD COLUMN IF NOT EXISTS note TEXT,
  ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS closed_reason TEXT;

ALTER TABLE contact_assignment_batches
  DROP CONSTRAINT IF EXISTS contact_assignment_batches_kind_check;
ALTER TABLE contact_assignment_batches
  ADD CONSTRAINT contact_assignment_batches_kind_check
    CHECK (kind IN ('assignment', 'batch'));

ALTER TABLE contacts
  ADD COLUMN IF NOT EXISTS portfolio_batch_id UUID
    REFERENCES contact_assignment_batches(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_contacts_portfolio_batch
  ON contacts (portfolio_batch_id);
CREATE INDEX IF NOT EXISTS idx_contacts_assigned_at
  ON contacts (assigned_to, assigned_at);
