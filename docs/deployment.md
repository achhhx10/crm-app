# Déploiement production — CRM

> Ce document décrit la cible **frontend Cloudflare Pages + API Railway +
> PostgreSQL Railway**. Il ne déclenche aucun déploiement, ne contient aucun
> secret et ne demande jamais de lire le `.env` de production. Les valeurs
> sensibles se saisissent uniquement dans l'interface Railway / Cloudflare.

## 1. Verdict d'architecture

**Cloudflare ne peut pas héberger l'Express de ce dépôt en l'état.**

- `public/_redirects` + `public/_headers` configurent un front **statique
  Vite** : `npm run build`, sortie `dist/`, fallback SPA et en-têtes de
  sécurité. Il n'existe aucun point d'entrée serverless et aucune dépendance
  Cloudflare côté serveur.
- L'API a besoin d'un **process long-lived** : SSE `/api/stream`, workers
  `setInterval` (outbox, rappels, digest, expiration des claims, backup),
  migrations au démarrage, rate limit en mémoire et écriture d'uploads dans un
  répertoire local. Un déploiement serverless casserait le SSE, les workers,
  l'état mémoire et le système de fichiers, avec en plus des cold starts.
- La configuration actuelle est déjà cohérente avec une séparation :
  `.railwayignore` exclut `src`, `dist`, `index.html` et les configs Vite ;
  `server/index.ts` ne sert `dist/` que s'il est présent (mode same-origin).

**Décision : frontend Cloudflare Pages + API Railway + PostgreSQL Railway.**

Cloudflare Pages est retenu plutôt que Vercel Hobby : le plan gratuit
Cloudflare autorise un **usage commercial**, contrairement à Vercel Hobby.

```text
Navigateur
   │  HTTPS
   ├──────────────► Cloudflare Pages : React 19 / Vite 6 / PWA (statique)
   │                   VITE_API_URL = https://<api>.up.railway.app/api
   │
   └──────────────► Railway : Express 4 (port PORT ou 3001)
                       ├── PostgreSQL Railway (DATABASE_URL interne)
                       ├── workers in-process (1 réplique)
                       └── SSE /api/stream + polling /api/activity
```

Alternative « tout Railway » : possible uniquement en construisant le front
dans l'image (`npm run build`) et en retirant `src`/`dist` de `.railwayignore`.
Ce n'est **pas** la configuration actuelle ; la séparation Cloudflare/Railway
est celle qui est testée et documentée ici.

## 2. Prérequis

- Node.js **>= 20** (`package.json` → `engines`).
- Un dépôt Git suivi (branche `main` pour la version auditée).
- Un projet Railway avec le plugin **PostgreSQL**.
- Un projet **Cloudflare Pages** pour le front (nom du projet = préfixe du
  domaine `*.pages.dev` ; ici `app-aigency` → `app-aigency.pages.dev`).
- Ne jamais copier le `.env` local (il pointe vers la production) dans une
  image, un log ou un ticket.

## 3. Variables d'environnement

### 3.1 API Railway (exhaustif)

| Variable | Obligatoire | Défaut | Rôle / conséquence |
| --- | --- | --- | --- |
| `DATABASE_URL` | **Oui** | — | Connexion PostgreSQL. `server/config/env.ts` et `server/db/index.ts` sortent en `exit(1)` si elle manque. Sur Railway, référencer la variable du plugin Postgres (`${{Postgres.DATABASE_URL}}`). |
| `JWT_SECRET` | **Oui** | — | Signature des JWT de session (7 j) et de flux (10 min). Minimum 32 caractères ; les placeholders publiés, les commandes shell et les valeurs avec espace sont refusés. **Aucun repli** depuis le durcissement déploiement : le serveur refuse de démarrer. Générer avec `openssl rand -base64 64`. |
| `MFA_ENCRYPTION_KEY` | **Oui si MFA admin actif** | — | Clé AES-256-GCM qui chiffre les secrets TOTP au repos. Doit décoder **exactement 32 octets base64** (`openssl rand -base64 32`). Obligatoire en production quand `MFA_ENFORCE_ADMINS` est actif (défaut) : `server/config/env.ts` refuse le démarrage sinon. Une clé changée rend les secrets existants illisibles : réinitialiser le MFA des comptes avant toute rotation. |
| `MFA_ENFORCE_ADMINS` | Non | `true` en production | Force l'enrôlement TOTP des comptes `admin`. `false` est le seul moyen de désactiver la contrainte (déconseillé : les comptes déjà enrôlés continuent d'exiger leur code). |
| `NODE_ENV` | Recommandé | développement | Mettre `production` sur Railway. Le contrôle de `JWT_SECRET` ne dépend plus de cette variable, mais d'autres bibliothèques lisent `NODE_ENV` et la politique MFA par défaut en dépend. |
| `PORT` | Non | `3001` | Railway l'injecte automatiquement. Ne pas la fixer à 3001 dans Railway si la plateforme fournit déjà `PORT`. |
| `CORS_ORIGIN` | **Oui en front séparé** | `http://localhost:5173` | Allowlist CORS/CSP. Plusieurs origines séparées par des virgules : `https://app-aigency.pages.dev,https://preview.app-aigency.pages.dev`. Les espaces et le slash final sont normalisés. Sans le domaine du front, le navigateur bloque tous les appels. |
| `PUBLIC_APP_URL` | Non | première origine de `CORS_ORIGIN` | Base des liens envoyés par email (invitation, mot de passe). La définir explicitement en production pour que le lien ne dépende pas de l'ordre de `CORS_ORIGIN`. |
| `UPLOAD_DIR` | Non | `os.tmpdir()/crm-uploads` | Répertoire des imports. **Éphémère** sans volume Railway : les fichiers sont perdus au redémarrage. |
| `DEV_SEED_TOKEN` | Non | vide | **Laisser vide en production.** Tant qu'elle est absente, `/api/dev/*` répond 404. Si elle est posée, une session admin **et** l'en-tête `X-Dev-Token` sont exigés. |
| `SMTP_HOST` | Non | — | Active l'envoi d'e-mails. Absent : l'outbox reste `pending` avec « SMTP non configuré », sans erreur visible dans l'UI. |
| `SMTP_PORT` | Non | `587` | Port SMTP. |
| `SMTP_SECURE` | Non | `0` | `1` pour un relais TLS implicite (typiquement 465). |
| `SMTP_USER` / `SMTP_PASS` | Non | — | Authentification SMTP. Sans `SMTP_USER`, aucune authentification n'est envoyée. |
| `SMTP_FROM` | Non | `SMTP_USER`, sinon `crm@localhost` | Expéditeur. Un `@localhost` dégrade SPF/DMARC. |
| `SMTP_REPLY_TO` | Non | — | Adresse de réponse des e-mails transactionnels (reset de mot de passe, invitations, digest). Doit être une adresse valide ; une valeur invalide produit un WARNING au démarrage, jamais un exit. |
| `SMTP_REQUIRE_TLS` | Non | — | `1` pour exiger STARTTLS (utilisé par `scripts/test-smtp.mjs`). |
| `SMTP_TLS_MIN_VERSION` | Non | `TLSv1.2` | Version TLS minimale vérifiée par le script SMTP. |
| `OPS_HEALTH_TOKEN` | Non | — | Jeton partagé de `GET /api/health/ops` (`X-Ops-Token` ou `Authorization: Bearer`). Absent/blanc : la route répond **404** et ne se révèle pas. Générer avec `openssl rand -hex 32`. Voir `docs/observability.md`. |
| `OPS_BACKUP_S3_*` | Non | — | Sonde S3 optionnelle de `/api/health/ops` : `ENDPOINT`, `BUCKET`, `ACCESS_KEY_ID`, `SECRET_ACCESS_KEY`, `SESSION_TOKEN`, `REGION`, `FORCE_PATH_STYLE`, `PROBE_KEY`. Configuration incomplète = `degraded`, jamais `critical` à elle seule. |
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
| `MIGRATION_DATABASE_URL` | Non | `DATABASE_URL` | Connexion du rôle **DDL** (`crm_migrator`) utilisée par `npm run migrate` et par les migrations au boot. Prioritaire sur `DATABASE_URL`. Voir §16. |
| `MIGRATE_ON_START` | Non | `true` | **Laisser à `true` en production** : le boot applique les migrations avec `MIGRATION_DATABASE_URL` avant d'écouter. `false` délègue TOUT le DDL à une commande de release ; seule la valeur exacte `false` (insensible à la casse) le désactive. Le boot sort si une migration échoue, donc Railway ne route pas vers une instance au schéma incomplet. |
| `MIGRATE_ALLOW_REMOTE` | Non | — | `1` uniquement pour la commande de release `npm run migrate` vers une base Railway (le CLI refuse tout hôte non local sans ce garde-fou). |
| `RAILWAY_ENVIRONMENT`, `DATABASE_PUBLIC_URL`, `BACKUP_DATABASE_URL`, `BACKUP_ROOT`, `BACKUP_KEEP`, `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE` | Non | — | Réservées aux scripts de sauvegarde/restauration, pas à l'API. |
| `BACKUP_S3_*`, `BACKUP_ENCRYPTION_KEY`, `BACKUP_ENCRYPTION_KEY_ID`, `BACKUP_RETENTION_DAYS`, `BACKUP_HEARTBEAT_URL` | Non | — | Archive chiffrée hors site (`scripts/backup-offsite.mjs`). `BACKUP_ENCRYPTION_KEY` est une clé AES-256 base64 de 32 octets ; ne jamais la perdre, sinon l'archive est irrestaurable. Voir §15. |

Un modèle **sans secret** est versionné à la racine : `.env.example`. Il couvre
le socle (`DATABASE_URL`, `JWT_SECRET`, `CORS_ORIGIN`, `PUBLIC_APP_URL`), les
migrations (`MIGRATION_DATABASE_URL`, `MIGRATE_ON_START`), la MFA
(`MFA_ENCRYPTION_KEY`, `MFA_ENFORCE_ADMINS`), les opérations
(`OPS_HEALTH_TOKEN`, `OPS_BACKUP_S3_*`), le SMTP (dont `SMTP_REPLY_TO`), les
sauvegardes (`BACKUP_*`), puis `CHAT_STORAGE_DRIVER`, les variables `CHAT_S3_*`
et les deux bornes de quota. Copier ce fichier vers `.env` en local, puis
remplacer les valeurs ; en production, saisir les secrets dans le dashboard
Railway.

### 3.2 Frontend Cloudflare Pages

| Variable | Obligatoire | Rôle |
| --- | --- | --- |
| `VITE_API_URL` | **Oui** en front séparé | Base de l'API lue **au build** : `https://<api>.up.railway.app/api`. Sans elle, le front appelle `/api` sur Pages et reçoit `index.html` (200 HTML) au lieu du JSON. Elle n'est pas lue à l'exécution : il faut **rebuild + redéployer** après un changement. |

### 3.3 Validation au démarrage

`server/config/env.ts` est importé en premier par `server/index.ts`. En dehors
de `NODE_ENV=test`, il vérifie :

- `DATABASE_URL` et `JWT_SECRET` : absents → **exit(1)** immédiat ;
- `MFA_ENCRYPTION_KEY` : **exit(1)** en production quand `MFA_ENFORCE_ADMINS`
  est actif (défaut) ; une clé présente mais qui ne décode pas 32 octets base64
  est également refusée. Hors de ce cas, une clé invalide produit seulement un
  WARNING (le MFA serait indisponible, pas le reste de l'API) ;
- `OPS_HEALTH_TOKEN`, `SMTP_REPLY_TO`, `MIGRATION_DATABASE_URL`,
  `MIGRATE_ON_START`, `PUBLIC_APP_URL` : optionnels ; une valeur douteuse
  produit un WARNING nommant la conséquence (route ops fermée, e-mails sans
  reply-to, migrations au boot non désactivées, liens de reset vers
  `localhost:5173`).

`server/utils/jwt.ts` refuse ensuite les secrets faibles ou copiés d'un
exemple. Aucun secret n'est journalisé.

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
Publier le front est le travail de Cloudflare Pages.

## 5. Procédure Railway (API)

1. **Créer le projet** et ajouter le plugin PostgreSQL.
2. **Créer le service API** depuis le dépôt, racine du dépôt, branche de
   production (`v2`).
3. **Vérifier le build** : Nixpacks, `npm ci`, `buildCommand` no-op. Les logs de
   build ne doivent pas contenir d'échec `vite build`.
4. **Définir les variables** de la section 3.1. Pour `DATABASE_URL`, référencer
   la variable interne du plugin Postgres. Ne pas coller le DSN public.
5. **Définir `CORS_ORIGIN`** avec l'URL Cloudflare Pages de production (et les
   previews seulement si elles doivent appeler l'API).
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

## 6. Procédure Cloudflare Pages (front)

**Auto-deploy GitHub (actif)** : le dépôt `achhhx10/crm-app` est connecté au
projet Pages. Chaque push sur `main` déclenche `npm run build` puis publie
`dist/`. Réglages du projet :

- build command `npm run build`, output `dist`, root `/` ;
- `VITE_API_URL=https://crm-app-production-f268.up.railway.app/api` en
  production **et** en preview ;
- `PUPPETEER_SKIP_DOWNLOAD=true` (évite ~200 Mo de Chromium au build).

Un build Cloudflare prend ~1 min. Vérifier le statut dans le dashboard ou via
l'API Pages. Les previews (`<hash>.app-aigency.pages.dev`) ne sont pas dans
`CORS_ORIGIN` : elles s'affichent mais les appels API sont bloqués.

**Déploiement manuel (secours)** : si le build Git échoue, on peut republier un
artefact local avec les commandes ci-dessous. C'est aussi la voie à utiliser
pour publier un commit qui n'est pas sur `main`.

1. Créer le projet Pages (une seule fois, `--force` obligatoire) :
   ```bash
   npx wrangler pages project create app-aigency --production-branch main --force
   ```
2. Construire avec l'URL d'API **au moment du build** (valeur figée dans le
   bundle par Vite) :
   ```bash
   VITE_API_URL=https://<api>.up.railway.app/api npm run build
   ```
3. Déployer `dist/` :
   ```bash
   npx wrangler pages deploy dist --project-name app-aigency --commit-dirty=true
   ```
4. Ajouter `https://app-aigency.pages.dev` dans `CORS_ORIGIN` côté Railway,
   puis redéployer l'API (CORS est lu au démarrage).
5. `public/_redirects` réécrit toutes les routes vers `index.html` (200) pour
   le routing React. Conséquence : une requête `/api/...` partie sur Pages
   renvoie du HTML avec un statut 200, pas une erreur JSON. C'est le symptôme
   d'un `VITE_API_URL` absent ou mal orthographié.
6. `public/_headers` porte la CSP, HSTS, `X-Frame-Options`, `Referrer-Policy`,
   `Permissions-Policy`, COOP/CORP, ainsi que le cache (`/sw.js` et
   `/index.html` en `no-cache`, `/assets/*` en `immutable`).

> **Piège wrangler 4.x** : `wrangler pages project create` sans `--force`
> délègue à Cloudflare Workers, tente d'enregistrer un sous-domaine
> `workers.dev` et peut **réécrire `vite.config.ts` / `package.json`**
> (ajout de `@cloudflare/vite-plugin`, scripts `deploy`/`preview`,
> `wrangler.jsonc`). Ce projet est un site statique : utiliser `--force` à la
> **création** du projet uniquement, puis vérifier `git status` avant de
> commiter. Un `wrangler.jsonc` ou un plugin Cloudflare ajouté
> automatiquement doit être supprimé.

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
2. Rôles PostgreSQL préparés (`crm_app` / `crm_migrator`, §16) et variables API
   posées (`DATABASE_URL`, `JWT_SECRET`, `MFA_ENCRYPTION_KEY`, `CORS_ORIGIN`,
   `PUBLIC_APP_URL`, `SMTP_*`, `OPS_HEALTH_TOKEN`, etc.).
3. Migrations appliquées au boot avec `MIGRATE_ON_START=true` et
   `MIGRATION_DATABASE_URL` (`crm_migrator`). `railway.json` déclare aussi
   `preDeployCommand`, mais le boot reste la garantie : le process sort si une
   migration échoue, avant d'écouter.
4. API déployée ; `/api/health` et `/api/health/ready` verts.
5. Front Cloudflare Pages construit avec `VITE_API_URL` correct.
6. Domaine Pages ajouté à `CORS_ORIGIN`, puis redéploiement API si la valeur a
   changé (CORS est lu au démarrage).
7. Enrôlement MFA de l'admin réel, test du reset de mot de passe, smoke
   authentifié (section 10).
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
- [ ] Préflight CORS depuis le domaine Cloudflare Pages → `Access-Control-Allow-Origin`
      attendu.
- [ ] `DEV_SEED_TOKEN` absent : `/api/dev/seed-demo` → 404.
- [ ] `JWT_SECRET` aléatoire, >= 32 caractères, absent des logs et du dépôt.
- [ ] `SMTP_*` renseigné si les e-mails sont attendus ; sinon accepter que
      l'outbox reste `pending`. `SMTP_REPLY_TO` valide et domaine avec
      SPF/DKIM/DMARC.
- [ ] `MFA_ENCRYPTION_KEY` de 32 octets base64 posée ; admin de production
      enrôlé (QR + code), codes de récupération conservés hors ligne.
- [ ] `GET /api/auth/password/forgot` répond 202 pour une adresse active et
      l'e-mail arrive ; le lien ouvre `/reset-password/<jeton>` et le nouveau
      mot de passe fonctionne. Aucun jeton dans les logs.
- [ ] `GET /api/health/ops` répond 401 sans jeton et 200 avec
      `X-Ops-Token` (ou 404 si `OPS_HEALTH_TOKEN` est volontairement absent).
- [ ] Rôles `crm_app` / `crm_migrator` en place, `npm run verify:db-roles`
      vert, `MIGRATE_ON_START=true` et `MIGRATION_DATABASE_URL` en `crm_migrator`.
- [ ] Archive chiffrée hors site configurée et **exercice de restauration
      mensuel** vert (section 15).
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

**Admin avec MFA.** Quand `MFA_ENFORCE_ADMINS` est actif, `/auth/login` renvoie
un challenge (`mfaRequired`), jamais un jeton. Fournir :

```bash
# Code TOTP courant (30 s), saisi par l'opérateur :
CRM_MFA_CODE=123456 CRM_EMAIL=... CRM_PASSWORD=... node scripts/smoke.mjs

# Ou secret base32 : le script calcule le code localement, sans l'afficher :
CRM_TOTP_SECRET=JBSWY3DPEHPK3PXP CRM_EMAIL=... CRM_PASSWORD=... node scripts/smoke.mjs
```

Sans code ni secret, le script s'arrête avec un message explicite. Si
`enrollmentRequired` est vrai, l'admin doit d'abord s'enrôler dans l'interface.
Aucun ticket MFA, code ou secret n'est imprimé.

**Smoke non-admin.** Le rôle est lu via `/auth/me` ; un compte agent/manager
ignore les contrôles `adminOnly` (le script affiche `ignoré : smoke non-admin`).
Forcer le mode avec `CRM_SMOKE_NON_ADMIN=1`. C'est le chemin recommandé quand
l'admin n'a pas de téléphone disponible : créer un compte agent de smoke, puis
le désactiver après l'opération.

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
| Front Cloudflare Pages | Dans le dashboard Pages, sélectionner un déploiement réussi antérieur et **Retry deployment** ; ou `git revert` + push (le build Git republie `main`). Le déploiement Vercel n'existe plus : il n'y a pas de repli hors Pages. |
| API Railway | Redeploy de l'image/commit précédent. Les variables ne sont pas modifiées. |
| Base | Les migrations sont **forward-only** : il n'y a pas de `migrate down`. Restaurer une sauvegarde (`npm run restore:db` ou snapshot Railway) si une migration destructive est en cause. |
| Rôles PostgreSQL | Remettre temporairement l'ancien `DATABASE_URL` (rôle historique propriétaire) et redémarrer ; les GRANT de `crm_app` restent en place. Revenir au cutover dès que possible, puis rejouer `scripts/db-roles.mjs` et `scripts/verify-db-roles.mjs` (§16). |
| MFA | `MFA_ENCRYPTION_KEY` ne se « rollback » pas : une clé différente rend les secrets TOTP existants illisibles. Revenir à l'ancienne clé (si conservée) ou réinitialiser le MFA des comptes. `MFA_ENFORCE_ADMINS=false` ne retire PAS l'exigence de code aux comptes déjà enrôlés. |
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
   Quotas ciblés : MFA **10 / 15 min** (utilisateur ou IP), forgot **5 / 15 min**
   (IP + e-mail), reset **10 / 15 min** (IP + empreinte de jeton), login
   **20 / 15 min** (IP + e-mail), refresh **60 / 15 min**.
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
8. **`_redirects` réécrit `/api` en HTML** : sans `VITE_API_URL`, le front
   appelle Cloudflare Pages et reçoit `index.html` en 200. Toujours vérifier le
   build Cloudflare.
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
les migrations `0044_mfa`, `0045_password_reset` et `0046_ops_backup_runs` :
**47 migrations**, **88 tables** (les trois dernières ajoutent `user_totp`,
`user_recovery_codes`, `password_reset_tokens` et `ops_backup_runs`).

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

## 14. Authentification forte (2FA) des administrateurs

### 14.1 Politique

`MFA_ENFORCE_ADMINS` vaut **true par défaut en production**. Un compte `admin`
sans lignes `user_totp.enabled_at` reçoit, après un mot de passe correct, un
challenge `{ mfaRequired: true, enrollmentRequired: true, mfaToken }` et **aucun
jeton de session**. Un compte déjà enrôlé reçoit un challenge
`enrollmentRequired: false`. Le middleware global refuse ensuite toute session
`admin` sans `amr: ['totp']` (`401 mfa_enrollment_required` ou `401
mfa_required`) : le mot de passe seul n'ouvre plus l'API.

`MFA_ENCRYPTION_KEY` (32 octets base64) chiffre les secrets TOTP en AES-256-GCM,
avec l'AAD `user-totp:<userId>` : recopier la ligne d'un autre compte ne permet
pas de déchiffrer son secret. La clé est lue à chaque usage, jamais journalisée.
**La changer sans réinitialiser les comptes rend les secrets existants
illisibles** ; conserver l'ancienne clé le temps d'une rotation planifiée ou
réinitialiser le MFA de tous les comptes.

### 14.2 Enrôlement, connexion, récupération

| Étape | Endpoint | Détail |
| --- | --- | --- |
| Enrôlement — démarrage | `POST /api/auth/mfa/enroll/start` | Ticket `mfa_enroll` ou session ; renvoie `secret`, `otpauthUri`, `qrDataUrl`. Le secret reste `pending` jusqu'à confirmation. |
| Enrôlement — confirmation | `POST /api/auth/mfa/enroll/confirm` | Code TOTP à 6 chiffres ; active le MFA, renvoie **une seule fois** 10 codes de récupération et une session `amr: ['totp']`. |
| Connexion — second facteur | `POST /api/auth/mfa/verify` | `{ mfaToken, code }` ou `{ mfaToken, code, method: 'recovery' }`. Aucun jeton de session avant validation. |
| État | `GET/POST /api/auth/mfa/status` | Session complète ; ne révèle que l'état du compte. |
| Désactivation | `POST /api/auth/mfa/disable` | Mot de passe **et** code exigés. Refusée pour un admin tant que `MFA_ENFORCE_ADMINS` est actif. |
| Codes de secours | `POST /api/auth/mfa/recovery-codes/regenerate` | Remplace les 10 codes ; les anciens sont invalidés. |
| Reset admin | `POST /api/auth/users/:id/mfa/reset` | `confirm: true` ; supprime secret + codes, incrémente `token_version` (toutes les sessions de la cible tombent) et journalise. |

Les routes MFA sont limitées à **10 requêtes / 15 min** (clé utilisateur quand
il est identifiable, sinon IP). Le service ajoute un verrouillage métier de
**5 échecs / 15 min** par compte, avec `Retry-After`. `/mfa/verify` et
`/mfa/enroll/*` sont des portes « bootstrap » : elles s'authentifient par
ticket ou session dans `middleware/auth.ts` et **ne figurent pas** dans la liste
publique de `middleware/globalAuth.ts`.

### 14.3 Perte de téléphone et procédures d'urgence

1. Utiliser un **code de récupération** à usage unique sur l'écran de
   vérification (`method: 'recovery'`), puis régénérer les codes.
2. Sinon, un **autre admin** exécute `POST /api/auth/users/:id/mfa/reset` avec
   `confirm: true` ; la cible se reconnecte et se ré-enrôle.
3. Si le **seul admin** a perdu téléphone et codes, aucune route applicative ne
   peut le débloquer : intervention DBA exceptionnelle, avec sauvegarde et
   journal. Supprimer la ligne `user_totp` (et `user_recovery_codes`) de ce
   compte puis incrémenter `users.token_version` ; l'admin se reconnecte et
   s'enrôle à nouveau. Ne jamais désactiver `MFA_ENFORCE_ADMINS` en espérant
   contourner un compte déjà enrôlé : la barrière reste active.

## 15. Réinitialisation de mot de passe et SMTP

### 15.1 Parcours

- `POST /api/auth/password/forgot` — **public**. Répond toujours `202` avec le
  même message, que le compte existe, soit inconnu ou désactivé : aucun oracle
  d'existence. Une adresse malformée répond `400 Email invalide`. Seul un compte
  actif reçoit un e-mail.
- `POST /api/auth/password/reset` — **public**. `{ token, password }` ; mot de
  passe ≥ 8 caractères. Succès `{ success: true }`, aucune donnée de compte.
- Le jeton fait 32 octets aléatoires (base64url), vit **60 minutes**, est à
  usage unique. La base ne stocke que son **SHA-256** ; un dump ne permet pas de
  rejouer un lien. Une nouvelle demande invalide les jetons encore actifs du
  compte.
- La consommation incrémente `token_version` : **toutes les sessions existantes
  sont révoquées**. Le lien utilise `PUBLIC_APP_URL` (jamais une valeur non
  http(s)) et pointe vers `/reset-password/<jeton>`.

Les deux routes sont limitées à **5 / 15 min par IP + e-mail** (forgot) et
**10 / 15 min par IP + empreinte du jeton** (reset). Elles sont les seules
routes `/api/auth` ajoutées à la liste publique exacte de
`middleware/globalAuth.ts` ; `/api/auth/refresh` reste protégé.

### 15.2 SMTP et délivrabilité

Sans `SMTP_HOST`, l'outbox reste `pending` et `/api/health/ops` le signale
(`smtpConfigured: false`). Renseigner `SMTP_HOST`, `SMTP_PORT`,
`SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM` et `SMTP_REPLY_TO`. Le
drain est tenté après le commit de la demande, en best-effort : un SMTP lent ne
fait jamais échouer la réponse HTTP, et le worker reprend les lignes bloquées.

Checklist délivrabilité : SPF, DKIM et DMARC sur le domaine de `SMTP_FROM` ;
`SMTP_FROM` sur un domaine vérifié chez le fournisseur (Brevo, Resend, etc.) ;
`SMTP_REPLY_TO` surveillé. Tester avec :

```bash
SMTP_TO=... node scripts/test-smtp.mjs
```

Les corps des e-mails de reset sont **masqués** dans `GET /api/admin/outbox` :
un admin ne peut pas rejouer un lien depuis la console. Ne jamais journaliser
le jeton ni le lien complet ; le script de smoke n'appelle que la validation
`400`, jamais une adresse réelle.

### 15.3 Ops health et Better Stack

`GET /api/health/ops` est la sonde d'exploitation complète (base, migrations,
workers, outbox, dernière sauvegarde, S3 optionnel). Elle est montée avec les
sondes avant `globalApiAuth` et porte son **propre jeton** :

- `OPS_HEALTH_TOKEN` absent/blanc → **404** `{"error":"not_found"}` ;
- jeton absent ou faux → **401**, sans toucher la base ;
- `X-Ops-Token: <jeton>` ou `Authorization: Bearer <jeton>` → diagnostic
  `200 ok/degraded` ou `503 critical`.

Générer le jeton avec `openssl rand -hex 32`. Ne jamais le mettre en query
string, ni dans un monitor public. Dans Better Stack : monitor HTTP toutes les
**60 s**, **2 confirmations** avant alerte, notification e-mail/Slack sur
`503`/timeout ; heartbeat de sauvegarde **24 h** avec marge de **2 h**. Le
diagnostic détaillé, les seuils et la status page sont décrits dans
`docs/observability.md`.

## 16. Sauvegardes, restauration et exercice mensuel

### 16.1 Dump local et restauration

```bash
npm run backup:db                         # backups/pg-<timestamp>/
npm run backup:check                      # cible, connexion, couverture
npm run restore:db -- backups/pg-... --dry-run
npm run restore:db -- backups/pg-... --yes
```

Le dump couvre toutes les tables USER du schéma `public` (une seule exclusion
documentée : `rep_presence`, état éphémère). `BACKUP_ROOT` et `BACKUP_KEEP`
règlent l'emplacement et la rétention locale. Une restauration réelle exige
`--yes` ; `--dry-run` vérifie sans écrire. Ne jamais viser la production avec
un exercice.

### 16.2 Archive chiffrée hors site

`scripts/backup-offsite.mjs` chiffre chaque fichier en AES-256-GCM
(`BACKUP_ENCRYPTION_KEY`, 32 octets base64) et téléverse via SigV4 vers S3/R2.
Le manifeste reste en clair (compteurs + SHA-256), les données ne quittent
jamais la machine en clair. Variables : `BACKUP_S3_ENDPOINT`, `_BUCKET`,
`_REGION`, `_ACCESS_KEY_ID`, `_SECRET_ACCESS_KEY`, `_SESSION_TOKEN`,
`_FORCE_PATH_STYLE`, `_PREFIX`, `BACKUP_ENCRYPTION_KEY_ID`,
`BACKUP_RETENTION_DAYS`, `BACKUP_HEARTBEAT_URL`.

- Activer le **versioning du bucket** et une rétention couvrant la fenêtre de
  restauration.
- `BACKUP_ENCRYPTION_KEY` perdue = archive irrestaurable. La conserver dans un
  coffre séparé, jamais dans le même dépôt que l'archive.
- Chaque sauvegarde écrit `ops_backup_runs` (`running` → `success`/`failed`) ;
  `/api/health/ops` passe `critical` si la dernière réussite a plus de 26 h.
- Heartbeat Better Stack : `BACKUP_HEARTBEAT_URL`.

### 16.3 Exercice de restauration mensuel

Le workflow GitHub **`.github/workflows/restore-drill.yml`** tourne le 1er de
chaque mois à 03:00 UTC. Il télécharge la dernière archive, la déchiffre,
vérifie chaque SHA-256, restaure dans un PostgreSQL 16 jetable
(`DRILL_DATABASE_URL`) et compare les comptes de lignes au manifeste. Tant que
la variable de dépôt `BACKUP_DRILL_ENABLED` n'est pas `true`, il reste en
`--dry-run` (vérification de l'archive seulement). Un lancement manuel permet
de forcer le dry-run via l'entrée `dry_run`.

Un échec de drill est un incident de sauvegarde : corriger avant de considérer
la fenêtre de restauration comme fiable.

## 17. Rôles PostgreSQL — cutover et rollback

Le dépôt distingue deux rôles (détail : `scripts/db-roles.mjs`,
`scripts/verify-db-roles.mjs`) :

| Rôle | Usage | Droits |
| --- | --- | --- |
| `crm_app` | `DATABASE_URL` de l'API | LOGIN NOSUPERUSER, CONNECT/USAGE sur `public`, SELECT/INSERT/UPDATE/DELETE sur les tables, USAGE/SELECT sur les séquences. Aucun CREATE, aucun TRUNCATE, `schema_migrations` en lecture seule. |
| `crm_migrator` | `MIGRATION_DATABASE_URL` et commande de release | LOGIN NOSUPERUSER, propriétaire des objets de `public`, CREATE sur le schéma et la base pour le DDL. Jamais utilisé par l'API en régime normal. |

Cutover sur une base existante :

```bash
# 1. sauvegarde vérifiée (section 16)
ADMIN_DATABASE_URL=postgresql://... \
CRM_APP_PASSWORD=... CRM_MIGRATOR_PASSWORD=... node scripts/db-roles.mjs

# 2. appliquer les migrations avec le rôle DDL
MIGRATION_DATABASE_URL=postgresql://crm_migrator:...@.../crm npm run migrate

# 3. rejouer les GRANT par défaut (tables créées depuis le premier passage)
ADMIN_DATABASE_URL=... CRM_APP_PASSWORD=... CRM_MIGRATOR_PASSWORD=... node scripts/db-roles.mjs

# 4. vérifier depuis la connexion applicative
DATABASE_URL=postgresql://crm_app:...@.../crm \
MIGRATION_DATABASE_URL=postgresql://crm_migrator:...@.../crm \
node scripts/verify-db-roles.mjs
```

Après le cutover : `DATABASE_URL` → `crm_app`, `MIGRATION_DATABASE_URL` →
`crm_migrator`, `MIGRATE_ON_START=true`. Le pool applicatif reste en `crm_app` ;
le pool de migration est séparé et utilise `crm_migrator` uniquement au boot.
`npm run typecheck` et la suite DB restent les mêmes.

Rollback : remettre temporairement l'ancien `DATABASE_URL` (rôle historique
propriétaire) et redémarrer. Les GRANT de `crm_app` restent en place ; rejouer
le cutover dès que possible. Un rollback de binaire antérieur à `0044` ne doit
pas être exposé à des lignes MFA/reset/backup qu'il ne comprend pas : restaurer
une sauvegarde ou publier un binaire compatible.

## 18. CI, audit des dépendances et migrations 47/88

### 18.1 Jobs GitHub Actions

`.github/workflows/ci.yml` exécute quatre jobs indépendants, tous en **npm**
(jamais pnpm) et sans jsdom :

| Job | Commande | Rôle |
| --- | --- | --- |
| `quality` | `npm run typecheck` puis `npm test` | Types + suite Vitest/PGlite complète. |
| `build` | `npm run build` avec `VITE_API_URL=https://example.invalid/api` | Build Vite, sans appel réseau. |
| `e2e` | `npm run test:e2e` | Flux serveur (supertest + PGlite). |
| `audit` | `npx audit-ci@7.1.0 --config .audit-ci.json` | Vulnérabilités high/critical des dépendances de production. |

Le workflow séparé `restore-drill.yml` couvre l'exercice mensuel (§16.3).

### 18.2 Allowlist d'audit

`.audit-ci.json` ne contient que des exceptions **documentées et datées** :

| Advisory | Paquet | Justification | Expiration |
| --- | --- | --- | --- |
| `GHSA-4r6h-8v6p-xvw6` | `xlsx` 0.18.5 | Correctif seulement sur le CDN SheetJS ; l'export ESM 0.20.2 casse `XLSX.readFile` sous Vitest. Import admin borné. | 2027-03-31 |
| `GHSA-5pgg-2g8v-p4x9` | `xlsx` 0.18.5 | Même contrainte ; ReDoS limité aux imports admin bornés. | 2027-03-31 |
| `GHSA-gpj5-g38j-94v9` | `drizzle-orm` 0.38.4 | Correctif = migration >= 0.45.2 (API `pgTable`), hors lot ; identifiants SQL dynamiques validés/constantes. | 2027-03-31 |
| `GHSA-mrhx-c7xc-m3w5` | `zod` 3.25.76 | Correctif = zod 4 (migration majeure) ; corps JSON plafonnés à 1 Mo. | 2027-03-31 |

Toute nouvelle exception doit inclure une note de risque **et** une date
d'expiration ; une entrée expirée doit être corrigée ou re-justifiée avant la
release. L'allowlist ne doit jamais servir à masquer une vulnérabilité
exploitable sans mesure compensatoire.

### 18.3 Migrations 0044–0046 (47 migrations, 88 tables)

Les trois migrations de la parité commerciale sont **additives** et
forward-only :

| Migration | Tables créées | Contenu |
| --- | --- | --- |
| `0044_mfa.sql` | `user_totp`, `user_recovery_codes` | Secret TOTP chiffré, état d'enrôlement, anti-rejeu, verrouillage, codes de récupération hashés. |
| `0045_password_reset.sql` | `password_reset_tokens` | Empreinte SHA-256, expiration 60 min, usage unique, IP hashée. |
| `0046_ops_backup_runs.sql` | `ops_backup_runs` | Journal des sauvegardes et drills pour `/api/health/ops`. |

État attendu : **47 migrations**, **88 tables**. Le runner vérifie le checksum :
une migration déjà appliquée ne doit jamais être éditée. `npm run migrate:status`
et `/api/health/ops` (`checks.migrations`) doivent être verts avant le smoke.

