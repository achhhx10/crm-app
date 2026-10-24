-- 0025_payments
--
-- P03/D21 — encaissements saisis puis VÉRIFIÉS manuellement par un admin.
--
-- Les commissions restent désactivées : cette table ne calcule aucun taux et
-- ne crée aucune commission. Elle permet de suivre le CA réellement encaissé
-- et vérifié, sans jamais transformer un montant signé non encaissé.
--
-- P02 : devise unique EUR, montants hors taxes.

CREATE TABLE IF NOT EXISTS payments (
  id SERIAL PRIMARY KEY,
  deal_id INTEGER REFERENCES deals(id) ON DELETE SET NULL,
  contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
  amount REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'EUR',
  method TEXT NOT NULL DEFAULT 'virement',
  reference TEXT,
  received_at TIMESTAMP NOT NULL DEFAULT NOW(),
  status TEXT NOT NULL DEFAULT 'pending',
  verified_at TIMESTAMP,
  verified_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  notes TEXT,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT payments_amount_check CHECK (amount > 0),
  CONSTRAINT payments_currency_check CHECK (currency = 'EUR'),
  CONSTRAINT payments_status_check CHECK (status IN ('pending', 'verified', 'rejected')),
  CONSTRAINT payments_verified_check
    CHECK (
      (status = 'pending' AND verified_at IS NULL AND verified_by IS NULL)
      OR
      (status <> 'pending' AND verified_at IS NOT NULL)
    )
);

CREATE INDEX IF NOT EXISTS idx_payments_deal ON payments (deal_id, received_at);
CREATE INDEX IF NOT EXISTS idx_payments_status ON payments (status, received_at);
