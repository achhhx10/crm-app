-- 0005_queue.sql
--
-- P1.1 — file de travail serveur : campagnes, items, claims atomiques,
-- quotas agents et règles de distribution.
--
-- ADDITIVE : uniquement de nouvelles tables, index et contraintes. Aucune
-- table existante n'est modifiée, aucune ligne n'est lue ni réécrite. Le
-- fichier est donc sûr sur une base de production déjà peuplée.
--
-- IDEMPOTENT : chaque objet est créé avec IF NOT EXISTS, et chaque colonne est
-- ensuite re-déclarée en `ALTER TABLE IF EXISTS ... ADD COLUMN IF NOT EXISTS`
-- pour qu'une table partiellement créée (incident, restauration) converge vers
-- la même définition au lieu de rester incomplète. Le runner applique ce
-- fichier dans UNE transaction : un échec ne laisse rien à moitié créé.
--
-- L'INVARIANTE CENTRALE est portée par la base, pas seulement par le code :
--   queue_claims_one_active  UNIQUE (queue_item_id) WHERE released_at IS NULL
-- Deux claims actifs sur le même item sont impossibles, même si deux
-- transactions concurrentes contournaient le `FOR UPDATE SKIP LOCKED` de
-- `services/queue.ts`. Voir tests/queue/queue.service.test.ts.

-- ---------------------------------------------------------------------------
-- 1. Campagnes
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS campaigns (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  status TEXT NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'active', 'paused', 'closed')),
  start_at TIMESTAMP,
  end_at TIMESTAMP,
  priority INTEGER NOT NULL DEFAULT 0,
  scoring_config JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- ADDITION au modèle : campagne optionnellement limitée à une équipe (F0.2).
  -- NULL = toutes les équipes.
  team_id INTEGER REFERENCES teams(id) ON DELETE SET NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

ALTER TABLE IF EXISTS campaigns ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE IF EXISTS campaigns ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'draft';
ALTER TABLE IF EXISTS campaigns ADD COLUMN IF NOT EXISTS start_at TIMESTAMP;
ALTER TABLE IF EXISTS campaigns ADD COLUMN IF NOT EXISTS end_at TIMESTAMP;
ALTER TABLE IF EXISTS campaigns ADD COLUMN IF NOT EXISTS priority INTEGER NOT NULL DEFAULT 0;
ALTER TABLE IF EXISTS campaigns ADD COLUMN IF NOT EXISTS scoring_config JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE IF EXISTS campaigns ADD COLUMN IF NOT EXISTS team_id INTEGER REFERENCES teams(id) ON DELETE SET NULL;
ALTER TABLE IF EXISTS campaigns ADD COLUMN IF NOT EXISTS created_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE IF EXISTS campaigns ADD COLUMN IF NOT EXISTS created_at TIMESTAMP NOT NULL DEFAULT NOW();
ALTER TABLE IF EXISTS campaigns ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP NOT NULL DEFAULT NOW();

-- Aucune contrainte de date n'est imposée : une campagne de curation peut
-- recevoir des prospects avant sa date de début, et une campagne sans fin est
-- le cas normal. Les bornes sont appliquées à la SÉLECTION (`claimNext`).
CREATE INDEX IF NOT EXISTS idx_campaigns_status
  ON campaigns (status, priority DESC, id);

-- ---------------------------------------------------------------------------
-- 2. Items de file
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS queue_items (
  id SERIAL PRIMARY KEY,
  campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  assigned_to INTEGER REFERENCES users(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'claimed', 'in_progress', 'done', 'skipped')),
  priority_score REAL NOT NULL DEFAULT 0,
  position INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  due_at TIMESTAMP,
  claimed_at TIMESTAMP,
  claim_expires_at TIMESTAMP,
  last_outcome TEXT,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

ALTER TABLE IF EXISTS queue_items ADD COLUMN IF NOT EXISTS assigned_to INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE IF EXISTS queue_items ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'pending';
ALTER TABLE IF EXISTS queue_items ADD COLUMN IF NOT EXISTS priority_score REAL NOT NULL DEFAULT 0;
ALTER TABLE IF EXISTS queue_items ADD COLUMN IF NOT EXISTS position INTEGER NOT NULL DEFAULT 0;
ALTER TABLE IF EXISTS queue_items ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE IF EXISTS queue_items ADD COLUMN IF NOT EXISTS due_at TIMESTAMP;
ALTER TABLE IF EXISTS queue_items ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMP;
ALTER TABLE IF EXISTS queue_items ADD COLUMN IF NOT EXISTS claim_expires_at TIMESTAMP;
ALTER TABLE IF EXISTS queue_items ADD COLUMN IF NOT EXISTS last_outcome TEXT;
ALTER TABLE IF EXISTS queue_items ADD COLUMN IF NOT EXISTS created_at TIMESTAMP NOT NULL DEFAULT NOW();
ALTER TABLE IF EXISTS queue_items ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP NOT NULL DEFAULT NOW();

-- Un prospect n'entre qu'une fois dans une campagne. Double-clic de l'admin,
-- rejeu d'import, deux workers : la base absorbe le doublon.
CREATE UNIQUE INDEX IF NOT EXISTS queue_items_campaign_contact_uq
  ON queue_items (campaign_id, contact_id);

-- Ordre de lecture de la file : campagne prioritaire, puis score / position.
CREATE INDEX IF NOT EXISTS idx_queue_items_campaign_status
  ON queue_items (campaign_id, status, priority_score DESC, position, id);
CREATE INDEX IF NOT EXISTS idx_queue_items_assigned
  ON queue_items (assigned_to, status);
CREATE INDEX IF NOT EXISTS idx_queue_items_contact
  ON queue_items (contact_id);

-- ---------------------------------------------------------------------------
-- 3. Claims (prises en charge)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS queue_claims (
  id SERIAL PRIMARY KEY,
  queue_item_id INTEGER NOT NULL REFERENCES queue_items(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  claimed_at TIMESTAMP NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMP NOT NULL,
  released_at TIMESTAMP,
  release_reason TEXT
    CHECK (release_reason IS NULL OR release_reason IN ('completed', 'released', 'skipped', 'expired', 'reassigned')),
  -- ADDITION au modèle : mémorise que le claim a mis le contact dans le
  -- portefeuille de l'agent. À la libération, on ne défait que ce qu'on a fait.
  contact_reassigned BOOLEAN NOT NULL DEFAULT FALSE,
  CHECK (expires_at > claimed_at)
);

ALTER TABLE IF EXISTS queue_claims ADD COLUMN IF NOT EXISTS user_id INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE IF EXISTS queue_claims ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMP NOT NULL DEFAULT NOW();
ALTER TABLE IF EXISTS queue_claims ADD COLUMN IF NOT EXISTS expires_at TIMESTAMP;
ALTER TABLE IF EXISTS queue_claims ADD COLUMN IF NOT EXISTS released_at TIMESTAMP;
ALTER TABLE IF EXISTS queue_claims ADD COLUMN IF NOT EXISTS release_reason TEXT;
ALTER TABLE IF EXISTS queue_claims ADD COLUMN IF NOT EXISTS contact_reassigned BOOLEAN NOT NULL DEFAULT FALSE;

-- LA garantie « un seul agent par prospect ».
CREATE UNIQUE INDEX IF NOT EXISTS queue_claims_one_active
  ON queue_claims (queue_item_id)
  WHERE released_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_queue_claims_item
  ON queue_claims (queue_item_id, released_at);
CREATE INDEX IF NOT EXISTS idx_queue_claims_user_active
  ON queue_claims (user_id, expires_at)
  WHERE released_at IS NULL;

-- ---------------------------------------------------------------------------
-- 4. Quotas agents
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS agent_quotas (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  campaign_id INTEGER REFERENCES campaigns(id) ON DELETE CASCADE,
  daily_calls INTEGER CHECK (daily_calls IS NULL OR daily_calls >= 0),
  daily_rdv INTEGER CHECK (daily_rdv IS NULL OR daily_rdv >= 0),
  max_concurrent INTEGER CHECK (max_concurrent IS NULL OR max_concurrent >= 0),
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

ALTER TABLE IF EXISTS agent_quotas ADD COLUMN IF NOT EXISTS campaign_id INTEGER REFERENCES campaigns(id) ON DELETE CASCADE;
ALTER TABLE IF EXISTS agent_quotas ADD COLUMN IF NOT EXISTS daily_calls INTEGER;
ALTER TABLE IF EXISTS agent_quotas ADD COLUMN IF NOT EXISTS daily_rdv INTEGER;
ALTER TABLE IF EXISTS agent_quotas ADD COLUMN IF NOT EXISTS max_concurrent INTEGER;
ALTER TABLE IF EXISTS agent_quotas ADD COLUMN IF NOT EXISTS created_at TIMESTAMP NOT NULL DEFAULT NOW();
ALTER TABLE IF EXISTS agent_quotas ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP NOT NULL DEFAULT NOW();

-- NULL = quota global. Un index unique simple (user_id, campaign_id) laisserait
-- passer PLUSIEURS lignes globales, car PostgreSQL considère deux NULL comme
-- distincts ; l'expression COALESCE ramène ce cas à une seule ligne.
CREATE UNIQUE INDEX IF NOT EXISTS agent_quotas_user_campaign_uq
  ON agent_quotas (user_id, COALESCE(campaign_id, 0));
CREATE INDEX IF NOT EXISTS idx_agent_quotas_user
  ON agent_quotas (user_id);

-- ---------------------------------------------------------------------------
-- 5. Règles de distribution
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS assignment_rules (
  id SERIAL PRIMARY KEY,
  campaign_id INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
  strategy TEXT NOT NULL DEFAULT 'round_robin'
    CHECK (strategy IN ('round_robin', 'scoring', 'manual')),
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

ALTER TABLE IF EXISTS assignment_rules ADD COLUMN IF NOT EXISTS strategy TEXT NOT NULL DEFAULT 'round_robin';
ALTER TABLE IF EXISTS assignment_rules ADD COLUMN IF NOT EXISTS config JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE IF EXISTS assignment_rules ADD COLUMN IF NOT EXISTS enabled BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE IF EXISTS assignment_rules ADD COLUMN IF NOT EXISTS created_at TIMESTAMP NOT NULL DEFAULT NOW();
ALTER TABLE IF EXISTS assignment_rules ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP NOT NULL DEFAULT NOW();

CREATE UNIQUE INDEX IF NOT EXISTS assignment_rules_campaign_uq
  ON assignment_rules (campaign_id);
