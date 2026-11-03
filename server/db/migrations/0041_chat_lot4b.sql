-- 0041_chat_lot4b
--
-- MESSAGERIE — LOT 4b (fondations) : signalements de messages, préférence de
-- notification globale et marqueur de choix explicite par canal.
--
-- Additif uniquement. Aucune table ni colonne historique n'est réécrite, aucune
-- donnée n'est supprimée. Le runner exécute ce fichier dans une transaction :
-- pas de CONCURRENTLY.
--
--   * `chat_message_reports` : un signalement porte sur un message, un motif
--     fermé (`spam`, `harassment`, `offensive`, `other`) et un statut de
--     modération (`pending`, `resolved`, `dismissed`). `reporter_id` et
--     `resolved_by` passent à NULL quand le compte est purgé : l'historique de
--     modération survit à la disparition de son auteur ou de son modérateur.
--     Un index UNIQUE PARTIEL `(reporter_id, message_id) WHERE status =
--     'pending'` interdit les doublons en attente sans bloquer un nouveau
--     signalement après résolution ou rejet.
--   * `users.chat_notify_default` : niveau de notification chat par défaut du
--     compte (`all`, `mentions`, `none`), utilisé quand aucune préférence de
--     canal n'existe.
--   * `chat_channel_prefs.notify_level_explicit` : TRUE lorsque le niveau de
--     notification du canal a été choisi explicitement. Le backfill marque
--     TRUE les lignes déjà personnalisées (`notify_level <> 'all'` ou
--     `muted_at IS NOT NULL`) : les lignes historiques restent distinguables
--     d'un futur défaut hérité de la préférence globale.
--
-- Toutes les créations sont gardées par IF NOT EXISTS : rejouer la migration
-- sur une base déjà migrée est strictement no-op.

-- ---------------------------------------------------------------------------
-- 1. Signalements de messages
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS chat_message_reports (
  id SERIAL PRIMARY KEY,
  -- Supprimer le message supprime ses signalements : ils n'ont plus d'objet.
  message_id INTEGER NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
  -- SET NULL : purger un compte ne doit pas effacer la preuve du signalement.
  reporter_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reason TEXT NOT NULL,
  -- Note libre du signalant, bornée à 500 caractères ; NULL = pas de note.
  note TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  -- SET NULL : la décision reste datée même si le modérateur est purgé.
  resolved_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  resolved_at TIMESTAMP,
  -- Note de résolution, bornée à 500 caractères ; NULL = pas de note.
  resolution_note TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT chat_message_reports_reason_check
    CHECK (reason IN ('spam', 'harassment', 'offensive', 'other')),
  CONSTRAINT chat_message_reports_note_check
    CHECK (note IS NULL OR char_length(note) <= 500),
  CONSTRAINT chat_message_reports_status_check
    CHECK (status IN ('pending', 'resolved', 'dismissed')),
  CONSTRAINT chat_message_reports_resolution_note_check
    CHECK (resolution_note IS NULL OR char_length(resolution_note) <= 500)
);

-- Au plus UN signalement en attente par (signalant, message). Le prédicat
-- partiel autorise un nouvel envoi après `resolved` ou `dismissed`.
CREATE UNIQUE INDEX IF NOT EXISTS chat_message_reports_one_pending_uq
  ON chat_message_reports (reporter_id, message_id)
  WHERE status = 'pending';

-- File de modération : les signalements en attente, du plus ancien au plus
-- récent. L'index sert aussi les compteurs par statut.
CREATE INDEX IF NOT EXISTS idx_chat_message_reports_status_created
  ON chat_message_reports (status, created_at);

-- Agrégation par message et purge en cascade.
CREATE INDEX IF NOT EXISTS idx_chat_message_reports_message
  ON chat_message_reports (message_id);

-- ---------------------------------------------------------------------------
-- 2. Préférence de notification chat globale du compte
-- ---------------------------------------------------------------------------

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS chat_notify_default TEXT NOT NULL DEFAULT 'all';

-- Contrainte idempotente : on ne l'ajoute que si elle n'existe pas déjà, sans
-- DROP (rejouer la migration ne doit ni lever ni réécrire la table).
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conrelid = 'users'::regclass
       AND conname = 'users_chat_notify_default_check'
  ) THEN
    ALTER TABLE users
      ADD CONSTRAINT users_chat_notify_default_check
      CHECK (chat_notify_default IN ('all', 'mentions', 'none'));
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 3. Marqueur de niveau de notification explicitement choisi par canal
-- ---------------------------------------------------------------------------

ALTER TABLE chat_channel_prefs
  ADD COLUMN IF NOT EXISTS notify_level_explicit BOOLEAN NOT NULL DEFAULT FALSE;

-- Backfill : toute ligne dont le niveau diffère du défaut historique `all`, ou
-- dont le canal est en sourdine, porte déjà un choix personnel. Les autres
-- restent FALSE et pourront suivre la future préférence globale du compte.
UPDATE chat_channel_prefs
   SET notify_level_explicit = TRUE
 WHERE notify_level <> 'all'
    OR muted_at IS NOT NULL;
