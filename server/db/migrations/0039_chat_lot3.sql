-- 0039_chat_lot3
--
-- MESSAGERIE — LOT 3 (fondations) : brouillons, niveau de notification,
-- recherche trigramme et pièces jointes orphelines.
--
-- Additif uniquement. Aucun historique n'est réécrit, aucune colonne existante
-- n'est supprimée. Le runner exécute ce fichier dans une transaction : pas de
-- CONCURRENTLY.
--
--   * `chat_drafts` : un brouillon par utilisateur et par contexte (canal ou
--     fil). `parent_message_id` NULL = brouillon de canal (composer principal),
--     non NULL = brouillon de réponse dans un fil. L'unicité est portée par
--     DEUX index partiels, car PostgreSQL considère les NULL distincts : sans
--     le prédicat `IS NULL`, deux brouillons de canal pourraient coexister.
--   * `chat_channel_prefs.notify_level` : réglage personnel `all` (défaut),
--     `mentions` ou `none`. Les lignes déjà mises en sourdine sont alignées sur
--     `none` ; le backfill ne touche JAMAIS un choix explicite déjà posé.
--   * Index GIN trigramme sur `chat_messages(body)` : accélère la recherche
--     plein texte du Lot 3. Il est CONDITIONNEL : `pg_trgm` est une extension
--     contrib absente de PGlite et de certaines installations. Le bloc DO
--     vérifie `pg_extension` avant de créer l'index, donc la migration ne
--     échoue jamais quand l'extension manque.
--   * Index partiel des pièces jointes orphelines : les uploads non rattachés
--     (`message_id IS NULL`) peuvent être purgés par ancienneté sans balayer
--     la table entière.

-- ---------------------------------------------------------------------------
-- 1. Brouillons de message (un par utilisateur et par contexte)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS chat_drafts (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel_id INTEGER NOT NULL REFERENCES chat_channels(id) ON DELETE CASCADE,
  -- NULL = brouillon du composer du canal ; non NULL = brouillon de réponse
  -- dans le fil ouvert sur ce message racine.
  parent_message_id INTEGER REFERENCES chat_messages(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT chat_drafts_body_check
    CHECK (char_length(body) BETWEEN 1 AND 2000)
);

-- Un seul brouillon de canal par (utilisateur, canal). PostgreSQL ne peut pas
-- dédupliquer les NULL dans un index unique classique : le prédicat partiel
-- porte l'unicité réelle.
CREATE UNIQUE INDEX IF NOT EXISTS chat_drafts_root_uq
  ON chat_drafts (user_id, channel_id)
  WHERE parent_message_id IS NULL;

-- Un seul brouillon par (utilisateur, canal, message racine) pour les fils.
CREATE UNIQUE INDEX IF NOT EXISTS chat_drafts_thread_uq
  ON chat_drafts (user_id, channel_id, parent_message_id)
  WHERE parent_message_id IS NOT NULL;

-- Chargement des brouillons d'un utilisateur, du plus récent au plus ancien.
CREATE INDEX IF NOT EXISTS idx_chat_drafts_user_updated
  ON chat_drafts (user_id, updated_at DESC);

-- Purge des brouillons inactifs (30 jours) : balayage par ancienneté.
CREATE INDEX IF NOT EXISTS idx_chat_drafts_updated_at
  ON chat_drafts (updated_at);

-- ---------------------------------------------------------------------------
-- 2. Niveau de notification par canal (`all` | `mentions` | `none`)
-- ---------------------------------------------------------------------------

ALTER TABLE chat_channel_prefs
  ADD COLUMN IF NOT EXISTS notify_level TEXT NOT NULL DEFAULT 'all';

-- Contrainte idempotente : on ne l'ajoute que si elle n'existe pas déjà, sans
-- DROP (rejouer la migration ne doit ni lever ni réécrire la table).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conrelid = 'chat_channel_prefs'::regclass
       AND conname = 'chat_channel_prefs_notify_level_check'
  ) THEN
    ALTER TABLE chat_channel_prefs
      ADD CONSTRAINT chat_channel_prefs_notify_level_check
      CHECK (notify_level IN ('all', 'mentions', 'none'));
  END IF;
END $$;

-- Backfill des lignes historiques déjà en sourdine : `none` est la seule
-- valeur cohérente avec `muted_at`. Le garde `notify_level = 'all'` préserve un
-- choix explicite (`mentions`) et rend le rejeu strictement no-op.
UPDATE chat_channel_prefs
   SET notify_level = 'none'
 WHERE muted_at IS NOT NULL
   AND notify_level = 'all';

-- ---------------------------------------------------------------------------
-- 3. Recherche trigramme sur le corps des messages (si pg_trgm existe)
-- ---------------------------------------------------------------------------
--
-- `CREATE EXTENSION` n'est PAS exécuté ici : l'extension doit être installée
-- par l'exploitant. Sans elle, la recherche retombe sur un ILIKE simple ; avec
-- elle, l'index GIN rend `body ILIKE '%terme%'` utilisable. Le bloc DO ne crée
-- jamais d'index si l'extension manque (PGlite, CI minimale).
--
-- L'index est partiel (`deleted_at IS NULL`) : un tombstone a un corps vide et
-- ne doit jamais peser dans l'index de recherche.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm')
     AND to_regclass('public.chat_messages') IS NOT NULL THEN
    EXECUTE 'CREATE INDEX IF NOT EXISTS idx_chat_messages_body_trgm '
         || 'ON chat_messages USING gin (body gin_trgm_ops) '
         || 'WHERE deleted_at IS NULL';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 4. Pièces jointes orphelines (upload sans message)
-- ---------------------------------------------------------------------------
--
-- `message_id IS NULL` = fichier uploadé mais jamais rattaché (envoi annulé,
-- crash entre l'upload et l'insertion du message). L'index partiel permet à la
-- purge de ne lire que ces lignes, sans toucher aux pièces jointes actives.

CREATE INDEX IF NOT EXISTS idx_chat_attachments_orphans
  ON chat_attachments (created_at)
  WHERE message_id IS NULL;
