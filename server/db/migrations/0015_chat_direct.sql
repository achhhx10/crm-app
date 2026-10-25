-- 0015_chat_direct
--
-- CHAT INTERNE — CANAUX PERSONNALISÉS ET MESSAGES DIRECTS (V2 Lot 4).
--
-- ADDITIF ET IDEMPOTENT :
--   * deux colonnes nullables/defaultées sur `chat_channels`, aucune ligne
--     réécrite : `created_by`, `is_archived` (DEFAULT FALSE) et `direct_key`
--     (NULL pour tous les canaux existants) ;
--   * la contrainte de vocabulaire `kind` est ÉLARGIE, jamais réduite : les
--     valeurs historiques `general|team|admin` restent valides, `custom` et
--     `direct` s'ajoutent. La contrainte est recréée `NOT VALID` pour ne pas
--     balayer la table pendant la migration ;
--   * une table NEUVE `chat_channel_members` porte l'appartenance explicite
--     des canaux `custom` et `direct`. Les canaux `general`, `team` et `admin`
--     conservent leur appartenance dérivée (tous / équipe+admins / admins) et
--     n'ont donc aucune ligne dans cette table ;
--   * aucun DELETE, aucun DROP TABLE, aucun DROP COLUMN, aucune donnée effacée.
--
-- POURQUOI `direct_key` EST UNE PAIRE ORDONNÉE
-- ----------------------------------------------
-- Un message direct est unique pour une paire d'utilisateurs, quel que soit
-- l'ordre de création (A→B puis B→A doit ouvrir LE MÊME fil). La clé est donc
-- `${min(user_id)}:${max(user_id)}`, fabriquée par le service et protégée par
-- un index UNIQUE. PostgreSQL autorise plusieurs NULL dans un index unique :
-- les canaux général/équipe/admin/custom gardent `direct_key = NULL` sans se
-- gêner.
--
-- ARCHIVAGE
-- ---------
-- `is_archived = TRUE` retire le canal de la LISTE, mais ne supprime ni le
-- canal ni ses messages : l'historique reste lisible par ses membres via un
-- lien profond, et l'archivage est réversible (`is_archived = FALSE`). Le
-- service refuse seulement d'y ÉCRIRE de nouveaux messages (409). Aucune
-- ligne n'est jamais supprimée par cette migration.

-- ---------------------------------------------------------------------------
-- 1. Colonnes additives de `chat_channels`
-- ---------------------------------------------------------------------------

ALTER TABLE IF EXISTS chat_channels
  ADD COLUMN IF NOT EXISTS created_by INTEGER REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE IF EXISTS chat_channels
  ADD COLUMN IF NOT EXISTS is_archived BOOLEAN NOT NULL DEFAULT FALSE;

-- NULL pour les canaux dérivés (general/team/admin) et les canaux custom ;
-- renseigné uniquement pour les messages directs, sous la forme `min:max`.
ALTER TABLE IF EXISTS chat_channels
  ADD COLUMN IF NOT EXISTS direct_key TEXT;

-- Index de lecture de la liste : les canaux archivés sont filtrés à chaque
-- ouverture. Index partiel : il ne porte que les lignes visibles, donc reste
-- minuscule même si beaucoup de canaux sont archivés.
CREATE INDEX IF NOT EXISTS idx_chat_channels_visible
  ON chat_channels (kind, name)
  WHERE is_archived = FALSE;

-- Un seul fil par paire ordonnée. L'index est UNIQUE mais NON PARTIEL : les
-- autres canaux ont `direct_key IS NULL`, et PostgreSQL n'indexe pas les NULL
-- comme des doublons (plusieurs NULL sont autorisés).
CREATE UNIQUE INDEX IF NOT EXISTS chat_channels_direct_key_uq
  ON chat_channels (direct_key);

-- ---------------------------------------------------------------------------
-- 2. Élargissement du vocabulaire `kind`
-- ---------------------------------------------------------------------------

-- La contrainte 0007 n'acceptait que general/team/admin. On la recrée avec les
-- deux nouvelles valeurs. `NOT VALID` évite un balayage de la table : les
-- lignes existantes sont déjà conformes par construction, et la contrainte
-- s'appliquera aux écritures futures. Le DROP est un changement de métadonnées
-- (aucune réécriture de ligne), pas une suppression de donnée.
ALTER TABLE IF EXISTS chat_channels
  DROP CONSTRAINT IF EXISTS chat_channels_kind_check;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'chat_channels'::regclass AND conname = 'chat_channels_kind_check'
  ) THEN
    ALTER TABLE chat_channels
      ADD CONSTRAINT chat_channels_kind_check
      CHECK (kind IN ('general', 'team', 'admin', 'custom', 'direct'))
      NOT VALID;
  END IF;
END $$;

-- Un fil direct DOIT porter sa clé de paire ; inversement, aucun autre canal
-- ne doit en porter. La double implication est vérifiée en une seule contrainte
-- pour que les deux invariants ne puissent pas diverger.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'chat_channels'::regclass AND conname = 'chat_channels_direct_key_check'
  ) THEN
    ALTER TABLE chat_channels
      ADD CONSTRAINT chat_channels_direct_key_check
      CHECK ((kind = 'direct') = (direct_key IS NOT NULL))
      NOT VALID;
  END IF;
END $$;

-- Les canaux custom/direct n'ont pas d'équipe : leur périmètre est la liste
-- explicite de membres. `team_id` reste donc NULL pour eux.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'chat_channels'::regclass AND conname = 'chat_channels_explicit_no_team_check'
  ) THEN
    ALTER TABLE chat_channels
      ADD CONSTRAINT chat_channels_explicit_no_team_check
      CHECK (kind NOT IN ('custom', 'direct') OR team_id IS NULL)
      NOT VALID;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Appartenance explicite des canaux custom/direct
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS chat_channel_members (
  channel_id INTEGER NOT NULL REFERENCES chat_channels(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  added_at TIMESTAMP NOT NULL DEFAULT NOW(),
  -- Une personne n'est membre qu'une fois d'un canal : la clé primaire est
  -- aussi la contrainte UNIQUE(channel_id, user_id) du cahier des charges et
  -- sert d'index pour « qui est membre de ce canal ? ».
  PRIMARY KEY (channel_id, user_id)
);

-- Index inverse : « à quels canaux explicites appartient cet utilisateur ? ».
-- C'est la requête de `GET /api/chat/channels` pour un agent (custom + direct).
CREATE INDEX IF NOT EXISTS idx_chat_channel_members_user
  ON chat_channel_members (user_id);

COMMENT ON TABLE chat_channel_members IS
  'Membres explicites des canaux custom/direct (V2 Lot 4). Les canaux general/team/admin gardent une appartenance dérivée.';
COMMENT ON COLUMN chat_channels.direct_key IS
  'Paire ordonnée min(user_id):max(user_id) d''un message direct ; NULL sinon.';
COMMENT ON COLUMN chat_channels.is_archived IS
  'Canal masqué de la liste, historique lisible, écriture refusée. Réversible, jamais supprimé.';
