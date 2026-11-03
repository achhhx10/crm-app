-- 0040_chat_lot4a
--
-- MESSAGERIE — LOT 4a (fondations) : curseurs de fil, signets et épingles.
--
-- Additif uniquement. Aucune table ni colonne historique n'est réécrite, aucune
-- donnée n'est supprimée. Le runner exécute ce fichier dans une transaction :
-- pas de CONCURRENTLY.
--
--   * `chat_thread_reads` : curseur de lecture par (utilisateur, message racine).
--     `last_read_message_id` est un id de message (pas un horodatage) : dans un
--     fil, l'ordre de lecture est l'ordre des ids. La valeur 0 signifie « aucun
--     message lu » et rend une ligne immédiatement valide lors d'un upsert.
--   * `chat_message_bookmarks` : signets personnels. La clé primaire
--     (user_id, message_id) rend le toggle naturellement idempotent. L'index
--     (user_id, created_at DESC, message_id DESC) sert la pagination keyset.
--   * `chat_channel_pins` : épingles de canal (messages racines uniquement,
--     règle portée par le service). `pinned_by` passe à NULL quand le compte
--     est purgé : une épingle ne doit pas disparaître avec son auteur.
--   * Index de recherche : (author_id, id DESC) pour l'historique d'un auteur,
--     (channel_id, created_at) pour les filtres de date par canal.
--
-- Toutes les créations sont gardées par IF NOT EXISTS : rejouer la migration
-- sur une base déjà migrée est strictement no-op.

-- ---------------------------------------------------------------------------
-- 1. Curseur de lecture d'un fil (par utilisateur et message racine)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS chat_thread_reads (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  root_message_id INTEGER NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  -- 0 = aucun message lu ; les ids suivants sont strictement positifs.
  last_read_message_id INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, root_message_id)
);

-- Calcul du non-lu d'une page de fils : une lecture par racine.
CREATE INDEX IF NOT EXISTS idx_chat_thread_reads_root
  ON chat_thread_reads (root_message_id);

-- ---------------------------------------------------------------------------
-- 2. Signets personnels de messages
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS chat_message_bookmarks (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, message_id)
);

-- Liste paginée des signets d'un utilisateur, du plus récent au plus ancien.
CREATE INDEX IF NOT EXISTS idx_chat_message_bookmarks_user_created
  ON chat_message_bookmarks (user_id, created_at DESC, message_id DESC);

-- Agrégation « ce message est-il signé par l'appelant » / purge en cascade.
CREATE INDEX IF NOT EXISTS idx_chat_message_bookmarks_message
  ON chat_message_bookmarks (message_id);

-- ---------------------------------------------------------------------------
-- 3. Épingles de canal
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS chat_channel_pins (
  channel_id INTEGER NOT NULL REFERENCES chat_channels(id) ON DELETE CASCADE,
  message_id INTEGER NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  -- SET NULL : purger un compte ne retire pas l'épingle du canal.
  pinned_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  pinned_at TIMESTAMP NOT NULL DEFAULT NOW(),
  PRIMARY KEY (channel_id, message_id)
);

-- Bandeau des épingles : tri par ancienneté d'épinglage décroissante.
CREATE INDEX IF NOT EXISTS idx_chat_channel_pins_channel_pinned
  ON chat_channel_pins (channel_id, pinned_at DESC);

-- Suppression d'un message et agrégation par message.
CREATE INDEX IF NOT EXISTS idx_chat_channel_pins_message
  ON chat_channel_pins (message_id);

-- ---------------------------------------------------------------------------
-- 4. Index de recherche avancée sur les messages
-- ---------------------------------------------------------------------------

-- Filtre « messages d'un auteur », du plus récent au plus ancien.
CREATE INDEX IF NOT EXISTS idx_chat_messages_author_id_desc
  ON chat_messages (author_id, id DESC);

-- Filtre par plage de dates dans un canal.
CREATE INDEX IF NOT EXISTS idx_chat_messages_channel_created
  ON chat_messages (channel_id, created_at);
