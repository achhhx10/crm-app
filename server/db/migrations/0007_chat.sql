-- 0007_chat.sql
--
-- P2.1 — chat interne : canaux, messages, curseurs de lecture.
--
-- ADDITIF : trois nouvelles tables, aucune colonne existante n'est modifiée.
-- La seule écriture de données est le canal `general` (plus les canaux
-- d'équipe, créés paresseusement par `server/services/chat.ts` au premier
-- chargement, pour ne pas figer la liste des équipes dans une migration).
--
-- IDEMPOTENT : CREATE TABLE/INDEX IF NOT EXISTS, contraintes ajoutées sous
-- garde `pg_constraint` et seed en ON CONFLICT DO NOTHING. Le runner applique
-- le fichier dans UNE transaction.

-- ---------------------------------------------------------------------------
-- 1. Canaux
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS chat_channels (
  id SERIAL PRIMARY KEY,
  -- Identifiant stable : `general`, `admin`, `team-<id>`. C'est la clé de
  -- l'idempotence du seed et de la création paresseuse des canaux d'équipe.
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'general',
  -- Un canal d'équipe référence son équipe ; NULL pour general/admin.
  -- ON DELETE CASCADE : supprimer une équipe supprime son canal, et donc ses
  -- messages (la conversation n'a plus de périmètre d'accès).
  team_id INTEGER REFERENCES teams(id) ON DELETE CASCADE,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

ALTER TABLE IF EXISTS chat_channels ADD COLUMN IF NOT EXISTS slug TEXT;
ALTER TABLE IF EXISTS chat_channels ADD COLUMN IF NOT EXISTS name TEXT;
ALTER TABLE IF EXISTS chat_channels ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'general';
ALTER TABLE IF EXISTS chat_channels ADD COLUMN IF NOT EXISTS team_id INTEGER REFERENCES teams(id) ON DELETE CASCADE;
ALTER TABLE IF EXISTS chat_channels ADD COLUMN IF NOT EXISTS created_at TIMESTAMP NOT NULL DEFAULT NOW();

CREATE UNIQUE INDEX IF NOT EXISTS chat_channels_slug_uq ON chat_channels (slug);
CREATE INDEX IF NOT EXISTS idx_chat_channels_kind ON chat_channels (kind);
CREATE INDEX IF NOT EXISTS idx_chat_channels_team ON chat_channels (team_id);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'chat_channels'::regclass AND conname = 'chat_channels_kind_check'
  ) THEN
    ALTER TABLE chat_channels
      ADD CONSTRAINT chat_channels_kind_check
      CHECK (kind IN ('general', 'team', 'admin'))
      NOT VALID;
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'chat_channels'::regclass AND conname = 'chat_channels_team_required_check'
  ) THEN
    -- Un canal `team` sans équipe serait invisible de tous les agents : il
    -- n'aurait aucun périmètre. La base le refuse plutôt que de laisser le
    -- service inventer une règle.
    ALTER TABLE chat_channels
      ADD CONSTRAINT chat_channels_team_required_check
      CHECK (kind <> 'team' OR team_id IS NOT NULL)
      NOT VALID;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 2. Messages
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS chat_messages (
  id SERIAL PRIMARY KEY,
  channel_id INTEGER NOT NULL REFERENCES chat_channels(id) ON DELETE CASCADE,
  -- SET NULL : la suppression d'un compte ne doit pas trouer la conversation
  -- des autres. L'auteur est résolu à la lecture, avec repli « Compte supprimé ».
  author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  body TEXT NOT NULL,
  mentions INTEGER[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  -- Bornes du cahier des charges : 1 à 2000 caractères. `btrim` rejette un
  -- message fait uniquement d'espaces, que la longueur brute accepterait.
  CONSTRAINT chat_messages_body_check
    CHECK (char_length(btrim(body)) BETWEEN 1 AND 2000)
);

ALTER TABLE IF EXISTS chat_messages ADD COLUMN IF NOT EXISTS channel_id INTEGER REFERENCES chat_channels(id) ON DELETE CASCADE;
ALTER TABLE IF EXISTS chat_messages ADD COLUMN IF NOT EXISTS author_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE IF EXISTS chat_messages ADD COLUMN IF NOT EXISTS body TEXT;
ALTER TABLE IF EXISTS chat_messages ADD COLUMN IF NOT EXISTS mentions INTEGER[] NOT NULL DEFAULT '{}';
ALTER TABLE IF EXISTS chat_messages ADD COLUMN IF NOT EXISTS created_at TIMESTAMP NOT NULL DEFAULT NOW();

-- Index de lecture : `WHERE channel_id = $1 AND id < $2 ORDER BY id DESC`.
CREATE INDEX IF NOT EXISTS idx_chat_messages_channel
  ON chat_messages (channel_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_chat_messages_author ON chat_messages (author_id);

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conrelid = 'chat_messages'::regclass AND conname = 'chat_messages_body_check'
  ) THEN
    ALTER TABLE chat_messages
      ADD CONSTRAINT chat_messages_body_check
      CHECK (char_length(btrim(body)) BETWEEN 1 AND 2000)
      NOT VALID;
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Curseurs de lecture
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS chat_reads (
  channel_id INTEGER NOT NULL REFERENCES chat_channels(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_read_at TIMESTAMP NOT NULL DEFAULT NOW(),
  PRIMARY KEY (channel_id, user_id)
);

ALTER TABLE IF EXISTS chat_reads ADD COLUMN IF NOT EXISTS last_read_at TIMESTAMP NOT NULL DEFAULT NOW();

-- ---------------------------------------------------------------------------
-- 4. Seed — le canal général, point d'entrée de tout utilisateur authentifié
-- ---------------------------------------------------------------------------

INSERT INTO chat_channels (slug, name, kind, team_id)
VALUES ('general', 'Général', 'general', NULL)
ON CONFLICT (slug) DO NOTHING;
