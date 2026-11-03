# Déploiement production — CRM

> Ce document décrit la cible **frontend Vercel + API Railway + PostgreSQL
> Railway**. Il ne déclenche aucun déploiement, ne contient aucun secret et ne
> demande jamais de lire le `.env` de production. Les valeurs sensibles se
> saisissent uniquement dans l'interface Railway / Vercel.

## 1. Verdict d'architecture

**Vercel ne peut pas héberger l'Express de ce dépôt en l'état.**

- `vercel.json` est une configuration **Vite statique** : `npm run build`,
  sortie `dist/`, rewrite SPA. Il n'existe aucun point d'entrée serverless
  (`api/index.ts` ou équivalent) et aucune dépendance Vercel côté serveur.
- L'API a besoin d'un **process long-lived** : SSE `/api/stream`, workers
  `setInterval` (outbox, rappels, digest, expiration des claims), migrations au
  démarrage, rate limit en mémoire et écriture d'uploads dans un répertoire
  local. Un déploiement serverless casserait le SSE, les workers, l'état mémoire
  et le système de fichiers, avec en plus des cold starts.
- La configuration actuelle est déjà cohérente avec une séparation :
  `.railwayignore` exclut `src`, `dist`, `index.html` et les configs Vite ;
  `server/index.ts` ne sert `dist/` que s'il est présent (mode same-origin).

**Décision : frontend Vercel + API Railway + PostgreSQL Railway.**

```text
Navigateur
   │  HTTPS
   ├──────────────► Vercel : React 19 / Vite 6 / PWA (statique)
   │                   VITE_API_URL = https://<api>.up.railway.app/api
   │
   └──────────────► Railway : Express 4 (port PORT ou 3001)
                       ├── PostgreSQL Railway (DATABASE_URL interne)
                       ├── workers in-process (1 réplique)
                       └── SSE /api/stream + polling /api/activity
```

Alternative « tout Railway » : possible uniquement en construisant le front
dans l'image (`npm run build`) et en retirant `src`/`dist` de `.railwayignore`.
Ce n'est **pas** la configuration actuelle ; la séparation Vercel/Railway est
celle qui est testée et documentée ici.

## 2. Prérequis

- Node.js **>= 20** (`package.json` → `engines`).
- Un dépôt Git suivi (branche `v2` pour la version auditée).
- Un projet Railway avec le plugin **PostgreSQL**.
- Un projet Vercel pour le front.
- Ne jamais copier le `.env` local (il pointe vers la production) dans une
  image, un log ou un ticket.

## 3. Variables d'environnement

### 3.1 API Railway (exhaustif)

| Variable | Obligatoire | Défaut | Rôle / conséquence |
| --- | --- | --- | --- |
| `DATABASE_URL` | **Oui** | — | Connexion PostgreSQL. `server/config/env.ts` et `server/db/index.ts` sortent en `exit(1)` si elle manque. Sur Railway, référencer la variable du plugin Postgres (`${{Postgres.DATABASE_URL}}`). |
| `JWT_SECRET` | **Oui** | — | Signature des JWT de session (7 j) et de flux (10 min). Minimum 32 caractères ; les placeholders publiés, les commandes shell et les valeurs avec espace sont refusés. **Aucun repli** depuis le durcissement déploiement : le serveur refuse de démarrer. Générer avec `openssl rand -base64 64`. |
| `NODE_ENV` | Recommandé | développement | Mettre `production` sur Railway. Le contrôle de `JWT_SECRET` ne dépend plus de cette variable, mais d'autres bibliothèques lisent `NODE_ENV`. |
| `PORT` | Non | `3001` | Railway l'injecte automatiquement. Ne pas la fixer à 3001 dans Railway si la plateforme fournit déjà `PORT`. |
| `CORS_ORIGIN` | **Oui en front séparé** | `http://localhost:5173` | Allowlist CORS/CSP. Plusieurs origines séparées par des virgules : `https://crm.vercel.app,https://crm-preview.vercel.app`. Les espaces et le slash final sont normalisés. Sans le domaine Vercel, le navigateur bloque tous les appels. |
| `PUBLIC_APP_URL` | Non | première origine de `CORS_ORIGIN` | Base des liens envoyés par email (invitation, mot de passe). La définir explicitement en production pour que le lien ne dépende pas de l'ordre de `CORS_ORIGIN`. |
| `UPLOAD_DIR` | Non | `os.tmpdir()/crm-uploads` | Répertoire des imports. **Éphémère** sans volume Railway : les fichiers sont perdus au redémarrage. |
| `DEV_SEED_TOKEN` | Non | vide | **Laisser vide en production.** Tant qu'elle est absente, `/api/dev/*` répond 404. Si elle est posée, une session admin **et** l'en-tête `X-Dev-Token` sont exigés. |
| `SMTP_HOST` | Non | — | Active l'envoi d'e-mails. Absent : l'outbox reste `pending` avec « SMTP non configuré », sans erreur visible dans l'UI. |
| `SMTP_PORT` | Non | `587` | Port SMTP. |
| `SMTP_SECURE` | Non | `0` | `1` pour un relais TLS implicite (typiquement 465). |
| `SMTP_USER` / `SMTP_PASS` | Non | — | Authentification SMTP. Sans `SMTP_USER`, aucune authentification n'est envoyée. |
| `SMTP_FROM` | Non | `SMTP_USER`, sinon `crm@localhost` | Expéditeur. Un `@localhost` dégrade SPF/DMARC. |
| `EVENT_BUS` | Non | mémoire | `pg` active le bus inter-instance. À ne pas utiliser avec plusieurs répliques sans arbitrage : le mode mémoire est la cible mono-instance. |
| `CHAT_STORAGE_DRIVER` | Non | `db` | Support des **nouveaux** uploads de pièces jointes chat : `db` (octets en base) ou `s3` (bucket privé). Si `s3` est demandé sans endpoint/bucket/identifiants, avertissement au premier usage puis repli sur `db` pour les nouveaux uploads ; les lignes existantes restent lues selon leur `storage_driver`. |
| `CHAT_S3_ENDPOINT` | Si `s3` | — | Endpoint compatible S3 : `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` (R2), `https://s3.eu-central-1.amazonaws.com` (AWS) ou URL MinIO. |
| `CHAT_S3_BUCKET` | Si `s3` | — | Bucket **privé**. Aucun domaine public, aucune ACL publique, aucune URL présignée. |
| `CHAT_S3_REGION` | Non | `auto` | `auto` pour R2 ; région réelle (`eu-central-1`, etc.) pour AWS. |
| `CHAT_S3_ACCESS_KEY_ID` / `CHAT_S3_SECRET_ACCESS_KEY` | Si `s3` | — | Identifiants d'un token limité aux objets du bucket. Ne jamais les journaliser ni les coller dans un ticket. |
| `CHAT_S3_SESSION_TOKEN` | Non | — | Identifiants temporaires STS uniquement. |
| `CHAT_S3_FORCE_PATH_STYLE` | Non | `true` | `true` pour R2/MinIO (`endpoint/bucket/key`) ; `false` pour un bucket AWS virtual-hosted. |
| `CHAT_S3_PREFIX` | Non | `chat` | Racine des clés (`<prefix>/<channelId>/<uuid>`). La changer n'oriente pas les lignes existantes : elles gardent leur clé complète. |
| `CHAT_ATTACHMENT_QUOTA_BYTES` | Non | `52428800` | Quota glissant d'uploads par utilisateur, tous canaux/types confondus (50 Mio par défaut). |
| `CHAT_ATTACHMENT_QUOTA_WINDOW_HOURS` | Non | `24` | Fenêtre du quota en heures. Le refus est un `429` avec `Retry-After`. |
| `TRAINING_GATE_CACHE_TTL_MS` | Non | valeur du code | Ajustement du cache des gates de formation legacy. |
| `TRAINING_GATE_V2_CACHE_TTL_MS` | Non | valeur du code | Ajustement du cache des gates Formation V2. |
| `MIGRATE_ALLOW_REMOTE` | Non | — | `1` uniquement pour la commande de release `npm run migrate` vers une base Railway (le CLI refuse tout hôte non local sans ce garde-fou). |
| `RAILWAY_ENVIRONMENT`, `DATABASE_PUBLIC_URL`, `BACKUP_DATABASE_URL`, `BACKUP_ROOT`, `BACKUP_KEEP`, `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE` | Non | — | Réservées aux scripts de sauvegarde/restauration, pas à l'API. |

Un modèle **sans secret** est versionné à la racine : `.env.example`. Il liste
`DATABASE_URL`, `CHAT_STORAGE_DRIVER`, les variables `CHAT_S3_*` et les deux
bornes de quota. Copier ce fichier vers `.env` en local, puis remplacer les
valeurs ; en production, saisir les secrets dans le dashboard Railway.

### 3.2 Frontend Vercel

| Variable | Obligatoire | Rôle |
| --- | --- | --- |
| `VITE_API_URL` | **Oui** en front séparé | Base de l'API lue **au build** : `https://<api>.up.railway.app/api`. Sans elle, le front appelle `/api` sur Vercel et reçoit `index.html` (200 HTML) au lieu du JSON. La définir dans les variables du projet **Vercel**, puis redéployer. |

### 3.3 Validation au démarrage

`server/config/env.ts` est importé en premier par `server/index.ts`. En dehors
de `NODE_ENV=test`, il vérifie `DATABASE_URL` et `JWT_SECRET` et interrompt le
process avec un message nommant les variables manquantes. `server/utils/jwt.ts`
refuse ensuite les secrets faibles ou copiés d'un exemple. Aucun secret n'est
journalisé.

## 4. Build et démarrage

### 4.1 Commandes locales de vérification

```bash
npm ci
npm run typecheck
npm test
npm run build
```

### 4.2 Démarrage production (smoke local, port 3003)

Ne jamais utiliser le `.env` de production. Passer explicitement une base
locale et un secret aléatoire :

```bash
DATABASE_URL='postgresql://postgres:postgres@localhost:5433/crm' \
JWT_SECRET="$(openssl rand -base64 64)" \
NODE_ENV=production \
PORT=3003 \
CORS_ORIGIN='http://localhost:3003' \
npm start
```

`npm start` exécute `tsx server/index.ts`. `tsx` est déclaré dans
`dependencies` (pas `devDependencies`) et `npm ls tsx --omit=dev` le confirme :
un déploiement qui installe avec `npm ci --omit=dev` conserve le binaire
nécessaire au démarrage.

**Choix assumé : exécuter TypeScript avec `tsx` plutôt que compiler le
serveur.** Il n'y a pas de `tsconfig.server.json` ni de sortie `dist-server/` ;
ajouter une compilation serait un chantier séparé (résolution ESM `.js`,
`imports` de `server/db/migrations/*.sql`, scripts `.mjs`). Pour ce dépôt,
`tsx` en dépendance de production est le chemin le plus court et le mieux
vérifié. Alternative future : compiler avec `tsc` vers `dist-server/` et faire
pointer `start` sur `node dist-server/index.js`.

### 4.3 Build Railway

`railway.json` fixe :

```json
"buildCommand": "echo API-only-no-frontend-build"
```

Ce n'est pas un oubli : Nixpacks exécute sa phase d'installation (`npm ci`)
puis cette commande. Le `echo` évite que Railway lance `vite build` sur un
arbre où `.railwayignore` a retiré `src`, `index.html` et les configs Vite.
Publier le front est le travail de Vercel.

## 5. Procédure Railway (API)

1. **Créer le projet** et ajouter le plugin PostgreSQL.
2. **Créer le service API** depuis le dépôt, racine du dépôt, branche de
   production (`v2`).
3. **Vérifier le build** : Nixpacks, `npm ci`, `buildCommand` no-op. Les logs de
   build ne doivent pas contenir d'échec `vite build`.
4. **Définir les variables** de la section 3.1. Pour `DATABASE_URL`, référencer
   la variable interne du plugin Postgres. Ne pas coller le DSN public.
5. **Définir `CORS_ORIGIN`** avec l'URL Vercel de production (et les previews
   seulement si elles doivent appeler l'API).
6. **Start command** : `npm run start`.
7. **Healthcheck** : `/api/health`. Il exécute `SELECT 1` et rend **503** si la
   base est injoignable. La liveness pure est `/api/health/live` (aucune base,
   aucun worker) ; la readiness détaillée est `/api/health/ready`. Les deux
   sondes DB sont limitées à 300/15 min/IP (`healthProbeLimiter`) pour qu'un
   client ne puisse pas marteler la base via une route exemptée du quota global ;
   `/api/health/live` reste hors quota et doit toujours répondre.
8. **Une seule réplique** (`numReplicas: 1`). Le SSE, le bus mémoire, les
   workers `setInterval` et le rate limit en mémoire ne sont pas multi-instance.
9. **Proxy** : `server/index.ts` fixe `app.set('trust proxy', 1)`. Railway est
   le seul proxy devant l'API : `req.ip` est l'IP client, donc les quotas
   300/15 min et 20/15 min sont bien par client. Ne jamais passer à `true` :
   un client pourrait forger `X-Forwarded-For`. Si un CDN supplémentaire est
   ajouté devant Railway, il faudra ajuster ce nombre (et le documenter).
10. **Migrations** : voir section 7.

## 6. Procédure Vercel (front)

1. Importer le dépôt dans Vercel.
2. Framework **Vite** (déjà dans `vercel.json`), build `npm run build`, sortie
   `dist`.
3. Définir `VITE_API_URL=https://<api>.up.railway.app/api` **avant** le build.
4. Déployer, puis ajouter le domaine Vercel dans `CORS_ORIGIN` côté Railway.
5. `vercel.json` réécrit toutes les routes vers `index.html` pour le routing
   React. Conséquence : une requête `/api/...` partie sur Vercel renvoie du HTML
   avec un statut 200, pas une erreur JSON. C'est le symptôme d'un
   `VITE_API_URL` absent ou mal orthographié.

## 7. Migrations et commande de release

Le runner est versionné, transactionnel par fichier et **idempotent** :

- table `schema_migrations` (version + checksum) ;
- verrou consultatif PostgreSQL contre deux migrations concurrentes ;
- une transaction `BEGIN` / migration / `COMMIT` par fichier ;
- checksum vérifié : une migration déjà appliquée ne doit jamais être modifiée ;
- aucun `.env` lu ; `DATABASE_URL` doit être fournie par l'environnement.

Commande de release Railway (à exécuter comme pre-deploy command dans le
dashboard, ou manuellement depuis un shell Railway) :

```bash
MIGRATE_ALLOW_REMOTE=1 npm run migrate
```

`MIGRATE_ALLOW_REMOTE=1` est nécessaire parce que la base Railway n'est pas
`localhost` ; sans lui, le CLI refuse volontairement la cible. Vérifications :

```bash
MIGRATE_ALLOW_REMOTE=1 npm run migrate:status
MIGRATE_ALLOW_REMOTE=1 npm run migrate -- --dry-run
```

**Le serveur applique aussi les migrations au démarrage** (`dbReady` avant
`app.listen`). La commande de release est donc un contrôle explicite, pas une
dépendance : si elle est oubliée, le boot les applique. En cas d'échec, le
process sort et Railway ne route pas vers l'instance.

## 8. Ordre de déploiement

1. Base PostgreSQL Railway créée et sauvegardée.
2. Variables API posées (`DATABASE_URL`, `JWT_SECRET`, `CORS_ORIGIN`, etc.).
3. Migrations appliquées (release command) ou laissées au boot.
4. API déployée ; `/api/health` et `/api/health/ready` verts.
5. Front Vercel construit avec `VITE_API_URL` correct.
6. Domaine Vercel ajouté à `CORS_ORIGIN`, puis redéploiement API si la valeur a
   changé (CORS est lu au démarrage).
7. Smoke authentifié (section 10).
8. Checklist go-live (section 9).
9. **Retirer le proxy TCP public PostgreSQL** une fois les migrations appliquées
   et le smoke vert : `railway tcp-proxy delete <id> --service Postgres`. L'API
   continue d'utiliser `postgres.railway.internal` (réseau privé). Pour une
   migration ou une sauvegarde locale ultérieure, ouvrir un tunnel SSH
   (`railway connect Postgres --ssh`) ou réactiver temporairement le proxy,
   puis le retirer à nouveau.

## 9. Checklist go-live

- [ ] `GET /api/health` → 200, `checks.db.ok = true`.
- [ ] `GET /api/health/live` → 200 sans toucher la base.
- [ ] `GET /api/health/ready` → 200 (ou `degraded` si les workers ne sont pas
      encore démarrés).
- [ ] Connexion admin réelle via `/api/auth/login`, puis un appel API
      authentifié (ex. `/api/contacts?limit=1`).
- [ ] Route API inconnue → **404 JSON** `{"error":"Route introuvable"}` (pas
      `index.html`).
- [ ] Route front inconnue → `index.html` (fallback SPA).
- [ ] Préflight CORS depuis le domaine Vercel → `Access-Control-Allow-Origin`
      attendu.
- [ ] `DEV_SEED_TOKEN` absent : `/api/dev/seed-demo` → 404.
- [ ] `JWT_SECRET` aléatoire, >= 32 caractères, absent des logs et du dépôt.
- [ ] `SMTP_*` renseigné si les e-mails sont attendus ; sinon accepter que
      l'outbox reste `pending`.
- [ ] Sauvegarde PostgreSQL planifiée et restauration testée.
- [ ] `test-results/`, `.env`, dumps, logs et archives absents du dépôt.
- [ ] Formation V2 : les 3 programmes sont en `draft`, aucun n'est visible par
      l'agent ; la publication est **manuelle** dans `/admin/formation`
      (revue + marchés + `confirm`).
- [ ] Surveillance : logs Railway, `/api/admin/observability`, `/api/health`.

## 10. Smoke production

Sonde non authentifiée :

```bash
API_URL='https://<api>.up.railway.app/api' node scripts/smoke.mjs
```

Le script exige aussi `CRM_EMAIL` / `CRM_PASSWORD` (ou `CRM_TOKEN`) pour les
routes authentifiées. Il refuse les réponses HTML, ce qui détecte le fallback
SPA sur une route API manquante.

Smoke local production complet (port 3003) :

```bash
curl -fsS http://localhost:3003/api/health
curl -fsS -o /dev/null -w '%{http_code}\n' http://localhost:3003/login
curl -fsS -X POST http://localhost:3003/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"email":"admin@crm.com","password":"admin123"}'
curl -fsS http://localhost:3003/api/contacts?limit=1 \
  -H "Authorization: Bearer <token>"
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' \
  http://localhost:3003/api/route-inexistante
curl -s -o /dev/null -w '%{http_code} %{content_type}\n' \
  http://localhost:3003/route-front-inconnue
```

## 11. Rollback

| Couche | Procédure |
| --- | --- |
| Front Vercel | Rollback instantané vers le déploiement précédent depuis Vercel. |
| API Railway | Redeploy de l'image/commit précédent. Les variables ne sont pas modifiées. |
| Base | Les migrations sont **forward-only** : il n'y a pas de `migrate down`. Restaurer une sauvegarde (`npm run restore:db` ou snapshot Railway) si une migration destructive est en cause. |
| Sessions | Changer `JWT_SECRET` invalide tous les jetons (sessions et flux) : à réserver à un incident de sécurité. |
| Rate limit | Un redémarrage remet les compteurs mémoire à zéro ; ce n'est pas un rollback. |

Après un rollback API, vérifier `/api/health` et une route métier authentifiée :
un ancien binaire peut ne pas connaître une migration déjà appliquée par le
nouveau (les migrations sont additives dans ce dépôt, mais le vérifier).

## 12. Limites connues

1. **Mono-instance fonctionnelle** : `numReplicas: 1`. Le SSE, le bus mémoire,
   les workers et le rate limit en mémoire ne se partagent pas entre répliques.
   Passer à plusieurs répliques exige Redis (rate limit) et `EVENT_BUS=pg` +
   une réflexion sur les workers (éviter les doublons).
2. **Rate limit en mémoire** : 900 requêtes / 15 min **par utilisateur authentifié**
   (empreinte du Bearer), 20 / 15 min par (IP, e-mail), et un quota dédié de
   300 / 15 min / IP pour les sondes DB `/api/health` et `/api/health/ready`.
   Les 429 portent `scope: "global"` (budget toutes-routes) ou `scope: "route"`
   (quota ciblé) : seul le premier doit mettre les pollings du front en pause.
   Les compteurs sont perdus au redémarrage et ne sont pas partagés. Le quota
   reste par client tant que `trust proxy` reste à 1 et que Railway est le seul
   proxy ; l'empreinte de session protège de toute façon les postes derrière un
   même NAT.
3. **Uploads éphémères** : sans volume Railway monté sur `UPLOAD_DIR`, les
   fichiers d'import disparaissent au redémarrage.
4. **Academy / Formation V2** : les 3 programmes sont importés en `draft` ;
   aucun agent ne les voit. La publication est manuelle et gardée par la revue
   et la matrice des marchés (`/admin/formation`). Ne pas promettre l'Academy
   en go-live sans cette étape.
5. **E-mails silencieux** : sans `SMTP_HOST`, l'outbox reste `pending` et
   l'application semble saine. Vérifier `/api/admin/outbox`.
6. **Sauvegardes et pièces jointes chat** : en mode `db`, `npm run backup:db`
   couvre `chat_attachments` **octets compris** (voir §13.5). En mode `s3`, le
   dump ne contient que les **métadonnées** ; le bucket doit être sauvegardé
   séparément (versioning + export/réplication). Une base restaurée sans le
   bucket donne des pièces illisibles (`404`/`503`). Les snapshots Railway
   restent la protection de référence pour la base.
7. **`/api/health` dépend de la base** : c'est voulu (un déploiement ne doit pas
   être déclaré sain sans base), mais une panne DB rend le healthcheck Railway
   rouge. Utiliser `/api/health/live` pour distinguer « process mort » de
   « base indisponible ».
8. **`vercel.json` réécrit `/api` en HTML** : sans `VITE_API_URL`, le front
   appelle Vercel et reçoit `index.html` en 200. Toujours vérifier le build
   Vercel.
9. **Migrations au boot** : un démarrage à froid peut être plus long que
   `healthcheckTimeout` sur une très grosse migration. La commande de release
   permet de les sortir du chemin critique.
10. **Documentation existante** : `docs/runbook-admin.md` reste utile pour
    l'exploitation, mais certaines sections précèdent ce durcissement
    (notamment le repli `JWT_SECRET` et l'ancien `railway.json`). Ce document-ci
    fait foi pour le déploiement.

## 13. Pièces jointes chat — base par défaut, S3/R2 optionnel

Depuis le **Lot 4d** (migration `0043_chat_lot4d.sql`), le chat accepte trois
familles de pièces jointes :

| Famille | Formats décidés par signature | Taille maximale |
|---|---|---|
| Image | JPEG, PNG, WebP | **2 Mio** |
| Audio (note vocale) | WebM, MP4/M4A, OGG | **2 Mio** |
| Document | PDF (`%PDF-`), ZIP (`PK\x03\x04`, `PK\x05\x06`, `PK\x07\x08`) | **10 Mio** |

GIF, SVG, HTML, XML, exécutables et tout autre format sont refusés en **415
`unsupported_attachment_type`**, même si le `Content-Type` ou l'extension
prétendent le contraire. Le nom est nettoyé (basename, contrôles retirés,
120 caractères max). Un message porte **1 à 3 pièces jointes**.

### 13.1 Deux drivers, une seule table

`chat_attachments` reste l'unique table de métadonnées. `0043` ajoute
`storage_driver`, `storage_key`, `sha256`, `kind`, rend `data` nullable et
ajoute les contraintes de cohérence et d'unicité de clé. État du dépôt après
`0043` : **44 migrations**, **84 tables** (aucune table nouvelle).

| Point | Driver `db` (défaut) | Driver `s3` |
|---|---|---|
| Octets | `chat_attachments.data BYTEA` | Bucket privé compatible S3/R2/MinIO |
| Métadonnées | ligne complète | `storage_key`, `sha256`, `size`, `mime`, `kind` |
| Dépendance | PostgreSQL seule | Bucket + identifiants + endpoint |
| URL publique | Aucune | **Aucune** (aucune URL présignée, aucune ACL publique) |
| Sélection | `CHAT_STORAGE_DRIVER=db` | `CHAT_STORAGE_DRIVER=s3` |

Règles de routage :

- `CHAT_STORAGE_DRIVER` décide des **nouveaux** uploads ;
- la lecture et la suppression suivent le `storage_driver` **de la ligne** : des
  lignes `db` historiques et des objets `s3` peuvent cohabiter sans migration
  de données ;
- si `s3` est demandé sans endpoint/bucket/identifiants, un avertissement est
  journalisé au premier usage et les nouveaux uploads retombent sur `db` ;
- une panne S3 **ne bascule jamais silencieusement sur la base** : elle remonte
  `503 attachment_storage_unavailable`, car une ligne `s3` n'a pas d'octets en
  base.

### 13.2 Mise en place Cloudflare R2 (recommandé)

1. Créer un bucket **privé** (aucun accès public, aucun domaine custom).
2. Créer un token API limité à ce bucket, avec lecture/écriture d'objets.
3. Renseigner côté API Railway :

```text
CHAT_STORAGE_DRIVER=s3
CHAT_S3_ENDPOINT=https://<ACCOUNT_ID>.r2.cloudflarestorage.com
CHAT_S3_BUCKET=<bucket>
CHAT_S3_REGION=auto
CHAT_S3_ACCESS_KEY_ID=<token-id>
CHAT_S3_SECRET_ACCESS_KEY=<secret>
CHAT_S3_FORCE_PATH_STYLE=true
CHAT_S3_PREFIX=chat
```

4. Redémarrer l'API et vérifier qu'un upload PDF/ZIP crée une ligne
   `storage_driver='s3'`, `data IS NULL`, avec une clé
   `chat/<channelId>/<uuid>`.
5. **Activer le versioning du bucket** avant la mise en service (voir §13.5).

AWS S3 classique : endpoint de la région, `CHAT_S3_FORCE_PATH_STYLE=false` si le
bucket est virtual-hosted. MinIO : endpoint interne + `FORCE_PATH_STYLE=true`.
Aucune règle CORS n'est nécessaire : les octets transitent par l'API, jamais
directement par le navigateur.

### 13.3 Quota, service et en-têtes

- **Quota** : **50 Mio glissants sur 24 h par uploader**, tous canaux et types
  confondus (`CHAT_ATTACHMENT_QUOTA_BYTES` / `_WINDOW_HOURS`). Les uploads non
  rattachés comptent jusqu'à leur purge. Dépassement : **429
  `attachment_quota_exceeded`** avec `Retry-After`.
- **Service** : `GET /api/chat/attachments/:id`, authentifié, accès au canal
  revérifié à chaque lecture. En S3, le serveur signe un `GET` et **pipe** le
  corps ; aucune URL présignée ne part vers le client.
- **En-têtes** : `Content-Type` issu de la signature binaire, `Content-Length`,
  `Content-Disposition: inline` pour image/audio et **`attachment`** pour un
  document, `filename*` UTF-8, `X-Content-Type-Options: nosniff`,
  `Content-Security-Policy: default-src 'none'`, `Cache-Control: private,
  no-store`.
- **Upload** : `memoryStorage`, aucun fichier temporaire sur le disque de l'API.
  Multer applique le plafond dur de 10 Mio avant la lecture complète ; le
  service revalide la signature puis la borne du type réel.

### 13.4 Cycle de vie, purge et suppression de compte

- **Upload orphelin** : ligne `message_id IS NULL`, lisible par son seul
  uploader. La purge `purgeOrphanChatAttachments` supprime les orphelins de plus
  de **24 h** toutes les **6 h**, par lots bornés, et supprime l'objet S3
  **après** le `DELETE` SQL. Une panne S3 est comptée/loggée sans annuler la
  purge.
- **Tombstone de message** : la suppression d'un message supprime les lignes
  `chat_attachments` et les objets S3 associés en best-effort ; le corps et les
  mentions sont vidés.
- **Purge d'un compte** (`POST /api/auth/users/:id/purge`) : les clés S3 des
  pièces jointes dont l'utilisateur est **uploader** sont collectées **dans la
  transaction, avant** `DELETE users` (sinon le CASCADE les ferait disparaître
  sans supprimer les objets). Après commit, les objets sont supprimés en
  best-effort. Un échec est journalisé avec un code, **jamais la clé ni le
  contenu**, et ne change pas la réponse. Les pièces restent lisibles par le
  canal si un autre utilisateur les a uploadées.
- **Ne jamais supprimer une ligne `chat_attachments` en SQL** sans passer par
  la purge applicative : la ligne partie, la clé S3 est perdue.

### 13.5 Sauvegardes : le dump PostgreSQL ne suffit plus en S3

- En mode `db`, `npm run backup:db` couvre `chat_attachments` **octets
  compris** : le dump reste autosuffisant.
- En mode `s3`, le dump ne contient que les **métadonnées** (`storage_key`,
  `size`, etc.). Il ne contient **pas** les octets. Une restauration de la base
  seule donne des lignes pointant vers un bucket vide : lecture `404` ou `503`.
- **Sauvegarder le bucket séparément** (versioning R2/S3 + export ou
  réplication) et vérifier que la politique de rétention couvre la fenêtre de
  restauration. Le versioning est la protection de référence contre une
  suppression d'objet accidentelle.
- Après une restauration, vérifier la cohérence avec
  `scripts/reconcile-chat-storage.mjs` (§13.6) **avant** d'ouvrir l'application.
- Les snapshots PostgreSQL Railway restent utiles pour la base, mais ne
  remplacent pas la sauvegarde du bucket.

### 13.6 Réconciliation base ↔ bucket

```bash
# Dry-run par défaut : ne supprime rien, code 2 si anomalie.
node scripts/reconcile-chat-storage.mjs

# Sortie JSON pour supervision/CI.
node scripts/reconcile-chat-storage.mjs --json

# Supprimer UNIQUEMENT les objets sans ligne en base.
node scripts/reconcile-chat-storage.mjs --delete
```

Le script lit `chat_attachments.storage_key`, liste `CHAT_S3_PREFIX/` par
`ListObjectsV2` (aws4fetch), puis rapporte :

- **missing** : clé en base sans objet dans le bucket (métadonnée morte) ;
- **orphans** : objet dans le bucket sans ligne en base (purge interrompue,
  upload non commité, changement de préfixe).

`--delete` ne supprime que les orphelins ; une clé manquante n'est jamais
« réparée » automatiquement. Aucun secret n'est affiché. Codes de sortie :
**0** cohérent, **1** erreur de configuration/connexion/S3, **2** anomalies
restantes (ou orphelins en dry-run). À planifier après une restauration et
périodiquement en supervision.

### 13.7 Surveillance

```sql
SELECT storage_driver, COUNT(*) AS attachments,
       pg_size_pretty(COALESCE(SUM(size), 0)::bigint) AS logical_bytes
  FROM chat_attachments
 GROUP BY storage_driver;

SELECT COUNT(*) AS orphans
  FROM chat_attachments
 WHERE message_id IS NULL
   AND created_at < NOW() - INTERVAL '24 hours';
```

Surveiller aussi le nombre d'objets et l'espace du bucket, le taux de `429`
`attachment_quota_exceeded`, les erreurs `[chat]` de suppression d'objet et le
résultat de `reconcile-chat-storage` (missing/orphans).

### 13.8 Rollback

- Pas de `migrate down`. `0043` est additive : restaurer une sauvegarde ou
  publier une migration compensatoire.
- Pour revenir au stockage base : passer `CHAT_STORAGE_DRIVER=db`. Les lignes
  `s3` **restent lisibles** tant que les variables `CHAT_S3_*` sont présentes ;
  ne les retirer qu'après avoir servi/migré ces lignes.
- Revenir à l'API précédente laisse les colonnes `0043` inertes ; les anciens
  binaires ne comprennent pas `storage_key` mais continuent de lire les lignes
  `db`. Ne pas redémarrer un binaire antérieur au Lot 4d si des lignes `s3`
  existent et doivent être servies.
- Un rollback de bucket (versioning) restaure des objets ; il ne répare pas une
  ligne absente. Relancer ensuite la réconciliation.

### 13.9 Tests et checklist

```bash
npm run typecheck
npx vitest run tests/chat tests/db/migrations.pglite.test.ts tests/unit/migrations.test.ts tests/unit/schema.test.ts
npm run build
npx vitest run --config vitest.e2e.config.ts tests/e2e/chat.spec.ts
npm test
```

- [ ] Driver voulu (`db` ou `s3`) défini et redémarrage effectué.
- [ ] Bucket **privé**, versioning actif, sauvegarde du bucket planifiée.
- [ ] Upload PDF/ZIP : ligne `s3`, `data IS NULL`, clé sous `chat/`.
- [ ] Téléchargement d'un document : `Content-Disposition: attachment`.
- [ ] Image/audio : `inline`, `nosniff`, CSP `default-src 'none'`.
- [ ] HTML/SVG refusés en 415 ; image > 2 Mio et document > 10 Mio en 413.
- [ ] Quota 50 Mio/24 h : 429 avec `Retry-After`.
- [ ] Orphelin S3 purgé avec sa ligne après 24 h.
- [ ] Purge d'un compte : objets S3 supprimés, aucune clé dans les logs.
- [ ] `reconcile-chat-storage` en dry-run : code 0.
- [ ] Dump PostgreSQL + sauvegarde bucket testés sur une base de recette.
