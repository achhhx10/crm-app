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
| `TRAINING_GATE_CACHE_TTL_MS` | Non | valeur du code | Ajustement du cache des gates de formation legacy. |
| `TRAINING_GATE_V2_CACHE_TTL_MS` | Non | valeur du code | Ajustement du cache des gates Formation V2. |
| `MIGRATE_ALLOW_REMOTE` | Non | — | `1` uniquement pour la commande de release `npm run migrate` vers une base Railway (le CLI refuse tout hôte non local sans ce garde-fou). |
| `RAILWAY_ENVIRONMENT`, `DATABASE_PUBLIC_URL`, `BACKUP_DATABASE_URL`, `BACKUP_ROOT`, `BACKUP_KEEP`, `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE` | Non | — | Réservées aux scripts de sauvegarde/restauration, pas à l'API. |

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
6. **Sauvegardes et images chat** : `npm run backup:db` couvre toutes les
   tables USER du schéma public sauf `rep_presence`, **y compris
   `chat_attachments` et ses octets** (voir §13). Les dumps et restaurations
   grossissent donc avec les images ; surveiller l'espace de `BACKUP_ROOT` et
   la durée de restauration. Les snapshots Railway restent la protection de
   référence.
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

## 13. Pièces jointes chat — stockage PostgreSQL (`bytea`)

Le chat du Lot 2 accepte des images JPEG, PNG et WebP. **Aucun stockage objet
n'est utilisé** : les octets vivent dans PostgreSQL, colonne
`chat_attachments.data` (`BYTEA`). Le choix est assumé pour ce MVP mono-instance
et évite une dépendance S3/CDN, une URL publique et une politique de cycle de
vie séparée.

| Point | Règle |
|---|---|
| Stockage | `chat_attachments.data BYTEA`, dans la base `DATABASE_URL` |
| Stockage externe | **Aucun** : pas de S3, pas de disque local, pas de `UPLOAD_DIR` pour le chat. `UPLOAD_DIR` reste réservé aux imports |
| Taille par image | **2 Mio maximum** (multer + service + contrainte SQL `size BETWEEN 1 AND 2097152`) |
| Images par message | **3 maximum** ; 1 à 3 identifiants rattachés dans la transaction du message |
| Formats | JPEG, PNG, WebP, décidés par **magic bytes** ; GIF/SVG/HTML refusés en 415 |
| Upload | `memoryStorage` : aucun fichier temporaire sur le disque de l'API |
| Lecture | `GET /api/chat/attachments/:id`, authentifiée, avec contrôle du canal à chaque requête |
| URL publique | **Aucune**. Le front charge un blob avec le jeton (`fetch` + `URL.createObjectURL`) |

### 13.1 Impact base, sauvegardes et mémoire

- Une image de 2 Mio ajoute jusqu'à 2 Mio **logiques** à la base ; PostgreSQL
  TOASTe les grandes valeurs, mais `pg_dump`, les snapshots Railway et les
  restaurations transportent les octets. Trois images par message peuvent donc
  représenter jusqu'à 6 Mio logiques par message.
- Le script `npm run backup:db` couvre **toutes les tables USER** du schéma
  public sauf `rep_presence` : `chat_attachments` est inclus, octets compris.
  Vérifier l'espace de `BACKUP_ROOT` et le temps de restauration avant de
  généraliser les images.
- Les snapshots PostgreSQL Railway restent la protection de référence ; le
  script de sauvegarde est le repli portable. Aucune sauvegarde ne doit être
  stockée sur le disque de l'API.
- L'upload passe par la mémoire du process : `2 Mio × uploads simultanés` de
  RAM temporaire. À une réplique et un usage interne, la limite reste faible ;
  ne pas augmenter 2 Mio sans revoir ce calcul.
- Un upload jamais rattaché (`message_id IS NULL`) reste en base : **aucune
  purge automatique n'existe aujourd'hui**. Surveiller les orphelins et la
  taille de la base ; le nettoyage est manuel et documenté dans
  `docs/operations.md` §21.5 et `docs/runbook-admin.md` §4.5.

### 13.2 Surveillance de la taille

```sql
SELECT pg_size_pretty(pg_total_relation_size('chat_attachments')) AS chat_attachments_size;
SELECT COUNT(*) AS images,
       pg_size_pretty(COALESCE(SUM(size), 0)::bigint) AS logical_bytes
  FROM chat_attachments;
SELECT COUNT(*) AS orphans FROM chat_attachments WHERE message_id IS NULL;
```

À surveiller dans le cockpit / les métriques Railway : taille totale de la base,
croissance hebdomadaire, espace du volume de sauvegarde, durée du dump. Une
croissance anormale sans activité chat est le symptôme d'orphelins ou d'un
usage détourné de l'upload.

### 13.3 Checklist go-live complémentaire

- [ ] `pg_total_relation_size('chat_attachments')` connu et enregistré comme
      référence avant mise en service.
- [ ] Sauvegarde `npm run backup:db` exécutée **après** la migration 0038 et
      restauration testée sur une base de recette (les octets doivent revenir).
- [ ] Alerte de taille de base / volume de backup définie.
- [ ] Aucune URL publique d'image ni règle `express.static` ajoutée au passage.
- [ ] Retirer le proxy TCP public PostgreSQL après les migrations (§8) : le
      service d'images passe par l'API, pas par la base exposée.
