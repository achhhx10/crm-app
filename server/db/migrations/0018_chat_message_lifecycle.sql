-- 0018_chat_message_lifecycle
--
-- MESSAGERIE — MODIFICATION, SUPPRESSION LOGIQUE, AUDIT (V2.3).
--
-- Trois colonnes additives sur `chat_messages`, aucune ligne supprimée :
--
--   * `edited_at`   : dernière modification par l'auteur ;
--   * `deleted_at`  : tombstone ; la ligne reste, le corps est effacé ;
--   * `deleted_by`  : auteur de la suppression (auteur ou admin modérateur).
--
-- La fenêtre d'édition et la durée de rétention sont PENDING : aucune borne
-- arbitraire n'est encodée ici. Le serveur autorise la modification tant que
-- le message n'est pas supprimé ; la décision future pourra ajouter une borne
-- sans réécrire l'historique.
--
-- `deleted_by` est SET NULL : purger un compte ne doit pas effacer le fait
-- qu'un message a été supprimé, ni ressusciter son contenu.

ALTER TABLE IF EXISTS chat_messages
  ADD COLUMN IF NOT EXISTS edited_at TIMESTAMP;

ALTER TABLE IF EXISTS chat_messages
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMP;

ALTER TABLE IF EXISTS chat_messages
  ADD COLUMN IF NOT EXISTS deleted_by INTEGER REFERENCES users(id) ON DELETE SET NULL;

-- Les listes de messages et les aperçus filtrent les tombstones : l'index
-- partiel évite de payer ce filtre sur l'historique actif.
CREATE INDEX IF NOT EXISTS idx_chat_messages_deleted_at
  ON chat_messages (deleted_at)
  WHERE deleted_at IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 4. Contrainte de corps compatible avec le tombstone
-- ---------------------------------------------------------------------------
--
-- La contrainte d'origine exige 1..2000 caractères. Un message supprimé est
-- volontairement vide : on remplace la contrainte par une règle qui distingue
-- les deux états, sans relâcher la borne des messages actifs.

ALTER TABLE chat_messages
  DROP CONSTRAINT IF EXISTS chat_messages_body_check;

ALTER TABLE chat_messages
  ADD CONSTRAINT chat_messages_body_check
  CHECK (
    (deleted_at IS NOT NULL AND char_length(btrim(body)) = 0)
    OR
    (deleted_at IS NULL AND char_length(btrim(body)) BETWEEN 1 AND 2000)
  );
