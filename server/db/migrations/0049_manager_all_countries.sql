-- 0049_manager_all_countries
--
-- Décision propriétaire : un manager peut couvrir TOUS les pays, tout en
-- gardant un département de périmètre. `users.country = NULL` porte ce choix
-- explicitement : ce n'est pas un défaut silencieux mais une couverture
-- volontaire (« Tous les pays »).
--
-- Les agents conservent un pays : la validation applicative continue de
-- l'exiger pour eux. Seul un manager peut porter NULL.
--
-- Aucune donnée existante n'est modifiée. La colonne garde son DEFAULT 'CH' ;
-- le CHECK est réécrit pour documenter que NULL est une valeur légitime (la
-- contrainte précédente l'acceptait déjà, car `NULL IN (...)` vaut NULL et
-- n'échoue donc pas).
ALTER TABLE users ALTER COLUMN country DROP NOT NULL;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_country_check;
ALTER TABLE users ADD CONSTRAINT users_country_check
  CHECK (country IS NULL OR country IN ('CH', 'FR', 'DE'));
