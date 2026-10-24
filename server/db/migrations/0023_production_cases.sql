-- 0023_production_cases
--
-- D20 / P07 — production et après-vente.
--
-- Workflow confirmé : à faire → en cours → livré → maintenance.
-- Chaque transition est une validation admin, tracée. Aucune transition
-- inverse n'est autorisée par l'API.
--
-- `deal_id` est SET NULL : supprimer une affaire ne doit pas effacer
-- l'historique de production. Les snapshots `deal_label`, `deal_amount` et
-- `site_type` conservent le contexte.

CREATE TABLE IF NOT EXISTS production_cases (
  id SERIAL PRIMARY KEY,
  deal_id INTEGER REFERENCES deals(id) ON DELETE SET NULL,
  contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
  deal_label TEXT NOT NULL,
  deal_amount REAL,
  site_type TEXT,
  status TEXT NOT NULL DEFAULT 'a_faire',
  notes TEXT,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  status_changed_at TIMESTAMP NOT NULL DEFAULT NOW(),
  status_changed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT production_cases_status_check
    CHECK (status IN ('a_faire', 'en_cours', 'livre', 'maintenance')),
  CONSTRAINT production_cases_amount_check
    CHECK (deal_amount IS NULL OR deal_amount >= 0)
);

-- Une affaire ne porte qu'un dossier. Les deal_id NULL (affaire supprimée)
-- restent multiples : l'unicité ne s'applique qu'aux affaires vivantes.
CREATE UNIQUE INDEX IF NOT EXISTS production_cases_deal_uq
  ON production_cases (deal_id)
  WHERE deal_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_production_cases_status
  ON production_cases (status, updated_at);

CREATE TABLE IF NOT EXISTS production_transitions (
  id SERIAL PRIMARY KEY,
  case_id INTEGER NOT NULL REFERENCES production_cases(id) ON DELETE CASCADE,
  from_status TEXT,
  to_status TEXT NOT NULL,
  actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  note TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT production_transitions_status_check
    CHECK (
      (from_status IS NULL OR from_status IN ('a_faire', 'en_cours', 'livre', 'maintenance'))
      AND to_status IN ('a_faire', 'en_cours', 'livre', 'maintenance')
    )
);

CREATE INDEX IF NOT EXISTS idx_production_transitions_case
  ON production_transitions (case_id, created_at);
