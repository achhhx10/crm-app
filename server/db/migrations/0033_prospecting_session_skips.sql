-- 0033_prospecting_session_skips
--
-- Persiste les fiches écartées automatiquement pendant une session
-- (sans téléphone ou opposition). Sans cette colonne, un F5 réinitialisait
-- les exclusions du portefeuille et la même fiche pouvait revenir.
--
-- JSONB plutôt qu'une table de jointure : la liste est bornée côté service
-- (200 entrées), lue avec la session et jamais interrogée indépendamment.

ALTER TABLE prospecting_sessions
  ADD COLUMN IF NOT EXISTS skipped_contacts JSONB NOT NULL DEFAULT '[]'::jsonb;
