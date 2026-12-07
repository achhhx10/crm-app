# CRM — prospection téléphonique et pilotage commercial

> **Publication.** Développé en local de façon continue ; l'historique ci-dessus couvre la phase de finalisation et de publication (novembre 2026). 190 fichiers de test et 62 migrations sont dans le dépôt.

Application web de gestion de la prospection téléphonique : file de travail,
fiches prospects, appels, pipeline, suivi individuel, académie de formation N1,
messagerie interne et pilotage pour l'encadrement.

Le dépôt contient l'API Express, le front React/Vite, les migrations PostgreSQL,
le runner de migrations et les tests.

> **Avertissement — `.env`**
>
> Aucun `.env` n'est versionné. Créez-le depuis `.env.example` et pointez-le
> vers une base **locale**. `npm run dev`, `npm run dev:server` et `npm run seed`
> le chargent via `tsx --env-file=.env`. Ne pointez jamais ce fichier vers la
> production : `npm start` et `scripts/migrate.mjs` utilisent les variables
> d'environnement du service, pas ce fichier.

## Deux espaces, deux rôles

| Espace | Rôle canonique | Usage |
| --- | --- | --- |
| **Espace agent** | `agent` (alias historique : `demarcheur`) | File d'appels, phoning, prospects, suivi personnel, académie N1, messages. |
| **Espace administration** | `admin` | Pilotage, supervision en lecture seule, équipe, console de formation, campagnes, conformité, paramètres. |

Le serveur ne connaît que deux rôles : `admin` et `agent`. La valeur historique
`demarcheur` est acceptée en entrée et normalisée en `agent` ; elle n'est jamais
renvoyée par l'API.

L'admin ne travaille pas dans le cockpit agent `/phoning`. Il supervise via
`/admin/live` puis `/admin/agents/:id`, en lecture seule et avec journalisation.

## Prérequis

- Node.js **20 ou supérieur** ;
- npm ;
- Docker, ou un PostgreSQL 16 accessible. Les commandes ci-dessous utilisent le
  conteneur local `crm-postgres-local` sur le port **5433**.

## Démarrage local

### 1. Base PostgreSQL locale

```bash
docker run --name crm-postgres-local \
  -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=crm \
  -p 5433:5432 \
  -d postgres:16
```

Si le conteneur existe déjà :

```bash
docker start crm-postgres-local
```

### 2. Dépendances

```bash
npm ci
```

### 3. Migrations

Le CLI de migration ne charge jamais `.env` : la cible est explicite.

```bash
DATABASE_URL="postgresql://postgres:postgres@localhost:5433/crm" \
  npx tsx scripts/migrate.mjs
```

Contrôle de l'état :

```bash
DATABASE_URL="postgresql://postgres:postgres@localhost:5433/crm" \
  npx tsx scripts/migrate.mjs --status
```

### 4. Comptes de démonstration (facultatif)

```bash
DATABASE_URL="postgresql://postgres:postgres@localhost:5433/crm" \
  npx tsx server/seed.ts
```

Le seed crée quatre comptes locaux :

| Rôle | E-mail | Mot de passe |
| --- | --- | --- |
| Admin | `admin@crm.com` | `admin123` |
| Agent (Alice) | `alice@crm.com` | `alice123` |
| Agent (Bob) | `bob@crm.com` | `bob123` |
| Agent (Charlie) | `charlie@crm.com` | `charlie123` |

> **Démo locale uniquement.** Ces identifiants et ces mots de passe ne doivent
> jamais être conservés sur un environnement partagé ou en production.
>
> Sur une base **neuve**, les comptes créés après la migration `0013` n'ont pas
> la certification N1 « legacy » : le gate de phoning les bloque. Pour une
> démonstration, se connecter en admin, ouvrir `/admin/formation` et accorder
> une N1 `admin_override` (dérogation tracée), ou suivre le parcours dans
> `/training`.

### 5. Build du front

```bash
npm run build
```

### 6. Démarrage

```bash
export JWT_SECRET="$(openssl rand -base64 48)"   # 32 caractères minimum
PORT=3001 \
DATABASE_URL="postgresql://postgres:postgres@localhost:5433/crm" \
npm start
```

Le front compilé est servi par Express dès que `dist/` existe :
<http://localhost:3001>.

`JWT_SECRET` est obligatoire pour une configuration sérieuse : le serveur refuse
les valeurs d'exemple, les placeholders et les secrets de moins de 32
caractères lorsque `NODE_ENV=production`.

## Tests

```bash
npm test           # unitaires + intégration
npm run test:db    # migrations PostgreSQL (PGlite)
npm run test:e2e   # parcours serveur E2E (supertest + PGlite)
npm run typecheck
```

Les tests n'exigent **ni Docker ni PostgreSQL** : les bases de test utilisent
PGlite (PostgreSQL compilé en WASM) dans le process Node. Aucune suite ne doit
pointer vers la production ; ne définissez jamais `TEST_DATABASE_URL` avec la
`DATABASE_URL` de production.

Le smoke test authentifié existe aussi, mais son `API_URL` par défaut vise la
production. Pour un contrôle local, toujours passer l'URL explicitement :

```bash
API_URL="http://127.0.0.1:3001/api" \
CRM_EMAIL="admin@crm.com" \
CRM_PASSWORD="admin123" \
node scripts/smoke.mjs
```

## Rôles et navigation

La matrice de navigation est définie dans `src/lib/permissions.ts`. Elle décrit
ce que chaque rôle voit ; les routes et l'API gardent leurs propres gardes
serveur.

| Agent | Admin |
| --- | --- |
| Ma journée — `/today` | Tableau de bord — `/` |
| Mon poste — `/phoning` | Ma journée — `/today` |
| Mes prospects — `/contacts` | Pilotage — `/admin/pilotage` |
| Relances & suivi — `/followups` | Supervision — `/admin/live` |
| Revues d'appels — `/coaching` | Prospects — `/contacts` |
| Formation — `/training` | Import — `/import` |
| Messagerie — `/chat` | Pipeline — `/pipeline` |
| | Campagnes & scripts — `/admin/campaigns` |
| | Équipe — `/users` |
| | Formation — `/admin/formation` |
| | Catalogue — `/admin/catalogue` |
| | Production & commissions — `/admin/production` |
| | Messagerie — `/chat` |
| | Conformité — `/admin/conformite` |

Le rôle **manager** dispose de « Mon équipe » — `/manager` et de la messagerie —
`/chat`. Son périmètre est limité à son département et à son pays.

### Académie et gate de formation

Deux parcours cohabitent, sans doublon d'écran :

- **Académie legacy N1** — programme `crm-n1` (`fr`, `fr-v1`, publié) :
  7 modules, 48 blocs, 7 quiz, 42 questions. C'est la règle **active**
  tant qu'aucun programme V2 n'est publié pour la locale de l'agent.
- **Formation V2** — pack Prospection Academy 1.0.0, trois locales importées
  en **brouillon** (`fr-CH`, `fr-FR`, `de-DE`) : 10 modules de cours + `FINAL`,
  32 leçons officielles (+ atelier KPI), 100 QCM, 30 ouvertes, 24 décisions,
  12 simulations, 2 examens par locale. L'activation exige **10 barrières**
  cumulatives (voir `docs/training-v2.md`).

Importer (ou réimporter) le pack — le script est idempotent, ne lit **jamais**
`.env` et ne publie rien :

```bash
node scripts/import-academy-pack.mjs \
  --zip /Users/devops/Desktop/prospection-academy-v1.0.0.zip \
  --locale all --dry-run

node scripts/import-academy-pack.mjs \
  --zip /Users/devops/Desktop/prospection-academy-v1.0.0.zip \
  --locale all \
  --database "postgresql://postgres:postgres@localhost:5433/crm"
```

La revue de contenu, les approbations de marché et la publication se font dans
`/admin/formation` (onglet **Formation V2**). La publication est manuelle,
exige `confirm=true` et un motif, puis **révoque toutes les N1 actives**
(`program_replaced`) : les agents repassent le parcours. Elle reste interdite
tant que les 27 revues et le marché de la locale ne sont pas approuvés.

Le poste de phoning est protégé côté serveur. Une N1 valide (mode legacy)
suppose :

- tous les modules obligatoires terminés ;
- tous les quiz de ces modules réussis ;
- **3** jeux de rôle publiés.

Une certification `legacy` valide suffit à elle seule ; une révocation est un
veto immédiat. Le gate protège :

- `GET /api/queue/next` ;
- `POST /api/queue/:id/claim` ;
- `POST /api/calls/sessions/start`.

Un agent non certifié reçoit un `403` structuré `training_required` avec ce qui
lui manque et l'URL de reprise `/training`. La tentative refusée ne crée aucun
claim et ne modifie aucune fiche ; seule une ligne d'audit est écrite. L'admin
n'est jamais bloqué par ce gate.

## Documentation

- `docs/training-v2.md` — Formation V2 : architecture, import, revue,
  publication, gate et rollback ;
- `docs/training-v2-recette.md` — recette chiffrée de la Formation V2 ;
- `docs/training-v2-schema.md`, `docs/training-v2-import.md`,
  `docs/training-v2-gate.md` — détails schéma / import / gate ;
- `docs/v2-recette.md` — recette des lots 0 à 6 et invariants V2 ;
- `docs/deployment.md` — déploiement Cloudflare Pages + Railway, variables, migrations,
  rollback et checklist go-live ;
- `docs/migrations.md` — migrations, schéma et procédure de baseline ;
- `docs/operations.md` — sondes, workers, sauvegardes et gestes d'exploitation ;
- `docs/ownership.md` — ownership des prospects et file de travail.
