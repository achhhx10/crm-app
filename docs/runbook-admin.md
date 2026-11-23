# Runbook d'exploitation — CRM Prospection

Document d'exploitation du CRM de prospection terrain. Il décrit ce que le code
fait **réellement** : chaque procédure ci-dessous a été lue dans le dépôt avant
d'être écrite.

**Convention de lecture**

- `[A VERIFIER]` : point que je n'ai pas pu confirmer par lecture du code ou par
  exécution (interdit par la mission). À confirmer avant d'en faire une
  procédure opposable.
- Les chemins sont relatifs à la racine du dépôt.
- Les exemples `curl` supposent deux variables d'environnement :
  ```bash
  export API=https://crm-app-production-f268.up.railway.app/api   # prod
  export APP=https://app-aigency.pages.dev                       # front Pages
  # En local : export API=http://localhost:3001/api
  ```

---

## Table des matières

1. [Architecture en 30 secondes](#1-architecture-en-30-secondes)
2. [Procédure quotidienne admin](#2-procédure-quotidienne-admin)
3. [Procédure d'incident SSE](#3-procédure-dincident-sse)
4. [Restauration backup](#4-restauration-backup)
5. [Secours macOS — panne `opendirectoryd`](#5-secours-macos--panne-opendirectoryd)
6. [État des gates de qualité](#6-état-des-gates-de-qualité)
7. [Variables d'environnement](#7-variables-denvironnement)
8. [Commandes utiles](#8-commandes-utiles)
9. [Points ouverts / à vérifier](#9-points-ouverts--à-vérifier)
10. [R5 — Répartition, équipes, quotas et monitorage](#10-r5--répartition-équipes-quotas-et-monitorage)

---

## 1. Architecture en 30 secondes

| Brique | Où | Fait quoi |
| --- | --- | --- |
| **Front** | Cloudflare Pages, projet `app-aigency` (`https://app-aigency.pages.dev`) — `public/_redirects`, `public/_headers` | React 19 + Vite 6 + `vite-plugin-pwa` (`registerType: 'autoUpdate'`). Build `npm run build` (sortie `dist`), `VITE_API_URL=https://crm-app-production-f268.up.railway.app/api` au build. Fallback `/(.*)` → `/index.html` (200), `Cache-Control: no-cache` sur `/sw.js` et `/index.html`. |
| **API** | Railway, projet `robust-dream`, service `crm-app` (`https://crm-app-production-f268.up.railway.app`) | Express 4, port `PORT` ou **3001**, `app.set('trust proxy', 1)`. Build Railpack (`RAILPACK_BUILD_CMD`, `RAILPACK_START_CMD='npm run start'`), healthcheck `/api/health`, `numReplicas: 1`. |
| **Base** | Railway, service Postgres `Postgres` | `pg` `Pool` + Drizzle. `DATABASE_URL` (rôle `crm_app`) obligatoire ; `MIGRATION_DATABASE_URL` (rôle `crm_migrator`) pour les migrations. Post-R5 : **49 migrations**, 0 en attente. |
| **Temps réel** | SSE **natif** (pas de socket.io) | `GET /api/stream` + repli `GET /api/activity`. |
| **Travailleurs** | In-process | `setInterval` 60 s dans `server/index.ts` : drain outbox, rappels RDV, digest. |

### Points structurants

- **Authentification globale par défaut.** `/api` est fermé par
  `globalApiAuth` avant tous les routeurs métier : une route nouvelle est
  protégée même sans `authMiddleware`. Chaque route métier déclare en plus son
  rôle (`requireRole('admin')`, `requireManagerOrAdmin`…). Exceptions
  volontairement publiques : `GET /api/q/:token` (devis partageable) et le
  parcours de connexion. Conséquence : **oublier un rôle est un défaut de
  périmètre, pas une route ouverte** — l'inverse de ce que disait ce runbook.
- **Mono-instance assumée.** La diffusion en mémoire (`server/utils/events.ts`)
  repose sur un `EventEmitter` du processus Node. À deux instances, un client SSE
  connecté sur l'instance A ne reçoit pas ce qui est émis sur l'instance B.
  `numReplicas: 1` est donc une contrainte fonctionnelle, pas un réglage
  d'économie.
- **Le schéma est créé au démarrage**, pas par une étape de migration séparée :
  `initSchema()` (`server/db/index.ts`) exécute un DDL idempotent
  (`CREATE TABLE IF NOT EXISTS`, `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`,
  index, seeds). En cas d'échec → `process.exit(1)`.
- **Garde-fous de processus.** `uncaughtException` et `unhandledRejection` →
  `console.error` + `process.exit(1)` : la plateforme redémarre proprement plutôt
  que de laisser un process zombie. `SIGTERM`/`SIGINT` → fermeture serveur,
  `pool.end()`, sortie en 10 s maximum.
- **Sécurité réseau.** `helmet` (CSP et COEP désactivés), CORS sur allowlist
  `CORS_ORIGIN`, rate limit global 900 requêtes / 15 min par utilisateur authentifié, rate
  limit login 20 / 15 min par couple (IP, e-mail), corps JSON limité à 1 Mo.
- **Le front et l'API sont sur des origines différentes en production.** Le front
  lit `VITE_API_URL` au build (défaut `/api` = même origine) ; le proxy Vite en
  dev redirige `/api` → `http://localhost:3001`.
- **Le service sert aussi `dist/` s'il est présent** : dans un déploiement
  Railway pur, `.railwayignore` exclut `src`/`dist` du build, donc `dist/` est
  absent et l'API répond `{"status":"ok","service":"crm-api"}` sur `/`.

> `[A VERIFIER]` — `railway.json` ne déclare **pas** de `buildCommand`. Or
> NIXPACKS exécute le script `build` du `package.json` s'il existe, et ce script
> est `vite build` alors que `.railwayignore` exclut `src`, `vite.config.ts`,
> `tailwind.config.js` et `postcss.config.js`. Vérifier dans les logs de build
> Railway si l'étape `npm run build` est bien présente et si elle échoue. Le
> remède, le cas échéant, est d'ajouter `"buildCommand": "npm ci --omit=dev"`
> (ou équivalent) dans `railway.json`.

### Carte des routes API montées (`server/index.ts`)

| Montage | Fichier |
| --- | --- |
| `/api/auth` | `routes/auth.ts` |
| `/api/contacts` | `routes/contacts.ts` |
| `/api/calls` | `routes/calls.ts` |
| `/api/deals` | `routes/deals.ts` |
| `/api/referrals` | `routes/referrals.ts` |
| `/api/dashboard` | `routes/dashboard.ts` **puis** `routes/dashboardKpis.ts` (deux routers) |
| `/api/dev` | `routes/devSeed.ts` (404 global si `DEV_SEED_TOKEN` absent) |
| `/api/import` | `routes/import.ts` |
| `/api` | `routes/stream.ts` → `/api/stream`, `/api/activity` |
| `/api` | `routes/admin.ts` → `/api/teams/live`, `/api/admin/alerts*` |
| `/api/me` | `routes/me.ts` |
| `/api` | `routes/loop.ts` → `/api/requests*`, `/api/briefs*`, `/api/notifications*`, `/api/admin/digest*`, `/api/admin/outbox` |
| `/api` | `routes/quality.ts` → console qualité, prévisionnel, objectifs, conformité, **rétention** |
| `/api` | `routes/field.ts` → terrain, argumentaires, agenda, devis |
| `/api` | `routes/contactExtras.ts` → RDV/notes/objectifs sous `/api/contacts/:id/...` et `/api/admin/targets` |

`GET /api/health` est enregistré **avant** tout middleware d'auth et renvoie
`{ status, uptime, version }` (version codée en dur : `1.1.1`).

---

## 2. Procédure quotidienne admin

Écran principal : **`/admin/live`** (rôle `admin` requis côté front *et* API).
Ordre imposé ci-dessous : du plus urgent au plus destructif.

### 2.1 Alertes — acquitter, puis escalader

1. Ouvrir `/admin/live`, encart **Alertes** (colonne droite, haut). Le compteur
   est un badge rouge.
2. **Vérifier maintenant** → `POST /api/admin/alerts/evaluate`. Idempotent :
   chaque alerte porte une `dedupe_key` dérivée de l'objet et de la journée
   (`server/utils/alerts.ts`), un rejeu ne crée aucun doublon. Les 10 règles sont
   listables/activables via `GET`/`PUT /api/admin/alerts/rules[/:code]`
   (10 règles seedées : `deal_signe`, `rdv_obtenu`, `rdv_passe_sans_relance`,
   `prospect_sans_appel_7j`, `relance_echue`, `devis_sans_reponse_5j`,
   `dnc_massif`, `import_termine`, `reponse_negative_frequente`,
   `repos_sans_activite`).
3. **Acquitter** → `POST /api/admin/alerts/:id/ack`. La ligne passe
   `status: 'acked'` avec `ackedAt` et `ackedBy`. Elle sort de la liste `open`.
4. **Escalader** → bouton **Ouvrir la fiche** : aller sur `/contacts/:id`,
   traiter le prospect, et si le sujet dépasse l'admin, ouvrir une demande vers
   la direction.
   > **À savoir** : le code **n'expose aucune route d'escalade d'alerte**. Il
   > n'existe que `ack`. Toute politique d'escalade (qui, en combien de temps)
   > est une règle d'organisation, pas une garantie du produit.
   > `[A VERIFIER]` — l'escalade « acquitter puis escalader » demandée par le
   > cahier des charges n'est pas implémentée ; à arbitrer avant de la publier
   > comme procédure.

### 2.2 Demandes des commerciaux — répondre sous 24 h

1. Même page, encart **Demandes des commerciaux**.
2. `GET /api/requests` (pour un admin, `status` vaut `open` par défaut ; un rep
   voit ses propres demandes, `status=all`). Limite : 100 lignes, tri
   décroissant sur `openedAt`.
3. **Répondre** → `POST /api/requests/:id/answer`, corps `{ "answer": "..." }`
   (1 à 2 000 caractères, obligatoire). Effets : `status: 'answered'`,
   `answeredAt`, `answeredBy` + **notification temps réel au rep** (`dedupeKey`
   `request.answered:<id>:<userId>`).
4. **Clôturer** → `POST /api/requests/:id/close` (statut `closed`, sans réponse).
   À utiliser quand la demande a été traitée hors bande.
5. Motifs possibles : `lead_fraude`, `recherche_technique`, `refus_appel`,
   `autre`.

> Le délai de 24 h est une **règle d'exploitation**, pas un contrôle du code :
> aucune requête ne signale une demande qui vieillit. Mesurer à l'œil sur
> `openedAt`, ou avec un export des lignes `status='open'`.

### 2.3 Briefs non acquittés

1. Page `/today` côté rep ; côté admin, lecture de la liste via
   `GET /api/briefs` (30 derniers, tous ciblages confondus).
2. Réponse par brief :
   - `acked: boolean` = **l'utilisateur appelant** a-t-il acquitté ;
   - `ackedBy: number` = **combien** de commerciaux ont acquitté.
3. Conséquence pratique : depuis le compte admin, `acked` vaut toujours `true`
   pour l'admin lui-même s'il a acquitté. Pour mesurer la couverture réelle,
   comparer `ackedBy` à l'effectif des utilisateurs de rôle `agent`
   (`GET /api/auth/users`) — le rôle historique `demarcheur` a été converti en
   `agent` par la migration 0003, il ne reste plus aucune ligne `demarcheur`.

> **À savoir** : l'API ne propose **aucun filtre « non acquittés »** et ne
> renvoie pas la liste nominative des acquittants — seulement un compte. Pour
> identifier *qui* n'a pas acquitté, il faut interroger `brief_acks` en base ou
> demander confirmation en direct.

### 2.4 Écart objectifs

`/admin/pilotage` → onglet **Objectifs**.

- Source : `GET /api/admin/targets/board`. `periodStart` = 1er du mois courant,
  calculé par `date_trunc('month', now())` **côté base**.
- `progress` = appels / RDV / contrats / CA réellement accomplished sur le mois.
- `gapPercent` = `appels réalisés / objectif appels × 100`, arrondi. **`null`**
  quand aucun objectif n'est posé pour le rep (badge « définir »).
- Seuil d'alerte documenté dans l'UI : « sous 70 % en fin de mois = alerte à
  J-7 ». Le code ne déclenche rien de tout seul : c'est le contrôle visuel du
  badge (vert ≥ 70 %, sinon neutre).
- Poser / corriger un objectif : `POST /api/admin/targets`
  `{ userId, periodStart, calls, rdv, deals, revenue }`. C'est un **upsert** sur
  `(user_id, period_start)` ; `periodEnd` est calculé automatiquement (fin du
  mois). Les compteurs négatifs sont ramenés à 0.

### 2.5 Purge de rétention — dry-run TOUJOURS d'abord

`/admin/pilotage` → onglet **Conformité** → carte « Politique de rétention ».

1. **Aperçu (dry-run)** : `GET /api/admin/retention/preview`
   (query params optionnels `eventsDays`, `auditDays` ; **défauts 90 j / 365 j**).
   La page affiche « N événements et M entrées d'audit dépasseraient la période ».
   Ce GET ne supprime rien.
2. **Purge** : `POST /api/admin/retention/purge`, corps
   `{ "confirm": true, "eventsDays": 90, "auditDays": 365 }`.
   - `confirm` est un `z.literal(true)` : sans lui la requête est refusée en 400
     (comportement vérifié par `scripts/smoke.mjs`).
   - Supprime `activity_events` plus vieux que `eventsDays` et `audit_log` plus
     vieux que `auditDays`, puis **écrit une entrée d'audit** de l'opération
     (`entity: 'retention', action: 'purge'`, avec les compteurs supprimés).
   - La purge elle-même n'est **pas** transactionnelle entre les deux tables
     (deux `DELETE` en `Promise.all`).
3. Le bouton « Purger maintenant » est désactivé si l'aperçu renvoie 0 ligne, et
   une confirmation navigateur est demandée.

> **Effet de bord à connaître** : purger `activity_events` fait disparaître les
> événements du fil « En direct » et du repli `/api/activity` au-delà de la
> période. Le journal d'audit de la purge, lui, est écrit **après** la purge et
> survivra donc (il est plus récent que la coupure d'audit).

> `[A VERIFIER]` — les boutons d'export CSV de cet onglet utilisent
> `window.open('/api/admin/compliance/optouts.csv')`, un **chemin relatif**. En
> hébergement séparé (front Cloudflare Pages), la requête part vers Pages et non
> vers l'API Railway, et `_redirects` la réécrit vers `index.html`. À vérifier en
> production : si le téléchargement renvoie du HTML, passer par l'URL absolue
> de l'API.

---

## 3. Procédure d'incident SSE

### 3.1 Symptômes

- Sur `/admin/live` : le badge en haut à droite affiche **« Polling »** au lieu de
  **« Direct »**.
- Sur le tableau de bord : la pastille à côté de **« En direct »** est grise
  (au lieu de verte) et l'aria-label devient « Flux temps réel interrompu, repli
  en polling ».
- Les compteurs de l'écran ne bougent plus : appels, RDV, CA du mois, retards.
  Le fil d'activité ne se rafraîchit plus tout seul.

### 3.2 Diagnostic pas à pas

Chaque étape doit être faite **avant** toute action de redémarrage.

```bash
# 1. L'API répond-elle ?
curl -sS -i "$API/health" | head -20
# attendu : 200, JSON {"status":"ok","uptime":…,"version":"1.1.1"}
```

- **Réponse 5xx / timeout / connexion refusée** → ce n'est pas un incident SSE,
  c'est un service arrêté. Aller directement à §3.4.
- **`200` avec `status: ok`** → l'API est vivante. Poursuivre.

```bash
# 2. Se connecter et récupérer un jeton de session (7 jours)
TOKEN=$(curl -sS -X POST "$API/auth/login" \
  -H 'Content-Type: application/json' \
  -d '{"email":"…","password":"…"}' | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).token')

# 3. Demander un jeton de flux court (10 min) — PAS de header Authorization sur /api/stream
ST=$(curl -sS -X POST "$API/auth/stream-token" -H "Authorization: Bearer $TOKEN" | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).token')

# 4. Ouvrir le flux et observer
curl -N -sS "$API/stream?t=$ST"
```

Lecture du flux attendu :

```
retry: 3000
event: ready
data: {"cursor":0}

: ping            ← toutes les 25 s
```

Interprétation :

| Ce qu'on voit | Cause probable |
| --- | --- |
| `401 {"error":"Jeton de flux invalide"}` | jeton expiré (> 10 min) ou `JWT_SECRET` différent de celui qui a signé (le service a redémarré entre-temps). Reprendre à l'étape 3. |
| `500 {"error":"Erreur serveur"}` | erreur applicative ; regarder les logs Railway. |
| La connexion s'ouvre puis se ferme aussitôt | intermédiaire (proxy/CDN) qui coupe le streaming, ou backpressure : le code coupe proprement un flux dont le buffer dépasse 1 Mo (`server/routes/stream.ts`). |
| `retry: 3000` puis plus rien, **sans** `event: ready` | la requête SQL de reprise (`Last-Event-ID` / `?cursor=`) bloque ou échoue. |
| `: ping` toutes les 25 s mais **aucun** `event: activity` | le flux est vivant, il n'y a simplement rien à pousser (ou la visibilité filtre tout). Vérifier le repli ci-dessous. |

```bash
# 5. Le repli polling répond-il ?  (c'est la preuve que la base et l'auth vont bien)
curl -sS "$API/activity?limit=5" -H "Authorization: Bearer $TOKEN"
# attendu : {"events":[…],"cursor":…}
```

- **`/api/activity` répond et `/api/stream` non** → le problème est propre au
  SSE (intermédiaire réseau, tampon, TTL du jeton). L'application n'est pas
  dégradée côté données : le front est passé en polling 15 s.
- **`/api/activity` échoue aussi** → problème d'authentification (session
  expirée : le front redirige vers `/login`) ou de base. Ce n'est plus un
  incident SSE.

### 3.3 Vérifier le repli côté front

`src/hooks/useLiveEvents.ts` est la référence :

1. Au montage, chargement initial par `api.activity({ limit })` — c'est lui qui
   remplit le bandeau et positionne `ready`.
2. `api.streamToken()` puis `new EventSource(API_BASE + '/stream?t=' + token)`.
   `EventSource` ne porte pas d'en-tête `Authorization` : c'est pourquoi le
   jeton passe en query string.
3. `onerror` → `connected = false` **et armement du polling** `/api/activity
   ?after=<cursor>` toutes les **15 s**. `EventSource` retente seul (le serveur
   a envoyé `retry: 3000`).
4. Renouvellement proactif du jeton : fermeture + réouverture à
   `max(30 s, (expiresIn - 120) s)`, soit **8 min** pour un TTL de 10 min. Si ce
   renouvellement échoue, le front bascule en polling.
5. Déduplication par `id` : SSE et polling peuvent se croiser sans doublon.
6. `connected === true` mais badge « Polling » impossible ; si le badge reste
   « Polling » alors que des événements arrivent, c'est que seuls les appels
   `/api/activity` passent (voir tableau ci-dessus).

Côté code utile : `src/components/dashboard/LiveFeed.tsx` (bandeau du
tableau de bord) et `src/pages/AdminLivePage.tsx` (badge « Direct » / « Polling »).

### 3.4 Quand redémarrer le service

**Ne redémarrez pas** si :

- `/api/health` répond `ok` **et** `/api/activity` répond : l'incident est
  circonscrit au canal SSE d'un poste ou d'un intermédiaire. Le front est déjà
  fonctionnel en repli polling 15 s. Diagnostiquez le poste (onglet en veille,
  proxy d'entreprise, extension) et attendez.
- Le flux s'interrompt par intermittence : la reconnexion est automatique
  (`retry: 3000`) et le rejeu des événements manqués est plafonné à 50 par
  `Last-Event-ID` / `?cursor=`.

**Redémarrez** si :

| Condition | Pourquoi |
| --- | --- |
| `/api/health` ne répond plus, ou Railway affiche le service en crash | le process est mort ; Railway le redémarre de lui-même (les gardes `uncaughtException`/`unhandledRejection` font `exit(1)`) |
| Le service est « actif » mais ne répond plus du tout | pool `pg` épuisé ou boucle bloquée : un redémarrage rend un pool neuf |
| Dépôt ou changement de variable d'environnement mal pris en compte | l'environnement n'est relu qu'au démarrage du process |
| Le flux et le repli renvoient tous deux 500 depuis plus de 5 min | plans d。当前 flux coupés côté serveur : `off()` + `clearInterval(ping)` ne sont liés qu'à l'événement `close` de la requête |

Moyen de redémarrage : Railway → service API → **Redeploy** (ou arrêt/redémarrage
depuis le tableau de bord). `[A VERIFIER]` — je n'ai pas accès au tableau de
bord ni à un compte Railway pour confirmer la formulation exacte du bouton en
2026 ; vérifier sur place, ou utiliser la CLI Railway si le poste y est
authentifié.

**Après un redémarrage :** tous les clients SSE sont déconnectés, mais aucun
nettoyage applicatif n'est nécessaire. `EventSource` retente seul 3 s plus tard
(`retry: 3000` envoyé par le serveur). Si `JWT_SECRET` est inchangé, le jeton de
flux court déjà obtenu reste valide jusqu'à son TTL de 10 min ; le client le
régénère de toute façon au bout de 8 min. En revanche, si `JWT_SECRET` a **changé**
au moment du redémarrage, tous les jetons en cours deviennent invalides → 401
« Jeton de flux invalide » → le front bascule en polling 15 s jusqu'au prochain
renouvellement.

---

## 4. Restauration backup

Script unique : `scripts/backup-postgres.mjs` (Node ESM, dépendance `pg`).

### 4.1 Portée réelle du backup — à lire avant toute catastrophe

La couverture n'est plus une liste figée de 5 tables : `scripts/backup-postgres.mjs`
lit le catalogue PostgreSQL et exporte **toutes les tables `USER` du schéma
public**, avec **une seule exclusion documentée** : `rep_presence` (état de
présence éphémère, laissé intact par la restauration). Les tables de chat sont
donc incluses, y compris :

- `chat_channels`, `chat_channel_members`, `chat_channel_prefs`,
  `chat_messages`, `chat_reads` ;
- `chat_message_reactions` (réactions) ;
- **`chat_attachments` — les octets des images (`data BYTEA`) sont dans le
  dump**. Une sauvegarde contient donc les images du chat, pas seulement leurs
  métadonnées.

Conséquences pratiques :

- les dumps sont plus volumineux qu'avant le Lot 2 chat ; vérifier l'espace de
  `BACKUP_ROOT` et la durée de `restore` avant de planifier une fenêtre ;
- ne pas stocker les dumps sur le disque de l'API (ils sont dans `backups/`,
  exclu de git et de Railway) : les copier sur un support externe ;
- `backup:check` contrôle la couverture et les checksums, mais **ne remplace
  pas** un test de restauration sur une base de recette.

### 4.2 Variables

| Variable | Défaut | Rôle |
| --- | --- | --- |
| `BACKUP_ROOT` | `backups` | Répertoire de sortie, **relatif au `cwd`**. Utile pour un volume Railway monté ailleurs. |
| `BACKUP_KEEP` | `14` | Nombre de dumps conservés par `prune`. |
| `RAILWAY_ENVIRONMENT` | absent | Sa **présence** bascule la résolution de connexion : `DATABASE_URL` (interne) d'abord. Absent : `DATABASE_PUBLIC_URL`, puis `PG*`, puis `DATABASE_URL`. |
| `BACKUP_DATABASE_URL` | absent | Forçage explicite, gagne toujours. |
| `DATABASE_PUBLIC_URL` / `PGHOST` / `PGPORT` / `PGUSER` / `PGPASSWORD` / `PGDATABASE` | — | Connexion externe (proxy TCP public Railway). |

Le SSL est forcé à `{ rejectUnauthorized: false }` (Railway l'exige).

> `backups/` est dans `.gitignore` **et** `.railwayignore` : les dumps restent
> sur la machine qui les a produits. **Les copier ailleurs** (disque externe,
> stockage objet) — sinon ils disparaissent avec le poste.

### 4.3 Les 3 modes

Sans argument, le script fait un **dump puis purge**. Les 3 sous-commandes
explicites sont `check`, `prune` et `restore`.

```bash
# MODE A — dump (comportement par défaut), puis prune automatique
npm run backup:db                       # = npm run backup
DATABASE_PUBLIC_URL=postgresql://… npm run backup:db
# écrit backups/pg-<timestamp ISO>/ : schema.json, un <table>.json par table USER
# (sauf rep_presence), manifest.json
# manifest.json contient le nombre de lignes par table + un SHA-256 par fichier
# schema.json = toutes les colonnes du schéma public (pour détecter la dérive)

# MODE B — check : n'écrit rien, dit juste où et quoi
npm run backup:check
# affiche Cible (host:port/base), Contexte (Railway interne | local),
# Connexion OK (nom de la base) et le nombre de contacts
# exit 1 si la connexion échoue  →  à faire AVANT toute restauration

# MODE C — prune : garde les BACKUP_KEEP plus récents
npm run backup:prune

# MODE D — restore
npm run restore:db -- backups/pg-2026-10-16T07-42-31-461Z --dry-run
npm run restore:db -- backups/pg-2026-10-16T07-42-31-461Z
npm run restore:db                       # sans argument = la plus récente (tri sur le nom)
```

### 4.4 Restauration — procédure

> **Règle absolue : restaurer d'abord dans une base de RECETTE, jamais en
> production.** Le script ne demande aucune confirmation et ne refuse aucune
> cible : `check` affiche la cible, rien d'autre ne protège. Une restauration
> réelle **supprime** puis réécrit toutes les tables USER sauvegardées de la
> base visée, y compris `chat_attachments` (donc les images du chat).

1. **Cible** : viser une base de recette.
   ```bash
   BACKUP_DATABASE_URL=postgresql://user:pass@hote-recette:5432/recette \
     npm run restore:db -- <dossier> --dry-run
   ```
   Le `--dry-run` vérifie, avant toute écriture :
   - présence de `manifest.json` ;
   - présence de chaque `<table>.json` ;
   - **checksum SHA-256** de chaque fichier vs manifeste ;
   - JSON lisible et nombre de lignes conforme au manifeste ;
   - **dérive de schéma** : colonnes présentes en base mais absentes du dump
     (contrôle effectué sur la seule table `contacts`) ;
   - **incohérence majeure** : dump < 50 % des lignes en base. Contournable
     par `--allow-drift`, à n'utiliser que sciemment.
   Il affiche ensuite la cible exacte et n'écrit rien. `exit 1` si problème.
2. **Restaurer** dans la recette, sans `--dry-run`.
   Le script ouvre une transaction, puis, dans l'**ordre topologique des clés
   étrangères** (parents avant enfants), fait `DELETE FROM "table"` puis
   réinsère ligne à ligne. `rep_presence` est laissée intacte, comme documenté
   dans le manifeste. En cas d'erreur : `ROLLBACK` et « la base est intacte ».
3. **Séquences** : après le `COMMIT`, le script ramène chaque séquence au
   `MAX(id)` de sa table (`setval`). Cette étape est **hors transaction** : si
   elle échoue, le script le dit explicitement et sort en 1, parce que les
   prochaines insertions entreront en collision de clé primaire.
4. **Vérifier** la recette : compter les lignes, ouvrir l'application, vérifier
   que les écrans se chargent (le smoke passe : `CRM_TOKEN=… API_URL=… npm run smoke`).
5. **Si et seulement si** la recette est conforme, rejouer sur la production avec
   la même cible explicite `BACKUP_DATABASE_URL`.

> Les sauvegardes Railway natives (plugin Postgres) restent recommandables en
> complément : ce script est le repli portable, exécutable à la demande.

### 4.5 Pièces jointes chat, orphelins et taille de la base

- Les images du chat sont dans PostgreSQL (`chat_attachments.data BYTEA`), pas
  sur un disque ni dans un stockage objet. **Le backup les inclut** ; une
  restauration les ramène avec les messages.
- Un upload jamais rattaché à un message (`message_id IS NULL`) est un
  **orphelin**. Il est **purgé automatiquement** au-delà de **24 h** par le tick
  de maintenance du chat (toutes les ~6 h) : lots de 200, 10 lots maximum par
  tick, et le `DELETE` revalide `message_id IS NULL` — un upload rattaché entre
  le `SELECT` et le `DELETE` est donc conservé. Le nettoyage manuel n'est qu'un
  **repli / diagnostic** (par exemple si le worker est arrêté) : ne pas
  supprimer de lignes en SQL sans sauvegarde fraîche et sans avoir vérifié
  `message_id IS NULL`.
- Surveiller la taille et les orphelins avant qu'ils ne deviennent un incident :

```sql
SELECT pg_size_pretty(pg_total_relation_size('chat_attachments')) AS table_size;
SELECT COUNT(*) AS images,
       pg_size_pretty(COALESCE(SUM(size), 0)::bigint) AS logical_bytes
  FROM chat_attachments;
SELECT COUNT(*) AS orphans FROM chat_attachments WHERE message_id IS NULL;
```

- Ce comptage sert désormais au **diagnostic** : un stock d'orphelins bas et
  stable est attendu. S'il monte alors que le worker tourne, vérifier les logs
  du tick de maintenance (purge en échec, seuil, verrou) avant toute action
  manuelle.

- Une image pèse jusqu'à 2 Mio ; un message peut en porter 3. Une croissance
  anormale sans activité chat doit faire suspecter des orphelins ou un usage
  détourné. Vérifier aussi l'espace du volume `BACKUP_ROOT` : chaque dump
  embarque les octets.
- Le tombstone d'un message supprime **physiquement** ses pièces jointes et ses
  réactions : ne pas « nettoyer » un message en SQL, passer par
  `DELETE /api/chat/messages/:id` (audité, cohérent avec les événements SSE).

---

## 5. Secours macOS — panne `opendirectoryd`

> Cette section décrit un **incident d'exploitation observé sur le poste de
> travail**, pas une fonctionnalité du produit. Le diagnostic et la résolution
> sont documentés pour être rejoués tels quels. Le corps exact du script de
> contournement est reconstitué d'après la procédure suivie :
> `[A VERIFIER]` — `/tmp/sshshim` n'existe plus, le fichier n'a pas été
> conservé.

### 5.1 Symptôme

Sur macOS, une suddenly-obsolète base de comptes locale casse tout ce qui
interroge le répertoire :

```
$ ssh git@github.com
No user exists for uid 501

$ sudo -v
No user exists for uid 501

$ pgrep -fl node
No user exists for uid 501

$ open -a "Google Chrome"
No user exists for uid 501
```

Le message apparaît sur des binaires sans rapport entre eux : le problème n'est
**ni le shell, ni git, ni Chrome**. C'est `opendirectoryd` (le service de
répertoire) qui ne résout plus l'uid 501.

### 5.2 Diagnostic

```bash
# La base de comptes contient-elle encore l'utilisateur ?
dscl . -read /Users/$USER            # doit sortir un NFSHomeDirectory, UniqueID, UserShell…

# Le service de répertoire répond-il ?
sudo launchctl list | grep -i opendirectoryd   # ou : sudo dscacheutil -q user -a name "$USER"

# La couche réseau / SSH elle-même est-elle vivante ?
ssh -T git@github.com                # si ça répond "Hi <user>!", SSH fonctionne et le
                                     # problème est bien opendirectoryd
dscacheutil -flushcache              # purge le cache du résolveur : tente une réparation
```

Si `dscl . -read /Users/$USER` échoue ou renvoie une entrée vide, le compte local
n'est plus résolu : tous les outils qui font `getpwuid()` échoueront.

### 5.3 Contournement — client SSH2 en pur JavaScript

Quand `ssh` est inutilisable parce qu'il appellera `getpwuid()` au démarrage,
on contourne **le binaire `ssh` uniquement**, en parlant le protocole SSH dans
un processus Node, sans appel à la couche comptes.

```bash
# 1. Installer ssh2 dans un préfixe jetable (aucune modification du projet)
npm install ssh2 --prefix /tmp/sshshim

# 2. Écrire le client
cat > /tmp/sshshim/gitssh.mjs <<'EOF'
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Client } from '/tmp/sshshim/node_modules/ssh2/lib/index.js';

const argv = process.argv.slice(2);
const cmd = argv[2] ? `git-upload-pack '${argv[2]}'` : 'git-upload-pack \'.\'';

const conn = new Client();
conn.on('ready', () => {
  conn.exec(cmd, (err, stream) => {
    if (err) { console.error(err.message); process.exit(1); }
    stream.on('close', (code) => process.exit(code ?? 0));
    stream.pipe(process.stdout);
    stream.stderr.pipe(process.stderr);
    process.stdin.pipe(stream);
  });
});
conn.on('error', (err) => { console.error(err.message); process.exit(1); });
conn.connect({
  host: 'github.com',
  port: 22,
  username: 'git',
  privateKey: readFileSync(join(homedir(), '.ssh', 'id_ed25519')),
  // HostKey GitHub épinglée : sans cela, on accepterait n'importe quelle clé.
  hostVerifier: (hash) => hash === '<SHA256:GITHUB_HOST_KEY>',
});
EOF

# 3. Pousser en forçant ce client
GIT_SSH_COMMAND="node /tmp/sshshim/gitssh.mjs" git push origin main
```

Règles de sécurité à ne pas contourner :

- **La `hostKey` est épinglée.** C'est le point non négociable : sans
  comparaison explicite, le shim accepterait la clé de quiconque répond sur le
  port 22. Recopier le condensat depuis `https://api.github.com/meta`
  (champs `ssh_key_fingerprints_sha256`) plutôt que de le recopier d'un
  affichage local.
- **Aucun droit système n'est modifié.** Le shim lit `~/.ssh/id_ed25519` en
  lecture seule, n'installe rien, ne touche ni `launchd`, ni `/etc`, ni le
  trousseau, ni les attributs du compte. Il n'écrit que dans `/tmp`.
- **`GIT_SSH_COMMAND` est un préfixe de commande** : git l'exécute à la place de
  `ssh`. Il n'est valable que pour la commande courante. Rien n'est persisté.
- Nettoyage : `rm -rf /tmp/sshshim`.

### 5.4 Résolution observée

Un **redémarrage de la machine** a rétabli le service (`opendirectoryd` recharge
son cache au démarrage). La panne s'est ensuite reproduite — c'est un défaut
d'OS, pas du poste : `dscacheutil -flushcache` puis le contournement §5.3
restent les leviers disponibles entre deux redémarrages.

> Cette procédure n'a aucun effet sur GitHub, Railway ou le code du projet :
> elle ne sert qu'à rendre la machine capable de pousser pendant la panne.

---

## 6. État des gates de qualité

### 6.1 Les 8 gates API — utilisables

Tous sont des scripts Node ESM autonomes : `fetch` + assertions, pas de
framework. Ils s'authentifient réellement (un `curl` non authentifié est aveugle :
`authMiddleware` répond 401 avant d'exécuter la moindre requête SQL, donc une
requête SQL cassée passe pour verte).

Variables communes :

| Variable | Défaut |
| --- | --- |
| `API_URL` | `http://localhost:3001/api` — **sauf `smoke.mjs`, qui pointe par défaut sur la PRODUCTION** `https://crm-app-production-f268.up.railway.app/api` |
| `CRM_EMAIL` / `CRM_PASSWORD` | `admin@crm.com` / `admin123` |
| `CRM_REP_EMAIL` / `CRM_REP_PASSWORD` | `alice@crm.com` / `alice123` |
| `DEV_SEED_TOKEN` / `DEV_TOKEN` | `dev-token` (uniquement `verify-history`) |

| # | Script | Lancement | Couverture |
| --- | --- | --- | --- |
| 1 | `scripts/smoke.mjs` | `npm run smoke` | Inventaire des routes de lecture authentifiées + vérification de forme des réponses + garde-fous négatifs (`/admin/retention/purge` sans `confirm` → 400 ; `/dev/seed-demo` → 404 ; règle d'alerte inconnue → 404). Sort 1 au premier 5xx. **Attention : vise la prod par défaut.** |
| 2 | `scripts/verify-realtime.mjs` | `node scripts/verify-realtime.mjs` | SSE entre deux sessions : jeton de session refusé (401), création de prospect / appel / changement de stage propagés en < 10 s, isolation de visibilité (un rep ne voit pas les prospects de l'admin), repli `/api/activity`. |
| 3 | `scripts/verify-alerts.mjs` | `node scripts/verify-alerts.mjs` | 403 du rep sur les routes admin, déclenchement `deal_signe`, propagation `alert.triggered` dans le flux, idempotence, ack, bascule de règle. |
| 4 | `scripts/verify-today.mjs` | `node scripts/verify-today.mjs` | Présence, file `/me/today` triée par priorité, RDV, notes internes (+ refus sur un prospect d'un autre rep), objectif mensuel. |
| 5 | `scripts/verify-loop.mjs` | `node scripts/verify-loop.mjs` | Demande → notification → réponse → clôture, brief + acquittement, aperçu/envoi du digest, 403 du rep sur les actions d'admin. |
| 6 | `scripts/verify-quality.mjs` | `node scripts/verify-quality.mjs` | Détection de doublons, fusion tracée dans l'audit, prévisionnel (bas ≤ central ≤ haut), poids de stage, écart objectifs, export opt-out CSV, rétention aperçu + purge. |
| 7 | `scripts/verify-field.mjs` | `node scripts/verify-field.mjs` | Bootstrap hors-ligne, **idempotence `clientRef`** (le rejeu ne double pas un appel), argumentaires par langue, agenda, devis partageable (création → vue publique → expiration → journal des vues). |
| 8 | `scripts/verify-history.mjs` | `node scripts/verify-history.mjs` | Timeline de stages sur le jeu de démo : seed → mouvements → déduplication → purge. **Exige un serveur lancé avec `DEV_SEED_TOKEN`** (envoyé en `x-dev-token`). |

Exemple :

```bash
CRM_EMAIL=admin@… CRM_PASSWORD=… \
API_URL=https://<service>.up.railway.app/api \
node scripts/verify-realtime.mjs
```

### 6.2 Les 6 gates visuels — INCALCULABLES

| # | Script | Objet |
| --- | --- | --- |
| 1 | `scripts/capture-pages.mjs` | rendu + comportement des écrans récents (`/settings`, fiche prospect, dialogue devis, `CallFormDialog`) |
| 2 | `scripts/capture-shell.mjs` | redesign de la barre latérale, états déployé/replié, persistance au rechargement |
| 3 | `scripts/shot-filters.mjs` | barres de filtres (contacts, phoning) |
| 4 | `scripts/verify-sort.mjs` | tri du tableau des prospects : clic réel, `?sortBy=`, ordre des lignes, diagnostic d'occulteur via `elementFromPoint` |
| 5 | `scripts/verify-sw.mjs` | boot hors-ligne de la PWA : route profonde servie depuis le precache, `NetworkFirst('pages')`, `navigateFallback` |
| 6 | `scripts/verify-phoning.mjs` | éditeur de lead / phoning : garde clavier (`isTypingTarget`), pas d'appel fantôme au `Entrée` |

> #### ⛔ Ces 6 gates ne peuvent pas tourner aujourd'hui
>
> Les six font `import puppeteer from 'puppeteer'`, et **puppeteer n'est pas
> installé** :
>
> - absent de `package.json` (`dependencies` et `devDependencies`) ;
> - absent de `package-lock.json` (aucune occurrence) ;
> - absent de `node_modules/` (`node_modules/puppeteer` et
>   `node_modules/puppeteer-core` n'existent pas).
>
> Lancer l'un d'eux échoue donc immédiatement sur
> `ERR_MODULE_NOT_FOUND` — avant même de tenter de lancer un navigateur.
>
> **Correctif :**
> ```bash
> npm i -D puppeteer
> ```
> (Le binaire `chrome-headless-shell` **est** présent dans
> `~/.cache/puppeteer/chrome-headless-shell/mac-139.0.7258.138/…`, donc le
> téléchargement sera court — mais `npm i -D puppeteer` reste nécessaire pour
> que la dépendance soit déclarée et que le lockfile soit cohérent.)
>
> **Défaut de portabilité complémentaire :** les six scripts codent en dur un
> chemin absolu vers ce binaire, par exemple
> `/Users/devops/.cache/puppeteer/chrome-headless-shell/mac-139.0.7258.138/chrome-headless-shell-mac-x64/chrome-headless-shell`
> — aux lignes 22 (`capture-pages.mjs`), 20 (`capture-shell.mjs`), 17
> (`shot-filters.mjs`), 17 (`verify-sort.mjs`), 21 (`verify-sw.mjs`) et 28
> (`verify-phoning.mjs`). Sur une autre machine, une autre version de Chrome, ou
> une architecture différente (Apple Silicon contre x64), le chemin n'existe pas.
> **À remplacer par `puppeteer.executablePath()`** dès que la dépendance est
> déclarée.
>
> *Remarque : `shot.mjs` à la racine du dépôt importe aussi puppeteer, mais il
> est listé dans `.gitignore` — ce n'est pas un gate suivi.*

### 6.3 Autres garde-fous (hors gates)

| Script | Lancement | Objet |
| --- | --- | --- |
| `scripts/check-sql.mjs` | `npm run check-sql` | Génère et affiche le SQL de chaque requête de reporting et vérifie qu'il est bien formé, **sans exécuter ni base de données**. Attrape colonnes inconnues et templates mal formés. |
| `scripts/check-ui.mjs` | `npm run check:ui` | Verrouille le contrat de fusion des `className` (`cn()`), piège d'un conflit Tailwind silencieux (`w-auto` battu par `w-full`). Lecture de fichiers, aucun navigateur. |
| `scripts/audit-ui-wiring.mjs` | `npm run audit:ui` | Audit **statique** du câblage : `<button>` sans `onClick` ni `type=submit/reset` ni `form`, `<a>` sans `href` ou `href="#"`, `<Link to="">`, handlers vides, `<form>` sans `onSubmit`. Aucun réseau. Exécuté en CI. |
| `scripts/audit-ui-runtime.mjs` | `npm run audit:ui:runtime` | Audit **runtime** : connexion, visite des 26 routes, contrôle rendu non vide, absence de 5xx et d'erreurs console, résolution des liens internes. Requiert `APP_URL`, `CRM_EMAIL`, `CRM_PASSWORD`. Sur un serveur local, relancer l'API entre deux lots : le quota `stream-token` (30/15 min) provoque des 429 SSE sans impact sur le rendu. |

---

## 7. Variables d'environnement

### 7.1 Variables lues par le code applicatif

| Variable | Rôle | Conséquence de l'absence / d'une valeur fausse |
| --- | --- | --- |
| `DATABASE_URL` | Connexion Postgres (`Pool`, `max: 10`) | **Obligatoire.** `server/db/index.ts` fait `process.exit(1)` au chargement du module : message `FATAL: DATABASE_URL must be set. Example: …`. L'API ne démarre pas, et `/api/health` ne répond jamais. |
| `PORT` | Port d'écoute | Défaut `3001`. Un port différent casse les gates locaux et le proxy Vite (`vite.config.ts` cible `http://localhost:3001`). |
| `JWT_SECRET` | Signature des JWT de session (7 j) et de flux (10 min) | **Absent** → repli silencieux sur `crm-secret-key-change-in-production`. En `NODE_ENV=production` → `FATAL` + `exit(1)`. Le serveur refuse aussi une valeur qui contient un espace, qui commence par `openssl`/`npx`/`node`/`echo`/`cat`, ou qui fait moins de 32 caractères. Un mauvais secret en dev = sessions et jetons de flux signés avec la valeur de secours, donc **incompatibles entre deux instances**. |
| `CORS_ORIGIN` | Allowlist CORS (liste séparée par des virgules, espaces coupés) | Défaut `http://localhost:5173`. En prod, si l'URL Cloudflare n'y est pas, **le navigateur bloque tous les appels** — symptomôme : l'app se charge, puis « chargement » figé, sans 401. |
| `NODE_ENV` | Bascule la gravité du contrôle `JWT_SECRET` | Défaut : développement → simple `WARNING`. `production` → `exit(1)`. |
| `UPLOAD_DIR` | Répertoire des imports de fichiers (`routes/import.ts`) | Défaut `os.tmpdir()/crm-uploads`. Sans volume, les fichiers d'import sont **perdus à chaque redémarrage** de l'instance. |
| `DEV_SEED_TOKEN` | Active les routes `/api/dev` | Absent : le router répond **404 sur tout `/api/dev`** (les routes « n'existent pas »). Présent : `POST /api/dev/seed-demo` exige **à la fois** une session `admin` et l'en-tête `x-dev-token`. C'est ce que `smoke.mjs` vérifie sur la prod (doit répondre 404). |
| `SMTP_HOST` | Active l'envoi d'e-mails | **Absent : rien ne part jamais.** Voir §7.2. |
| `SMTP_PORT` | Port SMTP | Défaut `587`. |
| `SMTP_SECURE` | `1` → TLS direct (typiquement `465`) | Absent → connexion non sécurisée sur le port indiqué (`STARTTLS` si le serveur l'exige). |
| `SMTP_USER` / `SMTP_PASS` | Authentification SMTP | Si `SMTP_USER` est absent, **aucune authentification n'est envoyée** : échec sur tout serveur exigeant une authentification, à chaque tentative. |
| `SMTP_FROM` | Adresse expéditeur | Défaut `SMTP_USER`, sinon `crm@localhost` — un `@localhost` finit dans les en-têtes, donc dans les refus de SPF/DMARC. |

### 7.2 SMTP non configuré — le piège silencieux

`drainOutbox()` (`server/utils/digest.ts`) traite 10 lignes `pending` par tick :

- **Sans `SMTP_HOST`**, aucune exception n'est levée : chaque ligne reçoit
  `lastError = 'SMTP non configuré (SMTP_HOST absent)'`, son `status` **reste
  `pending`**, et `nodemailer` n'est même pas importé (import dynamique).
- L'API continue de fonctionner normalement. Les notifications in-app, le flux
  SSE, les alertes : rien ne change. **Rien ne se voit à l'écran.**
- Leffects concerned: digest quotidien, alertes critiques et réponses aux
  demandes — **pour la réponse aux demandes, l'admin doit normalement aussi
  notifier via `/api/notifications`** : la notification in-app, elle, part
  bien ; c'est l'e-mail qui reste en attente.
- Le compteur `attempts` **n'est pas incrémenté** dans ce cas (le `+1` est dans
  le bloc d'envoi), donc une ligne bloquée pour absence de SMTP **ne passera
  jamais en `failed`** : elle reste `pending` indéfiniment.
- Diagnostic : `GET /api/admin/outbox` (admin) renvoie les 20 dernières lignes
  avec `status`, `attempts` et `lastError`.

Conséquence à retenir : **`outbox.pending > 0` avec `lastError` « SMTP non
configuré » n'est pas une panne de l'application — c'est une variable
d'environnement manquante.** Le remediate consiste à poser `SMTP_HOST`,
`SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`, puis **redémarrer le
service** ; les lignes `pending` sont reprises au tick suivant (≤ 5 min).

### 7.3 Variables des scripts (hors application)

| Variable | Lue par |
| --- | --- |
| `API_URL`, `CRM_EMAIL`, `CRM_PASSWORD`, `CRM_REP_EMAIL`, `CRM_REP_PASSWORD`, `CRM_TOKEN`, `DEV_SEED_TOKEN`, `DEV_TOKEN` | les 8 gates API |
| `BACKUP_ROOT`, `BACKUP_KEEP`, `BACKUP_DATABASE_URL`, `RAILWAY_ENVIRONMENT`, `DATABASE_PUBLIC_URL`, `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE` | `scripts/backup-postgres.mjs` |

### 7.4 Variable front

| Variable | Rôle | Conséquence de l'absence |
| --- | --- | --- |
| `VITE_API_URL` | Base de l'API (`src/lib/api.ts`), lue **au build** | Défaut `/api` = même origine. En hébergement séparé sans cette variable, le front appelle Cloudflare Pages au lieu de Railway et toutes les requêtes renvoient `index.html`. À passer au **build Cloudflare Pages** (`VITE_API_URL=... npm run build`), pas dans Railway. |

---

## 8. Commandes utiles

### 8.1 Alias npm réellement présents dans `package.json`

| Commande | Contenu | Commentaire |
| --- | --- | --- |
| `npm run dev` | `concurrently` dev:server + dev:client | Vite 5173 + API 3001, proxy `/api` |
| `npm run dev:client` | `vite` | front seul |
| `npm run dev:server` | `tsx watch --env-file=.env server/index.ts` | **charge `.env`** |
| `npm run build` | `vite build` | produit `dist/` (PWA + SW) |
| `npm run typecheck` | `tsc --noEmit` | |
| `npm start` | `tsx server/index.ts` | ⚠️ **ne charge PAS `.env`** — voir §8.3 |
| `npm run seed` | `tsx --env-file=.env server/seed.ts` | **charge `.env`** |
| `npm run backup` | `node scripts/backup-postgres.mjs` | alias de `backup:db` |
| `npm run backup:db` | `node scripts/backup-postgres.mjs` | dump + purge auto |
| `npm run restore:db` | `node scripts/backup-postgres.mjs restore` | accepte `-- <dossier> [--dry-run] [--allow-drift]` |
| `npm run backup:check` | `node scripts/backup-postgres.mjs check` | cible + joignabilité |
| `npm run backup:prune` | `node scripts/backup-postgres.mjs prune` | |
| `npm run smoke` | `node scripts/smoke.mjs` | **vise la prod par défaut** |
| `npm run check-sql` | `tsx scripts/check-sql.mjs` | SQL formaté, sans base |
| `npm run check:ui` | `tsx scripts/check-ui.mjs` | contrat `className` |
| `npm run seed:demo` | `node scripts/seed-demo.mjs` | seed direct Postgres (`-- --dry-run`, `-- --undo`) |
| `npm run verify:phoning` | `node scripts/verify-phoning.mjs` | ⚠️ **INCALCULABLE** (§6.2) |

### 8.2 Scripts sans alias npm — forme obligatoire

```bash
node scripts/verify-realtime.mjs
node scripts/verify-alerts.mjs
node scripts/verify-today.mjs
node scripts/verify-loop.mjs
node scripts/verify-quality.mjs
node scripts/verify-field.mjs
node scripts/verify-history.mjs

node scripts/capture-pages.mjs     # INCALCULABLE
node scripts/capture-shell.mjs     # INCALCULABLE
node scripts/shot-filters.mjs      # INCALCULABLE
node scripts/verify-sort.mjs       # INCALCULABLE
node scripts/verify-sw.mjs         # INCALCULABLE

node scripts/detect-language.mjs    # heuristic | crawl | stats | apply
node scripts/lib/language.mjs      # bibliothèque partagée, ne s'exécute pas seule
```

### 8.3 ⚠️ Le piège `npm start`

`"start": "tsx server/index.ts"` — **sans `--env-file`**, contrairement à
`dev:server` et `seed` qui l'ont. En local, `npm start` démarre donc sans
`.env` et s'arrête net :

```
FATAL: DATABASE_URL must be set. Example: postgres://user:password@localhost:5432/crm
[exit 1]
```

Le même piège concerne `check-sql`, `check:ui`, `backup*`, `seed:demo` et
`detect-language` : aucun ne charge `.env` (ils lisent les variables de
l'environnement du shell).

Formes correctes :

```bash
# Lancer l'API en local avec le .env
npx tsx --env-file=.env server/index.ts

# Ou sans .env, en passant la variable
DATABASE_URL=postgresql://… npx tsx server/index.ts

# Idem pour les scripts qui lisent l'environnement
DATABASE_URL=postgresql://… npx tsx scripts/check-sql.mjs
```

En production Railway, aucun `.env` n'est lu : les variables viennent de
l'environnement Railway, et `npm run start` est correct.

---

## 9. Points ouverts / à vérifier

| # | Point | Nature |
| --- | --- | --- |
| 1 | **6 gates visuels incalculables** — `puppeteer` absent de `package.json`, `package-lock.json` et `node_modules`. Correctif : `npm i -D puppeteer`, puis remplacer les 6 chemins absolus codés en dur par `puppeteer.executablePath()`. | Bloquant, connu |
| 2 | **Pièces jointes chat dans la base** : `chat_attachments` (octets BYTEA, 2 Mio max/image) est incluse dans le backup, ce qui alourdit dumps et restaurations. Les **uploads orphelins** (`message_id IS NULL`) sont **purgés automatiquement** après **24 h** par le tick de maintenance du chat (~6 h, lots de 200 × 10, `DELETE` conditionnel revalidant `message_id IS NULL`) ; le nettoyage manuel n'est qu'un **repli / diagnostic**. Voir §4.5 et `docs/operations.md` §21.5. | Risque de croissance résiduel (backup), à surveiller |
| 3 | **`smoke.mjs` vise la production par défaut.** Lancer `npm run smoke` sans `API_URL` exécute ~90 requêtes authentifiées sur l'environnement de production. Toujours poser `API_URL` explicitement. | Risque d'exploitation |
| 4 | **Aucune route d'escalade d'alerte** dans le code (uniquement `ack`). La procédure « acquitter puis escalader » de §2.1 s'arrête donc à « Ouvrir la fiche ». | À arbitrer |
| 5 | **Aucun endpoint « briefs non acquittés »** : `GET /api/briefs` ne renvoie qu'un `acked` (booléen, pour l'appelant) et un `ackedBy` (compte). | Confort d'exploitation |
| 6 | **`railway.json` sans `buildCommand`** alors que `.railwayignore` exclut `src` et les configs Vite, et que `package.json` déclare `build: vite build`. Vérifier les logs de build Railway. | `[A VERIFIER]` |
| 7 | **Exports CSV de `/admin/pilotage` en chemin relatif** (`/api/admin/compliance/optouts.csv`) : en hébergement séparé, la requête part vers Cloudflare Pages et reçoit `index.html`. | `[A VERIFIER]` en prod |
| 8 | Purge de rétention : les deux `DELETE` (`activity_events`, `audit_log`) ne sont pas dans une transaction commune ; un échec partiel laisserait la base à moitié purgée. | Connaisance, faible probabilité |
| 9 | `npm start` ne charge pas `.env` ; piège documenté en §8.3, candidat à un correctif dans `package.json`. | Correctif possible |
| 10 | Toute référence à la panne `opendirectoryd` de §5 relève de l'historique d'exploitation ; le corps exact du shim SSH2 est reconstitué. | `[A VERIFIER]` |

---

## 10. R5 — Répartition, équipes, quotas et monitorage

### 10.1 Nouvelle URL de production et contrôles de base

La production tourne sur Railway, projet `robust-dream`, service `crm-app` :

- API : `https://crm-app-production-f268.up.railway.app`
- Front : `https://app-aigency.pages.dev` (Cloudflare Pages, projet
  `app-aigency`, `VITE_API_URL` figée au build vers l'API ci-dessus)
- Base : service Railway `Postgres`, rôles `crm_app` (API) et `crm_migrator`
  (migrations). Après R5 : **49 migrations appliquées, 0 en attente**.

```bash
curl -fsS "$API/health" | jq '{status, version}'
curl -fsS "$API/health/ready" | jq .status
curl -fsS -H "X-Ops-Token: $OPS_HEALTH_TOKEN" "$API/health/ops" \
  | jq '{status, migrations: .checks.migrations, http: .checks.http}'
```

Attendu : `status: ok`, `migrations {ok:true, applied:49, pending:0,
unknown:0}`, `checks.http` présent. Le jeton reste dans l'en-tête, jamais dans
l'URL. Un `checks.http.ok=false` signale un 5xx récent mais **ne change pas** le
statut HTTP de la sonde.

### 10.2 Répartition des prospects — `/admin/repartition`

- Entrée de navigation **Répartition** (section « Piloter »), réservée aux
  admins. L'écran est **strictement en lecture seule** : il ne réaffecte aucun
  prospect. L'action de masse reste `/admin/attribution`.
- API : `GET /api/admin/distribution`, avec `authMiddleware + requireAdmin`.
  - anonyme → **401** (pas 404 : la route existe) ;
  - agent → **403** ;
  - admin → **200** avec `{generatedAt, totals, agents}`.
- `totals` : `unassigned`, `assigned`, `activeAgents`, `activeAgentProspects`.
  `agents[]` : identité professionnelle (`id`, `name`, `email`), nombre de
  prospects actifs, nombre de villes, cinq premières villes, liste complète et
  date du dernier appel. Aucune coordonnée de prospect.
- Cinq agrégats SQL lancés en parallèle, jamais une requête par agent.
- Vérification négative :

```bash
curl -sS -o /dev/null -w '%{http_code}\n' "$API/admin/distribution"
# attendu : 401 sans session ; 403 avec un agent ; 200 avec un admin
```

- Ne pas déduire une affectation de cet écran et ne pas appeler une route
  d'écriture pour « corriger » la répartition : la seule écriture est
  `/admin/attribution` (aperçu → confirmation → annulation 5 min).

### 10.3 Équipes et membres — `/users`

- `/users` → carte **Équipes**. Le compteur « N membre(s) » et la liste lisent
  `team_members` ; la fiche d'un compte lit `users.team_id` (équipe
  principale).
- Depuis R5, les deux sources sont écrites dans la **même transaction** :
  `PUT /api/auth/users/:id` avec `teamId` migre l'appartenance principale,
  `POST /api/auth/teams/:id/members` ajoute la ligne et ne pose
  `users.team_id` que s'il est vide, `DELETE /api/auth/teams/:id/members/:userId`
  retire la ligne et remet l'équipe principale à `NULL` si c'était la même.
  Rejouer un retrait est idempotent (`removed: false`).
- La migration `0048_team_members_backfill.sql` a créé les appartenances
  manquantes pour les comptes ayant déjà une équipe principale. Elle est
  additive et idempotente.
- Contrôle de cohérence en lecture seule :

```sql
SELECT COUNT(*) AS missing_memberships
  FROM users u
  LEFT JOIN team_members tm
    ON tm.team_id = u.team_id AND tm.user_id = u.id
 WHERE u.team_id IS NOT NULL
   AND tm.user_id IS NULL;
```

Attendu : **0**. Ne pas corriger `team_members` en SQL : utiliser `/users` ou
les routes `/api/auth/teams/*`, qui auditent l'action et mettent les deux
sources à jour.

### 10.4 Quotas de file — `/admin/campaigns`

- Interface : `/admin/campaigns` → panneau **Quotas** par agent (admin
  uniquement).
- API, montée sous `/api/queue` (auth globale puis `requireAdmin`) :

| Méthode | Chemin | Effet |
|---|---|---|
| `GET` | `/api/queue/quotas` | liste `{quotas:[…]}` |
| `PUT` | `/api/queue/quotas/:userId` | upsert `{campaignId?, dailyCalls?, dailyRdv?, maxConcurrent?}` |
| `DELETE` | `/api/queue/quotas/:quotaId` | supprime un quota ; 404 `quota_not_found` si inconnu |

- `campaignId` absent ou `null` = quota global de l'agent ; sinon quota propre
  à la campagne. Les trois compteurs acceptent `null` (pas de limite). L'upsert
  est unique sur `(user_id, COALESCE(campaign_id, 0))`.
- Les quotas sont consommés par `GET /api/queue/next`. Un **204** porte
  `X-Queue-Reason` : il distingue un quota atteint d'une file vide ou d'une
  distribution manuelle. Ne pas interpréter un 204 comme une panne.
- Un appel anonyme reçoit 401 ; un agent reçoit 403. Ne pas modifier
  `agent_quotas` en SQL : le panneau et les routes sont la voie auditée.

### 10.5 Monitorage Better Stack

- Moniteur HTTP Better Stack : **monitor #5184216**, à ouvrir dans Better
  Stack → **Monitors** (`https://uptime.betterstack.com/team/<workspace>/monitors/5184216`,
  le segment `<workspace>` dépend de l'espace de travail).
- Sonde surveillée : `https://crm-app-production-f268.up.railway.app/api/health/ops`,
  méthode **GET**, intervalle **60 s**, **2 confirmations**, timeout **10 s**,
  en-tête `X-Ops-Token: <OPS_HEALTH_TOKEN>`, statut attendu **200**.
- Le jeton est un secret de monitorage : il reste côté Better Stack, jamais
  dans l'URL ni dans ce document.
- `checks.http.ok=false` (5xx récent) ne change pas le statut HTTP : pour être
  paged sur les 5xx, ajouter une assertion de corps `"ok":false` ou une alerte
  sur les logs `level":"error"`. Sinon le monitor reste vert malgré les 5xx.
- Après un déploiement : vérifier le monitor vert et
  `checks.http.totalRequests` qui augmente. **401** = jeton absent/faux ;
  **404** = `OPS_HEALTH_TOKEN` absent ou blanc côté API.
