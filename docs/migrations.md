# Migrations et schéma de données

Documentation de la plateforme de données V1 : migrations versionnées,
organisation modulaire du schéma Drizzle, procédure de baseline et harnais de
tests.

## 1. Vue d'ensemble

```
server/db/
├── index.ts                 # pool pg + drizzle + dbReady (applique les migrations)
├── schema.ts                # compatibilité : réexporte schema/index.ts
├── schema/
│   ├── index.ts             # barrel de tous les domaines
│   ├── users.ts             # users
│   ├── contacts.ts          # contacts, contact_stage_history, referrals
│   ├── calls.ts             # calls, meetings
│   ├── deals.ts             # deals, stage_probabilities, quote_links, quote_views
│   ├── ops.ts               # activity_events, alert_rules, alerts, audit_log,
│   │                        #   admin_requests, rep_presence, rep_targets
│   ├── collab.ts            # contact_notes, briefs, brief_acks, notifications
│   ├── queue.ts             # email_outbox (+ futures files de jobs)
│   ├── scripts.ts           # scripts d'appel
│   └── qa.ts                # réserve vide pour les futures tables qualité
└── migrations/
    ├── runner.ts            # runner (découverte, checksums, transactions, baseline)
    ├── 0000_baseline.sql    # tables, index, contraintes, trigger d'attribution
    ├── 0001_reference_data.sql # seeds + normalisations + backfills
    └── 0002_search_indexes.sql # index pg_trgm si l'extension est disponible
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
export DATABASE_URL="postgresql://postgres@localhost:5432/crm"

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
comme appliquée sans exécuter son SQL, puis laisser `0001`/`0002` s'appliquer :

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
(défaut : la première). Les migrations suivantes (`0001`, `0002`) sont des
données/index idempotents et s'appliquent normalement. Pour tout marquer sans
rien exécuter : `npm run migrate -- --baseline 0002_search_indexes`.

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
| `users` | `users` |
| `contacts` | `contacts`, `contact_stage_history`, `referrals` |
| `calls` | `calls`, `meetings` |
| `deals` | `deals`, `stage_probabilities`, `quote_links`, `quote_views` |
| `ops` | `activity_events`, `alert_rules`, `alerts`, `audit_log`, `admin_requests`, `rep_presence`, `rep_targets` |
| `collab` | `contact_notes`, `briefs`, `brief_acks`, `notifications` |
| `queue` | `email_outbox` |
| `scripts` | `scripts` |
| `qa` | *(réserve vide)* |

Pour ajouter une table : la définir dans le module du domaine, l'exporter, et
ajouter la migration SQL correspondante. Aucun import existant ne doit changer.

## 8. Tests et limites de la machine

Le projet n'a ni Docker ni PostgreSQL local sur la machine de développement.
Les tests DB utilisent **PGlite** (`@electric-sql/pglite`), PostgreSQL compilé
en WASM, exécuté dans le process Node :

```bash
npm test          # tous les tests
npm run test:db   # uniquement les tests de migration PGlite
npm run test:watch
```

Couverture actuelle :

- `tests/unit/schema.test.ts` : les 23 tables sont exportées, réparties dans un
  seul module, et `schema.ts` réexporte exactement le barrel.
- `tests/unit/migrations.test.ts` : découverte, ordre, checksum normalisé.
- `tests/db/migrations.pglite.test.ts` : baseline complète sur une base vide,
  idempotence au second passage, seeds, trigger d'attribution, baseline d'une
  base existante, refus d'une migration modifiée, dry-run.
- `tests/smoke/health.test.ts` : `GET /api/health` et 404 JSON de l'app Express
  réelle, avec `server/db/index.js` mocké (aucune connexion).

### Tests contre un PostgreSQL réel (optionnel)

Si un `TEST_DATABASE_URL` est fourni, un test d'intégration supplémentaire
pourrait être activé. Il n'est **pas** branché par défaut : aucun test ne doit
exiger une base distante. La variable ne doit jamais pointer vers la production.

```bash
# Exemple de convention (non requis par la CI actuelle)
TEST_DATABASE_URL=postgresql://postgres@localhost:5432/crm_test npm test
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
