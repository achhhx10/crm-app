-- 0045_password_reset
--
-- RÉINITIALISATION DE MOT DE PASSE — jetons à usage unique.
--
-- `password_reset_tokens` ne stocke QUE l'empreinte SHA-256 du jeton remis à
-- l'utilisateur : le jeton en clair n'existe que dans l'e-mail et ne peut
-- jamais être relu depuis la base. `expires_at` borne la validité,
-- `used_at` marque la consommation, `requested_ip_hash` conserve une empreinte
-- d'adresse pour la limitation de débit sans stocker d'IP en clair.
--
-- L'index `(user_id, expires_at)` sert l'invalidation des jetons d'un compte
-- et la purge des jetons expirés. `token_hash` est UNIQUE : un même jeton ne
-- peut désigner deux lignes.
--
-- Additif et idempotent : `CREATE TABLE` et `CREATE INDEX` sont gardés par
-- `IF NOT EXISTS`. Aucune modification de `users`, aucune donnée supprimée,
-- pas de CONCURRENTLY (le runner exécute le fichier dans une transaction).

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMP NOT NULL,
  used_at TIMESTAMP,
  requested_ip_hash TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user_expires
  ON password_reset_tokens (user_id, expires_at);
