-- 0020_candidate_tests
--
-- TESTS CANDIDATS (V2.3, décisions D16/D17).
--
-- Un test candidat = un lot de vrais prospects réservé à UN candidat, sans
-- durée fixe, avec une décision MANUELLE de l'admin. Le lot vit dans une
-- campagne dédiée (strategy=manual) ; aucune copie de prospect n'est créée.
--
-- REFUS :
--   * le compte du candidat est désactivé (soft delete) ;
--   * les prospects NON travaillés retournent au pool partagé ;
--   * les prospects TRAVAILLÉS passent en cooldown (table contact_cooldowns)
--     et restent attachés au compte désactivé pour ne pas réapparaître dans
--     une file active.
--
-- La durée du cooldown est PENDING (P12) : `until` reste NULL et la
-- libération est manuelle. Aucune durée arbitraire n'est encodée ici.
--
-- Aucune donnée d'historique n'est supprimée : appels, notes, deals, audits et
-- lignes de campagne restent rattachés au candidat.

CREATE TABLE IF NOT EXISTS candidate_tests (
  id SERIAL PRIMARY KEY,
  -- RESTRICT : on ne peut pas supprimer physiquement un candidat qui a un
  -- historique de test. La désactivation passe par users.disabled_at.
  candidate_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE RESTRICT,
  -- active | accepted | rejected
  status TEXT NOT NULL DEFAULT 'active',
  target_prospects INTEGER NOT NULL DEFAULT 100,
  prospects_total INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  decided_at TIMESTAMP,
  decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  decision_note TEXT,
  CONSTRAINT candidate_tests_status_check
    CHECK (status IN ('active', 'accepted', 'rejected')),
  CONSTRAINT candidate_tests_target_check
    CHECK (target_prospects BETWEEN 1 AND 5000),
  CONSTRAINT candidate_tests_total_check
    CHECK (prospects_total >= 0),
  -- Un test actif n'a pas de décision ; un test décidé en a une. Cela rend
  -- impossible un statut « accepted » sans date, ou une décision sur un test
  -- encore actif.
  CONSTRAINT candidate_tests_decision_check
    CHECK (
      (status = 'active' AND decided_at IS NULL)
      OR
      (status <> 'active' AND decided_at IS NOT NULL)
    )
);

-- Un seul test ACTIF par candidat. Les tests acceptés/refusés restent dans
-- l'historique et ne bloquent pas une nouvelle décision ultérieure.
CREATE UNIQUE INDEX IF NOT EXISTS candidate_tests_one_active_uq
  ON candidate_tests (candidate_user_id)
  WHERE status = 'active';

-- Une campagne ne porte qu'un seul test candidat.
CREATE UNIQUE INDEX IF NOT EXISTS candidate_tests_campaign_uq
  ON candidate_tests (campaign_id);

CREATE INDEX IF NOT EXISTS idx_candidate_tests_status
  ON candidate_tests (status, created_at);
CREATE INDEX IF NOT EXISTS idx_candidate_tests_candidate
  ON candidate_tests (candidate_user_id);

CREATE TABLE IF NOT EXISTS contact_cooldowns (
  id SERIAL PRIMARY KEY,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  candidate_test_id INTEGER REFERENCES candidate_tests(id) ON DELETE SET NULL,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reason TEXT NOT NULL DEFAULT 'candidate_rejected',
  started_at TIMESTAMP NOT NULL DEFAULT NOW(),
  -- NULL = durée PENDING (P12). Aucune date arbitraire.
  until TIMESTAMP,
  released_at TIMESTAMP,
  released_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT contact_cooldowns_until_check
    CHECK (until IS NULL OR until > started_at)
);

-- Au plus UN cooldown actif par prospect : deux refus successifs ne doivent
-- pas empiler deux lignes actives.
CREATE UNIQUE INDEX IF NOT EXISTS contact_cooldowns_one_active_uq
  ON contact_cooldowns (contact_id)
  WHERE released_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_contact_cooldowns_active
  ON contact_cooldowns (released_at, until);
CREATE INDEX IF NOT EXISTS idx_contact_cooldowns_test
  ON contact_cooldowns (candidate_test_id);
