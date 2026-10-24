-- 0024_catalog_offers
--
-- P06 — catalogue d'offres simples + lignes de devis libres.
--
-- Une offre n'est jamais supprimée si elle est référencée : `active` permet de
-- la retirer du sélecteur sans casser l'historique. Les lignes d'un devis
-- peuvent référencer une offre ou être entièrement libres.
--
-- P02 : toutes les valeurs monétaires sont en EUR HT. Aucune conversion n'est
-- faite ici ; l'application traite l'historique existant comme EUR.

CREATE TABLE IF NOT EXISTS offers (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  unit_price REAL NOT NULL DEFAULT 0,
  currency TEXT NOT NULL DEFAULT 'EUR',
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT offers_unit_price_check CHECK (unit_price >= 0),
  CONSTRAINT offers_currency_check CHECK (currency = 'EUR')
);

CREATE UNIQUE INDEX IF NOT EXISTS offers_name_uq ON offers (name);
CREATE INDEX IF NOT EXISTS idx_offers_active ON offers (active, name);

CREATE TABLE IF NOT EXISTS deal_line_items (
  id SERIAL PRIMARY KEY,
  deal_id INTEGER NOT NULL REFERENCES deals(id) ON DELETE CASCADE,
  offer_id INTEGER REFERENCES offers(id) ON DELETE SET NULL,
  label TEXT NOT NULL,
  description TEXT,
  quantity REAL NOT NULL DEFAULT 1,
  unit_price REAL NOT NULL DEFAULT 0,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT deal_line_items_quantity_check CHECK (quantity > 0),
  CONSTRAINT deal_line_items_unit_price_check CHECK (unit_price >= 0)
);

CREATE INDEX IF NOT EXISTS idx_deal_line_items_deal
  ON deal_line_items (deal_id, position, id);
CREATE INDEX IF NOT EXISTS idx_deal_line_items_offer
  ON deal_line_items (offer_id);
