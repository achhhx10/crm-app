-- 0003_teams_rbac.sql
--
-- F0.2 — équipes, rôles canoniques et révocation de session.
--
-- ADDITIVE : aucune table ni colonne existante n'est supprimée ou renommée.
-- Les comptes existants restent connectables ; `users.team_id` reste NULL tant
-- qu'un administrateur n'affecte pas la personne à une équipe.
--
-- RÔLES : `demarcheur` devient `agent`. La conversion est faite ici, une fois,
-- puis le défaut de colonne passe à `agent`. Les JWT déjà émis portant encore
-- `demarcheur` restent acceptés en lecture par middleware/policy.ts (alias),
-- et les clients qui envoient encore ce mot sont normalisés à l'écriture.
-- On ne pose volontairement PAS de contrainte CHECK sur `users.role` : des
-- scripts historiques (server/seed.ts) écrivent encore `demarcheur`, et une
-- contrainte casserait un seed de développement sans apporter de sécurité —
-- l'autorité reste la couche de politiques, et la valeur est normalisée à
-- chaque sortie d'API.

CREATE TABLE IF NOT EXISTS teams (
  id SERIAL PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS team_members (
  team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_in_team TEXT DEFAULT 'agent' NOT NULL,
  created_at TIMESTAMP DEFAULT NOW(),
  PRIMARY KEY (team_id, user_id)
);

-- Appartenance principale, dénormalisée pour être lue à chaque requête
-- authentifiée sans jointure. `SET NULL` : supprimer une équipe ne doit jamais
-- supprimer les comptes qui la composaient.
ALTER TABLE users ADD COLUMN IF NOT EXISTS team_id INTEGER REFERENCES teams(id) ON DELETE SET NULL;

-- Compteur de révocation : un JWT porte `ver`, comparé à cette valeur à chaque
-- requête. Incrémenter la colonne invalide toutes les sessions du compte sans
-- attendre l'expiration (7 jours) du jeton.
ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER DEFAULT 0 NOT NULL;

CREATE INDEX IF NOT EXISTS idx_users_team_id ON users(team_id);
CREATE INDEX IF NOT EXISTS idx_team_members_user_id ON team_members(user_id);

-- Conversion des rôles historiques, puis nouveau défaut pour les créations.
UPDATE users SET role = 'agent' WHERE role = 'demarcheur';
ALTER TABLE users ALTER COLUMN role SET DEFAULT 'agent';

-- Les comptes DÉJÀ désactivés au moment de la migration n'ont pas pu recevoir
-- l'incrément de la route de désactivation (elle n'existait pas). On incrémente
-- ici : sans cela, les réactiver plus tard ressusciterait leurs anciens jetons
-- (`disabled_at` remis à NULL, `ver` resté à 0).
UPDATE users SET token_version = token_version + 1 WHERE disabled_at IS NOT NULL;
