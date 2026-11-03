-- 0042_chat_lot4c
--
-- MESSAGERIE — LOT 4c (fondations) : transfert de message, notes vocales et
-- index de rétention des signalements traités.
--
-- Additif uniquement. Aucune table n'est créée ou supprimée, aucune ligne
-- existante n'est réécrite. Le runner exécute ce fichier dans une transaction :
-- pas de CONCURRENTLY.
--
--   * `chat_messages.forwarded_from_message_id` : message d'origine d'un
--     transfert. AUTO-RÉFÉRENCE `ON DELETE SET NULL` — supprimer la source ne
--     doit pas effacer les copies déjà transférées, seulement leur provenance.
--     Un transfert ne copie JAMAIS les pièces jointes : le corps seul circule.
--   * `chat_messages.forwarded_from_author_id` : auteur du message d'origine.
--     `ON DELETE SET NULL` comme `author_id` : purger un compte ne retire pas
--     la copie, l'UI affiche un auteur inconnu.
--   * L'index partiel sur `forwarded_from_message_id` sert la traçabilité des
--     transferts sans payer le NULL sur l'immense majorité des messages.
--   * `chat_attachments_mime_check` est REMPLACÉE pour accepter les notes
--     vocales (`audio/webm`, `audio/mp4`, `audio/ogg`) en plus des images.
--     Aucun format existant n'est retiré : les lignes historiques restent
--     valides.
--   * Index partiel `chat_message_reports(status, resolved_at)` pour la purge
--     de rétention des signalements résolus ou rejetés (jamais les pending).
--
-- Toutes les créations sont gardées par IF NOT EXISTS et la contrainte MIME
-- est DROP/ADD : rejouer la migration sur une base déjà migrée est no-op.

-- ---------------------------------------------------------------------------
-- 1. Provenance d'un message transféré
-- ---------------------------------------------------------------------------

ALTER TABLE IF EXISTS chat_messages
  ADD COLUMN IF NOT EXISTS forwarded_from_message_id INTEGER
    REFERENCES chat_messages(id) ON DELETE SET NULL;

ALTER TABLE IF EXISTS chat_messages
  ADD COLUMN IF NOT EXISTS forwarded_from_author_id INTEGER
    REFERENCES users(id) ON DELETE SET NULL;

-- Traçabilité montante : quels messages ont été transférés depuis celui-ci.
CREATE INDEX IF NOT EXISTS idx_chat_messages_forwarded_from_message
  ON chat_messages (forwarded_from_message_id)
  WHERE forwarded_from_message_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. Pièces jointes : images ET notes vocales
-- ---------------------------------------------------------------------------

ALTER TABLE chat_attachments
  DROP CONSTRAINT IF EXISTS chat_attachments_mime_check;

ALTER TABLE chat_attachments
  ADD CONSTRAINT chat_attachments_mime_check
  CHECK (
    mime IN (
      'image/jpeg',
      'image/png',
      'image/webp',
      'audio/webm',
      'audio/mp4',
      'audio/ogg'
    )
  );

-- ---------------------------------------------------------------------------
-- 3. Rétention des signalements traités
-- ---------------------------------------------------------------------------

-- Un signalement pending n'a pas de `resolved_at` : le prédicat partiel exclut
-- ces lignes et garde l'index borné aux décisions passées.
CREATE INDEX IF NOT EXISTS idx_chat_message_reports_status_resolved
  ON chat_message_reports (status, resolved_at)
  WHERE status IN ('resolved', 'dismissed');
