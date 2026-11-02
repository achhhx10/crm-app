-- 0038_chat_lot2
--
-- MESSAGERIE — LOT 2 : réactions, fils de discussion et pièces jointes images.
--
-- Trois ajouts ADDITIFS, sans réécriture de l'historique existant :
--
--   * `chat_message_reactions` : un utilisateur réagit avec un code stable
--     (thumbs_up, heart, laugh, tada, eyes, check). La clé primaire
--     (message_id, user_id, reaction) rend le toggle idempotent : le service
--     insère avec ON CONFLICT DO NOTHING puis supprime si rien n'a été inséré.
--   * `chat_attachments` : les octets de l'image vivent dans `data BYTEA`.
--     `message_id` est NULLABLE pour permettre l'upload avant l'envoi du
--     message, puis rattaché dans la même transaction. Aucune URL publique :
--     la lecture passe par l'API qui contrôle l'accès au canal.
--   * `chat_messages.parent_message_id` : fil de discussion à UN niveau. Le
--     service refuse une réponse à une réponse ; la base ne l'impose pas (le
--     modèle reste ouvert), elle interdit seulement l'auto-réponse.
--
-- La contrainte de corps de 0018 est REMPLACÉE : un message actif peut porter
-- un corps vide lorsqu'il transporte une ou plusieurs pièces jointes. Le
-- service applique la règle « corps non vide OU pièce jointe » ; la base garde
-- la borne haute (2000) et l'invariant tombstone (message supprimé = corps vide).
-- Sans ce remplacement, un message image-only serait rejeté par PostgreSQL.
--
-- Aucune donnée n'est supprimée, aucune colonne existante n'est réécrite, et
-- tous les objets sont créés avec IF NOT EXISTS ou recréés par DROP/ADD de
-- contrainte (rejouable). Le runner exécute ce fichier dans une transaction :
-- pas de CONCURRENTLY.

-- ---------------------------------------------------------------------------
-- 1. Réactions (1 ligne par message, utilisateur et code)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS chat_message_reactions (
  message_id INTEGER NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reaction TEXT NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  PRIMARY KEY (message_id, user_id, reaction),
  CONSTRAINT chat_message_reactions_reaction_check
    CHECK (reaction IN ('thumbs_up', 'heart', 'laugh', 'tada', 'eyes', 'check'))
);

-- Agrégation des réactions d'un lot de messages : lecture par message.
CREATE INDEX IF NOT EXISTS idx_chat_message_reactions_message
  ON chat_message_reactions (message_id);

-- ---------------------------------------------------------------------------
-- 2. Pièces jointes images (octets en base, méta seules dans les listes)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS chat_attachments (
  id SERIAL PRIMARY KEY,
  channel_id INTEGER NOT NULL REFERENCES chat_channels(id) ON DELETE CASCADE,
  -- NULL = fichier déjà uploadé, pas encore rattaché à un message.
  message_id INTEGER REFERENCES chat_messages(id) ON DELETE CASCADE,
  uploader_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  -- 1 octet .. 2 Mio : borne serveur ET base, jamais de fichier vide.
  size INTEGER NOT NULL,
  data BYTEA NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT chat_attachments_size_check CHECK (size BETWEEN 1 AND 2097152),
  CONSTRAINT chat_attachments_mime_check
    CHECK (mime IN ('image/jpeg', 'image/png', 'image/webp'))
);

-- Pièces jointes d'un message (liste des messages) et d'un canal (contrôle
-- d'accès / nettoyage des uploads orphelins).
CREATE INDEX IF NOT EXISTS idx_chat_attachments_message
  ON chat_attachments (message_id);

CREATE INDEX IF NOT EXISTS idx_chat_attachments_channel_message
  ON chat_attachments (channel_id, message_id);

-- ---------------------------------------------------------------------------
-- 3. Fils de discussion (un seul niveau : réponse -> message racine)
-- ---------------------------------------------------------------------------

ALTER TABLE chat_messages
  ADD COLUMN IF NOT EXISTS parent_message_id INTEGER REFERENCES chat_messages(id) ON DELETE CASCADE;

-- Recréée à chaque passage : le nom est stable et le DROP est un no-op sur une
-- base neuve. La base interdit seulement qu'un message soit sa propre réponse ;
-- l'unicité du niveau est garantie par le service (parent racine obligatoire).
ALTER TABLE chat_messages
  DROP CONSTRAINT IF EXISTS chat_messages_parent_message_check;

ALTER TABLE chat_messages
  ADD CONSTRAINT chat_messages_parent_message_check
  CHECK (parent_message_id IS NULL OR parent_message_id <> id);

-- Liste d'un canal : uniquement les messages racines (fils masqués du flux).
CREATE INDEX IF NOT EXISTS idx_chat_messages_roots
  ON chat_messages (channel_id, id)
  WHERE parent_message_id IS NULL;

-- Panneau de fil : réponses d'un message racine, ordonnées par id.
CREATE INDEX IF NOT EXISTS idx_chat_messages_parent
  ON chat_messages (parent_message_id, id);

-- ---------------------------------------------------------------------------
-- 4. Contrainte de corps : autoriser un message actif vide (image seule)
-- ---------------------------------------------------------------------------
--
-- Nom réel posé par 0018 : chat_messages_body_check. On le supprime par ce nom
-- exact avant de recréer la règle, sinon un second passage échouerait sur un
-- doublon de contrainte. L'invariant tombstone de 0018 est conservé.

ALTER TABLE chat_messages
  DROP CONSTRAINT IF EXISTS chat_messages_body_check;

ALTER TABLE chat_messages
  ADD CONSTRAINT chat_messages_body_check
  CHECK (
    (deleted_at IS NOT NULL AND char_length(btrim(body)) = 0)
    OR
    (deleted_at IS NULL AND char_length(btrim(body)) <= 2000)
  );
