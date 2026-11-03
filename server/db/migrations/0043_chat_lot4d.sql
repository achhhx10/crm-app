-- 0043_chat_lot4d
--
-- MESSAGERIE — LOT 4d (fondations) : stockage des pièces jointes.
--
-- La table `chat_attachments` reste l'UNIQUE table des pièces jointes. Aucune
-- table n'est créée : le Lot 4d ajoute seulement le choix du support et les
-- métadonnées d'intégrité nécessaires aux drivers base de données et S3.
--
--   * `storage_driver` : 'db' (défaut historique) ou 's3'. Les lignes créées
--     avant cette migration restent en base, avec leurs octets dans `data`.
--   * `storage_key` : clé de l'objet S3 (`chat/<channel_id>/<uuid>`), NULL en
--     mode db. Un index UNIQUE PARTIEL interdit deux lignes sur la même clé
--     sans faire payer le NULL des lignes historiques.
--   * `sha256` : empreinte hexadécimale minuscule des octets, NULLABLE car les
--     lignes historiques n'en ont pas. La contrainte n'accepte qu'un hex de 64
--     caractères ; le service de stockage la calcule pour tout nouvel upload.
--   * `kind` : 'image' | 'audio' | 'file'. Les lignes existantes sont
--     rétro-remplies depuis le MIME (image/*, audio/*, sinon file).
--   * `data` devient NULLABLE : en mode s3, les octets ne vivent plus en base.
--     La contrainte de cohérence impose `db ⇒ data NOT NULL et storage_key
--     NULL`, `s3 ⇒ data NULL et storage_key NOT NULL`.
--   * Les bornes de taille deviennent dépendantes du type : 2 Mio pour les
--     images et notes vocales, 10 Mio pour un fichier (PDF/ZIP). Le MIME est
--     élargi à `application/pdf` et `application/zip`, sans retirer les six
--     formats existants.
--
-- Toutes les créations sont gardées par IF NOT EXISTS et toutes les contraintes
-- sont DROP/ADD : rejouer la migration sur une base déjà migrée est no-op.
-- Le runner exécute ce fichier dans une transaction : pas de CONCURRENTLY.

-- ---------------------------------------------------------------------------
-- 1. Colonnes du support de stockage et du type de pièce jointe
-- ---------------------------------------------------------------------------

ALTER TABLE IF EXISTS chat_attachments
  ADD COLUMN IF NOT EXISTS storage_driver TEXT NOT NULL DEFAULT 'db';

ALTER TABLE IF EXISTS chat_attachments
  ADD COLUMN IF NOT EXISTS storage_key TEXT;

ALTER TABLE IF EXISTS chat_attachments
  ADD COLUMN IF NOT EXISTS sha256 TEXT;

ALTER TABLE IF EXISTS chat_attachments
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'image';

-- Le mode s3 ne stocke plus les octets en base. Les lignes existantes gardent
-- leur `data` : la contrainte de cohérence ci-dessous reste satisfaite.
ALTER TABLE IF EXISTS chat_attachments
  ALTER COLUMN data DROP NOT NULL;

-- Backfill idempotent : le type découle du MIME. `IS DISTINCT FROM` évite de
-- réécrire les lignes déjà correctes lors d'un second passage.
UPDATE chat_attachments
   SET kind = CASE
     WHEN mime LIKE 'image/%' THEN 'image'
     WHEN mime LIKE 'audio/%' THEN 'audio'
     ELSE 'file'
   END
 WHERE kind IS DISTINCT FROM CASE
     WHEN mime LIKE 'image/%' THEN 'image'
     WHEN mime LIKE 'audio/%' THEN 'audio'
     ELSE 'file'
   END;

-- ---------------------------------------------------------------------------
-- 2. Vocabulaires fermés et cohérence support / octets / clé
-- ---------------------------------------------------------------------------

ALTER TABLE chat_attachments
  DROP CONSTRAINT IF EXISTS chat_attachments_storage_driver_check;

ALTER TABLE chat_attachments
  ADD CONSTRAINT chat_attachments_storage_driver_check
  CHECK (storage_driver IN ('db', 's3'));

ALTER TABLE chat_attachments
  DROP CONSTRAINT IF EXISTS chat_attachments_kind_check;

ALTER TABLE chat_attachments
  ADD CONSTRAINT chat_attachments_kind_check
  CHECK (kind IN ('image', 'audio', 'file'));

-- Un enregistrement db porte TOUJOURS ses octets et jamais de clé S3 ;
-- un enregistrement s3 ne porte JAMAIS d'octets et toujours une clé.
ALTER TABLE chat_attachments
  DROP CONSTRAINT IF EXISTS chat_attachments_storage_check;

ALTER TABLE chat_attachments
  ADD CONSTRAINT chat_attachments_storage_check
  CHECK (
    (storage_driver = 'db' AND data IS NOT NULL AND storage_key IS NULL)
    OR
    (storage_driver = 's3' AND data IS NULL AND storage_key IS NOT NULL)
  );

-- Empreinte d'intégrité : nullable pour l'historique, mais si présente elle
-- doit être un SHA-256 hexadécimal minuscule (64 caractères).
ALTER TABLE chat_attachments
  DROP CONSTRAINT IF EXISTS chat_attachments_sha256_check;

ALTER TABLE chat_attachments
  ADD CONSTRAINT chat_attachments_sha256_check
  CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$');

-- ---------------------------------------------------------------------------
-- 3. Bornes de taille dépendantes du type
-- ---------------------------------------------------------------------------

ALTER TABLE chat_attachments
  DROP CONSTRAINT IF EXISTS chat_attachments_size_check;

ALTER TABLE chat_attachments
  ADD CONSTRAINT chat_attachments_size_check
  CHECK (
    (kind IN ('image', 'audio') AND size BETWEEN 1 AND 2097152)
    OR
    (kind = 'file' AND size BETWEEN 1 AND 10485760)
  );

-- ---------------------------------------------------------------------------
-- 4. MIME : images, audio, PDF et ZIP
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
      'audio/ogg',
      'application/pdf',
      'application/zip'
    )
  );

-- ---------------------------------------------------------------------------
-- 5. Index de lecture et d'unicité des objets S3
-- ---------------------------------------------------------------------------

-- Quota et liste des uploads d'un utilisateur, triés par date.
CREATE INDEX IF NOT EXISTS idx_chat_attachments_uploader_created
  ON chat_attachments (uploader_id, created_at);

-- Une clé S3 ne peut appartenir qu'à une seule ligne. Index PARTIEL : les
-- lignes db ont toutes `storage_key = NULL` et n'entrent pas dans l'index.
CREATE UNIQUE INDEX IF NOT EXISTS chat_attachments_storage_key_uq
  ON chat_attachments (storage_key)
  WHERE storage_key IS NOT NULL;
