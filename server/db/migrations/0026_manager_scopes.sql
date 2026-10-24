-- 0026_manager_scopes
--
-- P01/P10 — pays et départements pour le rôle manager.
--
-- * departments : référentiel administrable, distinct des équipes.
-- * users.department_id : rattachement d'un agent/manager.
-- * users.country : CH, FR ou DE (P01). Les comptes existants sont CH.
-- * contacts.country : CH, FR ou DE. Les prospects existants sont CH.
--
-- Le scope d'un manager est l'intersection de son département et de son pays
-- lorsqu'ils sont tous deux renseignés ; sinon la seule dimension renseignée.
-- Aucune règle de couverture automatique n'est ajoutée.

CREATE TABLE IF NOT EXISTS departments (
  id SERIAL PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

ALTER TABLE IF EXISTS users
  ADD COLUMN IF NOT EXISTS department_id INTEGER REFERENCES departments(id) ON DELETE SET NULL;
ALTER TABLE IF EXISTS users
  ADD COLUMN IF NOT EXISTS country TEXT NOT NULL DEFAULT 'CH';
ALTER TABLE IF EXISTS contacts
  ADD COLUMN IF NOT EXISTS country TEXT NOT NULL DEFAULT 'CH';

-- Le rôle manager est une valeur canonique supplémentaire.
ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check
  CHECK (role IN ('admin', 'agent', 'demarcheur', 'manager'));

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_country_check;
ALTER TABLE users ADD CONSTRAINT users_country_check
  CHECK (country IN ('CH', 'FR', 'DE'));

ALTER TABLE contacts DROP CONSTRAINT IF EXISTS contacts_country_check;
ALTER TABLE contacts ADD CONSTRAINT contacts_country_check
  CHECK (country IN ('CH', 'FR', 'DE'));

CREATE INDEX IF NOT EXISTS idx_users_scope
  ON users (department_id, country);
CREATE INDEX IF NOT EXISTS idx_contacts_country
  ON contacts (country);
