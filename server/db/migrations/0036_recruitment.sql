-- 0036_recruitment
--
-- Parcours de recrutement de futurs prospecteurs :
--   agent N1 → invitation par email → confirmation de la recrue (nom, téléphone,
--   ville, consentement) → validation admin → définition du mot de passe.
--
-- Aucune donnée n'est créée dans `users` avant la définition du mot de passe.
-- Les tokens sont stockés HASHÉS, à usage unique, avec expiration.

CREATE TABLE IF NOT EXISTS recruitment_candidates (
  id SERIAL PRIMARY KEY,
  email TEXT NOT NULL,
  email_normalized TEXT NOT NULL,
  name TEXT,
  phone TEXT,
  phone_normalized TEXT,
  city TEXT,
  message TEXT,
  source TEXT NOT NULL DEFAULT 'agent',
  invited_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'invited',
  consent_at TIMESTAMP,
  confirmed_at TIMESTAMP,
  decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decided_at TIMESTAMP,
  admin_note TEXT,
  converted_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT recruitment_candidates_source_check CHECK (source IN ('agent', 'public')),
  CONSTRAINT recruitment_candidates_status_check CHECK (
    status IN ('invited', 'email_confirmed', 'pending_admin', 'approved', 'account_created', 'rejected', 'expired')
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS recruitment_candidates_email_active_uq
  ON recruitment_candidates (email_normalized)
  WHERE status NOT IN ('rejected', 'expired');

CREATE UNIQUE INDEX IF NOT EXISTS recruitment_candidates_phone_active_uq
  ON recruitment_candidates (phone_normalized)
  WHERE phone_normalized IS NOT NULL AND status NOT IN ('rejected', 'expired');

CREATE INDEX IF NOT EXISTS idx_recruitment_candidates_invited_by
  ON recruitment_candidates (invited_by, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_recruitment_candidates_status
  ON recruitment_candidates (status, created_at DESC);

-- Purge de conservation (12 mois) : la borne porte sur updated_at.
CREATE INDEX IF NOT EXISTS idx_recruitment_candidates_updated_at
  ON recruitment_candidates (updated_at);

CREATE TABLE IF NOT EXISTS recruitment_tokens (
  id SERIAL PRIMARY KEY,
  candidate_id INTEGER NOT NULL REFERENCES recruitment_candidates(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMP NOT NULL,
  used_at TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT recruitment_tokens_purpose_check CHECK (purpose IN ('confirm_email', 'set_password'))
);

CREATE INDEX IF NOT EXISTS idx_recruitment_tokens_candidate
  ON recruitment_tokens (candidate_id, purpose, used_at);
