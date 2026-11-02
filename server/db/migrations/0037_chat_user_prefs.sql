-- 0037_chat_user_prefs
--
-- Préférences PAR UTILISATEUR et PAR CANAL : épingler, mettre en sourdine,
-- masquer (archiver) un fil sans toucher au canal lui-même ni à la
-- conversation.
--
--   - pinned_at   : non NULL = épinglé en tête de liste ;
--   - muted_at    : non NULL = exclu du badge non-lu et des notifications ;
--   - archived_at : non NULL = masqué de la liste de CET utilisateur.
--
-- Une ligne par couple (canal, utilisateur), supprimée en cascade avec l'un
-- ou l'autre. Aucune colonne du canal existant n'est réécrite : les canaux
-- dérivés (general/team/admin) gardent leur périmètre calculé à la lecture.

CREATE TABLE IF NOT EXISTS chat_channel_prefs (
  channel_id INTEGER NOT NULL REFERENCES chat_channels(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  pinned_at TIMESTAMP,
  muted_at TIMESTAMP,
  archived_at TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  PRIMARY KEY (channel_id, user_id)
);

-- Liste des canaux épinglés/actifs d'un utilisateur : lecture inverse.
CREATE INDEX IF NOT EXISTS idx_chat_channel_prefs_user
  ON chat_channel_prefs (user_id);
