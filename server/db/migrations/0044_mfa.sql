-- 0044_mfa
--
-- AUTHENTIFICATION FORTE — secret TOTP et codes de récupération.
--
-- Deux tables neuves, strictement additives :
--
--   * `user_totp` : au plus UN enregistrement par compte (PK `user_id`).
--     `secret_encrypted` porte le secret TOTP chiffré (AES-256-GCM) une fois
--     l'enrôlement confirmé. `pending_secret_encrypted` et `pending_ticket_id`
--     décrivent l'enrôlement en cours, qui n'est jamais actif tant que
--     `enabled_at` est NULL. `last_used_step` est le dernier pas de 30 s
--     accepté : il rend la vérification idempotente (un même code ne peut pas
--     servir deux fois). `failed_attempts` et `locked_until` arment le
--     verrouillage temporaire après plusieurs échecs.
--   * `user_recovery_codes` : codes de secours à usage unique, uniquement
--     stockés hachés (bcrypt). L'index partiel `(user_id) WHERE used_at IS
--     NULL` sert le comptage des codes restants et la consommation d'un code ;
--     les codes consommés restent en base pour l'audit.
--
-- Aucune colonne n'est ajoutée à `users` : les lectures existantes du compte
-- (auth, JWT, middleware) restent inchangées. Idempotent : `CREATE TABLE` et
-- `CREATE INDEX` sont gardés par `IF NOT EXISTS`. Le runner exécute ce fichier
-- dans une transaction : pas de CONCURRENTLY, aucune donnée supprimée.

CREATE TABLE IF NOT EXISTS user_totp (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_encrypted TEXT,
  pending_secret_encrypted TEXT,
  pending_ticket_id TEXT,
  enabled_at TIMESTAMP,
  last_used_step BIGINT NOT NULL DEFAULT 0,
  failed_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS user_recovery_codes (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  used_at TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

-- Seuls les codes encore utilisables sont indexés : le prédicat allège
-- l'index et accélère le comptage des codes restants par compte.
CREATE INDEX IF NOT EXISTS idx_user_recovery_codes_unused
  ON user_recovery_codes (user_id)
  WHERE used_at IS NULL;
