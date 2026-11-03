# Migrations et schéma de données

Documentation de la plateforme de données (V1, puis lots V2) : migrations
versionnées, organisation modulaire du schéma Drizzle, procédure de baseline et
harnais de tests.

## 1. Vue d'ensemble

```
server/db/
├── index.ts                 # pool pg + drizzle + dbReady (applique les migrations)
├── schema.ts                # compatibilité : réexporte schema/index.ts
├── schema/
│   ├── index.ts             # barrel de tous les domaines
│   ├── users.ts             # users
│   ├── authSecurity.ts      # user_totp, user_recovery_codes,
│   │                        #   password_reset_tokens
│   ├── contacts.ts          # contacts, contact_stage_history, referrals,
│   │                        #   contact_preferences, contact_saved_views
│   ├── calls.ts             # calls, meetings
│   ├── deals.ts             # deals, stage_probabilities, quote_links, quote_views
│   ├── ops.ts               # activity_events, alert_rules, alerts, audit_log,
│   │                        #   admin_requests, rep_presence, rep_targets,
│   │                        #   ops_backup_runs
│   ├── collab.ts            # contact_notes, briefs, brief_acks, notifications
│   ├── queue.ts             # email_outbox (+ futures files de jobs)
│   ├── scripts.ts           # scripts d'appel
│   ├── qa.ts                # réserve vide pour les futures tables qualité
│   ├── chat.ts              # chat_channels, chat_channel_members,
│   │                        #   chat_channel_prefs, chat_messages,
│   │                        #   chat_message_reactions, chat_attachments,
│   │                        #   chat_drafts, chat_reads
│   ├── imports.ts           # import_jobs
│   └── training.ts          # domaine formation (contenu, parcours, certification)
└── migrations/
    ├── runner.ts            # runner (découverte, checksums, transactions, baseline)
    ├── 0000_baseline.sql    # tables, index, contraintes, trigger d'attribution
    ├── 0001_reference_data.sql # seeds + normalisations + backfills
    ├── 0002_search_indexes.sql # index pg_trgm si l'extension est disponible
    ├── 0003_teams_rbac.sql  # équipes, rôles canoniques, révocation de session
    ├── 0004_integrity.sql   # intégrité et ownership unifié
    ├── 0005_queue.sql       # file de travail, campagnes, claims, quotas
    ├── 0006_call_sessions.sql # sessions d'appel et dispositions
    ├── 0007_chat.sql        # canaux, messages, curseurs de lecture
    ├── 0008_scripts_context.sql # contexte des argumentaires
    ├── 0009_call_reviews.sql # revues d'appels (coaching)
    ├── 0010_import_jobs.sql # jobs d'import asynchrone
    ├── 0011_perf_indexes.sql # index de performance
    ├── 0012_contact_anonymization.sql # anonymisation RGPD
    ├── 0013_training.sql    # domaine formation + backfill des certifications legacy
    ├── 0014_contact_preferences.sql # masquage par utilisateur + vues enregistrées
    ├── 0015_chat_direct.sql # canaux personnalisés + messages directs
    ├── 0016_brief_sections.sql # rubriques, priorité et expiration des briefs
    ├── 0017_partial_certification.sql # capacités de certification + can_close
    ├── 0018_chat_message_lifecycle.sql # édition et tombstone des messages
    ├── 0019_city_aliases.sql # villes canoniques, alias et normalisation
    ├── 0020_candidate_tests.sql # tests candidats + cooldowns
    ├── 0021_module_configurations.sql # état des modules production/commissions
    ├── 0022_cooldown_30_days.sql # cooldown candidat 30 jours
    ├── 0023_production_cases.sql # dossiers production + transitions
    ├── 0024_catalog_offers.sql # offres + lignes de devis
    ├── 0025_payments.sql # encaissements vérifiés manuellement
    ├── 0026_manager_scopes.sql # départements, pays, rôle manager
    ├── 0027_module_statuses.sql # production active, commissions désactivées
    ├── 0028_training_v2_schema.sql # socle Formation V2 (additif, program_id nullable)
    ├── 0029_training_v2_seed_legacy.sql # backfill crm-n1, NOT NULL, unicité par programme
    ├── 0030_payment_rejection_reason.sql # motif de rejet d'un encaissement
    ├── 0031_payment_reversals.sql # annulations d'encaissement
    ├── 0032_prospecting_sessions.sql # sessions de prospection
    ├── 0033_prospecting_session_skips.sql # prospects ignorés en session
    ├── 0034_contact_channels.sql # canaux d'acquisition des prospects
    ├── 0035_chat_leave_requests.sql # demandes de retrait legacy
    ├── 0036_recruitment.sql # domaine recrutement
    ├── 0037_chat_user_prefs.sql # préférences chat par utilisateur et canal
    ├── 0038_chat_lot2.sql     # réactions, fils à un niveau, pièces jointes
    ├── 0039_chat_lot3.sql     # brouillons, notify_level, index trigramme/orphelins
    ├── 0040_chat_lot4a.sql    # curseurs de fil, signets, épingles, index de recherche
    ├── 0041_chat_lot4b.sql    # signalements, préférence de notification globale, flag explicite
    ├── 0042_chat_lot4c.sql    # provenance de transfert, notes vocales, rétention des signalements
    ├── 0043_chat_lot4d.sql    # stockage db/s3, type, sha256 et index des pièces jointes
    ├── 0044_mfa.sql           # secret TOTP, enrôlement en attente, codes de récupération
    ├── 0045_password_reset.sql # jetons de réinitialisation hachés et à expiration
    └── 0046_ops_backup_runs.sql # journal des sauvegardes et exercices de restauration
```

`server/db/schema.ts` reste l'import public historique. Tous les imports
existants (`import { contacts } from '../db/schema.js'`) continuent de compiler
et `drizzle(pool, { schema })` reçoit toujours l'ensemble des tables.

## 2. Pourquoi des migrations versionnées

L'ancien `server/db/index.ts` exécutait un DDL monolithique à chaque démarrage.
Il était idempotent, mais :

- impossible de savoir ce qui avait été appliqué sur une base ;
- le bloc était une transaction implicite unique : une erreur annulait tout ;
- les seeds et les index optionnels (`pg_trgm`) pouvaient faire échouer le
  schéma alors qu'ils ne sont pas critiques ;
- aucun historique relisible en revue de code.

Le DDL est désormais découpé en fichiers SQL numérotés, appliqués une seule
fois par base, avec checksum et trace dans `schema_migrations`.

### Table de suivi

```sql
CREATE TABLE schema_migrations (
  version TEXT PRIMARY KEY,
  checksum TEXT NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  execution_ms INTEGER,
  baseline BOOLEAN NOT NULL DEFAULT FALSE
);
```

- `version` = nom de fichier sans `.sql` (`0000_baseline`).
- `checksum` = SHA-256 du SQL (fins de ligne normalisées).
- Une migration déjà appliquée dont le checksum change est **refusée** :
  on ne modifie jamais une migration appliquée, on en crée une nouvelle.
- Une migration appliquée dont le fichier a disparu (renommé/supprimé) est
  également refusée : l'historique doit rester reconstructible.

## 3. Commandes

Aucun `.env` n'est chargé automatiquement : exportez explicitement
`DATABASE_URL`. C'est volontaire, pour qu'un fichier `.env` contenant la
production ne soit pas utilisé par accident.

> **Attention** : `npm run dev:server` charge `.env` via `tsx --env-file=.env`.
> Si ce fichier contient une `DATABASE_URL` de production, le démarrage du
> serveur appliquera les migrations à la production. Gardez un `.env` local
> pour le développement ; le CLI `migrate`, lui, ne charge jamais `.env`.

```bash
export DATABASE_URL="postgresql://postgres:postgres@localhost:5433/crm"

npm run migrate            # applique les migrations en attente
npm run migrate:status     # état applied / pending
npm run migrate -- --dry-run
npm run db:generate        # brouillon drizzle-kit dans migrations/drafts/
```

### Garde-fou « pas de production »

Le script `scripts/migrate.mjs` refuse tout hôte non local
(`localhost`, `127.0.0.1`, `::1`, `0.0.0.0`) sauf autorisation explicite :

```bash
MIGRATE_ALLOW_REMOTE=1 npm run migrate
# ou
npm run migrate -- --allow-remote
```

Ne l'utilisez que pour une base de recette distante, jamais pour la production
sans sauvegarde vérifiée.

## 4. Démarrage du serveur

`server/db/index.ts` expose toujours `dbReady`. Au démarrage, `dbReady` exécute
`runMigrations()` :

1. crée `schema_migrations` si absente ;
2. vérifie les checksums des migrations déjà appliquées ;
3. applique chaque migration en attente dans sa propre transaction ;
4. échoue clairement (et le serveur ne démarre pas) si une migration casse.

Une base neuve est donc utilisable au premier boot, sans étape manuelle. En
production, les migrations en attente sont appliquées au redémarrage — d'où la
règle : une migration doit rester **additive et idempotente**.

## 5. Baseline sur une base existante

La production existante n'a pas de table `schema_migrations`. Deux options :

### Option A — laisser le serveur appliquer la baseline

`0000_baseline.sql` est entièrement idempotent (`CREATE TABLE IF NOT EXISTS`,
`ADD COLUMN IF NOT EXISTS`, `DROP CONSTRAINT IF EXISTS` + `ADD`). L'exécuter sur
la base existante ne recrée ni ne vide aucune table. C'est le comportement
actuel de l'ancien DDL de démarrage, mais une seule fois grâce au tracking.

### Option B — marquer la baseline sans l'exécuter (recommandé)

Pour une base dont on sait déjà qu'elle est conforme, on peut marquer `0000`
comme appliquée sans exécuter son SQL, puis laisser les migrations suivantes
s'appliquer :

```bash
# 1. Sauvegarde vérifiée AVANT toute opération
npm run backup:db

# 2. Marquer la structure existante comme baselinée
MIGRATE_ALLOW_REMOTE=1 npm run migrate:baseline
#    (équivalent : npm run migrate -- --baseline 0000_baseline)

# 3. Vérifier l'état
MIGRATE_ALLOW_REMOTE=1 npm run migrate:status
```

`--baseline` marque uniquement les migrations jusqu'à la version indiquée
(défaut : la première). Les migrations suivantes restent additives et
idempotentes et s'appliquent normalement. Pour marquer tout l'historique sans
rien exécuter — réservé à une base **déjà conforme à `0016`** — :
`npm run migrate -- --baseline 0016_brief_sections`. Sur une base V1 qui ne
possède pas encore les tables V2, ne pas dépasser `0002` : `0013` → `0016`
doivent s'appliquer.

## 6. Ajouter une migration

1. Créer `server/db/migrations/000N_description.sql` (numéro suivant).
2. Écrire du SQL **additif et idempotent** :
   - `CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS` ;
   - `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` ;
   - pour une contrainte : `DROP CONSTRAINT IF EXISTS` puis `ADD CONSTRAINT` ;
   - pour des données : `ON CONFLICT DO NOTHING` ou `UPDATE ... WHERE` qui
     devient vide après la première exécution.
3. Tester localement avec PGlite (voir §8) et, si possible, sur une base de
   recette.
4. Ne jamais modifier un fichier déjà appliqué : créer `000N+1`.
5. Mettre à jour `docs/migrations.md` si la procédure change.

Les fichiers générés par `drizzle-kit generate` atterrissent dans
`migrations/drafts/` : ils sont relus, rendus idempotents, puis promus à la
main sous le numéro suivant. Le runner ne lit que les `.sql` à la racine de
`migrations/`.

### Rollback

Pas de rollback automatique. La politique est **forward-only** : une migration
qui a un effet de bord indésirable est corrigée par une nouvelle migration.
Les sauvegardes (`npm run backup:db`) restent le filet opérationnel.

## 7. Modèle de schéma modulaire

Les tables sont réparties par domaine, sans duplication :

| Module | Tables |
| --- | --- |
| `users` | `users`, `teams`, `team_members`, `departments` |
| `contacts` | `contacts`, `contact_stage_history`, `referrals`, `contact_preferences`, `contact_saved_views`, `city_aliases` |
| `calls` | `calls`, `meetings` |
| `deals` | `deals`, `stage_probabilities`, `quote_links`, `quote_views`, `offers`, `deal_line_items`, `payments` |
| `ops` | `activity_events`, `alert_rules`, `alerts`, `audit_log`, `admin_requests`, `rep_presence`, `rep_targets` |
| `collab` | `contact_notes`, `briefs`, `brief_acks`, `notifications` |
| `queue` | `email_outbox` |
| `scripts` | `scripts` |
| `qa` | *(réserve vide)* |
| `chat` | `chat_channels`, `chat_channel_members`, `chat_channel_prefs`, `chat_messages`, `chat_message_reactions`, `chat_attachments`, `chat_reads` |
| `imports` | `import_jobs` |
| `training` | `training_modules`, `training_lessons`, `training_quizzes`, `training_questions`, `training_lesson_progress`, `training_module_progress`, `training_attempts`, `training_roleplays`, `training_certifications` |
| `candidates` | `candidate_tests`, `contact_cooldowns` |
| `modules` | `module_configurations` |
| `production` | `production_cases`, `production_transitions` |

Pour ajouter une table : la définir dans le module du domaine, l'exporter, et
ajouter la migration SQL correspondante. Aucun import existant ne doit changer.

### 7.1 Contenu de formation : versionné, PAS dans une migration

Le domaine `training` sépare deux choses :

- la **STRUCTURE** (les neuf tables, leurs index et leurs contraintes) vit dans
  `server/db/migrations/0013_training.sql` — additive, comme toute migration ;
- le **CONTENU** (les 7 modules, leurs leçons, quiz et questions) vit dans
  `server/services/trainingContent.ts` et est appliqué par UPSERT sur les clés
  métier (`training_modules.key`, `training_lessons.key`, …) au démarrage, dans
  `server/db/index.ts`.

Pourquoi le contenu n'est PAS dans une migration : les migrations sont
immuables (le runner refuse qu'un checksum appliqué change), alors que le
contenu pédagogique, lui, doit pouvoir évoluer — un module révisé est un
`content_version` de plus, pas une nouvelle migration. L'application est
idempotente : la relancer ne duplique aucune ligne et ne réinitialise aucune
progression (les tables de parcours ne sont jamais écrites par le service).

La seule donnée de formation produite par une migration est le **backfill des
certifications legacy** (0013) : les comptes qui existaient au moment de la
migration reçoivent une certification `N1` / `source='legacy'` / `status='active'`
sans expiration ; les comptes créés après n'en ont aucune et restent donc
bloqués par le gate de phoning. Une frontière de date (`users.created_at`)
protège cette règle même si le fichier est ré-exécuté manuellement.

### 7.2 Migrations 0014 à 0016 (lots V2)

| Migration | Objet | Tables / colonnes | Additive et idempotente | Coût de verrou |
| --- | --- | --- | --- | --- |
| `0014_contact_preferences` | masquage d'un prospect par utilisateur et vues de liste enregistrées | `contact_preferences`, `contact_saved_views` | oui : deux tables neuves, `CREATE TABLE/INDEX IF NOT EXISTS`, aucun `ALTER` sur `contacts` | aucune lecture de `contacts` ; deux `CREATE TABLE` |
| `0015_chat_direct` | canaux personnalisés, messages directs, archivage | `created_by`, `is_archived`, `direct_key` sur `chat_channels` ; table `chat_channel_members` | oui : colonnes nullables/defaultées, vocabulaire `kind` élargi, contraintes recréées sous condition | métadonnées seulement ; contraintes `NOT VALID` pour éviter un balayage |
| `0016_brief_sections` | briefs structurés, priorité et expiration | `sections`, `priority`, `expires_at` sur `briefs` ; index `idx_briefs_expires_at` | oui : `body` conservé, `sections`/`expires_at` nullables, `priority DEFAULT 'normal'` | `DEFAULT` sans réécriture sur PostgreSQL 11+ ; index court |

Points de conception à retenir :

- **0014** traite le masquage comme une préférence de vue, pas comme une
  propriété du prospect. Le filtre ne s'applique qu'à `GET /api/contacts` :
  métriques, pipeline, export et visibilité admin restent inchangés. Une seule
  vue par défaut est garantie par un index partiel unique.
- **0015** rend l'archivage réversible : un canal archivé sort de la liste,
  son historique reste lisible et l'écriture renvoie 409 ; aucune ligne n'est
  supprimée. Un fil direct est identifié par la paire ordonnée
  `min(user_id):max(user_id)` protégée par un index unique ; les canaux
  `custom`/`direct` portent leur appartenance explicite dans
  `chat_channel_members`, les canaux historiques gardent leur appartenance
  dérivée.
- **0016** ne fait aucun backfill : `sections = NULL` marque un brief
  historique, dont le corps reste lu via `body`. Un brief expiré reste dans
  l'historique et reste acquittable, mais ne compte plus dans les non-lus ni
  dans `?pending=1`.

Ces trois migrations s'appliquent au démarrage via `dbReady` ou avec le CLI.
Elles restent **forward-only** : aucun `down`, la correction se fait par une
migration additive suivante.

### 7.3 Migrations 0017 à 0027 (V2.3)

| Migration | Objet | Tables / colonnes | Additive et idempotente | Coût de verrou |
| --- | --- | --- | --- | --- |
| `0017_partial_certification` | certification par capacités et droit de conclure | `users.can_close` ; `training_certifications.capabilities` | oui : colonne booléenne `DEFAULT false`, JSONB `DEFAULT` liste complète, backfill des lignes existantes ; contrainte de tableau ajoutée après normalisation | `ALTER TABLE` court ; le backfill d'une table de certification reste petit |
| `0018_chat_message_lifecycle` | édition et suppression logique des messages | `edited_at`, `deleted_at`, `deleted_by` sur `chat_messages` ; index partiel ; contrainte de corps réécrite | oui : colonnes nullables, index `IF NOT EXISTS`, `DROP CONSTRAINT IF EXISTS` puis `ADD` ; un second passage réécrit la même contrainte | métadonnées seulement, aucun balayage des messages |
| `0019_city_aliases` | villes canoniques et alias (D14) | table `city_aliases` (`alias_key` PK, `alias`, `canonical`, `created_by`, `created_at`) ; index `canonical` ; seed des variantes historiques | oui : `CREATE TABLE/INDEX IF NOT EXISTS`, seed `ON CONFLICT DO NOTHING`, compactage des espaces et alignement des alias ; un second passage ne réécrit rien de plus | création de table + un `UPDATE contacts` borné aux lignes qui changent |
| `0020_candidate_tests` | tests candidats et cooldowns (D16/D17) | tables `candidate_tests`, `contact_cooldowns` ; index partiels « un test actif par candidat » et « un cooldown actif par prospect » | oui : deux tables neuves, `CREATE TABLE/INDEX IF NOT EXISTS`, contraintes de statut et de décision ; aucun backfill | création de tables seulement ; aucun balayage des prospects |
| `0021_module_configurations` | socle D20/D21 en `unconfigured` | table `module_configurations` (`module` PK, `status`, `config` JSONB vide, `updated_by`) ; seed `after_sales` et `commissions` | oui : `CREATE TABLE/INDEX IF NOT EXISTS`, seed `ON CONFLICT DO NOTHING` ; un second passage ne réinitialise jamais un statut | création de table seulement ; deux lignes seed |
| `0022_cooldown_30_days` | cooldown candidat 30 jours | `contact_cooldowns.until` ; défaut 30 jours ; backfill des cooldowns NULL | oui : `UPDATE ... WHERE until IS NULL AND released_at IS NULL`, `ALTER COLUMN SET DEFAULT` | mise à jour bornée aux cooldowns actifs |
| `0023_production_cases` | production/après-vente | `production_cases`, `production_transitions`, statuts et index | oui : tables neuves, `CREATE TABLE/INDEX IF NOT EXISTS` | création de tables seulement |
| `0024_catalog_offers` | catalogue P06 | `offers`, `deal_line_items` | oui : tables neuves, contraintes EUR/prix/quantité | création de tables seulement |
| `0025_payments` | encaissements P03 | `payments`, statut pending/verified/rejected, montant EUR | oui : table neuve, contraintes de statut/devise/montant | création de table seulement |
| `0026_manager_scopes` | rôles manager et pays | `departments`, `users.department_id`, `users.country`, `contacts.country` ; contrainte de rôle élargie | oui : colonnes/defaults, backfill CH par défaut, contraintes recréées | `ALTER TABLE` court + index |
| `0027_module_statuses` | statuts finaux D20/D21 | `after_sales=active`, `commissions=disabled` | oui : `UPDATE ... WHERE status='unconfigured'`, ne réécrit jamais un statut déjà décidé | deux lignes |

Points de conception à retenir :

- **0017** ne fabrique aucune certification : il rend le modèle capable de
  porter une liste de capacités (`call`, `book_meeting`, `close_deal`,
  `view_amounts`) et ajoute le flag de gouvernance `users.can_close`. Les
  certifications antérieures reçoivent la liste complète pour conserver leur
  comportement (une N1 historique reste une N1 complète). Une nouvelle
  certification peut être partielle ; `certified` et `fullyCertified` restent
  distincts dans l'API.
- **Le droit de conclure n'est pas une capacité** : il exige le flag
  `can_close` **et** une certification complète ou la capacité `close_deal`.
  Le contrôle est serveur (`PUT /api/deals/:id`), les admins en sont exemptés
  pour corriger une affaire. Une révocation de capacité est immédiate et
  auditée.
- **0018** est un tombstone : la ligne reste dans le fil avec son auteur et sa
  date ; `body` et `mentions` sont vidés, `deleted_at` et `deleted_by` sont
  renseignés. La contrainte `chat_messages_body_check` autorise un corps vide
  **uniquement** pour une ligne supprimée ; un message actif reste borné à
  1..2000 caractères. L'édition est réservée à l'auteur, la suppression à
  l'auteur ou à un admin, et les deux sont auditées.
- **PENDING P08** : la fenêtre d'édition et la durée de rétention ne sont pas
  tranchées. Le code n'invente donc ni délai ni purge : un message reste
  éditable/supprimable selon les droits ci-dessus, et les tombstones sont
  conservés avec le fil. Toute purge future devra être une migration ou une
  tâche de rétention explicite, jamais un `DELETE` implicite.
- **0019** normalise `contacts.city` par compactage des espaces et résolution
  d'alias. La clé `alias_key` ignore casse, accents et ponctuation, mais elle
  ne décide jamais que deux communes sont identiques : l'alias est une
  décision explicite de l'admin. Ajouter un alias réaligne les fiches
  existantes **sans** toucher à `assigned_to`, aux réservations de file ni aux
  deals. L'indicateur « villes sans agent actif » est calculé à la lecture et
  n'écrit rien.
- **0020** ne crée aucun prospect : un test candidat sélectionne des prospects
  éligibles de la file partagée et les place dans une campagne dédiée. Le refus
  désactive le compte (`users.disabled_at`, jamais de `DELETE`), laisse les
  non-travaillés au pool et pose un cooldown sur les travaillés. La durée du
  cooldown est de 30 jours (D24) ; `until` peut être libéré manuellement et le
  worker de file libère les échéances. Aucun contact n'est supprimé ; appels,
  notes, deals et audit restent liés au candidat.
- **0021 à 0027** matérialisent D20/D21 puis les décisions : production active
  (workflow linéaire validé), catalogue simple, encaissements vérifiés
  manuellement, commissions laissées **désactivées**. Aucun taux de commission
  n'est publié. `/api/admin/modules/readiness` reste en lecture seule.

### 7.4 Migrations 0028 / 0029 (Formation V2)

| Migration | Objet | Tables / colonnes | Additive et idempotente | Coût de verrou |
| --- | --- | --- | --- | --- |
| `0028_training_v2_schema` | socle multi-programme et multi-locale | `training_programs` + **11 tables neuves** (`training_open_answers`, `training_decision_cases`, `training_simulations`, `training_exam_variants`, `training_scoring_keys`, `training_review_queue`, `training_market_approvals`, `training_agent_approvals`, `training_language_qualifications`, `training_competency_map`, `training_publications`) ; colonnes `program_id` **nullable** sur modules/leçons/quiz/questions ; colonnes de tentative polymorphique | oui : `CREATE TABLE/INDEX IF NOT EXISTS`, colonnes nullables ; aucune contrainte historique retirée | création de tables + `ALTER TABLE` courts |
| `0029_training_v2_seed_legacy` | programme historique et unicité par programme | lignes `crm-n1` (`fr`, `fr-v1`, `published`) ; backfill de `program_id` ; `SET NOT NULL` ; remplacement des `UNIQUE (key)` globales par `UNIQUE (program_id, key)` ; index partiels module/FINAL | oui : `ON CONFLICT DO NOTHING`, `UPDATE ... WHERE program_id IS NULL`, `DROP CONSTRAINT IF EXISTS` avant `ADD` | un `UPDATE` borné aux lignes sans `program_id`, puis métadonnées |

Points de conception à retenir :

- **Contenu ≠ migration.** Les migrations restent immuables (checksum) ; le
  contenu pédagogique évolue par des versions de programme et
  `scripts/import-academy-pack.mjs`. `0028/0029` ne créent que le **programme
  legacy** nécessaire au backfill.
- **Aucune perte.** Ni `DROP TABLE`, ni `DELETE`, ni `TRUNCATE`. Seuls des
  `DROP CONSTRAINT IF EXISTS` sont exécutés, dans la même transaction que les
  `ADD` de remplacement.
- **Ordre obligatoire.** On ne supprime les unicité globales qu'après avoir
  rempli `program_id` ; un contenu non rattachable fait échouer le `SET NOT
  NULL` plutôt que de rester orphelin.
- **Compatibilité.** Après `0029`, `server/services/trainingContent.ts` cible
  `(program_id, key)` et `(program_id, module_id)` : le démarrage réapplique le
  catalogue legacy à `crm-n1` sans dupliquer (vérifié 7 modules / 48 blocs /
  7 quiz / 42 questions).
- **Serveur-only.** `training_scoring_keys` et les colonnes de traçabilité ne
  doivent jamais être projetées par une route agent. Voir
  `docs/training-v2.md` §3 et `docs/training-v2-schema.md` §4.
- **Rollback.** Point de restauration `crm_pre_academy.dump` (avant `0027`) et
  `crm_pre_multilocale.dump` (`0029` + `crm-n1` + `fr-CH`). Procédure :
  `~/Desktop/CRM-V2.3-backups/2026-10-24-formation/ROLLBACK.md`.

### 7.5 Migrations 0030 à 0046 (paiements, prospection, recrutement, chat Lots 2–4d, auth forte et exploitation)

| Migration | Objet | Tables / colonnes | Additive et idempotente | Coût de verrou |
| --- | --- | --- | --- | --- |
| `0030_payment_rejection_reason` | motif de rejet d'un encaissement | `payments.rejection_reason` | oui : colonne nullable | `ALTER TABLE` court |
| `0031_payment_reversals` | contre-passation d'un encaissement vérifié | contrainte `payments_amount_check` remplacée par `amount <> 0` (montants négatifs autorisés) | oui : `DROP CONSTRAINT IF EXISTS` puis `ADD`, aucune ligne modifiée | métadonnées seulement |
| `0032_prospecting_sessions` | sessions de prospection | table `prospecting_sessions` | oui : `CREATE TABLE/INDEX IF NOT EXISTS` | création de table |
| `0033_prospecting_session_skips` | fiches écartées pendant une session | `prospecting_sessions.skipped_contacts` (JSONB `DEFAULT '[]'`) | oui : colonne `NOT NULL DEFAULT`, backfill implicite PostgreSQL 11+ | `ALTER TABLE` court |
| `0034_contact_channels` | coordonnées secondaires d'un prospect | table `contact_channels` (`contact_id`, `kind`, `value`, index contact) | oui : table neuve, `CREATE TABLE/INDEX IF NOT EXISTS` | création de table |
| `0035_chat_leave_requests` | demandes de retrait legacy | table `chat_leave_requests` | oui : table neuve, index partiel `pending` | création de table |
| `0036_recruitment` | domaine recrutement | tables `recruitment_candidates`, `recruitment_tokens` et index | oui : `CREATE TABLE/INDEX IF NOT EXISTS` | création de tables |
| `0037_chat_user_prefs` | épingler / sourdine / masquage par utilisateur | table `chat_channel_prefs` (PK `channel_id,user_id`, `pinned_at`, `muted_at`, `archived_at`, index `user_id`) | oui : table neuve, colonnes nullables, aucune réécriture de `chat_channels` | création de table |
| `0038_chat_lot2` | réactions, fils à un niveau, pièces jointes images | `chat_message_reactions` ; `chat_attachments` ; `chat_messages.parent_message_id` ; contrainte `chat_messages_body_check` recréée ; index racines/parent | oui : tables neuves, colonne nullable, `DROP CONSTRAINT IF EXISTS` avant `ADD`, index `IF NOT EXISTS` | création de tables + métadonnées ; aucun balayage des messages |
| `0039_chat_lot3` | brouillons, niveau de notification, recherche trigramme, index de purge | `chat_drafts` (2 index UNIQUE partiels, 2 index de tri/purge) ; `chat_channel_prefs.notify_level` + contrainte + backfill `muted → none` ; index GIN `idx_chat_messages_body_trgm` conditionnel ; index partiel `idx_chat_attachments_orphans` | oui : `CREATE TABLE/INDEX IF NOT EXISTS`, colonne `NOT NULL DEFAULT`, contrainte ajoutée par bloc `DO`, index trigramme seulement si `pg_trgm` existe | création de table + `ALTER TABLE` court ; aucun message réécrit |
| `0040_chat_lot4a` | curseurs de lecture de fil, signets personnels, épingles de canal, index de recherche | `chat_thread_reads` (PK `user_id,root_message_id`, index racine) ; `chat_message_bookmarks` (PK `user_id,message_id`, index keyset `created_at DESC,message_id DESC`, index message) ; `chat_channel_pins` (PK `channel_id,message_id`, `pinned_by` SET NULL, index `channel_id,pinned_at DESC`, index message) ; index `chat_messages(author_id,id DESC)` et `(channel_id,created_at)` | oui : `CREATE TABLE/INDEX IF NOT EXISTS`, colonnes `NOT NULL DEFAULT`, aucune réécriture | création de tables + index ; aucun balayage des messages |
| `0041_chat_lot4b` | signalements de messages, préférence de notification globale, marqueur de choix explicite | `chat_message_reports` (id SERIAL, `message_id` CASCADE, `reporter_id`/`resolved_by` SET NULL, motifs et statuts CHECK, notes ≤ 500, index UNIQUE partiel `pending` `(reporter_id,message_id)`, index `status,created_at`, index message) ; `users.chat_notify_default` (`NOT NULL DEFAULT 'all'`, CHECK) ; `chat_channel_prefs.notify_level_explicit` (`NOT NULL DEFAULT FALSE`, backfill `notify_level <> 'all' OR muted_at IS NOT NULL`) | oui : `CREATE TABLE/INDEX IF NOT EXISTS`, colonnes `NOT NULL DEFAULT`, contrainte ajoutée par bloc `DO`, backfill limité aux lignes déjà personnalisées | création de table + `ALTER TABLE` court ; aucun message ni historique réécrit |
| `0042_chat_lot4c` | provenance de transfert, notes vocales et index de rétention des signalements traités | `chat_messages.forwarded_from_message_id` (auto-FK `ON DELETE SET NULL`) et `forwarded_from_author_id` (FK `users` SET NULL) ; index partiel `idx_chat_messages_forwarded_from_message` ; `chat_attachments_mime_check` remplacée pour ajouter `audio/webm`, `audio/mp4`, `audio/ogg` ; index partiel `idx_chat_message_reports_status_resolved (status,resolved_at) WHERE status IN ('resolved','dismissed')` | oui : `ADD COLUMN IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, `DROP CONSTRAINT IF EXISTS` puis `ADD`, aucune table créée ou supprimée | `ALTER TABLE` court + métadonnées ; aucune ligne réécrite, aucun balayage |
| `0043_chat_lot4d` | stockage des pièces jointes : base ou bucket S3 privé | `chat_attachments.storage_driver` (`NOT NULL DEFAULT 'db'`, CHECK `db|s3`), `storage_key`, `sha256`, `kind` (`NOT NULL DEFAULT 'image'`, CHECK `image|audio|file`) ; `data` devient **nullable** ; contrainte de cohérence db/s3 ; CHECK SHA-256 hex ; taille dépendante du type (2 Mio image/audio, 10 Mio fichier) ; MIME élargi à `application/pdf` et `application/zip` ; index `(uploader_id, created_at)` et UNIQUE partiel `storage_key` | oui : `ADD COLUMN IF NOT EXISTS`, `ALTER COLUMN data DROP NOT NULL`, backfill `kind` idempotent (`IS DISTINCT FROM`), `DROP CONSTRAINT IF EXISTS` puis `ADD`, index `IF NOT EXISTS` ; aucune table créée ou supprimée | `ALTER TABLE` court + backfill borné aux pièces jointes dont le type diffère ; index partiel sans coût sur les lignes db |
| `0044_mfa` | authentification forte : secret TOTP et codes de récupération | `user_totp` (PK **et** FK `user_id` CASCADE, `secret_encrypted`, `pending_secret_encrypted`, `pending_ticket_id`, `enabled_at`, `last_used_step BIGINT NOT NULL DEFAULT 0`, `failed_attempts`, `locked_until`, horodatages) ; `user_recovery_codes` (id SERIAL, FK CASCADE, `code_hash`, `used_at`, index partiel `(user_id) WHERE used_at IS NULL`) | oui : deux tables neuves, `CREATE TABLE/INDEX IF NOT EXISTS`, aucune colonne ajoutée à `users` | création de tables + index partiel ; aucun compte modifié |
| `0045_password_reset` | réinitialisation de mot de passe | table `password_reset_tokens` (id SERIAL, FK CASCADE, `token_hash UNIQUE`, `expires_at`, `used_at`, `requested_ip_hash`, index `(user_id, expires_at)`) | oui : table neuve, `CREATE TABLE/INDEX IF NOT EXISTS` | création de table + index |
| `0046_ops_backup_runs` | journal des sauvegardes et exercices de restauration | table `ops_backup_runs` (`kind` CHECK `database|restore_drill`, `status` CHECK `running|success|failed`, `started_at` défaut `NOW()`, `finished_at`, `object_prefix`, `size_bytes BIGINT`, `sha256`, `error`, index `(kind, started_at DESC)`) | oui : table neuve, `CREATE TABLE/INDEX IF NOT EXISTS`, contraintes CHECK fermées | création de table + index ; aucun historique touché |

Points de conception à retenir :

- **Compteurs de référence.** Après `0046`, le dépôt compte **47 migrations**
  et **88 tables** ; `tests/unit/migrations.test.ts`, `tests/unit/schema.test.ts`
  et `tests/db/migrations.pglite.test.ts` verrouillent ces nombres.
- **0038 — réactions.** `chat_message_reactions` a pour clé primaire
  `(message_id, user_id, reaction)`, ce qui rend le toggle naturellement
  idempotent (`ON CONFLICT DO NOTHING`, puis `DELETE` si aucune ligne n'a été
  insérée). Un index `(message_id)` sert l'agrégation par page. Un utilisateur
  peut poser plusieurs codes différents sur le même message, mais pas deux fois
  le même.
- **0038 — fils.** `chat_messages.parent_message_id` est nullable et
  auto-référencé `ON DELETE CASCADE`. La base n'impose que
  `parent_message_id <> id` : **le service garantit le niveau unique** (le
  parent doit être une racine du même canal, non supprimée). Cette souplesse
  évite une contrainte récursive coûteuse et laisse la porte ouverte à un futur
  modèle multi-niveaux, sans changer le schéma.
- **0038 — pièces jointes.** Les octets vivent dans `chat_attachments.data`
  (`BYTEA`, 1 octet à 2 Mio), le MIME est contraint à `image/jpeg`,
  `image/png`, `image/webp` (élargi aux trois MIME audio par `0042`).
  `message_id` est **nullable** pour l'upload avant
  envoi : la ligne est orpheline et lisible par son seul uploader jusqu'au
  rattachement transactionnel. Les listes ne sélectionnent jamais `data`.
  Supprimer un message supprime physiquement ses pièces jointes et réactions.
  La purge des uploads orphelins est introduite au Lot 3 (index partiel dans
  `0039`, service décrit en `docs/operations.md` §22.7).
- **0038 — contrainte de corps.** `chat_messages_body_check` est supprimée par
  son nom exact puis recréée : `deleted_at IS NOT NULL` impose un corps vide
  (tombstone), `deleted_at IS NULL` autorise 0 à 2 000 caractères. Le service
  reste seul juge de la règle « corps OU pièce jointe » ; la base garantit la
  borne haute et l'invariant tombstone.
- **0039 — brouillons.** Les deux index UNIQUE partiels sont indispensables :
  PostgreSQL considère les NULL distincts, donc un index classique
  `(user_id, channel_id, parent_message_id)` autoriserait plusieurs brouillons
  de canal. Le prédicat `parent_message_id IS NULL` / `IS NOT NULL` porte
  l'unicité réelle et sert aussi de cible d'UPSERT (`targetWhere`).
- **0039 — notify_level.** Le backfill ne touche que les lignes
  `muted_at IS NOT NULL AND notify_level = 'all'` : un choix explicite
  `mentions` est préservé et le rejeu est strictement no-op. `muted` reste un
  alias applicatif synchronisé, pas une seconde colonne.
- **0039 — trigrammes.** Aucun `CREATE EXTENSION` dans la migration :
  l'exploitant installe `pg_trgm`, et le bloc `DO` ne crée l'index GIN que si
  l'extension est présente. Sans elle, la recherche reste fonctionnelle via
  `ILIKE` (seule la performance change). PGlite et la CI minimale passent donc
  sans extension.
- **0040 — curseurs de fil.** `chat_thread_reads` utilise un **id de message**
  (`last_read_message_id`) et non un horodatage : dans un fil, l'ordre de
  lecture est l'ordre des ids. `0` signifie « aucun message lu » et rend la
  ligne immédiatement valide pour un upsert. La clé primaire
  `(user_id, root_message_id)` garantit un seul curseur par utilisateur et par
  racine ; supprimer la racine ou le compte nettoie la ligne en cascade. Le
  floor effectif d'un fil reste calculé par le service (`GREATEST` avec le
  curseur de canal) : lire un fil ne fait jamais reculer le canal.
- **0040 — signets.** `chat_message_bookmarks` a pour clé primaire
  `(user_id, message_id)` : le toggle est idempotent sans index unique
  supplémentaire. L'index `(user_id, created_at DESC, message_id DESC)` sert la
  pagination keyset de la liste personnelle ; `message_id` sert l'agrégation
  par message et la purge en cascade. Aucun compteur public n'est exposé.
- **0040 — épingles.** `chat_channel_pins` porte l'unicité
  `(channel_id, message_id)`. Le service limite l'épingle à un message racine
  du même canal ; la base ne l'impose pas (pas de jointure de contrôle dans une
  contrainte). `pinned_by` est `ON DELETE SET NULL` : purger un compte conserve
  l'épingle et son audit, sans référence orpheline.
- **0040 — index de recherche.** `chat_messages(author_id, id DESC)` sert le
  filtre « messages d'un auteur » du plus récent au plus ancien ;
  `(channel_id, created_at)` sert les bornes de date par canal. Ces index sont
  additifs et ne remplacent pas `idx_chat_messages_channel (channel_id, id)`,
  qui reste le tri d'affichage principal.
- **0041 — signalements.** `chat_message_reports` conserve la preuve du
  signalement même après purge du compte : `reporter_id` et `resolved_by` sont
  `ON DELETE SET NULL`, tandis que `message_id` est `ON DELETE CASCADE` (un
  signalement sans message n'a plus d'objet). Les motifs (`spam`,
  `harassment`, `offensive`, `other`), les statuts (`pending`, `resolved`,
  `dismissed`) et la longueur des notes (≤ 500) sont garantis par la base.
- **0041 — unicité pending.** L'index unique partiel
  `(reporter_id, message_id) WHERE status = 'pending'` empêche un même
  utilisateur d'empiler deux signalements ouverts sur le même message. Après
  `resolved` ou `dismissed`, un nouveau signalement est autorisé — l'index
  partiel ne fige pas l'historique.
- **0041 — notification globale.** `users.chat_notify_default` (`all` par
  défaut, `mentions`, `none`) porte le réglage de compte. Le marqueur
  `chat_channel_prefs.notify_level_explicit` distingue un choix personnel d'une
  ligne héritée : seul `FALSE` pourra suivre la préférence globale, un choix
  explicite n'est jamais écrasé. Le backfill de `0041` marque `TRUE` les lignes
  déjà personnalisées (`notify_level <> 'all'` ou `muted_at IS NOT NULL`).
- **0042 — provenance de transfert.** `forwarded_from_message_id` et
  `forwarded_from_author_id` sont nullables et `ON DELETE SET NULL` : supprimer
  la source ou purger un compte ne doit jamais effacer les copies déjà
  transférées. L'index partiel ne stocke que les lignes effectivement issues
  d'un transfert. Aucune pièce jointe ni mention n'est copiée : le transfert
  reste un contrat de corps seul.
- **0042 — notes vocales.** La contrainte MIME est remplacée, pas élargie par
  une seconde contrainte : `DROP CONSTRAINT IF EXISTS` puis `ADD` accepte les
  trois MIME audio en plus des trois images. Aucun format existant n'est
  retiré, donc les lignes historiques restent valides au rejeu. Le serveur
  sniffing les octets ; la base ne fait que rejeter un MIME hors contrat.
- **0042 — rétention des signalements.** L'index partiel
  `(status, resolved_at) WHERE status IN ('resolved','dismissed')` sert la purge
  `purgeStaleChatReports` (365 jours après `resolved_at`). Les `pending` n'ont
  pas de `resolved_at` et restent hors index ; ils ne sont jamais purgés.
- **0043 — stockage db/s3.** `chat_attachments` reste l'unique table : le Lot 4d
  n'ajoute aucune table (84 → 84). `storage_driver` vaut `db` par défaut, ce qui
  conserve les octets historiques dans `data BYTEA`. En `s3`, `data` est NULL et
  `storage_key` porte `chat/<channel_id>/<uuid>` ; le bucket est privé, sans URL
  présignée ni ACL publique. La contrainte de cohérence interdit les états
  hybrides (db sans octets, s3 avec octets ou sans clé). `sha256` reste nullable
  pour l'historique mais, s'il est présent, doit être un hex de 64 caractères.
- **0043 — type et bornes.** `kind` est rétro-rempli depuis le MIME
  (`image/*`, `audio/*`, sinon `file`) avec un `UPDATE ... WHERE kind IS
  DISTINCT FROM`, donc un rejeu est no-op. La taille est contrôlée par type :
  2 Mio pour image/audio, 10 Mio pour un fichier. Le MIME accepte désormais
  `application/pdf` et `application/zip` en plus des images et de l'audio de
  `0042`. L'index UNIQUE partiel `chat_attachments_storage_key_uq` empêche deux
  lignes de pointer le même objet S3, sans indexer les NULL des lignes db.
- **0043 — configuration du driver.** Le service `server/services/chatStorage.ts`
  lit l'environnement **à la première utilisation** (jamais à l'import) :
  `CHAT_STORAGE_DRIVER` (`db` par défaut, ou `s3`), puis pour S3
  `CHAT_S3_ENDPOINT`, `CHAT_S3_BUCKET`, `CHAT_S3_REGION` (défaut `auto`),
  `CHAT_S3_ACCESS_KEY_ID`, `CHAT_S3_SECRET_ACCESS_KEY`, `CHAT_S3_SESSION_TOKEN`
  (optionnel), `CHAT_S3_FORCE_PATH_STYLE` (défaut `true`) et `CHAT_S3_PREFIX`
  (défaut `chat`). Si `s3` est demandé sans identifiants, le service avertit et
  retombe sur `db` pour les **nouveaux** uploads. La lecture et la suppression
  sont toujours routées par le `storage_driver` de la ligne ; une panne S3
  remonte une erreur (503 côté service), jamais un repli silencieux vers la base.
- **0044 — TOTP.** `user_totp` est une table dédiée, avec une seule ligne par
  compte : la clé primaire EST la clé étrangère `user_id` (`ON DELETE CASCADE`).
  Aucune colonne n'est ajoutée à `users`, donc les lectures de compte existantes
  ne transportent jamais de matériel cryptographique. L'enrôlement en attente
  (`pending_secret_encrypted`, `pending_ticket_id`) reste inactif tant que
  `enabled_at` est NULL ; `last_used_step` (pas de 30 s) interdit le rejeu d'un
  même code et `failed_attempts`/`locked_until` portent le verrouillage.
- **0044 — codes de récupération.** `user_recovery_codes` ne stocke que
  l'empreinte bcrypt (`code_hash`) : un code en clair n'est jamais relisible.
  `used_at` rend la consommation unique et l'index partiel
  `(user_id) WHERE used_at IS NULL` sert le comptage des codes restants sans
  indexer l'historique ; les lignes consommées restent pour l'audit.
- **0045 — jetons de réinitialisation.** Seule l'empreinte SHA-256 du jeton est
  stockée (`token_hash UNIQUE`) ; `expires_at` est obligatoire, `used_at` daté
  et `requested_ip_hash` ne conserve qu'une empreinte d'adresse. L'index
  `(user_id, expires_at)` sert l'invalidation par compte et la purge des jetons
  expirés. Aucun jeton en clair ne peut être relu depuis une sauvegarde.
- **0046 — journal des sauvegardes.** `ops_backup_runs` trace chaque exécution
  (`kind` = `database` | `restore_drill`, `status` = `running` | `success` |
  `failed`). `started_at` est posé par la base, `finished_at` reste NULL tant
  que le run tourne ; `object_prefix`, `size_bytes` et `sha256` décrivent
  l'artefact. L'index `(kind, started_at DESC)` sert le dernier run par type.
  La table n'a aucune FK : supprimer un compte ne doit jamais effacer l'audit
  d'exploitation.
- **Sauvegarde.** `chat_attachments` est une table USER comme les autres : le
  script `npm run backup:db` l'inclut, octets compris. En mode `s3`, les octets
  ne sont plus dans le dump PostgreSQL : le bucket doit être sauvegardé
  séparément (versioning/objets), et `storage_key` reste la référence.
- **Rollback.** Pas de `down`. `0038` à `0046` ne détruisent aucune donnée
  historique : restaurer une sauvegarde ou publier une migration compensatoire.
  Supprimer `parent_message_id` transformerait les réponses en racines et
  fausserait les compteurs de fil ; supprimer `forwarded_from_*` perdrait la
  provenance des copies et l'index de rétention ; supprimer
  `storage_driver`/`storage_key` rendrait les objets S3 orphelins et illisibles.
  Supprimer `user_totp`, `user_recovery_codes` ou `password_reset_tokens`
  déconnecterait la double authentification et invaliderait toutes les
  réinitialisations en cours ; supprimer `ops_backup_runs` effacerait la preuve
  des sauvegardes et exercices de restauration.
  Ne pas l'improviser en production.

## 8. Tests et limites de la machine

Le projet n'exige **aucun service externe** pour ses tests : les tests DB
utilisent **PGlite** (`@electric-sql/pglite`), PostgreSQL compilé en WASM,
exécuté dans le process Node. Un PostgreSQL local (Docker, port 5433) peut
servir à la recette manuelle ; aucune suite ne l'exige.

```bash
npm test          # tous les tests
npm run test:db   # uniquement les tests de migration PGlite
npm run test:watch
```

Couverture actuelle :

- `tests/unit/schema.test.ts` : les **88 tables** sont exportées, réparties dans
  un seul module, et `schema.ts` réexporte exactement le barrel.
- `tests/unit/migrations.test.ts` : découverte, ordre, checksum normalisé.
- `tests/db/migrations.pglite.test.ts` : baseline complète sur une base vide,
  idempotence au second passage, seeds, trigger d'attribution, baseline d'une
  base existante, refus d'une migration modifiée, dry-run, domaine formation
  (0013), règle des certifications legacy, préférences de prospect et vues
  enregistrées (0014), chat direct et canaux personnalisés (0015), briefs
  structurés et expiration (0016), capacités de certification et `can_close`
  (0017), édition/tombstone des messages (0018), villes canoniques et alias
  (0019), tests candidats et cooldowns (0020), modules D20/D21 (0021),
  cooldown 30 jours (0022), production (0023), catalogue (0024), paiements
  (0025), scopes manager (0026), statuts finaux (0027), puis paiements
  rejetés/annulés (0030/0031), sessions de prospection (0032/0033), canaux de
  contact (0034), demandes de retrait chat (0035), recrutement (0036),
  préférences chat (0037) et réactions/fils/pièces jointes (0038), puis
  brouillons/niveau de notification/index trigramme et index de purge (0039),
  enfin curseurs de fil/signets/épingles/index de recherche (0040), puis
  signalements/préférence de notification globale/marqueur explicite (0041),
  provenance de transfert/notes vocales (0042) et enfin stockage db/s3,
  type, SHA-256 et index des pièces jointes (0043), puis authentification
  forte TOTP/codes de récupération (0044), jetons de réinitialisation (0045)
  et journal des sauvegardes/exercices de restauration (0046).
- `tests/chat/chat.storage.test.ts` : driver base par défaut sans variable,
  sélection S3 (endpoint/bucket/région/préfixe), clé
  `chat/<channelId>/<uuid>`, SHA-256, repli averti sur la base si les
  identifiants S3 manquent, routage `get`/`delete` par `storage_driver` de la
  ligne, panne S3 remontée en erreur 503 et suppression idempotente.
- `tests/chat/chat.drafts.test.ts` : CRUD/UPSERT sur les deux index partiels,
  isolation par utilisateur/canal/fil, validation du parent et suppression
  atomique par l'envoi.
- `tests/chat/chat.search.test.ts` : périmètre (direct invisible à l'admin),
  tombstones exclus, pagination `before`, bornes `q`/`limit` et échappement
  LIKE.
- `tests/chat/chat.typing.test.ts` : accès, validation du parent, visibilité SSE
  éphémère, payload sans corps et quota.
- `tests/chat/chat.receipts.test.ts` : pair d'un direct, agrégat de groupe sans
  curseurs individuels, refus 403/404.
- `tests/chat/chat.notify.test.ts` : enum `notifyLevel`, alias `muted`, refus
  des deux clés, exclusion `none` du badge et notifications de mention.
- `tests/chat/chat.maintenance.test.ts` : purge des orphelins > 24 h, conservation
  des uploads récents et des pièces rattachées, bornes `batch`/`maxBatches`,
  suppression conditionnelle et échec silencieux.
- `tests/chat/chat.reactions.test.ts` : toggle idempotent, agrégats
  multi-utilisateurs, `reactedByMe` par appelant, refus 400/403/404/409 et
  événement `chat.message.reaction` sans corps.
- `tests/chat/chat.threads.test.ts` : racines seules, `replyCount`/`lastReplyAt`,
  pagination des réponses, refus multi-niveaux/cross-canal/supprimé/archivé et
  `parentMessageId` dans l'événement.
- `tests/chat/chat.attachments.test.ts` : magic bytes, limites 2 Mio / 3
  images, upload orphelin, rattachement transactionnel, métadonnées seules,
  service authentifié avec en-têtes, tombstone et réponse avec pièce jointe.
- `tests/db/training-v2.migration.test.ts` : `0028` (tables/colonnes V2) et
  `0029` (programme `crm-n1`, backfill, `NOT NULL`, unicité par programme,
  rejeu idempotent) sur PGlite vide.
- `tests/contacts/cities.routes.test.ts` : normalisation à l'écriture, alias
  rétroactif sans changement d'affectation, refus des chaînes d'alias,
  suppression non réversible, seed historique et indicateur de couverture
  non bloquant.
- `tests/candidates/candidate-tests.routes.test.ts` : lot réservé, progression,
  refus avec soft delete, pool, cooldown exclu des campagnes, libération
  manuelle et acceptation.
- `tests/modules/module-readiness.routes.test.ts` : production active,
  commissions désactivées, EUR HT, lecture seule admin, absence de taux/montant.
- `tests/production/production.routes.test.ts` : création depuis une affaire
  signée, workflow linéaire, validations admin et conservation des snapshots.
- `tests/catalog/catalog.routes.test.ts` : offres admin, lignes libres/offres,
  recalcul serveur du montant et isolation par affaire.
- `tests/payments/payments.routes.test.ts` : saisie/manual check, vérification
  et rejet exclusifs, audit, devise EUR.
- `tests/manager/manager.routes.test.ts` : scope département + pays, routes
  admin interdites, réassignation, certification et coaching bornés.
- `tests/training/training.content.test.ts` : structure et qualité du catalogue
  de formation (7 modules, leçons, exercices, checklists, quiz), respect des
  règles d'adaptation du script, et idempotence de l'application du contenu.
- `tests/smoke/health.test.ts` : `GET /api/health` et 404 JSON de l'app Express
  réelle, avec `server/db/index.js` mocké (aucune connexion).

### Tests contre un PostgreSQL réel (optionnel)

Si un `TEST_DATABASE_URL` est fourni, un test d'intégration supplémentaire
pourrait être activé. Il n'est **pas** branché par défaut : aucun test ne doit
exiger une base distante. La variable ne doit jamais pointer vers la production.

```bash
# Exemple de convention (non requis par la CI actuelle)
TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5433/crm_test npm test
```

### Ce que PGlite ne couvre pas

- les performances réelles et les plans d'exécution ;
- les privilèges/RLS propres à un serveur managé ;
- `pg_trgm` selon la build PGlite : la migration `0002` est écrite pour ne
  jamais échouer si l'extension manque (elle journalise un NOTICE et crée les
  index uniquement si l'extension est présente) ;
- les particularités de sauvegarde/restauration (voir `backups/`).

## 9. CI

`.github/workflows/ci.yml` exécute sur `push` (main) et `pull_request` :

1. `npm ci` (avec `PUPPETEER_SKIP_DOWNLOAD=true`) ;
2. `npm run typecheck` ;
3. `npm test`.

Aucun secret, aucune base de données et aucun déploiement ne sont nécessaires.
