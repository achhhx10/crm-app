import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.js';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error('FATAL: DATABASE_URL must be set. Example: postgres://user:password@localhost:5432/crm');
  process.exit(1);
}

export const pool = new Pool({ connectionString, max: 10 });
pool.on('error', (err) => {
  console.error('PG pool error:', err);
});

export const db = drizzle(pool, { schema });

// Bootstrap DDL so a fresh database works on first boot (no separate migrate step).
async function initSchema() {
  // Typo-tolerant search ("boulangerie" finds "Boulangerie Marten"). Kept out of
  // the main block: creating an extension needs elevated privileges, and a
  // failure here must not abort the schema bootstrap and take the API down.
  try {
    await pool.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
    await pool.query(`
      CREATE INDEX IF NOT EXISTS idx_contacts_business_name_trgm ON contacts USING gin (business_name gin_trgm_ops);
      CREATE INDEX IF NOT EXISTS idx_contacts_contact_name_trgm ON contacts USING gin (contact_name gin_trgm_ops);
      CREATE INDEX IF NOT EXISTS idx_contacts_city_trgm ON contacts USING gin (city gin_trgm_ops);
      CREATE INDEX IF NOT EXISTS idx_contacts_activity_trgm ON contacts USING gin (activity gin_trgm_ops);
    `);
  } catch (err) {
    console.warn('pg_trgm unavailable, search falls back to plain ILIKE:', (err as Error).message);
  }

  await pool.query(`
  CREATE TABLE IF NOT EXISTS users (
    id SERIAL PRIMARY KEY,
    name TEXT NOT NULL,
    email TEXT UNIQUE NOT NULL,
    password TEXT NOT NULL,
    role TEXT DEFAULT 'demarcheur' NOT NULL,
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
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
  );

  CREATE TABLE IF NOT EXISTS calls (
    id SERIAL PRIMARY KEY,
    contact_id INTEGER REFERENCES contacts(id) ON DELETE CASCADE,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    date TIMESTAMP DEFAULT NOW(),
    duration INTEGER,
    result TEXT NOT NULL,
    objection TEXT,
    notes TEXT,
    next_step TEXT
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

  ALTER TABLE contacts ADD COLUMN IF NOT EXISTS language TEXT;
  ALTER TABLE contacts ADD COLUMN IF NOT EXISTS language_source TEXT;
  CREATE INDEX IF NOT EXISTS idx_contacts_language ON contacts(language);


  -- Scheduled follow-ups. Without this the "prochaine étape" note is write-only:
  -- it was stored and returned by the API but rendered by no screen.
  ALTER TABLE calls ADD COLUMN IF NOT EXISTS next_step_at TIMESTAMP;
  CREATE INDEX IF NOT EXISTS idx_calls_next_step_at ON calls(next_step_at);

  -- Referral status vocabulary: the web wrote 'convertie'/'perdue' while mobile
  -- wrote 'signe'/'perdu'. Normalise to the canonical pair so counters and badges
  -- agree regardless of which app recorded the referral.
  UPDATE referrals SET status = 'signe' WHERE status = 'convertie';
  UPDATE referrals SET status = 'perdu' WHERE status = 'perdue';

  -- Opt-out flag, shared across every rep and every device.
  ALTER TABLE contacts ADD COLUMN IF NOT EXISTS dnc INTEGER DEFAULT 0;
  ALTER TABLE contacts ADD COLUMN IF NOT EXISTS dnc_reason TEXT;
  CREATE INDEX IF NOT EXISTS idx_contacts_dnc ON contacts(dnc);

  -- Archive replaces the cascade delete: the history of a prospect must not be
  -- destroyed by a mis-click.
  ALTER TABLE contacts ADD COLUMN IF NOT EXISTS archived_at TIMESTAMP;
  ALTER TABLE contacts ADD COLUMN IF NOT EXISTS archived_by INTEGER REFERENCES users(id) ON DELETE SET NULL;
  CREATE INDEX IF NOT EXISTS idx_contacts_archived ON contacts(archived_at);

  -- Append-only stage timeline for the prospect detail page (and funnel audits).
  CREATE TABLE IF NOT EXISTS contact_stage_history (
    id SERIAL PRIMARY KEY,
    contact_id INTEGER REFERENCES contacts(id) ON DELETE CASCADE,
    from_stage TEXT,
    to_stage TEXT NOT NULL,
    changed_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMP DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS idx_stage_history_contact ON contact_stage_history(contact_id);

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
  CREATE INDEX IF NOT EXISTS idx_activity_created ON activity_events (created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_activity_actor ON activity_events (actor_user_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_activity_contact ON activity_events (contact_id, created_at DESC);
  -- Un événement ne doit JAMAIS bloquer une suppression technique (seed/undo) :
  -- la contrainte créée sans ON DELETE (v1 de cette table) rendait le DELETE
  -- contacts impossible dès qu'un prospect avait une activité.
  ALTER TABLE activity_events DROP CONSTRAINT IF EXISTS activity_events_contact_id_fkey;
  ALTER TABLE activity_events ADD CONSTRAINT activity_events_contact_id_fkey
    FOREIGN KEY (contact_id) REFERENCES contacts(id) ON DELETE CASCADE;
  ALTER TABLE activity_events DROP CONSTRAINT IF EXISTS activity_events_deal_id_fkey;
  ALTER TABLE activity_events ADD CONSTRAINT activity_events_deal_id_fkey
    FOREIGN KEY (deal_id) REFERENCES deals(id) ON DELETE SET NULL;
  -- Idem pour l'auteur : l'événement survit à son auteur (SET NULL), sinon la
  -- suppression d'un utilisateur échoue dès qu'il a une activité.
  ALTER TABLE activity_events DROP CONSTRAINT IF EXISTS activity_events_actor_user_id_fkey;
  ALTER TABLE activity_events ADD CONSTRAINT activity_events_actor_user_id_fkey
    FOREIGN KEY (actor_user_id) REFERENCES users(id) ON DELETE SET NULL;
  -- Une alerte d'un contact supprimé n'a plus de sens : elle part en cascade.
  ALTER TABLE alerts DROP CONSTRAINT IF EXISTS alerts_contact_id_fkey;
  ALTER TABLE alerts ADD CONSTRAINT alerts_contact_id_fkey
    FOREIGN KEY (contact_id) REFERENCES contacts(id) ON DELETE CASCADE;
  ALTER TABLE alerts DROP CONSTRAINT IF EXISTS alerts_acked_by_fkey;
  ALTER TABLE alerts ADD CONSTRAINT alerts_acked_by_fkey
    FOREIGN KEY (acked_by) REFERENCES users(id) ON DELETE SET NULL;
  ALTER TABLE alerts DROP CONSTRAINT IF EXISTS alerts_user_id_fkey;
  ALTER TABLE alerts ADD CONSTRAINT alerts_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE;

  -- Moteur d'alertes admin (cahier des charges P1). Les règles sont des
  -- données (activables/désactivables), les alertes sont des instances
  -- dédupliquées par dedupe_key (un job rejoué ne recrée rien).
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
    contact_id INTEGER REFERENCES contacts(id),
    user_id INTEGER REFERENCES users(id),
    dedupe_key TEXT UNIQUE,
    opened_at TIMESTAMP NOT NULL DEFAULT NOW(),
    acked_at TIMESTAMP,
    acked_by INTEGER REFERENCES users(id),
    status TEXT NOT NULL DEFAULT 'open',
    summary TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_alerts_status ON alerts (status, opened_at DESC);
  CREATE INDEX IF NOT EXISTS idx_alerts_rule ON alerts (rule_code);

  INSERT INTO alert_rules (code, label, severity, params) VALUES
    ('deal_signe',                 'Contrat signé',                   'info', '{}'::jsonb),
    ('rdv_obtenu',                 'RDV obtenu',                      'info', '{}'::jsonb),
    ('rdv_passe_sans_relance',     'RDV passé sans relance',          'warn', '{"days":7}'::jsonb),
    ('prospect_sans_appel_7j',     'Prospect sans appel depuis 7 jours', 'warn', '{"days":7}'::jsonb),
    ('relance_echue',              'Relance échue',                   'warn', '{}'::jsonb),
    ('devis_sans_reponse_5j',      'Devis sans réponse (5 jours)',    'warn', '{"days":5}'::jsonb),
    ('dnc_massif',                 'Opt-out en masse (24 h)',         'warn', '{"min":3}'::jsonb),
    ('import_termine',             'Import terminé',                  'info', '{}'::jsonb),
    ('reponse_negative_frequente', 'Objection récurrente',            'warn', '{"min":3}'::jsonb),
    ('repos_sans_activite',        'Commercial inactif (48 h)',       'warn', '{"hours":48}'::jsonb)
  ON CONFLICT (code) DO NOTHING;


  -- P2 « Boîte du rep » -------------------------------------------------------
  -- Présence : le rep déclare son statut en un clic, l'admin le voit en direct.
  CREATE TABLE IF NOT EXISTS rep_presence (
    user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'off',
    note TEXT,
    since TIMESTAMP NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMP NOT NULL DEFAULT NOW()
  );

  -- Rendez-vous : distincts d'une relance (calls.next_step_at), car un RDV a
  -- une heure, un lieu et un mode.
  CREATE TABLE IF NOT EXISTS meetings (
    id SERIAL PRIMARY KEY,
    contact_id INTEGER REFERENCES contacts(id) ON DELETE CASCADE,
    user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    at TIMESTAMP NOT NULL,
    mode TEXT NOT NULL DEFAULT 'visite',
    address TEXT,
    notes TEXT,
    status TEXT NOT NULL DEFAULT 'planifie',
    created_at TIMESTAMP NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS idx_meetings_user_at ON meetings (user_id, at);
  CREATE INDEX IF NOT EXISTS idx_meetings_contact ON meetings (contact_id);

  -- Notes internes horodatées + tags (#rdv, #devis…) : l'équipe assignée les
  -- voit, les autres reps non.
  CREATE TABLE IF NOT EXISTS contact_notes (
    id SERIAL PRIMARY KEY,
    contact_id INTEGER NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
    author_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    body TEXT NOT NULL,
    tags TEXT[] NOT NULL DEFAULT '{}',
    created_at TIMESTAMP NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS idx_contact_notes_contact ON contact_notes (contact_id, created_at DESC);

  -- P3 « Boucle de communication » --------------------------------------------
  -- Demande d'un rep à l'admin (arbitrage, recherche technique, lead douteux…).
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
  CREATE INDEX IF NOT EXISTS idx_admin_requests_status ON admin_requests (status, opened_at DESC);

  -- Briefs : instruction de l'admin à un rep ou à toute l'équipe.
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

  -- Notifications in-app (badge persistant, lu/acted).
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
  CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications (user_id, read_at NULLS FIRST, created_at DESC);

  -- Outbox e-mail : l'API ne doit jamais dépendre du SMTP (backoff, retries).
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
  CREATE INDEX IF NOT EXISTS idx_outbox_status ON email_outbox (status, created_at);

  -- P4 « Pilotage & qualité » -------------------------------------------------
  -- Fusion de doublons (P4) : le doublon est archivé ET pointe vers son
  -- survivant, donc aucune donnée n'est détruite et l'historique reste lisible.
  ALTER TABLE contacts ADD COLUMN IF NOT EXISTS merged_into INTEGER;
  CREATE INDEX IF NOT EXISTS idx_contacts_merged ON contacts (merged_into);

  -- Journal d'audit : avant/après de toute écriture sensible (fusion, purge,
  -- cible, probability). Conservé 1 an (politique de rétention §9).
  CREATE TABLE IF NOT EXISTS audit_log (
    id BIGSERIAL PRIMARY KEY,
    entity TEXT NOT NULL,
    entity_id INTEGER,
    action TEXT NOT NULL,
    actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    before JSONB,
    after JSONB,
    created_at TIMESTAMP NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS idx_audit_entity ON audit_log (entity, entity_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log (created_at DESC);

  -- Probabilités de conversion par stage (prévisionnel P4) : configurables.
  CREATE TABLE IF NOT EXISTS stage_probabilities (
    stage TEXT PRIMARY KEY,
    probability REAL NOT NULL DEFAULT 0,
    updated_at TIMESTAMP NOT NULL DEFAULT NOW()
  );
  INSERT INTO stage_probabilities (stage, probability) VALUES
    ('identifie', 0.03), ('contacte', 0.08), ('interesse', 0.20),
    ('rdv_programme', 0.35), ('proposition_envoyee', 0.55), ('signe', 1.00)
  ON CONFLICT (stage) DO NOTHING;

  -- P5 « Terrain » -------------------------------------------------------------
  -- Idempotence hors-ligne : le rep saisit en file locale et rejoue à la
  -- reconnexion ; client_ref (UUID généré sur le terrain) absorbs les doublons.
  ALTER TABLE calls ADD COLUMN IF NOT EXISTS client_ref TEXT;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_calls_client_ref ON calls (client_ref) WHERE client_ref IS NOT NULL;

  -- Argumentaires par langue : le rep appelle en DE/IT/FR, le script suit.
  CREATE TABLE IF NOT EXISTS scripts (
    id SERIAL PRIMARY KEY,
    language TEXT NOT NULL DEFAULT 'fr',
    kind TEXT NOT NULL DEFAULT 'appel',        -- appel | relance | rdv | objection
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    updated_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
    updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
    created_at TIMESTAMP NOT NULL DEFAULT NOW()
  );
  CREATE INDEX IF NOT EXISTS idx_scripts_language ON scripts (language, kind, position);
  -- Unicité AVANT le seed : sans elle, ON CONFLICT DO NOTHING neconflictait
  -- rien et les scripts par défaut étaient réinsérés à CHAQUE boot.
  CREATE UNIQUE INDEX IF NOT EXISTS idx_scripts_unique ON scripts (language, kind, title);


  -- Devis partageable par lien (token, expiration, journal des vues).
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
  CREATE INDEX IF NOT EXISTS idx_quote_views ON quote_views (quote_id, viewed_at DESC);

  -- Objectifs mensuels par commercial (posés par l'admin, lus par le rep).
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
  `);

  // Seeds : BLOCS SÉPARÉS et dollar-quoting. Dans le DDL principal, une
  // apostrophe dans un texte seed (« C'est trop cher ») faisait échouer tout
  // le statement, donc ANNULAIT la création de 3 tables (transaction implicite).
  // Ici un seed raté ne peut plus casser le schéma : l'app démarre, l'admin
  // peut recréer les contenus manquants depuis /admin/pilotage.
  try {
    await pool.query(`
      INSERT INTO scripts (language, kind, title, body, position) VALUES
        ('fr', 'appel', $script$Ouverture (prospect sans site)$script$, $script$
« Bonjour, je suis {votre nom} de {agence}. On fait des sites web pour les commerces du coin — je vous ai appelé parce que votre site est très peu visible sur Google. Je vous prends 30 secondes ? »
$script$, 1),
        ('de', 'appel', $script$Eröffnung (ohne Website)$script$, $script$
« Guten Tag, mein Name ist {votre nom} von {agence}. Wir machen Websites für lokale Betriebe — ich habe Sie angerufen, weil Ihre Website bei Google kaum sichtbar ist. Ich brauche 30 Sekunden? »
$script$, 1),
        ('it', 'appel', $script$Apertura (senza sito)$script$, $script$
« Buongiorno, sono {votre nom} di {agence}. Facciamo siti web per attività locali — l'ho chiamata perché il suo sito è poco visibile su Google. Le servo trenta secondi? »
$script$, 1),
        ('fr', 'objection', $script$« C'est trop cher »$script$, $script$
« Je comprends. Nos clients récupèrent en moyenne 3 à 5 fois le prix en nouveaux clients. On commence petit : diagnostic gratuit et devis clair, sans engagement. »
$script$, 1),
        ('fr', 'rdv', $script$Prise de RDV$script$, $script$
« Je passe jeudi à 14 h ? Je vous montre 3 exemples du même secteur que le vôtre, ça prend 20 minutes. »
$script$, 1)
      ON CONFLICT DO NOTHING;
    `);
  } catch (err) {
    console.warn('scripts par défaut non chargés (non bloquant):', (err as Error).message);
  }

  try {
    await pool.query(`
      INSERT INTO alert_rules (code, label, severity, params) VALUES
    ('deal_signe',                 'Contrat signé',                   'info', '{}'::jsonb),
    ('rdv_obtenu',                 'RDV obtenu',                      'info', '{}'::jsonb),
    ('rdv_passe_sans_relance',     'RDV passé sans relance',          'warn', '{"days":7}'::jsonb),
    ('prospect_sans_appel_7j',     'Prospect sans appel depuis 7 jours', 'warn', '{"days":7}'::jsonb),
    ('relance_echue',              'Relance échue',                   'warn', '{}'::jsonb),
    ('devis_sans_reponse_5j',      'Devis sans réponse (5 jours)',    'warn', '{"days":5}'::jsonb),
    ('dnc_massif',                 'Opt-out en masse (24 h)',         'warn', '{"min":3}'::jsonb),
    ('import_termine',             'Import terminé',                  'info', '{}'::jsonb),
    ('reponse_negative_frequente', 'Objection récurrente',            'warn', '{"min":3}'::jsonb),
    ('repos_sans_activite',        'Commercial inactif (48 h)',       'warn', '{"hours":48}'::jsonb)
  ON CONFLICT (code) DO NOTHING;
    `);
  } catch (err) {
    console.warn('règles d\'alerte par défaut non chargées (non bloquant):', (err as Error).message);
  }
}

export const dbReady = initSchema().catch((err) => {
  console.error('FATAL: could not initialize database schema:', err);
  process.exit(1);
});

export default db;
