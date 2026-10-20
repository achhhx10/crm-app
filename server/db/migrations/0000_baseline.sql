-- 0000_baseline.sql
--
-- Baseline du CRM. Reproduit l'état du DDL de démarrage historique (qui vivait
-- dans server/db/index.ts) sous forme de migration versionnée.
--
-- IDEMPOTENTE PAR CONSTRUCTION : chaque objet utilise IF NOT EXISTS / OR REPLACE.
-- Elle peut donc être exécutée sur une base vide (première installation) ou
-- marquée comme appliquée sur une base existante (`npm run migrate:baseline`)
-- sans recréer ni vider quoi que ce soit.
--
-- ORDRE : parents avant enfants. Les colonnes ajoutées après la création
-- initiale sont présentes à la fois dans le CREATE TABLE (base neuve) et dans
-- les ALTER ... ADD COLUMN IF NOT EXISTS (base ancienne), pour que les deux
-- convergent vers exactement la même définition.

-- ---------------------------------------------------------------------------
-- 1. Tables (parents avant enfants)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  password TEXT NOT NULL,
  role TEXT DEFAULT 'demarcheur' NOT NULL,
  disabled_at TIMESTAMP,
  disabled_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS contacts (
  id SERIAL PRIMARY KEY,
  business_name TEXT NOT NULL,
  contact_name TEXT,
  phone TEXT,
  email TEXT,
  activity TEXT,
  city TEXT,
  google_rating REAL,
  google_reviews INTEGER,
  has_site TEXT DEFAULT 'non',
  site_url TEXT,
  site_status TEXT DEFAULT 'pas_de_site',
  source TEXT DEFAULT 'google_maps',
  place_id TEXT UNIQUE,
  latitude REAL,
  longitude REAL,
  detail_url TEXT,
  stage TEXT DEFAULT 'identifie',
  assigned_to INTEGER REFERENCES users(id) ON DELETE SET NULL,
  objection TEXT,
  notes TEXT,
  dnc INTEGER DEFAULT 0,
  dnc_reason TEXT,
  archived_at TIMESTAMP,
  merged_into INTEGER,
  archived_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  language TEXT,
  language_source TEXT,
  created_at TIMESTAMP DEFAULT NOW(),
  updated_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS calls (
  id SERIAL PRIMARY KEY,
  contact_id INTEGER REFERENCES contacts(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  user_name TEXT,
  date TIMESTAMP DEFAULT NOW(),
  duration INTEGER,
  result TEXT NOT NULL,
  objection TEXT,
  notes TEXT,
  next_step TEXT,
  next_step_at TIMESTAMP,
  client_ref TEXT
);

CREATE TABLE IF NOT EXISTS deals (
  id SERIAL PRIMARY KEY,
  contact_id INTEGER REFERENCES contacts(id) ON DELETE CASCADE,
  amount REAL,
  site_type TEXT DEFAULT 'vitrine_simple',
  status TEXT DEFAULT 'en_cours',
  assigned_to INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP DEFAULT NOW(),
  signed_at TIMESTAMP
);

CREATE TABLE IF NOT EXISTS referrals (
  id SERIAL PRIMARY KEY,
  source_contact_id INTEGER REFERENCES contacts(id) ON DELETE CASCADE,
  referred_name TEXT,
  referred_phone TEXT,
  referred_email TEXT,
  referred_contact_id INTEGER REFERENCES contacts(id) ON DELETE SET NULL,
  status TEXT DEFAULT 'contacte',
  created_at TIMESTAMP DEFAULT NOW()
);

-- Append-only stage timeline for the prospect detail page (and funnel audits).
CREATE TABLE IF NOT EXISTS contact_stage_history (
  id SERIAL PRIMARY KEY,
  contact_id INTEGER REFERENCES contacts(id) ON DELETE CASCADE,
  from_stage TEXT,
  to_stage TEXT NOT NULL,
  changed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  changed_by_name TEXT,
  created_at TIMESTAMP DEFAULT NOW()
);

-- Journal d'activité temps réel (SSE /api/stream, repli /api/activity).
-- visible_user_ids NULL = public ; [] = admins uniquement.
CREATE TABLE IF NOT EXISTS activity_events (
  id SERIAL PRIMARY KEY,
  kind TEXT NOT NULL,
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  actor_role TEXT,
  actor_name TEXT,
  contact_id INTEGER REFERENCES contacts(id) ON DELETE CASCADE,
  deal_id INTEGER REFERENCES deals(id) ON DELETE SET NULL,
  summary TEXT NOT NULL,
  payload JSONB NOT NULL DEFAULT '{}',
  visible_user_ids INTEGER[],
  dedupe_key TEXT UNIQUE,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS alert_rules (
  id SERIAL PRIMARY KEY,
  code TEXT UNIQUE NOT NULL,
  label TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'warn',
  params JSONB NOT NULL DEFAULT '{}',
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  recipients TEXT[] NOT NULL DEFAULT ARRAY['admin'],
  created_at TIMESTAMP DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS alerts (
  id SERIAL PRIMARY KEY,
  rule_code TEXT NOT NULL,
  contact_id INTEGER REFERENCES contacts(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
  dedupe_key TEXT UNIQUE,
  opened_at TIMESTAMP NOT NULL DEFAULT NOW(),
  acked_at TIMESTAMP,
  acked_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'open',
  summary TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS rep_presence (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'off',
  note TEXT,
  since TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS meetings (
  id SERIAL PRIMARY KEY,
  contact_id INTEGER REFERENCES contacts(id) ON DELETE CASCADE,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  user_name TEXT,
  at TIMESTAMP NOT NULL,
  mode TEXT NOT NULL DEFAULT 'visite',
  address TEXT,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'planifie',
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS contact_notes (
  id SERIAL PRIMARY KEY,
  contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  author_name TEXT,
  body TEXT NOT NULL,
  tags TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS admin_requests (
  id SERIAL PRIMARY KEY,
  contact_id INTEGER REFERENCES contacts(id) ON DELETE CASCADE,
  requested_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  reason_code TEXT NOT NULL DEFAULT 'autre',
  message TEXT,
  status TEXT NOT NULL DEFAULT 'open',
  assigned_to INTEGER REFERENCES users(id) ON DELETE SET NULL,
  answer TEXT,
  opened_at TIMESTAMP NOT NULL DEFAULT NOW(),
  answered_at TIMESTAMP,
  answered_by INTEGER REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS briefs (
  id SERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT,
  target_user_ids INTEGER[],
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS brief_acks (
  brief_id INTEGER NOT NULL REFERENCES briefs(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  acked_at TIMESTAMP NOT NULL DEFAULT NOW(),
  PRIMARY KEY (brief_id, user_id)
);

CREATE TABLE IF NOT EXISTS notifications (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  severity TEXT NOT NULL DEFAULT 'info',
  title TEXT NOT NULL,
  body TEXT,
  link TEXT,
  dedupe_key TEXT UNIQUE,
  read_at TIMESTAMP,
  acted_at TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS email_outbox (
  id SERIAL PRIMARY KEY,
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_html TEXT NOT NULL,
  template TEXT,
  dedupe_key TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  sent_at TIMESTAMP,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_log (
  id BIGSERIAL PRIMARY KEY,
  entity TEXT NOT NULL,
  entity_id INTEGER,
  action TEXT NOT NULL,
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  actor_name TEXT,
  before JSONB,
  after JSONB,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS stage_probabilities (
  stage TEXT PRIMARY KEY,
  probability REAL NOT NULL DEFAULT 0,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS scripts (
  id SERIAL PRIMARY KEY,
  language TEXT NOT NULL DEFAULT 'fr',
  kind TEXT NOT NULL DEFAULT 'appel',
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS quote_links (
  id SERIAL PRIMARY KEY,
  deal_id INTEGER REFERENCES deals(id) ON DELETE CASCADE,
  contact_id INTEGER REFERENCES contacts(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  label TEXT,
  amount REAL,
  expires_at TIMESTAMP,
  views INTEGER NOT NULL DEFAULT 0,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS quote_views (
  id BIGSERIAL PRIMARY KEY,
  quote_id INTEGER NOT NULL REFERENCES quote_links(id) ON DELETE CASCADE,
  viewed_at TIMESTAMP NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS rep_targets (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  period_start DATE NOT NULL,
  period_end DATE NOT NULL,
  calls INTEGER DEFAULT 0,
  rdv INTEGER DEFAULT 0,
  deals INTEGER DEFAULT 0,
  revenue NUMERIC DEFAULT 0,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, period_start)
);

-- ---------------------------------------------------------------------------
-- 2. Colonnes arrivées après la création d'origine
-- ---------------------------------------------------------------------------
-- Sur une base neuve elles sont déjà dans les CREATE TABLE ci-dessus ; sur une
-- base ancienne ces ALTER les ajoutent. Aucun index ne doit précéder son ALTER.

ALTER TABLE contacts ADD COLUMN IF NOT EXISTS language TEXT;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS language_source TEXT;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS dnc INTEGER DEFAULT 0;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS dnc_reason TEXT;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS archived_at TIMESTAMP;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS archived_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS merged_into INTEGER;

ALTER TABLE calls ADD COLUMN IF NOT EXISTS next_step_at TIMESTAMP;
ALTER TABLE calls ADD COLUMN IF NOT EXISTS client_ref TEXT;
ALTER TABLE calls ADD COLUMN IF NOT EXISTS user_name TEXT;

ALTER TABLE users ADD COLUMN IF NOT EXISTS disabled_at TIMESTAMP;
ALTER TABLE users ADD COLUMN IF NOT EXISTS disabled_by INTEGER REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE contact_notes ADD COLUMN IF NOT EXISTS author_name TEXT;
ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS actor_name TEXT;
ALTER TABLE meetings ADD COLUMN IF NOT EXISTS user_name TEXT;
ALTER TABLE contact_stage_history ADD COLUMN IF NOT EXISTS changed_by_name TEXT;

-- ---------------------------------------------------------------------------
-- 3. Index
-- ---------------------------------------------------------------------------

CREATE INDEX IF NOT EXISTS idx_contacts_stage ON contacts(stage);
CREATE INDEX IF NOT EXISTS idx_contacts_assigned ON contacts(assigned_to);
CREATE INDEX IF NOT EXISTS idx_contacts_phone ON contacts(phone);
CREATE INDEX IF NOT EXISTS idx_contacts_city ON contacts(city);
CREATE INDEX IF NOT EXISTS idx_contacts_rating ON contacts(google_rating);
CREATE INDEX IF NOT EXISTS idx_contacts_reviews ON contacts(google_reviews);
CREATE INDEX IF NOT EXISTS idx_calls_contact ON calls(contact_id);
CREATE INDEX IF NOT EXISTS idx_calls_date ON calls(date);
CREATE INDEX IF NOT EXISTS idx_calls_user ON calls(user_id);
CREATE INDEX IF NOT EXISTS idx_deals_status ON deals(status);
CREATE INDEX IF NOT EXISTS idx_deals_assigned ON deals(assigned_to);
CREATE INDEX IF NOT EXISTS idx_referrals_source ON referrals(source_contact_id);
CREATE INDEX IF NOT EXISTS idx_stage_history_contact ON contact_stage_history(contact_id);
CREATE INDEX IF NOT EXISTS idx_activity_created ON activity_events (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_actor ON activity_events (actor_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_activity_contact ON activity_events (contact_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_alerts_status ON alerts (status, opened_at DESC);
CREATE INDEX IF NOT EXISTS idx_alerts_rule ON alerts (rule_code);
CREATE INDEX IF NOT EXISTS idx_meetings_user_at ON meetings (user_id, at);
CREATE INDEX IF NOT EXISTS idx_meetings_contact ON meetings (contact_id);
CREATE INDEX IF NOT EXISTS idx_contact_notes_contact ON contact_notes (contact_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_admin_requests_status ON admin_requests (status, opened_at DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications (user_id, read_at NULLS FIRST, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_outbox_status ON email_outbox (status, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log (entity, entity_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_scripts_language ON scripts (language, kind, position);
CREATE UNIQUE INDEX IF NOT EXISTS idx_scripts_unique ON scripts (language, kind, title);
CREATE INDEX IF NOT EXISTS idx_quote_views ON quote_views (quote_id, viewed_at DESC);

CREATE INDEX IF NOT EXISTS idx_contacts_language ON contacts(language);
CREATE INDEX IF NOT EXISTS idx_calls_next_step_at ON calls(next_step_at);

-- Dernier appel par contact (DISTINCT ON contact_id ORDER BY date DESC).
-- Index partiel + INCLUDE : voir l'historique de performance documenté dans
-- l'ancien DDL de démarrage.
CREATE INDEX IF NOT EXISTS idx_calls_contact_date
  ON calls (contact_id, date DESC) INCLUDE (next_step_at, next_step)
  WHERE next_step_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_contacts_dnc ON contacts(dnc);
CREATE INDEX IF NOT EXISTS idx_contacts_archived ON contacts(archived_at);
CREATE INDEX IF NOT EXISTS idx_contacts_merged ON contacts (merged_into);
CREATE UNIQUE INDEX IF NOT EXISTS idx_calls_client_ref ON calls (client_ref) WHERE client_ref IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_contact_notes_author ON contact_notes (author_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- 4. Contraintes convergentes (base neuve = base de production)
-- ---------------------------------------------------------------------------

ALTER TABLE activity_events DROP CONSTRAINT IF EXISTS activity_events_contact_id_fkey;
ALTER TABLE activity_events ADD CONSTRAINT activity_events_contact_id_fkey
  FOREIGN KEY (contact_id) REFERENCES contacts(id) ON DELETE CASCADE;
ALTER TABLE activity_events DROP CONSTRAINT IF EXISTS activity_events_deal_id_fkey;
ALTER TABLE activity_events ADD CONSTRAINT activity_events_deal_id_fkey
  FOREIGN KEY (deal_id) REFERENCES deals(id) ON DELETE SET NULL;
ALTER TABLE activity_events DROP CONSTRAINT IF EXISTS activity_events_actor_user_id_fkey;
ALTER TABLE activity_events ADD CONSTRAINT activity_events_actor_user_id_fkey
  FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE SET NULL;

ALTER TABLE alerts DROP CONSTRAINT IF EXISTS alerts_contact_id_fkey;
ALTER TABLE alerts ADD CONSTRAINT alerts_contact_id_fkey
  FOREIGN KEY (contact_id) REFERENCES contacts(id) ON DELETE CASCADE;
ALTER TABLE alerts DROP CONSTRAINT IF EXISTS alerts_acked_by_fkey;
ALTER TABLE alerts ADD CONSTRAINT alerts_acked_by_fkey
  FOREIGN KEY (acked_by) REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE alerts DROP CONSTRAINT IF EXISTS alerts_user_id_fkey;
ALTER TABLE alerts ADD CONSTRAINT alerts_user_id_fkey
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;

-- ---------------------------------------------------------------------------
-- 5. Fonction et trigger d'attribution figée
-- ---------------------------------------------------------------------------
-- Copie le nom de l'utilisateur avant qu'un DELETE ne mette la FK à NULL.
-- Couvre toutes les voies de suppression (route, script, SQL manuel).

CREATE OR REPLACE FUNCTION snapshot_user_attribution() RETURNS trigger AS $fn$
BEGIN
  UPDATE contact_notes SET author_name = OLD.name
   WHERE author_id = OLD.id AND (author_name IS NULL OR author_name = '');
  UPDATE audit_log SET actor_name = OLD.name
   WHERE actor_user_id = OLD.id AND (actor_name IS NULL OR actor_name = '');
  UPDATE calls SET user_name = OLD.name
   WHERE user_id = OLD.id AND (user_name IS NULL OR user_name = '');
  UPDATE meetings SET user_name = OLD.name
   WHERE user_id = OLD.id AND (user_name IS NULL OR user_name = '');
  UPDATE contact_stage_history SET changed_by_name = OLD.name
   WHERE changed_by = OLD.id AND (changed_by_name IS NULL OR changed_by_name = '');
  RETURN OLD;
END;
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS users_snapshot_attribution ON users;
CREATE TRIGGER users_snapshot_attribution
  BEFORE DELETE ON users
  FOR EACH ROW EXECUTE FUNCTION snapshot_user_attribution();
