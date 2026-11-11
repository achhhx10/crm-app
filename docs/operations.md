# Opérations — santé, observabilité, sauvegardes et charge

Ce document est le mode d'emploi d'exploitation du CRM. Il décrit ce que
signifient les sondes, ce qu'affiche le cockpit admin, comment les workers se
comportent, et les gestes sûrs en cas d'incident.

Règle générale : **aucune commande de ce document ne doit viser la production
sans avoir été répétée sur une base locale ou de recette**, et aucune n'écrit
de données métier à la main.

Le monitorage Better Stack, le jeton `OPS_HEALTH_TOKEN` et le heartbeat de
sauvegarde sont détaillés dans `docs/observability.md`.

---

## 1. Sondes HTTP

| Route | Usage | Base de données | Réponse |
|---|---|---|---|
| `GET /api/health` | contrat historique, compatibilité monitoring | non | `200 {status,uptime,version}` |
| `GET /api/health/live` | liveness plateforme (redémarrer le process ?) | **non** | `200 {status,uptime,version,timestamp}` |
| `GET /api/health/ready` | readiness (router du trafic ?) | `SELECT 1` ≤ 2 s | `200` ou `503` |
| `GET /api/health/ops` | diagnostic d'exploitation protégé (DB, migrations, workers, outbox, sauvegarde, S3 optionnel) | `SELECT 1` + agrégats | `200 ok/degraded` ou `503 critical` |

### Liveness

`/api/health/live` ne lit que `process.uptime()`, la version et l'horloge.
Elle ne touche ni la base, ni les workers, ni le bus. **C'est la seule sonde à
utiliser pour un redémarrage automatique** : une base momentanément lente ne
doit pas faire tuer un process sain.

### Readiness

`/api/health/ready` exécute `SELECT 1` avec un plafond de 2 secondes, puis lit
l'état du bus et des trois workers.

- `db.ok = false` → **HTTP 503**. L'API ne peut pas servir une requête métier.
- Base OK, bus PG non écouté ou un worker arrêté → **HTTP 200 `degraded`**.
- Tout est prêt → **HTTP 200 `ok`**.

Pourquoi les workers arrêtés ne rendent pas 503 : la suite de tests monte
l'application réelle **sans** `startServer()`, donc sans timers. Un 503
systématique confondrait « API incapable de servir » avec « tâche de fond non
démarrée ». Une plateforme qui veut retirer une instance dégradée du trafic
peut le faire sur `checks.workers.running`.

Le mode bus `memoire` est normal en mono-instance : `listening=false` n'est
alors **pas** une panne. En mode `pg`, `listening=false` est une dégradation.

### Ops health (protégée)

`GET /api/health/ops` est la sonde d'exploitation complète. Elle est protégée
par `OPS_HEALTH_TOKEN` :

- jeton absent ou blanc → **404** (la route ne se révèle pas) ;
- jeton absent/faux → **401** ;
- `Authorization: Bearer <jeton>` ou `X-Ops-Token: <jeton>` valide → diagnostic.

Elle vérifie la base (`SELECT 1` ≤ 2 s), les migrations en attente (fichiers
`loadMigrations` vs `schema_migrations`), les quatre workers (`expiry`,
`cadence`, `import`, `chatMaintenance`), l'outbox e-mail (`pending`, `failed`,
âge de la plus ancienne, `smtpConfigured`), la dernière sauvegarde `database`
réussie de `ops_backup_runs` (**< 26 h**) et, si `OPS_BACKUP_S3_*` est
configuré, un `HEAD` S3 optionnel. Depuis R5, elle expose aussi
`checks.http` (compteurs HTTP en mémoire, §28.2).

- **503 `critical`** : base injoignable, migration en attente/inconnue, aucune
  sauvegarde réussie ou dernière sauvegarde > 26 h.
- **200 `degraded`** : workers arrêtés, outbox en échec/ancienne sans
  `SMTP_HOST` (voir §3 pour l'API Brevo), sonde S3 configurée mais en échec.
- **200 `ok`** : tout est sain.

`checks.http` est un compteur **en mémoire, par processus** : `ok` passe à
`false` dès qu'un 5xx a été émis dans la fenêtre
`OPS_HTTP_5XX_WINDOW_MIN` (défaut 15 min), mais il ne modifie **pas** le statut
global de la route. Un 5xx isolé reste donc un signal de diagnostic (voir
§28.2), pas un `degraded` automatique.

Aucun DSN, jeton, nom de bucket, endpoint, chemin, corps d'e-mail ou message
d'erreur de worker n'est renvoyé. Le jeton se génère avec
`openssl rand -hex 32` et ne doit jamais passer en query string. Configuration
Better Stack (monitor 60 s, 2 confirmations, e-mail/Slack, heartbeat 24 h/2 h)
dans `docs/observability.md`.

Aucune sonde ne renvoie de DSN, jeton, chemin de fichier, donnée prospect ou
pile d'erreur. Les chemins publics sont déclarés dans
`server/middleware/globalAuth.ts` ; toute autre route `/api` reste protégée par
défaut. `/api/health/ops` est montée avec les sondes, avant cette protection
globale, et porte son propre jeton : elle n'est ni publique, ni accessible avec
un Bearer utilisateur.

---

## 2. Cockpit admin `/admin/health`

Page : `src/pages/admin/HealthPage.tsx` (route `admin: true`, entrée de menu
« Santé »). API : `GET /api/admin/observability`, protégée par
`authMiddleware + requireAdmin` (401 anonyme, 403 agent). Rafraîchissement
automatique toutes les 10 s + bouton manuel. Le dernier état valide est
conservé si un rafraîchissement échoue.

Champs exposés :

| Bloc | Contenu |
|---|---|
| process | version, uptime, horodatage, version Node, PID, RSS |
| `db` | `ok`, `latencyMs` (sonde `SELECT 1`), pool `{total,idle,waiting}` |
| `eventBus` | mode (`memoire`/`pg`), canal, `listening`, compteurs (publiés, reçus, perdus, erreurs) |
| `workers` | `expiry`, `cadence`, `import` : `running`, `intervalMs`, dernier passage, dernière erreur nettoyée, résumé du dernier résultat |
| `queue` | `pending`, `claimed`, `inProgress`, `done`, `activeClaims`, `dueFollowUps` |
| `imports` | `queued`, `running`, `completed`, `failed`, `cancelled` |
| `sse` | `connections` ouvertes **sur cette instance** |

Si la base tombe, l'endpoint répond quand même : `db.ok=false`, `queue=null`,
`imports=null`. Le cockpit ne doit pas renvoyer 500 pendant l'incident qu'il
sert à expliquer. Les erreurs de worker sont expurgées (DSN, chemins, jetons)
et bornées à 300 caractères ; aucune pile n'est renvoyée.

Les compteurs `queue` et `imports` sont des agrégats SQL uniques : jamais une
requête par campagne ou par job.

---

## 3. Workers

Cinq balayages sont démarrés par `startServer()` via
`server/workers/index.ts` :

| Worker | Intervalle | Rôle |
|---|---|---|
| `expiry` | 60 s | libère les `queue_claims` expirés et remet les fiches en `pending` |
| `cadence` | 60 s | remet en file les relances dues et signale les SLA de rappel dépassés |
| `import` | 2 s | reprend les imports interrompus puis traite au plus un job |
| `chatMaintenance` | 6 h | purge les brouillons inactifs (30 j), les pièces jointes orphelines (24 h, objet S3 inclus) et les signalements traités (365 j) |
| `backup` | 1 h | déclenche la sauvegarde hors site chiffrée si la dernière réussite a plus de 24 h (§8) |

Les jobs historiques (outbox e-mail, rappels de rendez-vous, digest) restent
dans `server/index.ts` : un tick de 60 s avec des gardes de 5 minutes.

Les envois sensibles **court-circuitent ce délai** : après un reset de mot de
passe, une demande d'accès publique, une invitation, une approbation ou un
refus de recrutement, `drainOutbox()` est appelé immédiatement (best effort,
jamais bloquant). Un verrou mono-processus empêche deux drains concurrents
d'envoyer deux fois la même ligne. Sans ce drain, l'e-mail attendait jusqu'à
5 minutes — assez pour croire qu'il n'arriverait jamais.

Le planificateur `backup` et la purge `chatMaintenance` ne figurent pas dans
`WorkerRegistryStatus` : `/api/health/ready`, `/api/health/ops` et le cockpit
gardent la même forme. L'état du planificateur se lit dans les logs
(`[backup] …`), `backupWorkerStatus()` et `ops_backup_runs`.

Un tick ne lève jamais : l'erreur est stockée dans `lastError`, loggée, et le
tick suivant reprend. Un worker « Arrêté » dans le cockpit signifie que son
timer n'est pas démarré (process en test, démarrage partiel, arrêt en cours),
pas nécessairement que la dernière exécution a échoué : les deux informations
sont distinctes (`running` vs `lastError`).

### E-mail sortant : API Brevo (Railway)

Railway **bloque le SMTP sortant** : les ports 587, 465 et 2525 partent en
timeout, donc un `SMTP_HOST` Brevo ne suffit pas en production.

Le drain de `email_outbox` choisit son transport à chaque ligne :

| Condition | Transport |
|---|---|
| `BREVO_API_KEY` défini | `POST https://api.brevo.com/v3/smtp/email` (HTTPS 443) |
| sinon `SMTP_HOST` défini | nodemailer SMTP (dev/local) |
| aucun des deux | ligne laissée `pending`, `last_error` explique le manque |

- L'API est prioritaire même si `SMTP_HOST` est encore défini : inutile de
  retirer l'ancienne configuration SMTP pour basculer.
- Expéditeur : `SMTP_FROM` (`"Nom" <adresse>` ou adresse nue), repli
  `SMTP_USER`, puis `crm@localhost`.
- **Domaine expéditeur** : tant que `SMTP_FROM` pointe sur une adresse grand
  public (`@gmail.com`, `@outlook.com`…), Brevo réécrit l'expéditeur en
  `<local>@<id>.brevosend.com` pour rester aligné SPF/DKIM. Les e-mails partent,
  mais l'adresse affichée n'est pas la marque et le classement en spam est plus
  probable. Dès qu'un domaine est disponible : l'ajouter dans Brevo
  (Senders → Domains), publier SPF/DKIM/DMARC, puis basculer `SMTP_FROM` sur
  `Aigency <no-reply@domaine>` et redéployer l'API.
- `reply_to` : `SMTP_REPLY_TO` s'il est défini.
- Un 4xx/5xx Brevo est enregistré dans `last_error` (`Brevo HTTP 401: ...`),
  tronqué à 200 caractères. Le backoff existant est conservé : la ligne reste
  `pending` puis passe `failed` après 6 tentatives.
- La clé API, le mot de passe SMTP et le corps HTML ne sont jamais journalisés :
  `last_error` ne reprend que le statut et le champ `message` Brevo, avec la clé
  masquée si elle y apparaît.

Tester sans envoyer :

```bash
BREVO_API_KEY=... SMTP_FROM='CRM <no-reply@example.com>' \
  node scripts/test-email.mjs --to destinataire@example.com --dry-run
```

Envoyer réellement :

```bash
BREVO_API_KEY=... SMTP_FROM='CRM <no-reply@example.com>' SMTP_REPLY_TO=support@example.com \
  node scripts/test-email.mjs --to destinataire@example.com
```

Le script utilise l'API Brevo si `BREVO_API_KEY` est présent, sinon SMTP ; il
n'imprime ni la clé ni le mot de passe. `SMTP_FROM` doit utiliser un expéditeur
validé (SPF/DKIM/DMARC) dans Brevo, sinon l'API renvoie 400.

Limite connue de la sonde : `GET /api/health/ops` expose encore
`outbox.smtpConfigured` à partir de `SMTP_HOST` seul. Avec uniquement
`BREVO_API_KEY`, la sonde peut signaler l'outbox en attente comme dégradée ;
laisser `SMTP_HOST` renseigné (le drain utilisera quand même l'API) en attendant
l'alignement de la sonde.

---

## 4. Imports : reprise et diagnostic

- Un job passe par `queued → running → completed|failed|cancelled`.
- Toutes les 2 s, le worker reprend **un** job `queued`. La progression est
  visible via `processedRows / totalRows`.
- Au démarrage, `recoverStaleImportJobs()` remet en `queued` les jobs
  `running` dont `startedAt` (ou `updatedAt` à défaut) date de plus de
  **10 minutes**. Si le fichier a disparu du disque, le job passe en `failed`
  avec « Fichier d'import introuvable ».
- Un job bloqué en `running` depuis moins de 10 minutes n'est pas volé : le
  worker en cours peut encore avancer.
- `cancel` n'est accepté que pour `queued`/`running` ; un job terminal renvoie
  409.
- Les erreurs de ligne sont plafonnées dans `errors` (JSONB) et exportables en
  CSV via `GET /api/import/jobs/:id/errors.csv`. `file_path` n'est **jamais**
  renvoyé par l'API.
- Le disque qui contient les fichiers d'import doit être persistant entre deux
  redémarrages, sinon la reprise échouera en `Fichier d'import introuvable` :
  c'est volontaire (mieux vaut un échec explicite qu'un import partiel cru
  terminé).

En cas d'import bloqué : vérifier `imports.running` dans le cockpit, les logs
du worker, l'existence du fichier, puis redémarrer le process (la reprise est
automatique). Ne pas modifier `import_jobs` à la main en production.

---

## 5. SSE et reconnexion

- `GET /api/stream` est authentifié par un jeton court `?t=` (EventSource ne
  sait pas envoyer d'en-tête `Authorization`).
- Le serveur envoie `retry: 3000` : le navigateur reconnecte après 3 s.
- Un heartbeat `: ping` part toutes les 25 s pour traverser les proxys.
- À la reconnexion, `Last-Event-ID` (natif) ou `?cursor=` rejoue **au plus 50**
  événements. Un trou plus grand est comblé par le chargement de la page, pas
  par le flux.
- Un client trop lent (buffer > 1 Mo) est déconnecté proprement : la
  reconnexion reprend le curseur.
- Le compteur `sse.connections` est **par processus**. Derrière plusieurs
  répliques, additionner les valeurs de chaque instance ; ce n'est pas un
  compteur global en base.
- Vérifier qu'un proxy (Railway, Nginx, CDN) ne coupe pas les réponses
  longues : `X-Accel-Buffering: no` est déjà envoyé.

---

## 6. Index de performance (migration 0011)

Migration additive `0011_perf_indexes.sql` :

| Index | Table | Définition |
|---|---|---|
| `idx_calls_user_date` | `calls` | `(user_id, date DESC)` |
| `idx_calls_date_desc` | `calls` | `(date DESC)` |
| `idx_deals_contact_signed` | `deals` | `(contact_id, signed_at DESC)` |
| `idx_contacts_dnc_active` | `contacts` | `(dnc) WHERE COALESCE(dnc,0)=1` |

Deux noms demandés existaient déjà dans `0000_baseline` avec une autre
définition ; `CREATE INDEX IF NOT EXISTS` les aurait ignorés silencieusement.
Ils sont donc publiés sous `idx_calls_date_desc` et `idx_contacts_dnc_active`.
Les index historiques `idx_calls_date` et `idx_contacts_dnc` restent en place :
**aucun DROP**. Un btree `calls(date)` ASC sert déjà `ORDER BY date DESC` en
parcours inverse ; l'index DESC explicite est conservé pour la lisibilité et
les plans futurs.

Les index sont créés sans `CONCURRENTLY` : le runner exécute chaque migration
dans une transaction. Sur une très grosse table de production, planifier la
migration hors pointe ; le verrou d'index est bref mais réel.

---

## 7. Migrations

```bash
export DATABASE_URL="postgresql://postgres:postgres@localhost:5433/crm"

npm run migrate:status
npm run migrate -- --dry-run
npm run migrate
```

- Le CLI ne charge **jamais** `.env` : exportez la variable explicitement.
- Il refuse un hôte non local sauf `MIGRATE_ALLOW_REMOTE=1` ou
  `--allow-remote`. Ne jamais utiliser cette dérogation pour la production.
- Une migration déjà appliquée est protégée par checksum : on ne modifie
  jamais un fichier appliqué, on en crée un nouveau.
- Toute migration doit rester **additive et idempotente** : le serveur les
  applique au démarrage (`dbReady`).
- En cas d'échec, le serveur ne démarre pas et nomme la migration fautive.
  Corriger le fichier **avant** qu'il soit appliqué ; après application, créer
  une migration corrective.
- `npm run migrate:baseline` sert uniquement à une base existante déjà
  conforme, sans rejouer `0000`.

Rollback : il n'y a pas de `down`. La marche arrière est une restauration de
sauvegarde (§8) ou une migration additive compensatoire.

Voir aussi : [Catalogue des machines à états](state-machines.md) — manifestes, API de transition et codes 403/409.

---

## 8. Sauvegarde / restauration

Le script `scripts/backup-postgres.mjs` couvre toutes les tables `USER` du
schéma public (une exclusion documentée : `rep_presence`, table de présence
éphémère).

```bash
npm run backup:db                         # dump dans backups/pg-<timestamp>/
npm run backup:check                      # cible, connexion, couverture
npm run backup:check -- backups/pg-...    # contrôle ligne à ligne
npm run restore:db -- backups/pg-... --dry-run
npm run restore:db -- backups/pg-... --yes
npm run backup:prune                      # BACKUP_KEEP, défaut 14
```

Variables : `DATABASE_URL` (ou `BACKUP_DATABASE_URL` pour forcer une cible),
`BACKUP_ROOT`, `BACKUP_KEEP`. Le script affiche la cible avant d'écrire : une
sauvegarde qui vise la mauvaise base est pire que pas de sauvegarde.

### Sauvegarde hors site quotidienne (worker `backup`)

L'archive chiffrée (`scripts/backup-offsite.mjs`) est déclenchée par l'API :
aucun cron externe n'est nécessaire. Toutes les heures, le worker compare
l'horloge à la dernière ligne `ops_backup_runs` (`kind='database'`,
`status='success'`) et lance le script si aucune réussite n'existe ou si la
dernière date a plus de **24 h**.

Le planificateur est actif seulement si :

- `BACKUP_S3_ENDPOINT`, `BACKUP_S3_BUCKET` et `BACKUP_ENCRYPTION_KEY` sont
  définis et non blancs ;
- `NODE_ENV` n'est pas `test` ;
- `BACKUP_SCHEDULE_ENABLED` n'est pas `false` (mettre `false` pour suspendre
  les sauvegardes automatiques sans retirer la configuration S3).

Garde-fous anti-double exécution : le tick est mono-flight dans le process, un
enfant encore en cours bloque le suivant, et une ligne `status='running'`
démarrée depuis moins de **2 h** bloque le déclenchement. Une ligne `running`
plus ancienne est considérée comme abandonnée (crash) et ne bloque plus. En cas
de plusieurs instances API, c'est cette ligne en base qui évite un double
lancement ; le pire cas reste une sauvegarde concurrente, jamais une corruption
(chaque archive a son propre horodatage).

Le worker lance `node scripts/backup-offsite.mjs` avec le répertoire courant et
l'environnement du serveur. Il journalise uniquement le code de sortie et la
dernière ligne de `stderr` expurgée : ni la sortie complète, ni les variables
S3, ni la clé de chiffrement ne passent dans les logs de l'API.

Lancement manuel (utile pour valider la configuration ou rattraper une
sauvegarde) :

```bash
node scripts/backup-offsite.mjs --dry-run   # plan, aucune écriture réseau
node scripts/backup-offsite.mjs             # dump + chiffrement + upload
```

Un lancement manuel réussi écrit lui aussi la ligne `success` : le worker
suivant attendra 24 h. Le heartbeat est optionnel : si
`BACKUP_HEARTBEAT_URL` est défini, le script l'appelle après l'écriture de la
ligne `success` (et signale l'échec sur `/fail`) ; s'il est absent, seule
`/api/health/ops` surveille la fraîcheur.

Chaque exécution doit aussi être journalisée dans `ops_backup_runs`
(migration 0046) : une ligne `kind='database'`, `status='success'`,
`finished_at` non nul par sauvegarde réussie. C'est cette ligne que
`/api/health/ops` lit pour refuser une sauvegarde de plus de **26 h**. Un run
qui échoue reste `failed` avec un motif dans `error` ; ne pas le maquiller en
`success`.

Le heartbeat Better Stack complète la sonde : le runner appelle
`BACKUP_HEARTBEAT_URL` après l'écriture de la ligne `success`, avec
une période attendue de **24 h** et une grâce de **2 h** (26 h au total). Ne
pas pinger si la sauvegarde a échoué : le heartbeat doit expirer. Configuration
détaillée dans `docs/observability.md` §4.

Une restauration est destructive : toujours `--dry-run` d'abord, vérifier le
manifeste et les checksums, puis `--yes` sur une base identifiée. `--create-schema`
sert à restaurer dans une base vierge. Ne jamais restaurer par-dessus une
production sans fenêtre d'arrêt et sauvegarde fraîche.

---

## 9. Test de charge local

`scripts/load-test.mjs` (Node 20, aucune dépendance) ne fait que des `GET`.

```bash
node scripts/load-test.mjs --dry-run
node scripts/load-test.mjs --requests 500 --concurrency 25
node scripts/load-test.mjs --path /api/health/ready --requests 200
LOAD_TOKEN=... node scripts/load-test.mjs --path /api/admin/observability
```

Options : `--url` (défaut `http://127.0.0.1:3000`), `--path` (défaut
`/api/health`), `--requests` (100), `--concurrency` (10), `--timeout-ms`
(10000), `--token`/`LOAD_TOKEN`, `--dry-run`.

Garde-fou : une cible non locale est **refusée** (code 2) et le script affiche
la marche à suivre. L'unique dérogation est `ALLOW_REMOTE_LOAD=1`, réservée à
une recette explicite — jamais à la production. En cas de dérogation, le
script réaffiche l'origine et un avertissement.

Codes de sortie : `0` succès, `1` au moins un échec HTTP/réseau/timeout,
`2` garde ou arguments invalides. Mesures : p50/p95/p99, débit (req/s),
décompte des statuts, erreurs et timeouts. Aucun jeton n'est imprimé.

---

## 10. Checklist d'incident

1. **L'API ne répond plus**
   - `curl -sS $BASE/api/health/live` → si échec, le process/proxy est en cause.
   - `curl -sS $BASE/api/health/ready` → si 503, la base est en cause.
   - Cockpit : `db.ok`, `db.latencyMs`, pool `waiting` (saturation), RSS.
2. **Réponses lentes**
   - Latence DB et pool `waiting` ; vérifier les index 0011 et les requêtes
     lentes côté PostgreSQL.
   - `sse.connections` anormalement haut : clients fantômes ou proxy qui ne
     coupe pas les connexions mortes.
3. **Workers arrêtés / dégradés**
   - Vérifier `running`, `lastRunAt`, `lastError` dans le cockpit.
   - Un redémarrage du process redémarre les trois timers. Ne pas lancer deux
     instances en croyant à un verrou distribué : les workers sont conçus pour
     une instance, les claims d'import utilisent `SKIP LOCKED`.
4. **Bus PG non écouté**
   - Vérifier `EVENT_BUS=pg` et `DATABASE_URL` (sans l'afficher).
   - La reconnexion est automatique (backoff 0,5 s → 30 s). Le replay SSE
     comble le trou ; aucun événement n'est perdu en base.
5. **File qui gonfle**
   - `queue.pending` élevé + `activeClaims` faible : distribution ou agents
     insuffisants, pas une panne worker.
   - `claimed` élevé + `expiry` arrêté : les claims ne seront jamais libérés.
6. **Imports bloqués**
   - Voir §4. Redémarrer après 10 minutes si le job est resté `running`.
   - Vérifier l'espace disque et la persistance des fichiers.
7. **Après l'incident**
   - Rejouer le test de charge **local** (`--dry-run` puis 100 requêtes).
   - Vérifier `npm run migrate:status`, `npm run backup:check`.
   - Consigner : heure, sonde, valeur observée, action, retour à la normale.
8. **Sauvegarde, outbox, workers (sonde ops)**
   - `curl -fsS -H "X-Ops-Token: $OPS_HEALTH_TOKEN" $BASE/api/health/ops` :
     lire `backup.ok/ageHours`, `outbox.pending/failed`, `workers.*.running`,
     `migrations.pending`.
   - `backup.ok=false` ou 503 : vérifier le job de sauvegarde et
     `ops_backup_runs` avant toute restauration.
   - `outbox.failed > 0` ou `pending` ancien : vérifier `BREVO_API_KEY` (API
     prioritaire), puis `SMTP_HOST` en dev, et les logs `worker outbox` ; ne pas
     vider `email_outbox` en SQL.
   - Un timeout SMTP sur Railway (ports 587/465/2525) est attendu : basculer sur
     `BREVO_API_KEY`, pas sur un autre port SMTP.
   - Ne jamais coller le jeton ni la réponse brute dans un ticket.

Ne jamais désactiver l'authentification globale, les sondes ne lisent aucune
donnée métier, et aucun secret ne doit être copié dans un ticket ou un chat
d'incident.

---

## 11. Formation : certifier ou révoquer une N1

La console **`/admin/formation`** donne l'état de certification, ce qui manque
et les actions. Elle porte aussi l'onglet **Formation V2** (revue, marchés,
publication) décrit en §19. Le gate de phoning protège `GET /api/queue/next`,
`POST /api/queue/:id/claim` et `POST /api/calls/sessions/start`.

| Action | Requête | Effet |
|---|---|---|
| Accorder par dérogation | `POST /api/admin/training/certifications` avec `{action:"grant",userId,level:"N1",source:"admin_override",capabilities:[...]}` | crée une N1, toujours auditée ; sans `capabilities`, la liste complète est accordée |
| Accorder après parcours | même route avec `source:"assessment"` | 409 si le parcours N1 n'est pas validé |
| Révoquer | même route avec `{action:"revoke",userId,reason:"..."}` | pose la date de révocation ; le motif est obligatoire |
| Droit de conclure | `PUT /api/auth/users/:id` avec `{canClose:true}` | flag de gouvernance audité ; ne remplace pas la capacité `close_deal` |

- Une **révocation est un veto immédiat** : le gate refuse les trois routes
  protégées tant qu'une nouvelle certification n'a pas été accordée.
- Une **certification partielle** peut n'accorder que `call`, `book_meeting`,
  `close_deal` ou `view_amounts`. Le phoning lit `canCall`, pas le booléen
  global `certified` : une capacité `call` suffit donc à ouvrir le poste, sans
  prétendre que la N1 est complète.
- **Conclure une affaire** exige le flag `can_close` **et** une certification
  complète ou la capacité `close_deal`. Le gate est serveur sur
  `PUT /api/deals/:id` ; les admins en sont exemptés pour corriger une affaire.
  Retirer le flag referme immédiatement la porte.
- Le refus est un `403 { error: 'training_required', ... }` stable. Il
  n'écrit qu'une ligne d'audit : aucune donnée métier n'est créée ou modifiée.
- Un **503** signifie que le gate n'a pas pu lire l'état de formation ; ce
  n'est pas une révocation. Vérifier la base avant toute action.
- Les admins ne sont jamais bloqués. Ne pas modifier `training_certifications`
  à la main : passer par la console ou l'API, qui tracent l'auteur et le motif.

---

## 12. Chat : confidentialité des messages directs

- Un canal `direct` n'a que **deux membres explicites**. Un admin qui ne
  participe pas reçoit **403** sur le contenu du canal ; les métadonnées
  restent visibles via `GET /api/admin/chat/directs`.
- Cet endpoint ne renvoie **jamais** le corps ni un aperçu : uniquement les
  participants, le nombre de messages, la dernière activité et l'état
  d'archivage. Ne pas lire les messages privés en SQL pour du support.
- Un canal `custom` a une liste de membres explicite ; les admins peuvent
  l'administrer. Un canal `direct` ne se renomme pas et ne s'archive pas.
- Archiver un canal `custom` le retire de la liste et refuse les nouvelles
  écritures (`409 channel_archived`), sans supprimer l'historique. L'archivage
  est réversible via **Canaux archivés** (`GET /api/admin/chat/channels/archived`
  puis `PATCH /api/admin/chat/channels/:id` avec `{archived:false}`).
- Créer, renommer, archiver, restaurer et changer les membres d'un canal sont
  audités (`audit_log.entity = 'chat_channel'`).
- **Modifier** un message est réservé à son auteur : `PATCH
  /api/chat/messages/:id`. Le message porte `edited_at` et la mention
  « modifié ».
- **Supprimer** un message est un tombstone, jamais un `DELETE` de ligne :
  l'auteur ou un admin appelle `DELETE /api/chat/messages/:id`. Le corps et les
  mentions sont effacés, `deleted_at`/`deleted_by` sont renseignés, la ligne
  reste dans le fil et l'action est auditée. Un message supprimé ne peut plus
  être édité (`409 message_deleted`).
- La **fenêtre d'édition** et la **rétention** des tombstones restent PENDING
  (P08) : aucune purge automatique n'est configurée. Ne pas supprimer de lignes
  en SQL pour « nettoyer » un fil ; cela casserait l'historique et l'audit.

---

## 13. Briefs structurés et expiration

- Un brief publié via `POST /api/briefs` (admin) peut porter des rubriques
  (`sections`), une priorité `normal|important|urgent` et une `expiresAt`.
  `body` reste accepté pour les briefs historiques ; `sections = NULL` signifie
  « brief legacy », lu depuis `body`.
- Le ciblage `userIds` / `teamIds` est une union ; sans ciblage, tous les
  agents actifs sont destinataires. Admins et comptes désactivés sont exclus.
- Un brief expiré **reste dans l'historique** et reste acquittable, mais il ne
  compte plus dans le badge « à lire » ni dans `?pending=1`. Pour arrêter un
  rappel sans perdre la trace, poser une expiration — ne pas supprimer le
  brief.
- Les acquittements sont consultables par l'admin via
  `GET /api/briefs/:id/receipts`.

---

## 14. Préférences prospect et vues enregistrées

- Masquer un prospect est une **préférence par utilisateur**, réversible
  (`POST /api/contacts/:id/hide`, `POST /api/contacts/:id/unhide`). Les
  changements sont audités.
- Le masquage ne modifie ni la fiche, ni les appels, ni les deals, ni les
  métriques, le pipeline ou l'export. L'admin continue de tout voir ; la vue
  « Masqués » (`?hidden=only`) ne montre que les préférences de l'appelant.
- Les vues enregistrées sont stockées côté serveur, par utilisateur. Une seule
  vue peut être par défaut (index partiel unique). Ne pas les recréer en SQL :
  passer par `/api/contacts/saved-views`.

---

## 15. Villes, alias et couverture

- `contacts.city` est un **attribut normalisé** : espaces compactés, puis
  résolution d'alias. Toute création, modification, import Excel, import batch
  ou affectation par ville passe par cette normalisation.
- Les alias vivent dans `city_aliases` (`alias_key` → `canonical`). La clé
  ignore casse, accents et ponctuation, mais ne fusionne jamais deux communes
  par heuristique. Une ambiguïté (Brugg/Brügg) reste une décision humaine.
- Console : `/admin/pilotage` → onglet **Qualité des données** → carte
  **Villes et couverture**.
  - `GET /api/admin/city-aliases` : liste.
  - `POST /api/admin/city-aliases` avec `{alias, canonical}` : crée ou met à
    jour l'alias, réaligne les fiches existantes, audite l'action.
  - `DELETE /api/admin/city-aliases/:aliasKey` : supprime l'alias. Les fiches
    déjà renommées restent canoniques (aucune réversion automatique).
- Ajouter un alias ne modifie **jamais** `assigned_to`, `queue_items`,
  `queue_claims` ni les deals. C'est une correction d'orthographe, pas une
  affectation.
- L'indicateur **« villes sans agent actif »** est calculé à la lecture :
  une ville remonte si aucun compte `agent`/`demarcheur` actif n'est
  propriétaire d'au moins un prospect actif de cette ville. Il est **non
  bloquant** : aucune règle automatique, aucune réaffectation, aucun refus
  d'action. Les villes sans agent restent travaillables via la file partagée.
- Pour changer une orthographe historique : créer l'alias, vérifier le nombre
  de fiches réalignées, puis contrôler la liste Prospects. Ne pas faire de
  `UPDATE contacts SET city` manuel : l'audit et l'alias seraient contournés.

---

## 16. Tests candidats et cooldowns

- Un **test candidat** est un lot de vrais prospects réservé à un compte agent,
  **100 par défaut** (configurable), sans date de fin. La décision est
  **manuelle** : aucun worker ni délai ne clôt le test.
- Console : `/users` → carte **Tests candidats**. Le candidat travaille ensuite
  dans le phoning normal (`/queue/next`, prise en charge, appels).
- Sélection des prospects : premiers prospects éligibles de la file partagée
  par `id` croissant, **non assignés**, actifs, non DNC, non archivés, hors
  cooldown et absents de toute campagne active. Aucune copie n'est créée.
- Le lot vit dans une campagne dédiée, en stratégie `manual`, avec tous ses
  items réservés au candidat. Le contact ne lui est attribué qu'au claim.
- **Acceptation** : le compte reste actif, le test passe à `accepted` et la
  campagne reste active ; l'admin peut la fermer ensuite.
- **Refus** :
  - le compte est **désactivé** (`users.disabled_at` + révocation de session),
    jamais supprimé ;
  - les prospects **non travaillés** retournent au pool partagé ;
  - les prospects **travaillés** (au moins un appel du candidat pendant le
    test) restent attachés au compte désactivé et passent en **cooldown** ;
  - la campagne est fermée, les claims actifs sont libérés ;
  - appels, notes, deals, historique d'affectation et audit sont conservés.
- Un **cooldown actif** exclut le prospect de `enqueueContacts`, de
  `/queue/next`, du portefeuille et des campagnes. Les travailleurs et les
  imports ne peuvent pas le réinsérer silencieusement.
- **Durée du cooldown** : 30 jours (P12/D24). `contact_cooldowns.until` est
  posé à `NOW() + INTERVAL '30 days'`. Le worker de file libère les cooldowns
  échus ; l'admin peut aussi libérer avant terme via **Libérer les cooldowns**.
  La libération rend le prospect au pool et laisse une trace dans
  `contact_assignments`.
- Routes admin :
  - `GET /api/admin/candidate-tests`
  - `POST /api/admin/candidate-tests` `{candidateUserId, targetProspects?}`
  - `POST /api/admin/candidate-tests/:id/decision` `{decision:"accepted"|"rejected", note?}`
  - `POST /api/admin/candidate-tests/:id/release-cooldowns`
- Chaque création, décision et libération est auditée
  (`audit_log.entity = 'candidate_test'`). Ne pas modifier `candidate_tests` ou
  `contact_cooldowns` à la main : cela contournerait l'audit et les transitions.

---

## 17. Production, catalogue, paiements et commissions

- **Production / après-vente (D20/P07)** : page `/admin/production`, onglet
  **Production**. Un dossier naît uniquement d'une affaire **signée**.
  Workflow strict et validé :
  `à faire → en cours → livré → maintenance`. Chaque transition est admin,
  tracée dans `production_transitions` et auditée. Aucune transition inverse.
  Supprimer l'affaire met `deal_id` à NULL mais conserve les snapshots et
  l'historique.
- **Catalogue (P06)** : page `/admin/catalogue`. Offres simples (nom,
  description, prix EUR HT, actif) utilisables dans les lignes de devis.
  `deal_line_items` accepte aussi des lignes libres. Le montant du deal est
  recalculé côté serveur à partir des lignes ; une offre référencée n'est jamais
  supprimée, elle est désactivée.
- **Encaissements (P03/D30)** : onglet **Encaissements** de
  `/admin/production`. Saisie admin, statut `pending`, puis **vérification ou
  rejet manuel** auditée. Devise EUR uniquement. Aucune commission n'est
  calculée.
- **Commissions (D31)** : module laissé **désactivé** à la demande. Aucun taux,
  split ou montant de commission n'est publié. La règle D21 reste la référence
  si le module est réactivé : **CA encaissé et vérifié**, jamais un montant
  signé non encaissé.
- API lecture : `GET /api/admin/modules/readiness` (admin), en lecture seule.

---

## 18. Manager P2 — périmètre département + pays

- Rôle canonique **`manager`**. Un manager est rattaché à un **pays** (CH/FR/DE)
  et éventuellement à un **département** créé par l'admin.
- Périmètre : **intersection** département + pays lorsque les deux sont
  renseignés ; le pays seul si aucun département n'est affecté. Un scope vide
  ne donne accès à personne.
- Page `/manager` → **Mon équipe**, trois onglets :
  - **Équipe** : agents du périmètre, certification, octroi/révocation avec
    capacités et motif ;
  - **Prospects** : uniquement les prospects attribués aux agents du périmètre ;
    réassignation dans le périmètre ou retour à la file partagée ;
  - **Coaching** : appels récents du périmètre, création/publication d'une revue.
- Le manager n'accède **jamais** aux routes admin globales : pilotage global,
  production, catalogue, paiements, conformité, paramètres, imports,
  campagnes. Les tests `tests/manager` le vérifient.
- Départements : page `/users` → bouton **Départements**. Un département encore
  utilisé par un compte ne peut pas être supprimé.
- Le rôle manager est stocké en base et accepté par `users_role_check` depuis
  la migration 0026.

---

## 19. Formation V2 — import, revue, publication

La vue d'ensemble (modèle, API, gate, rollback) est dans
`docs/training-v2.md`. Cette section ne décrit que les gestes d'exploitation.

### 19.1 Import du pack

```bash
# Vérification sans base
node scripts/import-academy-pack.mjs \
  --zip /Users/devops/Desktop/prospection-academy-v1.0.0.zip \
  --locale all --dry-run

# Import réel (transaction par locale, jamais .env)
node scripts/import-academy-pack.mjs \
  --zip /Users/devops/Desktop/prospection-academy-v1.0.0.zip \
  --locale all \
  --database "postgresql://postgres:postgres@localhost:5433/crm"
```

- Réimport **idempotent** : aucun doublon, volumes inchangés.
- Après import, les **programmes du pack** sont `draft` et tous leurs contenus
  `is_published = FALSE`. **L'import ne publie pas, ne révoque aucune N1.**
  Le programme legacy `crm-n1` et son contenu restent `published`.
- Contrôle rapide après import :

```sql
SELECT locale, status FROM training_programs ORDER BY locale;
SELECT p.locale, COUNT(m.id) AS modules
  FROM training_programs p
  LEFT JOIN training_modules m ON m.program_id = p.id
 GROUP BY p.locale
 ORDER BY p.locale;
```

### 19.2 Revue éditoriale et marchés

- Console : `/admin/formation` (onglet V2). 27 revues par locale, toutes
  `pending` après import.
- `POST /api/admin/training/v2/review/:id/decision` (`approve` | `reject`) avec
  notes ; une décision est datée et auditée.
- Une revue **rejetée** bloque la publication.
- Les 9 couples marché × locale sont visibles dans la matrice. Seul le couple
  du programme (`CH/fr-CH`, `FR/fr-FR`, `DE/de-DE`) porte une approbation ;
  elle est `needs_review` et doit être passée à `approved` explicitement.
- `POST /api/admin/training/v2/markets/:market/approval` avec `status` et
  `evidence` ; aucune approbation automatique.

### 19.3 Publication — conséquences

Publier est un acte **manuel et irréversible sans nouveau geste admin**. La
publication exige `confirm=true`, un motif, la revue complète (aucune
`pending`/`rejected`) et le marché `approved`.

Effets, dans une seule transaction :

1. l'ancien programme publié pour la même locale passe `archived` ;
2. tous les contenus du programme passent `is_published = TRUE` ;
3. le programme passe `published` ;
4. un instantané est écrit dans `training_publications` ;
5. **seules les certifications N1 actives de la locale publiée sont révoquées**
   (`revoke_reason = 'program_replaced'`).

Le point 5 est la **réinitialisation à la publication pour cette locale** : ses
agents perdent immédiatement le phoning et doivent repasser les 10 barrières.
Prévenir les équipes concernées avant toute publication. Les autres locales
conservent leur N1 : publier `fr-CH` ne touche pas `fr-FR`/`de-DE`.

Mapping pays → locale effective : `FR` → `fr-FR`, `DE` → `de-DE`, `CH` →
`fr-CH` avec repli `de-DE` pour un agent qualifié `de-DE` et non qualifié
`fr-CH`, autre pays → `fr-CH`.

Avant de confirmer, lire
`GET /api/admin/training/v2/publications/impact?programId=` :
`{ locale, agentsAffected }`. Le `POST /publications` renvoie le même `impact`
et `revokedCertifications`.

### 19.4 Dépublication

`POST /api/admin/training/v2/publications/:id/unpublish` archive le programme
et remet ses contenus à `is_published = FALSE`. **Elle ne restaure pas les
certifications révoquées** : prévoir une dérogation admin ou une nouvelle
publication.

### 19.5 Gate après publication

- Mode `v2` dès qu'un programme est publié pour la locale : les 10 barrières
  deviennent la règle (voir `docs/training-v2-gate.md`).
- En l'absence de publication, le mode `legacy` reste actif : les 3 agents
  certifiés continuent de phoner.
- `GET /api/training/status` montre les barrières V2 ; `GET /api/training/me →
  status.canCall` reste la lecture opérante du droit d'appeler en mode legacy.
- En cas de doute, vérifier `training_programs.status` et
  `training_certifications.status` **avant** d'annoncer un blocage.

### 19.6 Rollback

Procédure testée : `~/Desktop/CRM-V2.3-backups/2026-10-24-formation/ROLLBACK.md`.
Deux points utiles :

| Dump | État |
|---|---|
| `crm_pre_academy.dump` | avant académie (0027, 7/48/7/42) |
| `crm_pre_multilocale.dump` | 0029 + `crm-n1` + `fr-CH` (annule `fr-FR`/`de-DE`) |

Toujours arrêter le serveur (3002), vérifier l'hôte local et faire un dump de
sécurité avant un `dropdb`/`pg_restore`. Le dump ne contient **jamais** la
production.

---

## 20. Lot 1 chat — préférences personnelles, retrait et non-lu

Le Lot 1 ajoute des réglages **par utilisateur et par canal** sans modifier le
canal partagé : épingler, mettre en sourdine, masquer, et quitter selon le type
de fil.

### 20.1 Migration 0037

`0037_chat_user_prefs.sql` crée `chat_channel_prefs` :

| Colonne | Sens |
|---|---|
| `channel_id`, `user_id` | clé primaire composite, `ON DELETE CASCADE` des deux côtés |
| `pinned_at` | non NULL = épinglé en tête de liste |
| `muted_at` | non NULL = hors badge non-lu et hors notifications |
| `archived_at` | non NULL = fil masqué pour **cet** utilisateur |
| `created_at`, `updated_at` | horodatages |

Index `idx_chat_channel_prefs_user (user_id)` pour la lecture inverse. La
migration est additive et idempotente (`CREATE TABLE IF NOT EXISTS`) ; aucune
colonne de `chat_channels` n'est réécrite. Les canaux `general`/`team`/`admin`
gardent leur périmètre calculé à la lecture.

### 20.2 Endpoints

| Route | Effet |
|---|---|
| `PATCH /api/chat/channels/:id/prefs` `{pinned?,muted?,archived?}` | booléens stricts, au moins une clé ; `400 invalid_prefs` sinon. `true` pose l'horodatage, `false` le remet à NULL |
| `GET /api/chat/channels?includeArchived=true` | liste par défaut sans les canaux globalement archivés ni les fils masqués par l'utilisateur ; la vue « archivés » les rend |
| `POST /api/chat/channels/:id/unread` | recale `last_read_at` à 1 ms avant le dernier message ; `409 no_messages` sur fil vide |
| `POST /api/chat/channels/:id/leave` | retrait selon la matrice §20.3 |
| `DELETE /api/chat/channels/:id/leave-request` | annule **sa** demande legacy encore `pending` ; `404 leave_request_not_found` sinon |

`GET /api/chat/channels` renvoie `prefs {pinned,muted,archived,pinnedAt,mutedAt,archivedAt}`
et trie les épinglés en premier, puis `general`, `team`, `custom`, `admin`,
`direct`. `GET /api/chat/unread` exclut les canaux `muted` du total et du
détail : un canal muet reste visible avec son compteur, il ne nourrit
simplement plus le badge ni la cloche.

### 20.3 Matrice de retrait

| Type de canal | `POST /leave` | Conséquence |
|---|---|---|
| `custom` | supprime la membership explicite | immédiat ; si c'était le **dernier** membre, le canal passe `archived`, l'audit écrit `leave_last_member` et tous les admins actifs reçoivent `chat.channel_archived` |
| `direct` | pose `archived_at` pour l'appelant, **conserve** la membership | masqué pour soi ; réapparaît au prochain message ou via `POST /api/chat/direct` |
| `general`, `team`, `admin` | refus `400 CHANNEL_NOT_LEAVABLE` | utiliser « Mettre en sourdine » ou « Masquer » |

Un canal `custom` archivé conserve son historique et reste restaurable par
l'admin (`GET /api/admin/chat/channels/archived` puis
`PATCH /api/admin/chat/channels/:id {archived:false}`). Aucune ligne de message
n'est supprimée par un départ.

### 20.4 Messages directs : masquage et réapparition

- Quitter un DM ne supprime **jamais** la membership : `getOrCreateDirect`
  recréerait le fil au premier envoi. On pose seulement `archived_at`.
- Politique de réapparition : un **nouveau message** dans le fil efface
  `archived_at` pour tous les participants masqués ; `POST /api/chat/direct`
  fait de même pour l'appelant.
- L'admin non participant ne voit **jamais** le contenu ni l'événement du DM.
  `GET /api/admin/chat/directs` reste limité aux métadonnées (§12).

### 20.5 SSE et visibilité

- `chat.channel.updated` est émis après un changement de préférence ou un
  retrait, avec `visibleUserIds` = membres réels du canal.
- Pour un `direct`, ces identifiants sont **strictement les deux
  participants** : un admin non participant ne reçoit jamais l'événement.
- Les événements `chat.message` et `chat.channel_updated` suivent la même
  règle de périmètre que la liste des canaux.

### 20.6 Interface

- Ligne de canal : menu contextuel au **clic droit**, au clavier
  **Shift+F10** (ou touche Menu), et via le bouton **kebab**. Actions :
  ouvrir, marquer lu/non lu, épingler, mettre en sourdine, masquer, copier le
  lien, quitter.
- La ligne n'est pas un bouton imbriqué : le menu et le bouton d'ouverture
  sont des éléments frères, accessibles au clavier.
- Bascule **Canaux archivés** pour revoir les fils masqués et les restaurer.
- Menu du nom d'auteur : ouvrir un DM, mentionner, voir le profil admin.
- L'action « Quitter » d'un admin n'apparaît que s'il est **membre explicite**
  du canal ; elle reste refusée côté serveur pour `general`/`team`/`admin`.

### 20.7 Demandes de retrait legacy

Les routes historiques d'approbation admin restent en place :
`GET /api/admin/chat/leave-requests`,
`POST /api/admin/chat/leave-requests/:id/approve|reject`. Une demande `pending`
peut être annulée par son auteur via `DELETE /api/chat/channels/:id/leave-request`.
Le nouveau `POST /leave` d'un canal `custom` est immédiat et ne passe pas par
cette file.

### 20.8 Tests et exploitation

```bash
npm run typecheck
npx vitest run tests/chat tests/db/migrations.pglite.test.ts tests/unit/migrations.test.ts
npm run build
npx vitest run --config vitest.e2e.config.ts tests/e2e/chat.spec.ts
```

- Les parcours E2E créent des comptes et des canaux uniques par test : ils sont
  rejouables sans nettoyage préalable.
- Rollback : pas de `down`. Restaurer une sauvegarde (§8) ou publier une
  migration additive compensatoire. Supprimer `chat_channel_prefs` ferait
  perdre épingles, sourdines et masquages, **pas** les messages ni les canaux.
- Ne pas éditer `chat_channel_prefs` en SQL pour « réparer » un affichage :
  passer par `PATCH .../prefs`, qui est la seule voie auditée et cohérente avec
  le cache SSE des clients.
- Un canal custom archivé par le départ de son dernier membre n'est pas
  supprimé : le restaurer avant de le réutiliser, ou en créer un nouveau.


---

## 21. Lot 2 chat — réactions, fils et pièces jointes

Le Lot 2 ajoute trois capacités au chat sans modifier les messages existants :
des **réactions** (codes stables), des **fils à un seul niveau** et des
**pièces jointes images** stockées dans PostgreSQL. Aucune URL publique, aucun
stockage externe, aucun octet dans les événements SSE.

### 21.1 Migration 0038

`0038_chat_lot2.sql` est additive et idempotente. Elle crée :

| Objet | Détail |
|---|---|
| `chat_message_reactions` | PK `(message_id, user_id, reaction)` ; `ON DELETE CASCADE` vers le message et l'utilisateur ; contrainte de code `thumbs_up`, `heart`, `laugh`, `tada`, `eyes`, `check` ; index `idx_chat_message_reactions_message` |
| `chat_attachments` | `data BYTEA`, `size` borné `1..2097152` (2 Mio), `mime` limité à `image/jpeg`, `image/png`, `image/webp` (étendu à `audio/webm`, `audio/mp4`, `audio/ogg` par `0042`, §25.1) ; `message_id` **nullable** (upload orphelin avant envoi) ; index `idx_chat_attachments_message` et `idx_chat_attachments_channel_message` |
| `chat_messages.parent_message_id` | auto-référence `ON DELETE CASCADE`, contrainte `parent_message_id <> id`, index partiel `idx_chat_messages_roots` (racines d'un canal) et index `idx_chat_messages_parent` |

La contrainte `chat_messages_body_check` de 0018 est **remplacée** : un message
actif peut avoir un corps vide **s'il porte au moins une pièce jointe**. La
règle métier reste appliquée par le service (`body` non vide **ou**
`attachmentIds` non vide) ; la base conserve la borne haute de 2 000 caractères
et l'invariant tombstone (message supprimé = corps vide).

État du dépôt après `0042` : **43 migrations**, **84 tables**. La migration est
appliquée au démarrage par `dbReady` ou via `npm run migrate`.

### 21.2 Réactions

- **Codes stables uniquement** : `thumbs_up`, `heart`, `laugh`, `tada`, `eyes`,
  `check`. La route refuse un emoji brut ou un code inconnu en
  `400 invalid_reaction` ; le service revalide.
- **Toggle idempotent** : `POST /api/chat/messages/:id/reactions` avec
  `{reaction}`. Le triplet `(message, utilisateur, réaction)` est la clé
  primaire : `INSERT ... ON CONFLICT DO NOTHING`, puis `DELETE` si la ligne
  existait déjà. Le même appel ajoute puis retire, sans doublon ni demi-état.
- **Agrégation** : la réponse contient `{messageId, reaction, added, reactions}`
  où `reactions` est la liste complète `{reaction, count, reactedByMe}`.
  `reactedByMe` est **propre à l'appelant**. `GET .../messages` et
  `GET .../replies` renvoient le même agrégat pour chaque message de la page
  (deux requêtes bornées, pas de N+1). L'ordre des chips suit l'ordre canonique
  ci-dessus, pas l'ordre d'insertion.
- **Refus** : message supprimé `409 message_deleted` ; canal archivé
  `409 channel_archived` ; hors périmètre `403 channel_forbidden` ; message
  inconnu `404 message_not_found` ; identifiant non numérique
  `400 invalid_message_id`.
- **Quota** : 120 réactions / 15 min / (IP + utilisateur), comme l'écriture.
- **SSE** : événement `chat.message.reaction` avec le payload
  `{channelId, messageId, userId, reaction, added}`. Il ne contient **jamais**
  le corps du message ni des octets. `visibleUserIds` est la liste réelle des
  membres du canal (strictement les deux participants pour un `direct`).
- **Interface** : bouton `Réagir au message` (icône `SmilePlus`) → popover de
  six boutons avec `aria-pressed` ; chips sous la bulle avec compteur et
  `aria-pressed`. L'UI applique un toggle optimiste puis remplace l'état par la
  réponse serveur ; en cas d'échec, seules les réactions sont restaurées.

### 21.3 Fils de discussion (un seul niveau)

- Une réponse pointe vers un **message racine du même canal**, non supprimé.
  `POST /api/chat/channels/:id/messages` accepte `parentMessageId`.
- **La liste du canal ne contient que les racines** (`parentMessageId IS NULL`) ;
  chaque racine porte `replyCount` et `lastReplyAt`, agrégés par page.
- **Pagination du fil** : `GET /api/chat/messages/:rootId/replies?limit&before`.
  La première page est la **queue** du fil (les `limit` réponses les plus
  récentes, remises en ordre croissant) ; `before` charge les plus anciennes.
  `hasMore` indique s'il reste des réponses avant la première de la page.
  Limite par défaut 50, maximum 100.
- **Refus** : parent d'un autre canal `400 invalid_parent` ; réponse à une
  réponse `409 invalid_parent_level` ; ouverture d'un fil depuis une réponse
  `400 invalid_parent_level` ; racine supprimée `409 parent_deleted` ; parent
  inconnu `404 parent_not_found` ; canal archivé `409 channel_archived` (la
  lecture du fil reste autorisée) ; hors périmètre `403 channel_forbidden`.
- **Non-lu au niveau du canal** : une réponse compte dans le non-lu du canal
  (elle est un message comme un autre). Il n'existe **pas** de curseur de
  lecture par fil : ouvrir un fil ne remet pas le compteur à zéro, seul
  `POST /api/chat/channels/:id/read` le fait. `replyCount` et `lastReplyAt`
  restent visibles sur la racine.
- **SSE** : une réponse est un `chat.message` normal dont le payload porte
  `parentMessageId`. Le client route l'événement vers le fil ouvert ; un
  message racine ne pollue jamais la liste des réponses.
- **Interface** : action `Répondre dans un fil` sous une racine, panneau
  `ThreadPanel` (`aria-label="Fil de discussion"`) avec le message d'origine
  et un composeur `Répondre dans le fil…`. Lien profond
  `/chat?thread=<rootId>` : le panneau ne s'ouvre que si la racine est déjà
  dans la page chargée (un fil ancien n'est pas deviné). Les réponses ne
  proposent jamais « répondre dans un fil » (un seul niveau).

### 21.4 Pièces jointes images

- **Stockage** : les octets vivent dans `chat_attachments.data` (`BYTEA`) en
  PostgreSQL. **Aucun stockage externe** (S3, disque local, `UPLOAD_DIR`) n'est
  utilisé pour le chat. Le corps JSON reste limité à 1 Mo ; l'image passe par
  un multipart `memoryStorage`, donc aucun fichier temporaire ne touche le
  disque. **Lot 4d :** ce paragraphe décrit le driver `db`, qui reste le défaut ;
  le driver `s3` optionnel, les documents PDF/ZIP et le quota sont décrits
  en **§26**.
- **Limites** : 2 Mio maximum par image (multer + service + contrainte SQL),
  1 à 3 images par message, formats **JPEG, PNG, WebP** uniquement. Le Lot 4d
  étend l'audio à 2 Mio et les documents à 10 Mio (§26.1).
- **Signature binaire** : le format est décidé par les magic bytes, jamais par
  le `Content-Type` ni l'extension du client. GIF, SVG, HTML et tout autre
  format sont refusés en `415 unsupported_attachment_type`, même déguisés en
  PNG. Nom nettoyé (basename, caractères de contrôle retirés, 120 caractères
  max, repli `image.<ext>`).
- **Cycle de vie** : `POST /api/chat/channels/:id/attachments` crée une ligne
  `message_id = NULL` (upload orphelin), lisible **par son seul uploader**.
  `POST .../messages` avec `attachmentIds` rattache 1 à 3 pièces dans la même
  transaction que le message : tout ou rien. Un upload non rattaché n'est
  jamais visible par les autres membres.
- **Message image seule** : un corps vide est accepté **uniquement** avec au
  moins une pièce jointe. Sans pièce jointe : `400 body_required`. L'aperçu du
  canal affiche `Pièce jointe` au lieu d'une ligne vide.
- **Listes** : `GET .../messages` et `GET .../replies` ne transportent que
  `{id, filename, mime, size, kind}` ; la colonne `data` n'est jamais
  sélectionnée.
- **Service authentifié** : `GET /api/chat/attachments/:id`. Accès revérifié à
  chaque lecture (uploader seul tant que non rattaché, puis périmètre du canal).
  En-têtes : `Content-Type` issu de la signature, `Content-Length`,
  `Content-Disposition: inline` + `filename*` UTF-8, `X-Content-Type-Options:
  nosniff`, `Content-Security-Policy: default-src 'none'`, `Cache-Control:
  private, no-store`. **Aucune URL publique, aucun `express.static`** : le
  front récupère un blob via `fetch` avec le jeton (une balise `<img src>`
  n'enverrait pas l'en-tête `Authorization`).
- **Tombstone** : supprimer un message supprime **physiquement** ses lignes
  `chat_attachments` et `chat_message_reactions`, puis vide corps et mentions.
  Les octets ne survivent pas à la suppression ; la route de service renvoie
  `404` et rejouer la suppression reste idempotent.
- **Refus de rattachement** : upload d'un autre utilisateur
  `403 attachment_forbidden` ; pièce d'un autre canal ou déjà liée
  `400 invalid_attachment` ; identifiant inconnu `404 attachment_not_found` ;
  plus de trois `400 too_many_attachments` ; upload sur canal archivé
  `409 channel_archived` ; image trop lourde `413 attachment_too_large`.

### 21.5 Stockage, sauvegarde et taille de la base

- Chaque image consomme jusqu'à **2 Mio logiques** dans PostgreSQL (les BYTEA
  volumineux sont TOASTés, mais restent dans le dump et dans la taille de la
  base). Un message peut porter 3 images, soit jusqu'à 6 Mio logiques.
- Le script `npm run backup:db` exporte **toutes les tables USER du schéma
  public** sauf `rep_presence` : en driver `db`, `chat_attachments` et ses
  octets sont donc sauvegardés et restaurables avec le reste du chat. En driver
  `s3`, seules les **métadonnées** sont dans le dump ; le bucket doit être
  sauvegardé séparément (§26.6). Vérifier l'espace du volume `BACKUP_ROOT` et la
  durée de restauration.
- **Uploads orphelins** : un fichier uploadé puis jamais rattaché
  (`message_id IS NULL`) reste en base (et, en driver `s3`, dans le bucket).
  Depuis le Lot 3, une **purge automatique** supprime les orphelins de plus de
  24 h toutes les 6 h, par lots bornés, sans toucher aux pièces rattachées
  (voir §22.7). Depuis le Lot 4d, l'objet S3 est supprimé après le `DELETE` SQL
  (best-effort) et la purge d'un compte collecte les clés avant le CASCADE
  (§26.5). Le délai de 24 h est volontaire : un orphelin récent est une
  composition en cours, pas un déchet. La purge est journalisée et ne remonte
  jamais d'erreur à l'utilisateur. Ne pas supprimer de lignes en SQL sans
  sauvegarde et sans vérifier qu'elles ne sont pas rattachées.
- Surveillance utile :

```sql
-- Volume logique et nombre d'images
SELECT COUNT(*) AS attachments,
       pg_size_pretty(COALESCE(SUM(size), 0)::bigint) AS logical_bytes
  FROM chat_attachments;

-- Taille réelle de la table et de son TOAST
SELECT pg_size_pretty(pg_total_relation_size('chat_attachments')) AS table_size;

-- Uploads orphelins (candidats à la purge automatique de §22.7)
SELECT COUNT(*) AS orphans,
       pg_size_pretty(COALESCE(SUM(size), 0)::bigint) AS logical_bytes
  FROM chat_attachments
 WHERE message_id IS NULL
   AND created_at < NOW() - INTERVAL '24 hours';
```

Un orphelin est légitime le temps de la composition d'un message ; ne le
considérer comme un déchet qu'après un délai d'exploitation (par exemple 24 h).

### 21.6 Points d'entrée interface

| Fonction | Point d'entrée |
|---|---|
| Réagir | Bouton `Réagir au message` (`SmilePlus`) sur la bulle ; popover de six réactions `aria-pressed` |
| Voir les réactions | Chips sous la bulle, compteur, `aria-pressed` ; ordre canonique fixe |
| Répondre | Action `Répondre dans un fil` sous une racine ; panneau `ThreadPanel` ; composeur dédié |
| Lien profond de fil | `/chat?thread=<rootId>` depuis le compteur de réponses |
| Joindre | Trombone `Joindre une image` (JPEG/PNG/WebP, 2 Mio max) ; aperçus, progression, retrait, réessai |
| Voir une image | `AttachmentPreview` : blob authentifié, ouverture dans un nouvel onglet, téléchargement |

### 21.7 Limites et codes d'erreur

| Code | Statut | Sens |
|---|---|---|
| `invalid_reaction` | 400 | Code absent ou hors des six codes autorisés |
| `invalid_parent` | 400 | Parent d'un autre canal ou identifiant invalide |
| `invalid_parent_level` | 409 / 400 | Réponse à une réponse (409) ; ouverture d'un fil depuis une réponse (400) |
| `parent_deleted` | 409 | Réponse à une racine supprimée |
| `channel_archived` | 409 | Écriture, réaction ou upload sur un canal archivé |
| `message_deleted` | 409 | Réaction sur un message supprimé |
| `body_required` | 400 | Corps vide sans pièce jointe |
| `invalid_body` | 400 | Corps trop long ou type non textuel |
| `invalid_attachment` | 400 | Fichier vide/invalide, pièce d'un autre canal ou déjà liée |
| `too_many_attachments` | 400 | Plus de trois pièces dans `attachmentIds` |
| `attachment_too_large` | 413 | Image > 2 Mio |
| `unsupported_attachment_type` | 415 | Signature binaire hors JPEG/PNG/WebP |
| `attachment_forbidden` | 403 | Pièce appartenant à un autre uploader |
| `attachment_not_found` | 404 | Pièce inconnue, orpheline d'un autre, ou déjà purgée |
| `invalid_query` | 400 | Pagination de messages/fil invalide (`limit`, `before`) |
| `invalid_message_id` | 400 | Identifiant de message non numérique |

### 21.8 Tests, rollback et nettoyage

```bash
npm run typecheck
npx vitest run tests/chat tests/db/migrations.pglite.test.ts tests/unit/migrations.test.ts tests/unit/schema.test.ts
npm run build
npx vitest run --config vitest.e2e.config.ts tests/e2e/chat.spec.ts
```

- Les parcours E2E créent des comptes et des canaux uniques par cas : ils sont
  rejouables sans nettoyage préalable.
- **Rollback** : pas de `down`. Restaurer une sauvegarde (§8) ou publier une
  migration additive compensatoire. Supprimer `chat_attachments` ferait perdre
  les images ; supprimer `chat_message_reactions` ferait perdre les réactions ;
  supprimer `parent_message_id` transformerait les réponses en messages racines
  (et fausserait les compteurs de fil). Aucune de ces opérations ne doit être
  improvisée en production.
- **Nettoyage d'orphelins** : automatique depuis le Lot 3 (§22.7) — orphelins
  de plus de 24 h, toutes les 6 h, lots de 200 × 10 maximum. Le SQL manuel reste
  possible pour un incident, mais la purge planifiée est la voie normale. Ne
  jamais supprimer une ligne `chat_attachments` encore rattachée.

---

## 22. Lot 3 chat — recherche, brouillons, présence et purge

Le Lot 3 complète la messagerie sans réécrire le schéma historique :
**recherche transverse**, **brouillons serveur**, **frappe éphémère**,
**accusés de lecture**, **trois niveaux de notification** et **purge des
pièces jointes orphelines**. Aucune nouvelle URL publique, aucun stockage
externe, aucun corps de message ou brouillon dans les événements SSE.

### 22.1 Migration 0039

`0039_chat_lot3.sql` est additive et idempotente. Elle crée :

| Objet | Détail |
|---|---|
| `chat_drafts` | brouillons par utilisateur et contexte ; `body` 1..2000 ; deux index UNIQUE partiels `chat_drafts_root_uq (user_id, channel_id) WHERE parent_message_id IS NULL` et `chat_drafts_thread_uq (user_id, channel_id, parent_message_id) WHERE parent_message_id IS NOT NULL` ; index `(user_id, updated_at DESC)` et `(updated_at)` |
| `chat_channel_prefs.notify_level` | `TEXT NOT NULL DEFAULT 'all'`, contrainte `all \| mentions \| none` ajoutée par bloc `DO` idempotent ; backfill `muted_at IS NOT NULL → 'none'` sans écraser un choix `mentions` |
| Index trigramme | `idx_chat_messages_body_trgm` GIN sur `chat_messages(body) WHERE deleted_at IS NULL`, créé **uniquement si `pg_trgm` existe** (PGlite/CI minimale passent sans extension) |
| Index orphelins | `idx_chat_attachments_orphans (created_at) WHERE message_id IS NULL` pour la purge |

État du dépôt : **43 migrations**, **84 tables** (après `0042`). La migration
est appliquée au démarrage par `dbReady` ou via `npm run migrate`. Aucun
historique n'est réécrit ; un rejeu est sans effet.

### 22.2 Recherche transverse

- **Route** : `GET /api/chat/search?q=<terme>&before=<id>&limit=<n>`.
- **Périmètre** : le service réutilise `listChannels`, seule autorité d'accès.
  Un message direct reste invisible aux non-participants, **admin compris** ; un
  canal d'équipe ou admin reste fermé aux autres équipes. La recherche ne peut
  jamais élargir le périmètre d'un agent.
- **Contenu** : tombstones exclus (`deleted_at IS NULL`), réponses de fil
  incluses et marquées `isReply` / `parentMessageId` / `rootMessageId`. Le corps
  est recherché en `ILIKE` avec échappement littéral de `%`, `_` et `\`.
- **Bornes** : `q` entre **2 et 100 caractères** ; `limit` défaut **20**, max
  **50** ; `before` est un curseur d'id (résultats du plus récent au plus
  ancien) ; `hasMore` indique la page suivante.
- **Quota** : 120 recherches / 15 min / (IP + utilisateur). L'interface débounce
  à 250 ms et n'envoie jamais le corps du message dans un log.
- **Erreurs** : `400 invalid_query` pour `q` absent/trop court/trop long ou
  `limit` hors bornes.

### 22.3 Brouillons serveur

- **Routes** : `GET`, `PUT`, `DELETE /api/chat/channels/:id/draft` avec
  `parentMessageId` optionnel (absent/null/vide = composeur du canal).
- **Unicité** : un seul brouillon par `(utilisateur, canal, contexte)`. Le PUT
  est un UPSERT sur l'index partiel adapté ; deux onglets restent « dernier
  écrivain gagne », sans doublon.
- **Validation** : corps texte de **2000 caractères maximum**, espaces de bord
  retirés. Un corps vide (ou blanc) **supprime** le brouillon et renvoie
  `{draft: null}` ; le DELETE est idempotent (`{deleted: true}`).
- **Isolation** : un brouillon est strictement personnel ; aucun autre
  utilisateur (admin compris) ne peut le lire. Le parent de fil est validé avec
  les mêmes règles que l'envoi (racine du même canal, active, un seul niveau).
- **Envoi** : `sendMessage` supprime le brouillon du contexte **dans la même
  transaction** que le message et ses pièces jointes. Un envoi refusé conserve
  le brouillon ; l'envoi d'une réponse ne touche pas au brouillon du canal.
- **Client** : autosave débounce ~800 ms, restauration au montage. La rétention
  est de **30 jours** : les brouillons dont `updated_at` dépasse ce seuil sont
  purgés par le worker de maintenance toutes les 6 h (voir §23.4). Un autosave
  concurrent entre le SELECT et le DELETE fait survivre le brouillon.
- **Erreurs** : `400 invalid_body` (type ou longueur), `400 invalid_parent`
  (parent invalide), `403 channel_forbidden`, `404 channel_not_found`.

### 22.4 Frappe éphémère

- `POST /api/chat/channels/:id/typing` avec `{parentMessageId?}` répond **204**
  sans corps. Le parent, s'il est fourni, doit être une racine active du même
  canal (`409 invalid_parent_level` pour une réponse, `404 parent_not_found`,
  `400 invalid_parent` pour un identifiant mal typé).
- Le canal doit être accessible et **non archivé** (`409 channel_archived`).
- L'événement SSE `chat.typing` porte `{channelId, userId, name, threadRootId,
  at}` — **jamais** le corps ni le brouillon. Il est visible des membres réels
  du canal **sauf l'émetteur** ; un direct n'inclut aucun admin observateur.
- **Éphémère** : aucun id, aucune persistance, aucun rejeu, aucune ligne
  `activity_events`. Le client expire l'indicateur après **3 s** et throttled
  les POST à **2,5 s** par contexte.
- **Quota** : 240 signaux / 15 min / (IP + utilisateur).

### 22.5 Accusés de lecture

- `GET /api/chat/channels/:id/receipts?messageId=<id>`.
- **Direct** : `{mode: 'direct', peer: {userId, lastReadAt, hasRead}}`. Seul le
  pair est exposé ; le curseur de l'appelant est ignoré.
- **Groupe** : `{mode: 'group', readCount, totalMembers, lastReadAt, ...}`.
  L'appelant est exclu du dénominateur ; aucun curseur individuel, aucune liste
  de membres n'est renvoyée.
- Le curseur est **par canal**, pas par fil : ouvrir un fil ne marque rien comme
  lu, seul `POST /api/chat/channels/:id/read` avance le curseur.
- **Erreurs** : `403 channel_forbidden`, `404 message_not_found` (message d'un
  autre canal ou tombstone), `400 invalid_message_id`.

### 22.6 Niveaux de notification

`PATCH /api/chat/channels/:id/prefs` accepte `notifyLevel` :

| Niveau | Notifications | Badge non-lu |
|---|---|---|
| `all` (défaut) | mentions explicites (comportement actuel, identique à `mentions`) | oui |
| `mentions` | mentions explicites uniquement | oui |
| `none` | aucune | **non** — le canal reste visible dans la liste avec son non-lu |

- `muted` reste un **alias legacy synchronisé** : `muted=true` vaut `none`,
  `muted=false` vaut `all`. Envoyer `notifyLevel` **et** `muted` dans la même
  requête est refusé (`400 invalid_prefs`) ; un niveau inconnu aussi.
- `GET /api/chat/unread` exclut les canaux `none`/`muted` du total et du détail,
  mais `GET /api/chat/channels` continue de les afficher (avec `unread`) pour
  une consultation à la demande.
- `GET /api/chat/unread` reste le contrat du badge ; les préférences par canal
  sont renvoyées par la liste et le PATCH.

### 22.7 Purge des pièces jointes orphelines

- **Service** : `purgeOrphanChatAttachments({hours = 24, batch = 200,
  maxBatches = 10})` dans `server/services/chatMaintenance.ts`.
- **Sélection** : `message_id IS NULL AND created_at < NOW() - INTERVAL '24
  hours'`, ordre `id ASC`, `LIMIT 200`.
- **Suppression conditionnelle** : `DELETE ... WHERE id IN (...) AND
  message_id IS NULL RETURNING size`. Une pièce rattachée entre le SELECT et le
  DELETE **survit** ; aucun risque de course avec l'envoi.
- **Boucle** : au plus **10 lots** par tick, soit 2 000 lignes. Résultat
  `{deleted, bytes, batches, objectsDeleted, objectErrors}` ; un lot incomplet
  arrête la boucle. Depuis le Lot 4d, les objets S3 correspondants sont supprimés
  **après** le `DELETE` SQL, en best-effort (§26.5).
- **Planification** : intégrée au registre `startQueueWorker` / `stopQueueWorker`,
  cadence **6 h**, premier tick au démarrage (sauf `runImmediately: false`).
  Aucun champ ajouté à `/api/health`, à l'observabilité ou à la page Santé ;
  l'état est disponible via `chatMaintenanceStatus()` pour les tests.
- **Sécurité d'exploitation** : le seuil de 24 h protège les uploads en cours ;
  la purge ne touche ni les pièces rattachées, ni les messages, ni les réactions.
  Elle supprime les objets S3 des seules lignes orphelines retirées. Elle **ne
  lève jamais** : erreur loggée `[chat]`, résultat partiel retourné, worker
  suivant inchangé. Un tick lent ne s'empile pas.
- **Vérification manuelle** :

```sql
SELECT COUNT(*) AS orphans,
       pg_size_pretty(COALESCE(SUM(size), 0)::bigint) AS logical_bytes
  FROM chat_attachments
 WHERE message_id IS NULL
   AND created_at < NOW() - INTERVAL '24 hours';
```

### 22.8 Endpoints, limites et SSE

| Fonction | Endpoint |
|---|---|
| Rechercher | `GET /api/chat/search?q&before&limit&channelId&authorId&from&to` |
| Lire un brouillon | `GET /api/chat/channels/:id/draft?parentMessageId` |
| Enregistrer un brouillon | `PUT /api/chat/channels/:id/draft` |
| Supprimer un brouillon | `DELETE /api/chat/channels/:id/draft?parentMessageId` |
| Signaler la frappe | `POST /api/chat/channels/:id/typing` |
| Accusés de lecture | `GET /api/chat/channels/:id/receipts?messageId` |
| Niveau de notification | `PATCH /api/chat/channels/:id/prefs` (`notifyLevel`) |
| Badge non-lu | `GET /api/chat/unread` |

| Limite | Valeur |
|---|---|
| Recherche `q` / `limit` | 2–100 caractères / défaut 20, max 50 ; filtres canal, auteur et dates `AAAA-MM-JJ` |
| Brouillon | 2 000 caractères ; rétention 30 j, purge toutes les 6 h |
| Frappe | affichage 3 s, throttle 2,5 s, quota 240 / 15 min |
| Accusés | direct = pair seul ; groupe = agrégat sans curseurs |
| Notifications | `all`, `mentions`, `none` ; `muted` alias legacy |
| Pièce jointe | 2 Mio, JPEG/PNG/WebP, 1–3 par message |
| Purge orphelins | 24 h, 6 h, 200 × 10 maximum par tick |
| Purge brouillons | 30 j, 6 h, 200 × 10 maximum par tick |

**SSE éphémère** : les événements `chat.typing` et `chat.read` sont écrits avec
`event: <kind>` et un `data` JSON **sans `id`**. Ils ne sont jamais rejoués,
jamais stockés dans `activity_events`, et ne passent pas par le bus PostgreSQL.
`visibleUserIds` est strictement la liste des membres réels ; le contournement
admin des événements persistés ne s'applique **pas** ici. Côté client,
`useLiveEvents` expose `{events, ephemeral, connected, ready}`, borne la mémoire
à 50 signaux et laisse le curseur de rejeu intact.

### 22.9 Tests, rollback et exploitation

```bash
npm run typecheck
npx vitest run tests/chat tests/db/migrations.pglite.test.ts tests/unit/migrations.test.ts tests/unit/schema.test.ts
npm run build
npx vitest run --config vitest.e2e.config.ts tests/e2e/chat.spec.ts
npm test
```

- Couverture Lot 3 : `tests/chat/chat.search.test.ts`, `chat.drafts.test.ts`,
  `chat.typing.test.ts`, `chat.receipts.test.ts`, `chat.notify.test.ts`,
  `chat.maintenance.test.ts` (purge : ancien orphelin supprimé, récent et
  rattaché conservés, `batch`/`maxBatches`, suppression conditionnelle, panne DB
  silencieuse). Les parcours E2E couvrent recherche/périmètre/pagination,
  brouillons aller-retour et effacement par envoi, frappe, accusés direct et
  groupe, niveaux de notification et alias `muted`.
- **Rollback** : pas de `down`. `0039` ne détruit aucune donnée ; restaurer une
  sauvegarde (§8) ou publier une migration additive compensatoire. Revenir à la
  version applicative précédente arrête la purge planifiée ; les colonnes et
  tables additives peuvent rester en place sans effet de bord.
- **Purge** : elle ne supprime que des octets orphelins de plus de 24 h. En cas
  de suppression accidentelle, restaurer la sauvegarde concernée ; ne jamais
  élargir le seuil sans revue (les uploads en cours redeviendraient éligibles).
- Surveiller le nombre d'orphelins et la taille de `chat_attachments` (§21.5) ;
  un stock d'orphelins qui ne baisse pas après plusieurs ticks indique un worker
  arrêté ou une base indisponible, visible dans les logs `[chat]`.

## 23. Lot 4a chat — lectures de fil, signets, épingles et recherche avancée

Le Lot 4a ajoute des **curseurs de lecture par fil**, des **signets personnels**,
des **épingles de canal**, la **purge des brouillons inactifs** et des **filtres
de recherche**. Rien n'est réécrit : la migration `0040` est strictement
additive et les contrats existants (badge canal, recherche, brouillons) restent
compatibles.

### 23.1 Migration 0040

`0040_chat_lot4a.sql` est additive et idempotente (`CREATE TABLE/INDEX IF NOT
EXISTS`). Elle crée :

| Objet | Détail |
|---|---|
| `chat_thread_reads` | PK `(user_id, root_message_id)` ; `last_read_message_id` est un **id de message** (0 = aucun message lu), `updated_at` ; index `idx_chat_thread_reads_root` pour le non-lu d'une page de fils |
| `chat_message_bookmarks` | PK `(user_id, message_id)` (toggle idempotent) ; index keyset `(user_id, created_at DESC, message_id DESC)` et index `(message_id)` |
| `chat_channel_pins` | PK `(channel_id, message_id)` ; `pinned_by` `ON DELETE SET NULL` (purger un compte ne retire pas l'épingle) ; index `(channel_id, pinned_at DESC)` et `(message_id)` |
| Index de recherche | `idx_chat_messages_author_id_desc (author_id, id DESC)` et `idx_chat_messages_channel_created (channel_id, created_at)` |

État du dépôt après `0042` : **43 migrations**, **84 tables**. Un rejeu est
sans effet ; aucun message, brouillon ou réaction n'est réécrit.

### 23.2 Curseurs de lecture par fil

- **Deux curseurs distincts** : le curseur de canal (`chat_reads.last_read_at`,
  historique) et le curseur de fil (`chat_thread_reads.last_read_message_id`).
  Lire un fil ne déplace **jamais** le curseur du canal.
- **Marquage** : `POST /api/chat/messages/:rootId/read`. Le client ne fournit
  aucun id de réponse : le serveur calcule `MAX(reply.id)` puis applique
  `GREATEST(existant, nouveau)`. Deux onglets ne peuvent pas faire reculer le
  curseur. Une réponse (non-racine) est refusée en `400
  invalid_parent_level` ; un non-membre en `403 channel_forbidden`.
- **Non-lu d'un fil** : `threadUnread` par racine, exclut les réponses de
  l'appelant ; toujours 0 sur une réponse. Il est calculé pour toute la page en
  une requête groupée.
- **Non-lu du canal** : racines + réponses au-dessus de
  `max(curseur canal, curseur fil de la racine)`, propres messages exclus.
  Invariant vérifié par les tests : `sum(threadUnread) <= channel.unread`.
- **Lecture du canal** : `POST /api/chat/channels/:id/read` avance le curseur
  canal et **supprime les curseurs de fil** du canal ; le marquage « non lu »
  les supprime aussi. Une réponse envoyée par l'appelant ne se marque jamais
  non lue pour lui-même.

### 23.3 Signets et épingles

**Signets personnels**

- `POST /api/chat/messages/:id/bookmark` bascule le signet (idempotent, PK
  `(user_id, message_id)`, aucun compteur public, aucune notification).
- `GET /api/chat/bookmarks?before&beforeId&limit` pagine par keyset
  `(created_at DESC, message_id DESC)`, défaut 50, max 100.
- La liste est filtrée à chaque lecture par `listChannels(includeArchived:
  true)` : un signet d'un canal quitté disparaît sans être supprimé, et
  réapparaît si l'accès revient. Un admin non participant ne voit jamais un
  direct.
- Un **tombstone survit** au signet : l'élément reste listé avec `body: null`
  et `deleted: true`. Aucun corps supprimé ne sort de l'API.

**Épingles de canal**

- `POST` / `DELETE /api/chat/channels/:id/pins/:messageId` ; lecture
  `GET /api/chat/channels/:id/pins` ouverte à tout membre, y compris sur un
  canal archivé.
- **Racines uniquement** : épingler une réponse renvoie `400
  pin_requires_root`. Tout membre lecteur peut épingler ; un non-membre reçoit
  `403 channel_forbidden` (admin compris sur un direct non participant).
- **Plafond 50** par canal : la 51e renvoie `409 pin_limit`. Rejouer une
  épingle/unpin existant est idempotent (`pinned` inchangé, count stable).
- **Écriture sur canal archivé** : `409 channel_archived` ; la lecture reste
  possible.
- **Audit** : chaque changement réel écrit `audit_log.entity =
  'chat_channel_pin'` (création/retrait, acteur, canal, message). Aucun corps
  n'est journalisé.
- **SSE** : événement persistant `chat.channel.pin` avec
  `visibleUserIds` = membres réels du canal. Un direct n'inclut jamais un admin
  observateur non participant.
- **Tombstone** : `deleteMessage` retire physiquement les épingles du message
  dans la même transaction ; le bandeau ne pointe jamais vers un message
  supprimé.

### 23.4 Purge des brouillons inactifs

- **Service** : `purgeStaleChatDrafts({days = 30, batch = 200, maxBatches = 10})`
  dans `server/services/chatMaintenance.ts`.
- **Sélection** : `updated_at < NOW() - make_interval(days => 30)`, ordre
  `updated_at ASC, id ASC`, `LIMIT 200`.
- **Suppression conditionnelle** : `DELETE ... WHERE id IN (...) AND
  updated_at < cutoff`. Un autosave concurrent entre le SELECT et le DELETE
  fait **survivre** le brouillon (aucune perte de texte en cours d'écriture).
- **Boucle** : au plus 10 lots par tick (2 000 brouillons), arrêt sur lot
  incomplet. Résultat `{deleted, batches}`.
- **Planification** : intégrée au tick `runChatMaintenance` toutes les **6 h**
  (premier tick au démarrage sauf `runImmediately: false`), aux côtés de la
  purge des pièces jointes orphelines. `ChatMaintenanceStatus.lastResult`
  expose `{attachments, drafts}` ; `/api/health`, l'observabilité et la page
  Santé ne changent pas.
- **Sûreté** : single-flight séparé, ne lève jamais, erreur loggée `[chat]`,
  résultat partiel retourné. Le seuil de 30 jours est le seul contrat de
  rétention ; ne pas l'élargir sans revue.

### 23.5 Recherche avancée

`GET /api/chat/search?q=<terme>&before=<id>&limit=<n>&channelId=<id>&authorId=<id>&from=AAAA-MM-JJ&to=AAAA-MM-JJ`.

- **Périmètre** : `listChannels` reste la seule autorité. Un `channelId`
  explicite passe d'abord par `getChannelForUser` (`403`/`404`) puis
  **intersecte** la liste accessible ; il ne peut jamais l'élargir. Un admin
  non participant d'un direct est refusé.
- **Auteur** : `authorId` est un entier positif ; le filtre ne contourne pas le
  périmètre des canaux.
- **Dates** : format strict `AAAA-MM-JJ` ; une date inexistante (`2026-02-30`)
  est refusée. Bornes **incluses côté PostgreSQL** :
  `created_at >= from::date` et `created_at < to::date + INTERVAL '1 day'`.
  Aucune conversion JS, donc aucun décalage de fuseau. `from > to` renvoie
  `400 invalid_date_range`.
- **Pagination** : `before` (id décroissant) est conservé ; le client renvoie
  les mêmes filtres à chaque page. `hasMore` reste la source de vérité.
- **UI** : `ChatSearchPanel` propose canal, auteur, dates et un bouton
  « Réinitialiser les filtres ». Tout changement de filtre vide les résultats
  et la pagination en cours ; le chargement suivant rejoue les filtres.
- **Erreurs** : `400 invalid_query` (format/typage), `400 invalid_date_range`
  (plage inversée), `403 channel_forbidden`, `404 channel_not_found`.

### 23.6 Endpoints et limites

| Fonction | Endpoint |
|---|---|
| Lire un fil | `POST /api/chat/messages/:rootId/read` |
| Basculer un signet | `POST /api/chat/messages/:id/bookmark` |
| Lister les signets | `GET /api/chat/bookmarks?before&beforeId&limit` |
| Lister les épingles | `GET /api/chat/channels/:id/pins` |
| Épingler / retirer | `POST` / `DELETE /api/chat/channels/:id/pins/:messageId` |
| Rechercher (filtres) | `GET /api/chat/search?q&before&limit&channelId&authorId&from&to` |

| Limite | Valeur |
|---|---|
| Signets | défaut 50, max 100 par page ; strictement personnels |
| Épingles | 50 par canal ; racines uniquement ; écriture refusée si archivé |
| Thread read | curseur id, `GREATEST`, un POST par ouverture de fil |
| Recherche | `q` 2–100 ; `limit` défaut 20 max 50 ; dates `AAAA-MM-JJ` incluses |
| Purge brouillons | 30 j, 6 h, 200 × 10 maximum par tick |

### 23.7 Tests, exploitation et rollback

```bash
npm run typecheck
npx vitest run tests/chat tests/db/migrations.pglite.test.ts tests/unit/migrations.test.ts tests/unit/schema.test.ts
npm run build
npx vitest run --config vitest.e2e.config.ts tests/e2e/chat.spec.ts
npm test
```

- Couverture Lot 4a : `tests/chat/chat.threads.read.test.ts`,
  `chat.bookmarks.test.ts`, `chat.pins.test.ts`, `chat.search.test.ts` (filtres
  canal/auteur/dates, plage inversée, pagination filtrée),
  `chat.maintenance.test.ts` (brouillons ancien/récent, course d'autosave,
  `batch`/`maxBatches`, panne silencieuse) et `tests/e2e/chat.spec.ts`
  (lecture de fil + invariant canal, signets/tombstone, épingles/plafond/audit/
  visibilité directe, filtres, purge des brouillons).
- **Rollback** : pas de `down`. `0040` ne détruit aucune donnée ; restaurer une
  sauvegarde (§8) ou publier une migration additive compensatoire. Revenir à
  l'application précédente arrête les nouveaux gestes et la purge ; les tables
  additives peuvent rester sans effet de bord.
- **Vérification manuelle des brouillons** :

```sql
SELECT COUNT(*) AS stale_drafts
  FROM chat_drafts
 WHERE updated_at < NOW() - INTERVAL '30 days';
```

Un stock qui ne baisse pas après plusieurs ticks indique un worker arrêté ou
une base indisponible, visible dans les logs `[chat]`.

---

## 24. Lot 4b chat — signalements, modération et notification globale

Le Lot 4b ajoute une **file de signalements de messages**, des **décisions de
modération** (résolution, rejet, tombstone) et une **préférence de notification
chat globale** par compte. La migration `0041` reste strictement additive :
aucun message, canal, brouillon ni préférence existante n'est réécrit.

### 24.1 Migration 0041

`0041_chat_lot4b.sql` est additive et idempotente (`CREATE TABLE/INDEX IF NOT
EXISTS`, `ADD COLUMN IF NOT EXISTS`). Elle crée :

| Objet | Détail |
|---|---|
| `chat_message_reports` | `id` serial PK ; `message_id` FK `chat_messages` `ON DELETE CASCADE` ; `reporter_id` et `resolved_by` FK `users` `ON DELETE SET NULL` ; `reason` fermé (`spam`, `harassment`, `offensive`, `other`) ; `note` ≤ 500 ; `status` (`pending` par défaut, `resolved`, `dismissed`) ; `resolved_at`, `resolution_note` ≤ 500, `created_at` |
| Index signalements | UNIQUE partiel `chat_message_reports_one_pending_uq (reporter_id, message_id) WHERE status = 'pending'` ; `idx_chat_message_reports_status_created (status, created_at)` ; `idx_chat_message_reports_message (message_id)` |
| `users.chat_notify_default` | `TEXT NOT NULL DEFAULT 'all'`, contrainte `all \| mentions \| none` |
| `chat_channel_prefs.notify_level_explicit` | `BOOLEAN NOT NULL DEFAULT FALSE` ; backfill `TRUE` pour les lignes déjà personnalisées (`notify_level <> 'all'` ou `muted_at IS NOT NULL`) |

État du dépôt après `0042` : **43 migrations**, **84 tables**. Rejouer la
migration sur une base déjà migrée est strictement sans effet.

### 24.2 Signaler un message

- **Route** : `POST /api/chat/messages/:id/report` avec `{ reason, note? }`.
  `reason` vaut `spam`, `harassment`, `offensive` ou `other` ; `note` est
  optionnelle (500 caractères maximum).
- **Réponse** : `201 { report: { id, messageId, status: 'pending', createdAt } }`.
- **Refus** : `400 invalid_report` (motif ou note), `400 invalid_message_id`,
  `404 message_not_found`, `403 channel_forbidden`, `400 cannot_report_own`,
  `409 message_deleted`, `409 already_reported`.
- **Quota** : **10 signalements / 15 min / (IP + utilisateur)**. Toute tentative
  compte, y compris un doublon `already_reported`.
- **Minimisation** : le service ne lit que `id`, `channel_id`, `author_id` et
  `deleted_at` du message. Le corps et les mentions ne sont **jamais** chargés
  pour créer un signalement. L'audit `create` ne contient ni note ni corps :
  uniquement `reportId`, `messageId`, `channelId`, `reason` et `status`.
- La modale de signalement n'affiche pas le corps du message ciblé : elle
  confirme la cible et collecte le motif et la note.

### 24.3 File et décisions de modération

- **File** : `GET /api/admin/chat/reports?status=pending&cursor=<opaque>&limit=25`.
  `status` accepte `pending` (défaut), `resolved`, `dismissed` ou `all` ;
  `limit` vaut 25 par défaut, 100 maximum. La pagination est un keyset
  `created_at DESC, id DESC` ; `counts` porte toujours les trois statuts,
  indépendamment de l'onglet courant.
- **Console** : `/admin/moderation` (entrée de navigation « Modération »).
  Le filtre par motif est appliqué **côté client** aux pages chargées : la route
  serveur n'expose pas de paramètre `reason`.
- **Décisions** :
  - `POST /api/admin/chat/reports/:id/resolve` ;
  - `POST /api/admin/chat/reports/:id/dismiss` ;
  - `POST /api/admin/chat/reports/:id/tombstone`.
  Les trois acceptent `{ resolutionNote? }` (500 caractères maximum).
- `resolve` et `dismiss` ne touchent **pas** au message : ils changent seulement
  le statut du signalement. La décision est prise sous
  `SELECT ... FOR UPDATE` ; un second appel renvoie `409 already_decided`, et un
  identifiant inconnu `404 report_not_found`. Les routes sont réservées aux
  admins : un agent reçoit `403` avec le message générique de politique
  d'accès (`requireRole('admin')`), sans détail sur la file.
- `tombstone` est **indépendant** de `DELETE /api/chat/messages/:id` : il ne
  passe pas par la garde d'accès du canal, ce qui permet à un admin non
  participant de modérer un DM signalé. Il supprime les pièces jointes, les
  réactions et les épingles du message, efface `body` et `mentions`, pose
  `deleted_at`/`deleted_by`, puis passe le signalement à `resolved`. Sans note
  fournie, la note de résolution vaut
  « Message supprimé par la modération ».
- **Audit** : `chat_message_report` (`create`, `resolve`, `dismiss`) et
  `chat_message` (`delete`, `after.source = 'report'`) ne contiennent que des
  identifiants, des statuts et la provenance. Ni corps, ni mentions, ni note de
  signalement, ni note de résolution ne sont recopiés dans le journal.

### 24.4 Confidentialité des signalements directs

- La création d'un signalement ne charge **jamais** le corps du message, même
  pour un canal direct.
- La file admin ne sélectionne aucun corps. Les aperçus sont chargés dans une
  **seconde requête**, uniquement pour les messages actifs dont le canal n'est
  pas `direct`. `messagePreview` est donc toujours `null` pour un DM ou un
  message supprimé ; `messageDeleted` suffit à l'interface.
- Une ligne de signalement direct **n'est pas liée** au message : la console ne
  fabrique ni lien ni ancre de fil pour un DM et affiche
  « Conversation privée — contenu non consultable ». Ne pas déduire un lien à
  partir de `messageId` pour contourner cette règle.
- Le tombstone émet `chat.message.deleted` avec `visibleUserIds` limité aux
  **membres réels** du canal (`channelMembers`). Pour un direct, ce sont
  strictement les deux participants : l'admin modérateur non participant n'est
  pas dans cette liste. La charge utile ne contient que
  `channelId`, `messageId`, `authorId`, `deletedBy`, `source` et `reportId` —
  jamais le corps.
- Ne pas lire `chat_messages.body` en SQL pour « vérifier » un signalement
  direct : la file de modération et l'audit sont conçus pour ne pas exposer ce
  contenu, et les journaux de support ne doivent pas le recopier.

### 24.5 Notification globale et priorité du canal

- `users.chat_notify_default` vaut `all` (défaut historique), `mentions` ou
  `none`. La valeur est exposée par `GET /api/auth/me` et `POST /api/auth/login`
  (`chatNotifyDefault`).
- `PUT /api/me/preferences` avec `{ chatNotifyDefault }` met à jour **le seul
  compte appelant**. Le schéma est strict : valeur hors enum, corps vide ou
  champ inconnu (par exemple `userId`) renvoie `400 invalid_preferences`.
- Le niveau **effectif** d'un canal est calculé par utilisateur :
  1. une ligne `chat_channel_prefs` avec `notify_level_explicit = TRUE` fait
     foi ;
  2. sinon, y compris sans ligne, le défaut global
     `users.chat_notify_default` s'applique.
- Un `PATCH /api/chat/channels/:id/prefs` qui contient `notifyLevel` **ou**
  l'alias legacy `muted` pose `notify_level_explicit = TRUE`. Un PATCH purement
  `pinned` ou `archived` laisse le marqueur à `FALSE` : le canal continue de
  suivre le défaut global. L'alias `muted` reste accepté : `true` vaut `none`,
  `false` vaut `all` ; envoyer `notifyLevel` et `muted` ensemble est refusé en
  `400 invalid_prefs`.
- `none` coupe le badge non-lu et les notifications de mention ; le canal reste
  visible avec son compteur. `mentions` conserve le badge : seules les
  notifications sont restreintes. **Aujourd'hui, seules les notifications de
  mention existent** : `all` et `mentions` produisent donc le même résultat
  pour la cloche. Toute future notification de message devra lire le niveau
  effectif.
- L'écran Paramètres enregistre le défaut global via `/me/preferences` et
  rappelle que le choix explicite d'un canal est prioritaire.

### 24.6 Limites, rétention et rollback

| Limite | Valeur |
|---|---|
| Motifs de signalement | `spam`, `harassment`, `offensive`, `other` |
| Note de signalement / de résolution | 500 caractères maximum |
| Création de signalement | 10 / 15 min / (IP + utilisateur) |
| File admin | 25 par page par défaut, 100 maximum |
| Décision | une seule par signalement (`409 already_decided`) |

- **Rétention des signalements** : depuis le Lot 4c, les lignes `resolved` et
  `dismissed` sont purgées **365 jours après leur décision** (`resolved_at`) par
  `purgeStaleChatReports`, appelée toutes les 6 h (§25.4). Un `pending` n'est
  **jamais** purgé. Un signalement disparaît aussi avec son message
  (`ON DELETE CASCADE`) ; purger un compte met `reporter_id`/`resolved_by` à
  `NULL` mais conserve l'historique jusqu'à l'échéance. La rétention des
  tombstones reste PENDING (§12) : ne pas supprimer de lignes en SQL pour
  « nettoyer ».
- **Rollback** : pas de `down`. `0041` ne détruit aucune donnée ; restaurer une
  sauvegarde (§8) ou publier une migration additive compensatoire. Revenir à
  l'application précédente laisse la table et les colonnes additives inertes.
- Ne pas supprimer un signalement pour vider la file : le résoudre ou le
  rejeter préserve la trace de modération.

### 24.7 Tests et exploitation

```bash
npm run typecheck
npx vitest run tests/chat tests/db/migrations.pglite.test.ts tests/unit/migrations.test.ts tests/unit/schema.test.ts
npm run build
npx vitest run --config vitest.e2e.config.ts tests/e2e/chat.spec.ts
npm test
```

- Couverture Lot 4b : `tests/chat/chat.reports.test.ts` (création, doublon,
  permissions, quota, file, DM sans corps, resolve/dismiss/tombstone, audits),
  `tests/chat/chat.prefs.global.test.ts` (repli global, priorité explicite,
  alias `muted`, validation `/me/preferences`),
  `tests/ui/moderation-page.test.ts` (console admin, DM non lié),
  `tests/settings/settings.global-notify.test.ts` (écran Paramètres) et
  `tests/e2e/chat.spec.ts` (parcours API Lot 4b).
- Suivi de la file :

```sql
SELECT status, COUNT(*) AS total
  FROM chat_message_reports
 GROUP BY status;

SELECT COUNT(*) AS explicit_prefs
  FROM chat_channel_prefs
 WHERE notify_level_explicit = TRUE;
```

Une file `pending` qui ne baisse pas après plusieurs décisions indique un
admin qui n'a pas traité les lignes ou une erreur d'écriture, visible dans les
logs `[chat]` et `audit_log`.

---

## 25. Lot 4c chat — transferts, notes vocales et rétention des signalements

Le Lot 4c ajoute le **transfert de messages** (corps seul, 1 à 5 canaux), les
**notes vocales** (WebM/MP4/OGG, 60 s côté client, 2 Mio côté serveur) et la
**purge de rétention des signalements traités**. La migration `0042` reste
strictement additive : aucune table n'est créée ou supprimée, aucune ligne
existante n'est réécrite.

### 25.1 Migration 0042

`0042_chat_lot4c.sql` est additive et idempotente (`ADD COLUMN IF NOT EXISTS`,
`CREATE INDEX IF NOT EXISTS`, `DROP CONSTRAINT IF EXISTS` avant `ADD`). Elle
ajoute :

| Objet | Détail |
|---|---|
| `chat_messages.forwarded_from_message_id` | auto-référence `ON DELETE SET NULL` : supprimer la source conserve les copies et efface seulement la provenance |
| `chat_messages.forwarded_from_author_id` | FK `users` `ON DELETE SET NULL` : purger un compte laisse la copie et son auteur devient inconnu |
| Index provenance | `idx_chat_messages_forwarded_from_message (forwarded_from_message_id) WHERE forwarded_from_message_id IS NOT NULL` |
| `chat_attachments_mime_check` | **remplacée** pour accepter `audio/webm`, `audio/mp4`, `audio/ogg` en plus des trois images ; aucun format historique n'est retiré |
| Index de rétention | `idx_chat_message_reports_status_resolved (status, resolved_at) WHERE status IN ('resolved', 'dismissed')` ; les `pending` restent hors index |

État du dépôt après `0042` : **43 migrations**, **84 tables**. Rejouer la
migration sur une base déjà migrée est strictement sans effet.

### 25.2 Transférer un message

- **Route** : `POST /api/chat/messages/:id/forward` avec
  `{ channelIds: number[] }`. Liste absente, vide ou mal typée →
  `400 invalid_forward` ; plus de cinq cibles → `400 too_many_forward_targets`.
  Les doublons sont dédupliqués : cinq identifiants identiques produisent une
  seule copie.
- **Corps seul** : seuls `body` et la provenance circulent. Ni pièces jointes,
  ni mentions, ni réactions, ni parent de fil ne sont copiés. La copie est une
  racine (`parentMessageId = null`, `mentions = []`). Un message sans texte
  (image ou note vocale seule) est refusé en `400 forward_empty_body`.
- **Permissions** : l'accès au canal **source** est vérifié avant toute lecture
  du corps. Un message supprimé renvoie `409 message_deleted`, un canal cible
  archivé `409 channel_archived`. Un admin non participant d'un direct ne peut
  ni lire ni transférer un message de ce direct (`403 channel_forbidden`) ;
  seuls les deux participants peuvent le faire.
- **Tout ou rien** : toutes les cibles sont validées (accès + non archivage)
  avant la première écriture, puis les copies sont insérées dans **une seule
  transaction**. Une cible invalide ne laisse donc aucune copie partielle.
- **Provenance** : chaque copie porte `forwardedFromMessageId`,
  `forwardedFromAuthorId` et `forwardedFromAuthorName`. Le canal source n'est
  jamais exposé : transférer depuis un direct ne révèle pas son existence.
  Re-transférer une copie pointe vers la copie source, pas vers l'origine
  lointaine.
- **Limite** : **24 transferts / 15 min / (IP + utilisateur)**.
- **Audit et SSE** : une entrée d'audit `chat_message`/`forward` par copie et un
  événement `chat.message` par canal cible, visibles des **seuls membres
  réels** du canal (deux participants pour un direct). Les charges utiles ne
  contiennent que des identifiants et la provenance — jamais le corps.
- **UI** : action « Transférer » sur un message texte vivant, dialogue de cibles
  avec recherche et cases à cocher (portée de dialogue `forward`), toast de
  succès. La puce « Transféré de … » affiche l'auteur d'origine sans lien vers
  le message source.

### 25.3 Notes vocales

- **Enregistrement** : `MediaRecorder` demandé au clic sur le bouton micro,
  jamais au chargement. Formats candidats, du plus au moins préféré :
  `audio/webm;codecs=opus`, `audio/webm`, `audio/mp4`,
  `audio/ogg;codecs=opus`, `audio/ogg`. Le MIME est normalisé sans paramètre
  `codecs` avant l'upload.
- **Durée** : **60 secondes maximum**, imposées côté client (timer + arrêt dur) ;
  l'interface affiche la durée et prévient avant la limite. Le serveur ne reçoit
  pas de durée : un fichier plus long reste borné par la taille.
- **Taille et formats serveur** : **2 Mio maximum** (`CHAT_ATTACHMENT_MAX_BYTES`,
  comme les images). Le serveur décide du format par **signature binaire**
  (EBML `1A 45 DF A3`, boîte `ftyp`, magic `OggS`), jamais par le `Content-Type`
  ni l'extension. Les MIME acceptés sont `audio/webm`, `audio/mp4`,
  `audio/ogg`; la contrainte `chat_attachments_mime_check` de `0042` les
  autorise en base.
- **Lecture** : la pièce jointe est rattachée au message comme une image
  (`attachmentIds`), servie par `GET /api/chat/attachments/:id` avec
  `Content-Type` audio, `Content-Length`, `X-Content-Type-Options: nosniff`,
  `Content-Security-Policy: default-src 'none'`, `Cache-Control: private,
  no-store` et `Content-Disposition: inline`. Le composant `AttachmentPreview`
  rend un lecteur `<audio>` avec téléchargement.
- **Permissions navigateur** : la CSP autorise `media-src 'self' blob:` et
  `Permissions-Policy` déclare `microphone=(self)`. L'accès micro exige HTTPS
  (ou `localhost`) et un geste utilisateur ; les refus `NotAllowedError`,
  `SecurityError`, `NotFoundError`, `NotReadableError` et `AbortError` ont des
  messages français actionnables.
- **Rétention** : une note vocale non rattachée suit la purge des uploads
  orphelins (24 h, §22.7) ; une note rattachée suit la vie du message et
  disparaît avec lui. Un transfert ne copie jamais la note.

### 25.4 Rétention des signalements traités

`purgeStaleChatReports({ days = 365, batch = 200, maxBatches = 10 })` supprime
par lots les signalements **`resolved` ou `dismissed`** dont `resolved_at` est
antérieur à `NOW() - make_interval(days => days)`.

- **Point de départ = décision** : la rétention court à partir de
  `resolved_at`, jamais de `created_at`. Un signalement resté `pending` n'a pas
  de date de décision et n'est **jamais** supprimé.
- **Suppression conditionnelle** : le `DELETE` revalide `status IN
  ('resolved','dismissed')` **et** `resolved_at < cutoff` sur les identifiants
  sélectionnés. Une ligne redevenue `pending` ou re-datée entre le SELECT et le
  DELETE survit.
- **Bornes** : 200 lignes par lot, 10 lots maximum par tick (2 000 lignes), tri
  `resolved_at ASC, id ASC`. Le tick suivant reprend le reste.
- **Single-flight et robustesse** : un tick concurrent est ignoré ; le service
  ne lève jamais et journalise une erreur non bloquante.
- **Worker** : appelé par `runChatMaintenance` toutes les 6 h, après les
  brouillons et les pièces jointes. `chatMaintenanceStatus().lastResult.reports`
  expose `{ deleted, resolved, dismissed, batches }` ; le log n'affiche qu'un
  résumé, et seulement si `deleted > 0`.
- **Preuve de modération** : supprimer un signalement supprime la trace de la
  décision. Avant de raccourcir la rétention ou de lancer une purge manuelle,
  exporter les lignes concernées (`id`, `message_id`, `reason`, `status`,
  `resolved_at`, `resolved_by`, `resolution_note`) pour archivage légal ou
  support. Les notes de signalement/résolution ne doivent pas être recopiées
  dans les journaux. Un signalement dont le message est supprimé disparaît déjà
  par `ON DELETE CASCADE`.
- **Vérification manuelle** :

```sql
SELECT status, COUNT(*) AS total
  FROM chat_message_reports
 WHERE status IN ('resolved', 'dismissed')
   AND resolved_at < NOW() - INTERVAL '365 days'
 GROUP BY status;
```

Un stock qui ne baisse pas après plusieurs ticks indique un worker arrêté ou
une base indisponible, visible dans les logs `[chat]`.

### 25.5 Limites du Lot 4c

| Limite | Valeur |
|---|---|
| Canaux cibles d'un transfert | 1 à 5 (dédupliqués) |
| Transferts | 24 / 15 min / (IP + utilisateur) |
| Contenu transféré | corps seul ; ni pièce jointe, ni mention, ni fil |
| Note vocale | 60 s côté client, 2 Mio côté serveur |
| Formats audio | `audio/webm`, `audio/mp4`, `audio/ogg` (sniffés) |
| Rétention des signalements traités | 365 jours après `resolved_at` ; pending jamais |
| Purge des signalements | 200 × 10 par tick, toutes les 6 h |

### 25.6 Rollback

Pas de `down`. `0042` ne détruit aucune donnée : restaurer une sauvegarde (§8)
ou publier une migration additive compensatoire. Revenir à l'application
précédente laisse les colonnes, la contrainte MIME élargie et l'index partiel
inertes ; les copies déjà transférées et les notes vocales restent lisibles.
Ne pas supprimer `forwarded_from_*` ni l'index de rétention en production sans
revue : la purge cesserait de borner la table et la provenance des copies
existantes serait perdue.

### 25.7 Tests et exploitation

```bash
npm run typecheck
npx vitest run tests/chat tests/db/migrations.pglite.test.ts tests/unit/migrations.test.ts tests/unit/schema.test.ts
npm run build
npx vitest run --config vitest.e2e.config.ts tests/e2e/chat.spec.ts
npm test
```

- Couverture Lot 4c : `tests/chat/chat.forwarding.test.ts` (contrat, permissions
  direct/admin non participant, tombstones, corps vide, cible archivée,
  atomicité, audit/SSE sans corps, quota),
  `tests/chat/chat.voice.ui.test.ts` (formats, 60 s, permissions micro, CSP),
  `tests/chat/chat.attachments.test.ts` (signatures audio, 2 Mio, service des
  octets), `tests/chat/chat.maintenance.test.ts` (rétention 365 j, pending
  jamais, lots, seuil, base indisponible) et `tests/e2e/chat.spec.ts` (parcours
  API transfert/audio/rétention).
- Suivi des transferts et de la rétention :

```sql
SELECT COUNT(*) AS forwarded
  FROM chat_messages
 WHERE forwarded_from_message_id IS NOT NULL;

SELECT status, COUNT(*) AS total
  FROM chat_message_reports
 GROUP BY status;

SELECT COUNT(*) AS due_for_purge
  FROM chat_message_reports
 WHERE status IN ('resolved', 'dismissed')
   AND resolved_at < NOW() - INTERVAL '365 days';
```

## 26. Lot 4d chat — stockage S3, documents, quota et cascade

Le Lot 4d rend le stockage des pièces jointes **déplaçable** hors PostgreSQL
(bucket privé compatible S3/R2), ajoute les **documents PDF/ZIP**, un **quota**
par uploader et un nettoyage complet des objets lors des purges. La migration
`0043` est additive : aucune table nouvelle, aucune ligne réécrite.

### 26.1 Migration 0043

`0043_chat_lot4d.sql` est additive et idempotente (`ADD COLUMN IF NOT EXISTS`,
`DROP CONSTRAINT IF EXISTS` avant `ADD`, index `IF NOT EXISTS`). Elle ajoute à
`chat_attachments` :

| Objet | Détail |
|---|---|
| `storage_driver` | `TEXT NOT NULL DEFAULT 'db'`, contraint à `db` ou `s3` |
| `storage_key` | clé de l'objet S3 ; `NULL` pour une ligne `db` ; index UNIQUE partiel (`WHERE storage_key IS NOT NULL`) |
| `sha256` | empreinte hexadécimale minuscule des octets ; `NULL` pour l'historique |
| `kind` | `image`, `audio` ou `file`, backfillé depuis `mime` |
| `data` | devient **nullable** : obligatoire en `db`, `NULL` en `s3` |
| Contraintes | taille image/audio 1..2 Mio, fichier 1..10 Mio ; MIME élargi à `application/pdf` et `application/zip` ; cohérence driver/data/clé et format SHA-256 |

État du dépôt après `0043` : **44 migrations**, **84 tables** (la migration
n'ajoute aucune table). Rejouer `0043` sur une base déjà migrée est sans effet.
Le détail du DDL figure dans `docs/migrations.md`.

### 26.2 Drivers et configuration

| Driver | Sélection | Octets | Lecture/suppression |
|---|---|---|---|
| `db` (défaut) | `CHAT_STORAGE_DRIVER=db` ou absente | `chat_attachments.data` | ligne SQL |
| `s3` | `CHAT_STORAGE_DRIVER=s3` + `CHAT_S3_*` | bucket privé | requête signée côté serveur |

- **Routage par ligne** : la lecture et la suppression utilisent le
  `storage_driver` de la ligne, pas la configuration courante. Une bascule de
  driver n'invalide donc pas les pièces existantes.
- **Repli des nouveaux uploads** : si `s3` est demandé sans
  `CHAT_S3_ENDPOINT`, `CHAT_S3_BUCKET`, `CHAT_S3_ACCESS_KEY_ID` ou
  `CHAT_S3_SECRET_ACCESS_KEY`, un avertissement `[chatStorage]` est émis au
  premier usage et les nouveaux uploads vont en base. Aucune bascule inverse
  n'est faite en cas de panne S3 : une ligne `s3` sans octets en base remonte
  `503 attachment_storage_unavailable`.
- **Aucune URL publique** : bucket privé, aucune ACL publique, aucune URL
  présignée. Le serveur signe `PUT`/`GET`/`DELETE` avec aws4fetch.
- Variables : `CHAT_S3_ENDPOINT`, `CHAT_S3_BUCKET`, `CHAT_S3_REGION` (`auto`),
  `CHAT_S3_ACCESS_KEY_ID`, `CHAT_S3_SECRET_ACCESS_KEY`,
  `CHAT_S3_SESSION_TOKEN` (optionnel), `CHAT_S3_FORCE_PATH_STYLE` (`true`),
  `CHAT_S3_PREFIX` (`chat`). Modèle sans secret : `.env.example`.
- R2 : bucket privé, token limité au bucket, endpoint
  `https://<ACCOUNT_ID>.r2.cloudflarestorage.com`, `REGION=auto`,
  `FORCE_PATH_STYLE=true`. AWS classique : région réelle et path-style `false`
  si virtual-hosted. MinIO : path-style `true`.

### 26.3 Formats, bornes et quota

| Type | Formats (signature binaire) | Borne |
|---|---|---|
| Image | JPEG, PNG, WebP | 2 Mio |
| Audio | WebM, MP4/M4A, OGG | 2 Mio |
| Document | PDF (`%PDF-`), ZIP (`PK\x03\x04`, `PK\x05\x06`, `PK\x07\x08`) | 10 Mio |

- **Signature seule** : le `Content-Type` et l'extension du client ne décident
  jamais du format. GIF, SVG, HTML, XML et exécutables sont refusés en **415
  `unsupported_attachment_type`**.
- **Multer** applique un plafond dur de 10 Mio (`memoryStorage`, un fichier) ;
  le service revalide la signature et la borne du type réel (413
  `attachment_too_large`). Un fichier vide est refusé en 400
  `invalid_attachment`.
- **Quota** : 50 Mio glissants sur 24 h par uploader, tous canaux/types
  confondus (`CHAT_ATTACHMENT_QUOTA_BYTES=52428800`,
  `CHAT_ATTACHMENT_QUOTA_WINDOW_HOURS=24`). Les orphelins comptent jusqu'à leur
  purge. Dépassement : **429 `attachment_quota_exceeded`** + `Retry-After`.
  Le comptage et l'insertion sont sérialisés par un verrou sur la ligne
  `users` ; un upload concurrent ne peut pas dépasser le quota.
- **Pièces par message** : 3 maximum, rattachées dans la transaction du
  message. Une image/audio seule est autorisée ; un corps vide sans pièce
  jointe reste `400 body_required`.

### 26.4 Service et en-têtes de sécurité

`GET /api/chat/attachments/:id` vérifie l'authentification et l'accès au canal
à chaque requête (uploader seul tant que `message_id IS NULL`). La réponse porte
toujours :

- `Content-Type` issu de la signature, `Content-Length` ;
- `Content-Disposition: inline` pour image/audio, **`attachment`** pour un
  document, avec `filename*` UTF-8 ;
- `X-Content-Type-Options: nosniff` ;
- `Content-Security-Policy: default-src 'none'` ;
- `Cache-Control: private, no-store`.

En S3, le flux signé est **piped** vers la réponse : aucune URL présignée, aucun
`express.static`. Une panne S3 en lecture renvoie 503 (ou 404 si l'objet a
disparu), jamais un repli base silencieux.

### 26.5 Purge, tombstone et suppression de compte

- **Orphelins** : `purgeOrphanChatAttachments({hours = 24, batch = 200,
  maxBatches = 10})` supprime les lignes `message_id IS NULL` créées avant le
  seuil, puis les objets S3 correspondants **après** le `DELETE` SQL. Une panne
  S3 est loggée/comptée (`objectsDeleted`, `objectErrors`) sans annuler la
  purge. Tick toutes les 6 h via `runChatMaintenance`.
- **Tombstone** : supprimer un message supprime les lignes `chat_attachments`
  et les objets S3 associés en best-effort, puis vide corps/mentions.
- **Purge d'un compte** (`POST /api/auth/users/:id/purge`) : les clés S3 des
  pièces dont l'utilisateur est uploader sont lues **dans la transaction avant
  `DELETE users`**, car le CASCADE efface les lignes sans toucher au bucket.
  Après commit, les objets sont supprimés en best-effort ; un échec est
  journalisé avec un code, **sans clé ni contenu**, et ne change pas la
  réponse. Le CASCADE base reste inchangé pour les autres tables.
- **Aucune suppression SQL directe** : supprimer une ligne `chat_attachments`
  sans passer par le service laisse un objet orphelin (à retrouver via §26.7).

### 26.6 Sauvegarde : dump base + bucket

- Driver `db` : `npm run backup:db` inclut `chat_attachments` **octets
  compris** ; le dump est autosuffisant.
- Driver `s3` : le dump ne contient que les **métadonnées** (`storage_key`,
  taille, MIME, SHA-256). Le bucket doit être sauvegardé séparément.
- **Activer le versioning** R2/S3 et définir une rétention couvrant la fenêtre
  de restauration. Un export/réplication du bucket est recommandé pour un
  incident de compte ou de région.
- Une restauration base seule sans bucket donne des lignes pointant vers des
  objets absents : lecture 404/503. Lancer la réconciliation (§26.7) **avant**
  d'ouvrir l'application.
- Ne jamais stocker de sauvegarde du bucket sur le disque de l'API.

### 26.7 Réconciliation base ↔ bucket

```bash
node scripts/reconcile-chat-storage.mjs              # dry-run (défaut)
node scripts/reconcile-chat-storage.mjs --json       # sortie machine
node scripts/reconcile-chat-storage.mjs --delete     # supprime les orphelins
```

Le script :

1. lit `chat_attachments.storage_key` (driver `s3`) dans PostgreSQL ;
2. liste `CHAT_S3_PREFIX/` par `ListObjectsV2` paginé (aws4fetch) ;
3. rapporte les **missing** (clé en base, objet absent) et les **orphans**
   (objet sans ligne) ;
4. ne supprime rien sans `--delete`, et `--delete` ne supprime **que** les
   orphelins (jamais une ligne manquante).

Codes de sortie : **0** cohérent, **1** configuration/connexion/S3 en échec,
**2** anomalies restantes (ou orphelins en dry-run). Aucun secret n'est affiché.
À exécuter après chaque restauration et périodiquement (CI ou cron).

### 26.8 Déploiement, rollback et surveillance

- **Activation S3** : créer le bucket privé + versioning, poser les variables,
  redémarrer l'API, vérifier un upload PDF/ZIP (`storage_driver='s3'`,
  `data IS NULL`, clé `chat/<channelId>/<uuid>`), puis un téléchargement.
- **Rollback** : pas de `migrate down`. `0043` est additive ; restaurer une
  sauvegarde ou publier une migration compensatoire. Repasser
  `CHAT_STORAGE_DRIVER=db` ne casse pas les lignes `s3` : elles restent lues
  tant que les variables `CHAT_S3_*` sont présentes. Ne pas les retirer avant
  d'avoir servi/migré ces lignes. Un binaire antérieur au Lot 4d ne sait pas
  lire une ligne `s3`.
- **Surveillance** :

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

Surveiller aussi l'espace et le nombre d'objets du bucket, les 429
`attachment_quota_exceeded`, les logs `[chat]` de suppression d'objet et le
résultat de la réconciliation (`missing`/`orphans`).

### 26.9 Tests

```bash
npm run typecheck
npx vitest run tests/chat tests/db/migrations.pglite.test.ts tests/unit/migrations.test.ts tests/unit/schema.test.ts
npm run build
npx vitest run --config vitest.e2e.config.ts tests/e2e/chat.spec.ts
npm test
```

Couverture Lot 4d : `tests/chat/chat.storage.test.ts` (drivers, config, URL
path-style, client injecté, panne 503, repli db),
`tests/chat/chat.attachments.test.ts` (PDF/ZIP, 10 Mio, quota, S3 au
tombstone), `tests/chat/chat.maintenance.test.ts` (objet S3 d'orphelin) et
`tests/e2e/chat.spec.ts` (documents, en-têtes, quota, cascade de compte).

## 27. Attribution des prospects

L'écran `/admin/attribution` (admin uniquement, entrée « Attribution » de la
section Opérations) attribue en masse des prospects à **un seul agent actif**,
ou les remet dans la file partagée. Le parcours est toujours : filtres →
**aperçu en lecture seule** → confirmation → lot annulable.

### 27.1 Deux périmètres

| Mode | Point d'entrée | Écriture | Annulation |
|---|---|---|---|
| Sélection de la page | Cases cochées dans `/contacts` → `PUT /api/contacts/bulk-assign` (`ids`) | uniquement les ids explicites | aucune : pas de `batchId` |
| Tous les résultats filtrés | `/admin/attribution` ou barre de sélection de `/contacts` → `POST /api/contacts/bulk-assign/filter/preview` puis `PUT /api/contacts/bulk-assign/filter` | ensemble recalculé et verrouillé par le serveur | 5 min via `batchId` |

Le mode filtré ne fait jamais confiance au compteur du client :
`expectedCount` doit être le nombre `assignable` renvoyé par l'aperçu. Le
serveur recalcule ce périmètre **dans la transaction** ; s'il a changé, la
réponse est **409** et l'aperçu doit être relancé. `assignedTo: null` remet les
fiches dans la file partagée.

### 27.2 Plafond de 5 000

Un lot filtré est refusé au-delà de **5 000 prospects assignables** (422,
`cap` et `overCap` sont renvoyés par l'aperçu pour bloquer le clic avant
l'envoi). Il faut découper l'opération par filtre. Le plafond porte sur les
fiches réellement assignables, pas sur le total `matched`.

### 27.3 Protection des fiches travaillées

- **Archivé ou fusionné** : jamais assigné.
- **Déjà travaillé** (appel, affaire, rendez-vous, session d'appel ou claim de
  file actif) : protégé par défaut. `reassignWorked: true` lève uniquement
  cette protection.
- **Détenu par un autre agent** : protégé par défaut. Il n'est déplacé que si
  le filtre désigne explicitement ce propriétaire (`filters.assignedTo`
  numérique) ; un filtre « toute la ville » ne vaut pas autorisation de vol.
- Un claim de file **actif** n'est jamais déplacé : le contact peut changer de
  propriétaire, mais la ligne réclamée reste au nom de l'agent qui a commencé
  le travail.

Une fiche unique se désassigne depuis sa fiche avec
`PUT /api/contacts/:id` et `assignedTo: null` (champ présent ; son absence
signifie « ne pas toucher au propriétaire »).

### 27.4 Annulation 5 minutes

`POST /api/contacts/bulk-assign/:batchId/undo` restaure **exactement** les
lignes du lot à partir de `contact_assignments.batch_id`, sans rejouer les
filtres. Réponses : **404** lot inconnu, **410** fenêtre de 5 minutes
écoulée, **409** lot déjà annulé ou fiche dont le propriétaire a changé depuis.
Le lot est marqué `undone_at` / `undone_by` dans
`contact_assignment_batches`. Seul le mode filtré produit un lot annulable.

### 27.5 API et stockage

| Endpoint | Rôle | Effet |
|---|---|---|
| `POST /api/contacts/bulk-assign/filter/preview` | admin | lecture seule : `matched`, `assignable`, `protected`, `cap` |
| `PUT /api/contacts/bulk-assign/filter` | admin | écrit `assigned_to`, l'historique et un lot ; exige `confirm: true` et `expectedCount` |
| `POST /api/contacts/bulk-assign/:batchId/undo` | admin | annule le lot dans les 5 minutes |

Migration `0047_assignment_batches.sql` (additive) : table
`contact_assignment_batches` (`filters` JSONB, `matched`, `changed`, cible,
auteur, marqueurs d'annulation) et colonne `contact_assignments.batch_id`.
L'aperçu n'écrit rien ; l'application écrit le lot **avant** l'historique pour
que chaque mouvement soit rattachable à son batch.

Preuves : `tests/integrity/reassignment.test.ts` (aperçu, application, plafond,
protections, conflits et annulation) et
`tests/regression/navigation-routes.test.ts` +
`tests/unit/permissions.test.ts` (route et entrée de menu admin uniques).


---

## 28. R5 — plateforme cible, logs structurés, PWA et équipes

### 28.1 Hôtes de production

| Brique | Valeur |
|---|---|
| API | `https://crm-app-production-f268.up.railway.app` |
| Front | `https://app-aigency.pages.dev` |
| Railway | projet `robust-dream`, service `crm-app`, base `Postgres` |
| Cloudflare Pages | projet `app-aigency` |

- `VITE_API_URL` est lue **au build** par le front et vaut, en production comme
  en preview, `https://crm-app-production-f268.up.railway.app/api`. La changer
  exige un **rebuild + redéploiement Cloudflare Pages**, pas un simple
  redémarrage.
- `CORS_ORIGIN` côté API et `connect-src` de `public/_headers` côté Pages
  doivent citer l'origine de l'API. Un `VITE_API_URL` correct mais un CSP qui
  ne cite pas l'API produit des appels bloqués **dans le navigateur
  uniquement**.
- Contrôle rapide :

```bash
curl -fsS https://crm-app-production-f268.up.railway.app/api/health \
  | node -pe 'JSON.parse(require("fs").readFileSync(0,"utf8")).status'
curl -fsS -o /dev/null -w '%{http_code}\n' https://app-aigency.pages.dev/login
```

### 28.2 Logs HTTP structurés et `checks.http`

Chaque requête produit **une seule ligne JSON** : sur `stdout` pour un statut
< 500, sur `stderr` pour un 5xx. Les champs sont stables :

| Champ | Valeur |
|---|---|
| `timestamp` | date ISO de fin de requête |
| `level` | `info`, ou `error` pour un 5xx |
| `event` | toujours `http_request` |
| `requestId` | UUID v4, identique à l'en-tête de réponse `X-Request-Id` |
| `method`, `path` | méthode et chemin **sans query string** |
| `status`, `durationMs` | statut HTTP et durée |
| `userId` | identifiant authentifié, absent avant authentification |
| `ipHash` | SHA-256 tronqué (16 hex) de l'IP, jamais l'IP en clair |

- `X-Request-Id` est posé sur **toutes** les réponses, y compris 401/404/500,
  et exposé par CORS : le front peut le joindre à un signalement.
- Ne sont **jamais** journalisés : query string (jetons SSE `?t=`, jetons de
  devis), corps de requête, en-têtes (`Authorization` incluse). Les segments de
  chemin porteurs de secrets (`/api/q/:token`, invitation/set-password
  recrutement) sont remplacés par `[REDACTED]`, les e-mails par
  `[REDACTED_EMAIL]`.
- En développement seulement (`NODE_ENV=development` ou
  `npm run dev:server`), morgan ajoute une ligne lisible. En production, la
  ligne JSON est l'unique source : aucun double log, même si Railway n'expose
  pas `NODE_ENV`.
- Corrélation d'un incident :

```bash
curl -i -sS https://crm-app-production-f268.up.railway.app/api/health \
  | grep -i '^x-request-id:'
# puis, dans les logs Railway : grep '"requestId":"<uuid>"'
```

`GET /api/health/ops` expose `checks.http` :

```json
{"ok":true,"totalRequests":1234,"errors5xx":0,"last5xxAt":null,"last5xxPath":null}
```

- `ok=false` dès qu'au moins un 5xx a été émis dans la fenêtre
  `OPS_HTTP_5XX_WINDOW_MIN` (défaut **15** minutes ; une valeur absente,
  non numérique ou ≤ 0 retombe sur 15).
- `errors5xx` reste le **total depuis le démarrage** ; la fenêtre ne remet
  jamais le compteur à zéro, elle ne conditionne que `ok`.
- Compteurs **en mémoire et par processus** : un redémarrage les remet à zéro.
  Ils ne modifient pas le statut global de `/api/health/ops` (voir §1).

### 28.3 PWA — bandeau de mise à jour

- `src/main.tsx` monte `PwaUpdatePrompt` à la racine, **hors** de `Layout` :
  le bandeau est présent dès `/login`, avant même la connexion.
- `src/components/layout/UpdatePrompt.tsx` affiche
  « Une nouvelle version est disponible. » avec les actions **Recharger** et
  fermer. Il est non bloquant (`role="status"`, aucun overlay, aucun focus
  forcé) et la fermeture ne vaut que pour la session courante.
- Le composant écoute `onNeedRefresh` **et** `onNeedReload` : avec
  `registerType: 'autoUpdate'` + `skipWaiting` + `clientsClaim`,
  `vite-plugin-pwa` déclenche `onNeedReload` au lieu de `onNeedRefresh`. Le clic
  sur « Recharger » attend l'activation du worker en attente
  (`controllerchange`, plafond **2 s**) puis recharge la page.
- Objectif : un téléphone qui exécute encore l'ancien bundle precaché appelle
  l'ancienne API et affiche « Impossible de joindre le serveur ». Le bandeau
  rend la bascule visible, sans rechargement surprise pendant une saisie.
- Tests : `tests/ui/pwa-update.test.ts`. Après un build, vérifier que le bundle
  contient la chaîne française et l'hôte d'API (§28.5).

### 28.4 Équipes — une seule source pour les membres

- `users.team_id` est l'**équipe principale**, dénormalisée pour la couche de
  politiques. `team_members` est la **liste complète** lue par `/users` →
  onglet **Équipes** et par le compteur « N membre(s) ».
- Depuis R5, les écritures synchronisent les deux sources dans la **même
  transaction** :
  - `PUT /api/auth/users/:id` avec `teamId` retire l'ancienne appartenance
    principale et pose la nouvelle (`ON CONFLICT DO NOTHING` si elle existe
    déjà) ;
  - `POST /api/auth/teams/:id/members` ajoute la ligne `team_members` et ne
    renseigne `users.team_id` que s'il est `NULL` (la première équipe devient
    l'équipe principale) ;
  - `DELETE /api/auth/teams/:id/members/:userId` supprime l'appartenance et
    remet `users.team_id` à `NULL` si c'était cette équipe. Rejouer l'appel est
    idempotent (`removed: false`, aucun doublon d'audit).
- La migration `0048_team_members_backfill.sql` répare l'historique : chaque
  compte qui a déjà `users.team_id` reçoit la ligne `team_members`
  correspondante, en `ON CONFLICT DO NOTHING`. Elle est additive et
  idempotente. État attendu après R5 : **49 migrations appliquées, 0 en
  attente**.
- Contrôle de cohérence en lecture seule :

```sql
SELECT COUNT(*) AS missing_memberships
  FROM users u
  LEFT JOIN team_members tm
    ON tm.team_id = u.team_id AND tm.user_id = u.id
 WHERE u.team_id IS NOT NULL
   AND tm.user_id IS NULL;
```

Attendu : **0**. Ne pas réparer en SQL : passer par `/users` ou les routes
`/api/auth/teams/*`, qui écrivent l'audit et les deux sources ensemble.

### 28.5 Tests et vérification R5

```bash
npm run typecheck
npx vitest run tests/observability tests/regression tests/manager tests/auth \
  tests/db/migrations.pglite.test.ts
npm run build
```

- `tests/observability` : en-tête `X-Request-Id`, ligne JSON, fenêtre 5xx,
  `checks.http`, chemins expurgés.
- `tests/regression` : navigation et contrat lecture seule de
  `/admin/repartition`.
- `tests/manager` : périmètre manager et synchronisation des équipes.
- `tests/auth` : `PUT /users/:id`, ajout/retrait de membre et cohérence
  `team_members`.
- `tests/db/migrations.pglite.test.ts` : backfill 0048 rejouable.
- Après `npm run build`, vérifier dans `dist/assets/*.js` la présence de
  `crm-app-production-f268.up.railway.app` et de
  `Une nouvelle version est disponible.` — c'est la preuve que le front déployé
  pointe la bonne API et embarque le bandeau PWA.
