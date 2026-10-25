-- 0021_module_configurations
--
-- SOCLE D20/D21 — après-vente/production et commissions.
--
-- Les deux modules sont DANS le périmètre ferme, mais leurs règles restent
-- PENDING (P02 devise/HT-TTC, P03 source des encaissements, P04 taux/splits,
-- P06 catalogue/offres, P07 workflow production/maintenance).
--
-- Cette migration ne code AUCUNE règle métier : elle crée seulement un état
-- explicite `unconfigured` et un emplacement de configuration vide. Aucun
-- taux, aucune devise, aucun workflow, aucun montant n'est inventé.
--
-- Aucun dossier de production ni aucune commission ne peut être actif tant
-- que l'admin n'a pas de décision documentée.

CREATE TABLE IF NOT EXISTS module_configurations (
  module TEXT PRIMARY KEY,
  -- unconfigured | draft | active | disabled
  status TEXT NOT NULL DEFAULT 'unconfigured',
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT module_configurations_status_check
    CHECK (status IN ('unconfigured', 'draft', 'active', 'disabled')),
  CONSTRAINT module_configurations_config_object_check
    CHECK (jsonb_typeof(config) = 'object')
);

CREATE INDEX IF NOT EXISTS idx_module_configurations_status
  ON module_configurations (status);

-- Les deux modules du périmètre ferme sont présents, mais INACTIFS. Un
-- `ON CONFLICT DO NOTHING` protège une éventuelle configuration ultérieure :
-- rejouer la migration ne réinitialise jamais un état décidé par un admin.
INSERT INTO module_configurations (module, status, config) VALUES
  ('after_sales', 'unconfigured', '{}'::jsonb),
  ('commissions', 'unconfigured', '{}'::jsonb)
ON CONFLICT (module) DO NOTHING;
