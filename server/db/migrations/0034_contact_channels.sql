-- 0034_contact_channels
--
-- Coordonnées SECONDaires d'un prospect, collectées pendant l'appel.
-- Le principal reste dans contacts.phone / contacts.email : la promotion d'un
-- canal en principal ÉCHANGE les valeurs, l'ancien principal devient un canal
-- secondaire. Aucune valeur n'est perdue.

CREATE TABLE IF NOT EXISTS contact_channels (
  id SERIAL PRIMARY KEY,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  value TEXT NOT NULL,
  label TEXT,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT contact_channels_kind_check CHECK (kind IN ('phone', 'email')),
  CONSTRAINT contact_channels_value_check CHECK (btrim(value) <> '')
);

CREATE UNIQUE INDEX IF NOT EXISTS contact_channels_contact_kind_value_uq
  ON contact_channels (contact_id, kind, lower(value));

CREATE INDEX IF NOT EXISTS idx_contact_channels_contact
  ON contact_channels (contact_id, kind);
