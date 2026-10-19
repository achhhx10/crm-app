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
//
// ORDRE D'EXÉCUTION — NON NÉGOCIABLE
// Le bloc ci-dessous part dans UNE SEULE requête multi-statement : PostgreSQL
// l'exécute dans une TRANSACTION IMPLICITE, donc la moindre erreur annule tout.
// C'est exactement le bug qui faisait échouer toute base neuve : un
// `ALTER TABLE alerts DROP CONSTRAINT ...` était placé AVANT le
// `CREATE TABLE alerts` de 24 lignes plus bas ; la transaction faisait rollback
// et AUCUNE table n'était créée (42P01 « relation "alerts" does not exist »).
// La prod ne l'a jamais vu — les tables existaient déjà — mais recette, CI,
// docker-compose et tout poste de dev neuf partaient en échec, et le seul moyen
// de les sauver était d'injecter un schema.sql de secours.
//
// D'où les 5 phases, dans cet ordre, à ne pas entremêler :
//   1. TABLES       parents avant enfants (users → contacts → … → quote_views),
//                   donc aucune référence ne peut manquer.
//   2. COLONNES     les `ADD COLUMN IF NOT EXISTS` : ces colonnes sont
//                   arrivées APRÈS la création d'origine, elles ne sont pas
//                   dans le CREATE TABLE.
//   3. INDEX        ceux qui portent sur une colonne de la phase 2 (indexer une
//                   colonne absente = « column does not exist » = rollback).
//   4. CONTRAINTES  DROP IF EXISTS + ADD, sur des tables déjà créées en phase 1.
//   5. DONNÉES       normalisation d'historique et seeds ON CONFLICT DO NOTHING.
//
// TOUT reste idempotent : ce bloc rejoue à chaque démarrage sur une base DÉJÀ
// peuplée. `IF NOT EXISTS`, `ON CONFLICT DO NOTHING`, et les couples DROP/ADD
// de contraintes qui se rejouent à l'identique.
async function initSchema() {
  await pool.query(`
  -- Phase 1 — Tables, parents avant enfants -------------------------------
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

  -- Notes internes horodatées + tags (#rdv, #devis…).
  --
  -- VISIBILITÉ : ce commentaire décrivait autrefois « l'équipe assignée les
  -- voit, les autres reps non ». C'était FAUX et le trou est resté : un rep voit
  -- les notes de TOUT contact NON ASSIGNÉ (c'est la file de prospects), pas
  -- seulement celles de son portefeuille. Seuls les contacts assignés À quelqu'un
  -- d'autre sont réservés — l'admin voit tout.
  --
  -- La règle réelle, unique source de vérité dans utils/ownership.ts :
  --   non assigné  lecture : tous les reps (file partagée)   écriture : à celui qui l'a travaillé
  --   assigné      lecture : l'assigné + admin               écriture : l'assigné + admin
  --   archivé      lecture : l'assigné + admin               écriture : personne (gelé)
  -- L'archivage est un gel en ÉCRITURE, pas en lecture : l'historique d'un
  -- archivé reste consultable (audit, fusion de doublons).
  -- Ne pas dériver la visibilité des notes d'ici : elle est décidée en amont par
  -- loadContactAccess / canWriteContact sur le contact parent, jamais ici.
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
  -- (la colonne contacts.merged_into et son index sont posés en phase 2/3)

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

  -- P5 « Terrain » -------------------------------------------------------------
  -- Idempotence hors-ligne : le rep saisit en file locale et rejoue à la
  -- reconnexion ; client_ref (UUID généré sur le terrain) absorbs les doublons.
  -- (la colonne calls.client_ref et son index unique sont posés en phase 2/3)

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

  -- Phase 2 — Colonnes ajoutées après coup ---------------------------------
  -- Toutes idempotentes (ADD COLUMN IF NOT EXISTS) : sur une base neuve la
  -- colonne n'existe pas et est créée, sur une base ancienne elle est là et
  -- l'instruction ne fait rien. L'ordre CREATE avant ALTER est vital : un
  -- ALTER sur une table absente = 42P01 = rollback de TOUT le bloc.

  ALTER TABLE contacts ADD COLUMN IF NOT EXISTS language TEXT;
  ALTER TABLE contacts ADD COLUMN IF NOT EXISTS language_source TEXT;

  -- Scheduled follow-ups. Without this the "prochaine étape" note is write-only:
  -- it was stored and returned by the API but rendered by no screen.
  ALTER TABLE calls ADD COLUMN IF NOT EXISTS next_step_at TIMESTAMP;

  -- Opt-out flag, shared across every rep and every device.
  ALTER TABLE contacts ADD COLUMN IF NOT EXISTS dnc INTEGER DEFAULT 0;
  ALTER TABLE contacts ADD COLUMN IF NOT EXISTS dnc_reason TEXT;

  -- Archive replaces the cascade delete: the history of a prospect must not be
  -- destroyed by a mis-click.
  ALTER TABLE contacts ADD COLUMN IF NOT EXISTS archived_at TIMESTAMP;
  ALTER TABLE contacts ADD COLUMN IF NOT EXISTS archived_by INTEGER REFERENCES users(id) ON DELETE SET NULL;

  -- Fusion de doublons (P4) : le doublon est archivé ET pointe vers son
  -- survivant, donc aucune donnée n'est détruite et l'historique reste lisible.
  ALTER TABLE contacts ADD COLUMN IF NOT EXISTS merged_into INTEGER;

  -- Idempotence hors-ligne : le rep saisit en file locale et rejoue à la
  -- reconnexion ; client_ref (UUID généré sur le terrain) absorbs les doublons.
  ALTER TABLE calls ADD COLUMN IF NOT EXISTS client_ref TEXT;

  -- PHASE 2 — DÉSACTIVATION DE COMPTE (remplace la suppression physique).
  --
  -- users est la clé de voûte de l'historique : un DELETE dessus effaçait en
  -- cascade les acquittements de briefs, les notifications, la présence, les
  -- objectifs et les alertes du rep, et mettait à NULL tous les auteurs de ses
  -- appels, notes, RDV et passages de stade. La décision client est la
  -- désactivation : la ligne reste, ses données restent RATTACHÉES À LUI.
  --
  --   disabled_at  = NULL  → compte actif
  --                <> NULL  → ne peut plus se connecter (login, refresh, /me)
  --   disabled_by  = l'admin qui a fait l'action (traçabilité, comme archived_by)
  --
  -- disabled_by référence users LUI-MÊME : d'où ON DELETE SET NULL — une
  -- réassignation ou une purge manuelle de l'admin auteur ne doit ni échouer sur
  -- cette contrainte, ni emporter le rep désactivé avec elle. Même choix que
  -- contacts.archived_by, deux blocs plus haut.
  --
  -- IDEMPOTENCE : ADD COLUMN IF NOT EXISTS — absent sur une base neuve (il est
  -- ajouté ici, la CREATE TABLE de la phase 1 restant le contrat d'origine),
  -- présent sur la base de prod (l'instruction ne fait rien). Le DDL rejoué au
  -- deuxième démarrage ne peut donc ni échouer ni dupliquer la contrainte.
  -- Pas d'index : users tient dans une poignée de lignes (une poignée d'humains,
  -- pas de prospects) et les seules requêtes sur ces colonnes sont un login par
  -- email (index unique users_email_key, déjà là) et un décompte d'admins
  -- actifs — un Seq Scan sur une table de 5 lignes bat n'importe quel index.
  ALTER TABLE users ADD COLUMN IF NOT EXISTS disabled_at TIMESTAMP;
  ALTER TABLE users ADD COLUMN IF NOT EXISTS disabled_by INTEGER REFERENCES users(id) ON DELETE SET NULL;

  -- Phase 3 — Index sur les colonnes de la phase 2 -------------------------
  -- Aucun ne peut précéder son ALTER : indexer une colonne absente lève
  -- « column does not exist » et annule la transaction implicite.

  CREATE INDEX IF NOT EXISTS idx_contacts_language ON contacts(language);
  CREATE INDEX IF NOT EXISTS idx_calls_next_step_at ON calls(next_step_at);

  -- Dernier appel par contact : le chemin le plus chaud du produit. La même
  -- forme de requête est exécutée par « Ma journée » (server/utils/today.ts) et
  -- le mode hors-ligne, par les relances du rep (routes/calls.ts /due et
  -- /due-count, utils/actionQueries.ts), par le tableau de bord admin
  -- (routes/admin.ts) et par la règle relance_echue du moteur d'alertes — donc
  -- au moins deux fois par évaluation d'alertes :
  --   SELECT DISTINCT ON (contact_id) ... FROM calls [WHERE next_step_at IS NOT NULL]
  --   ORDER BY contact_id, date DESC
  -- Aucun index unique ne couvrait ce tri : idx_calls_contact et idx_calls_date
  -- sont deux btree séparés, donc PostgreSQL triait TOUTE la table à chaque
  -- appel (Seq Scan → Sort → Unique, mesuré).
  --
  -- « date DESC » est indispensable et non décoratif : le plan veut un scan
  -- AVANT le tri (contact_id croissant, date décroissante). Un index
  -- (contact_id, date) ascendant ne se parcourrait qu'à l'envers, ce qui rend
  -- contact_id décroissant et donc inexploitable pour ce DISTINCT ON.
  --
  -- Prédicat partiel : il reprend exactement le filtre porté par ces requêtes
  -- (next_step_at IS NOT NULL, colonne ajoutée en phase 2 juste au-dessus,
  -- donc déjà présente sur une base neuve). Seuls les appels porteurs d'une
  -- promesse entrent dans l'index.
  --
  -- INCLUDE (next_step_at, next_step) n'est PAS un embellissement, c'est ce qui
  -- fait gagner : sans lui, ces colonnes absentes de l'index obligent à un aller
  -- dans le heap pour chaque ligne, et le plan ÉCARTE l'index et retrie quand
  -- même. Mesuré sur 9 856 lignes (copie ×128 des 77 réelles) :
  --   sans cet index        Seq/Bitmap + Sort     0,72 ms (relance) 0,80 ms (jour)
  --   (contact_id, date DESC) seul                0,71 ms / 0,79 ms  (tri conservé)
  --   + INCLUDE (next_step_at)                   0,30 ms / 0,79 ms  (tri conservé)
  --   + INCLUDE (next_step_at, next_step)         0,31 ms / 0,27 ms  (Index Only, plus de tri)
  -- Les colonnes ne servent qu'en feuille (Index Only Scan) : elles n'indexent
  -- pas et ne trient pas, elles évitent juste le retour au heap.
  CREATE INDEX IF NOT EXISTS idx_calls_contact_date
    ON calls (contact_id, date DESC) INCLUDE (next_step_at, next_step)
    WHERE next_step_at IS NOT NULL;

  CREATE INDEX IF NOT EXISTS idx_contacts_dnc ON contacts(dnc);
  CREATE INDEX IF NOT EXISTS idx_contacts_archived ON contacts(archived_at);
  CREATE INDEX IF NOT EXISTS idx_contacts_merged ON contacts (merged_into);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_calls_client_ref ON calls (client_ref) WHERE client_ref IS NOT NULL;

  -- Notes par auteur : R4 du tableau de bord commercial (routes/admin.ts),
  -- notes7 / notes30 / derniere_note agrégés par author_id. calls et meetings
  -- sont couverts par idx_calls_user et idx_meetings_user_at ; contact_notes,
  -- non — seul idx_contact_notes_contact (contact_id) existait. Sans cet index
  -- la passe R4 est un Seq Scan intégral à chaque ouverture du panneau,
  -- invisible aujourd'hui (25 lignes ≈ 0,08 ms) et linéaire ensuite.
  --
  -- created_at DESC n'est pas décoratif : les compteurs portent sur des
  -- FENÊTRES GLISSANTES (7 et 30 jours), donc sur les lignes les plus récentes ;
  -- l'ordre descendant est celui que le plan parcourt en premier.
  --
  -- Contrairement aux index ci-dessus, author_id n'est PAS une colonne de la
  -- phase 2 : elle est dans le CREATE TABLE contact_notes d'origine (phase 1),
  -- donc aucune contrainte d'ordonnancement ne s'applique. Il est regroupé ici
  -- parce que c'est le bloc « index ajoutés après coup » du bootstrap. Les lignes
  -- à author_id IS NULL n'entrent pas dans le btree — c'est exactement la
  -- population que R4 filtre de toute façon.
  CREATE INDEX IF NOT EXISTS idx_contact_notes_author ON contact_notes (author_id, created_at DESC);

  -- Phase 4 — Contraintes ---------------------------------------------------
  -- DROP IF EXISTS puis ADD : le couple est rejouable à l'identique, donc
  -- idempotent, et la version freshly créée (phase 1) comme la version de prod
  -- convergent vers la même définition. Placé ici, et non au milieu de la
  -- phase 1 : c'était précisément à cette place que ALTER TABLE alerts
  -- s'exécutait avant son CREATE TABLE et faisait échouer toute base neuve.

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

  -- Phase 5 — Données (idempotent) ------------------------------------------

  -- Referral status vocabulary: the web wrote 'convertie'/'perdue' while mobile
  -- wrote 'signe'/'perdu'. Normalise to the canonical pair so counters and badges
  -- agree regardless of which app recorded the referral.
  UPDATE referrals SET status = 'signe' WHERE status = 'convertie';
  UPDATE referrals SET status = 'perdu' WHERE status = 'perdue';

  -- ORTHOGRAPHE DES VILLES — une graphie fautive crée une entrée fantôme dans
  -- le sélecteur d'affectation ET un périmètre séparé pour la même ville.
  --
  -- Les correspondances ci-dessous ont été vérifiées (recherche web + lecture
  -- des coordonnées des prospects) avant d'être écrites ici. Deux groupes sont
  -- volontairement ABSENTS :
  --   • Brugg (Argovie) et Brügg (Berne) sont deux communes distinctes, toutes
  --     deux correctement orthographiées : les fusionner serait une faute.
  --     Les coordonnées le confirment (47.47-47.50 / 8.18-8.23 contre
  --     47.11-47.12 / 7.26-7.28).
  --   • Épendes existe en FR et en VD, mais s'écrit avec un accent dans les
  --     deux cas : la correction des 5 lignes sans accent est donc juste, même
  --     si le CRM ne distingue pas les cantons.
  --
  -- Chaque UPDATE est idempotent : une fois la graphie corrigée, la clause
  -- WHERE ne trouve plus rien.
  UPDATE contacts SET city = 'Neuchâtel'    WHERE city = 'Neuchatel';
  UPDATE contacts SET city = 'Vésenaz'      WHERE city = 'Vesenaz';
  UPDATE contacts SET city = 'Quartino'     WHERE city = 'quartino';
  UPDATE contacts SET city = 'Viganello'    WHERE city = 'VIGANELLO';
  UPDATE contacts SET city = 'Échandens'    WHERE city = 'Echandens';
  UPDATE contacts SET city = 'Les Acacias'  WHERE city = 'les acacias';
  UPDATE contacts SET city = 'Bourguillon'  WHERE city = 'BOURGUILLON';
  UPDATE contacts SET city = 'Chez-le-Bart' WHERE city = 'Chez-Le-Bart';
  UPDATE contacts SET city = 'Épendes'      WHERE city = 'Ependes';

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

  INSERT INTO stage_probabilities (stage, probability) VALUES
    ('identifie', 0.03), ('contacte', 0.08), ('interesse', 0.20),
    ('rdv_programme', 0.35), ('proposition_envoyee', 0.55), ('signe', 1.00)
  ON CONFLICT (stage) DO NOTHING;

  -- ATTRIBUTION FIGÉE — supprimer un compte ne doit jamais rendre anonymes les
  -- notes qu'il a écrites ni les modifications qu'il a faites.
  --
  -- contact_notes.author_id et audit_log.actor_user_id sont en ON DELETE SET
  -- NULL. Une suppression physique les remet à NULL : le texte de la note
  -- survit, mais son auteur devient « — » ; le journal, lui, se rabat sur
  -- « système ». Les deux sont des pertes d'information, et la seconde est
  -- activement fausse (elle accuse le système d'un geste humain).
  --
  -- On copie donc le nom AVANT que la clé étrangère ne soit remise à NULL. Le
  -- trigger couvre TOUTE voie de suppression (route, script, SQL manuel), pas
  -- seulement celle qu'on vient d'écrire : c'est le point important, une garde
  -- qui ne vit que dans une route se contourne en oubliant la route.
  ALTER TABLE contact_notes ADD COLUMN IF NOT EXISTS author_name text;
  ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS actor_name text;
  ALTER TABLE calls ADD COLUMN IF NOT EXISTS user_name text;
  ALTER TABLE meetings ADD COLUMN IF NOT EXISTS user_name text;
  ALTER TABLE contact_stage_history ADD COLUMN IF NOT EXISTS changed_by_name text;

  UPDATE contact_notes n SET author_name = u.name
    FROM users u
   WHERE n.author_id = u.id AND n.author_name IS NULL;

  UPDATE audit_log a SET actor_name = u.name
    FROM users u
   WHERE a.actor_user_id = u.id AND a.actor_name IS NULL;

  UPDATE calls c SET user_name = u.name
    FROM users u
   WHERE c.user_id = u.id AND c.user_name IS NULL;

  UPDATE meetings m SET user_name = u.name
    FROM users u
   WHERE m.user_id = u.id AND m.user_name IS NULL;

  UPDATE contact_stage_history h SET changed_by_name = u.name
    FROM users u
   WHERE h.changed_by = u.id AND h.changed_by_name IS NULL;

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
  `);

  // Typo-tolerant search ("boulangerie" finds "Boulangerie Marten"). Placé
  // APRÈS le DDL, et non avant : les index portent sur `contacts`, qui n'existe
  // pas encore sur une base neuve — la requête échouait donc en 42P01, était
  // avalée par le catch et signalée à tort comme « pg_trgm unavailable », et
  // les 4 index n'étaient créés qu'au DEUXIÈME démarrage. Ils sont désormais
  // posés dès le premier. Hors du bloc principal : créer une extension demande
  // des privilèges élevés et cet échec ne doit pas emporter le schéma.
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
