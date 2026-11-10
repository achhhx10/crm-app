# Observabilité et alerting — `/api/health/ops` et Better Stack

Ce document décrit la sonde d'exploitation protégée, les variables
d'environnement associées, la configuration Better Stack (monitor HTTP,
heartbeat de sauvegarde, status page) et les gestes de diagnostic. Pour les
sondes publiques et le cockpit admin, voir `docs/operations.md` §1-2.

Règle : **le jeton d'exploitation ne doit jamais apparaître dans une URL, un
ticket, un log ou un écran.** Il vit uniquement dans le gestionnaire de secrets
de la plateforme et dans l'en-tête configuré côté Better Stack.

---

## 1. Endpoint `GET /api/health/ops`

Sonde de diagnostic complète, montée avec le routeur de santé **avant**
`globalApiAuth` (`server/index.ts`). Elle ne remplace ni `/api/health/live` ni
`/api/health/ready` : elle sert au monitorage d'exploitation, pas au routage de
trafic.

### 1.1 Authentification

| Situation | Réponse |
|---|---|
| `OPS_HEALTH_TOKEN` absent ou blanc | **404** `{ "error": "not_found" }` — la route ne se révèle pas |
| Jeton absent ou faux | **401** `{ "error": "unauthorized" }`, `WWW-Authenticate: Bearer` |
| `Authorization: Bearer <jeton>` valide | poursuite du diagnostic |
| `X-Ops-Token: <jeton>` valide | poursuite du diagnostic |

La comparaison est à **temps constant** : les deux valeurs sont hachées en
SHA-256 puis comparées avec `timingSafeEqual`, ce qui ne laisse pas fuir la
longueur du secret. Le jeton est lu à chaque requête, jamais mis en cache dans
le module.

Le jeton n'est **pas** accepté en query string (`?token=`) : les URL finissent
dans les logs de proxy et l'historique des navigateurs.

### 1.2 Sémantique des statuts

| Statut HTTP | `status` | Signification |
|---|---|---|
| **200** | `ok` | base, migrations, workers, outbox, sauvegarde configurée et S3 (si configuré) sont sains |
| **200** | `degraded` | l'API sert toujours, mais un contrôle non bloquant est en défaut |
| **503** | `critical` | la base est injoignable, une migration est en attente/inconnue, ou la sauvegarde hors site est **configurée** mais absente/périmée |
| **503** | `degraded` | uniquement avec `?strict=1` (ou `?strict=true`) : le même corps est renvoyé, mais le code HTTP signale la dégradation |

Le paramètre **`strict`** est optionnel et ne change jamais le corps de la
réponse : `?strict=1` rend **503** dès que `status` n'est pas `ok` (`degraded`
comme `critical`). Sans lui, le contrat historique est conservé (`degraded`
= 200). Il sert aux monitors qui ne savent vérifier que le code HTTP, notamment
le plan gratuit de Better Stack.

Un **503** n'est pas forcément un arrêt du process : c'est un état
d'exploitation qui exige une intervention. Better Stack doit alerter dessus.

Une sauvegarde **non configurée** ne rend jamais la route 503 : la réponse est
`200 degraded` avec `checks.backup = { configured: false, ok: false,
reason: "backup_not_configured", ... }`. C'est l'état actuel de la production,
qui conserve ses dumps sur le stockage de la base, sans copie hors site. Le
défaut reste visible et monitorable, mais l'alerte critique est réservée à une
sauvegarde réellement configurée dont le succès manque ou a expiré.

### 1.3 Contrôles

| Bloc | Critique ? | Contenu |
|---|---|---|
| `db` | oui | `SELECT 1` plafonné à 2 s : `{ok, latencyMs}` |
| `migrations` | oui | comparaison des fichiers `.sql` (`loadMigrations`) à `schema_migrations` : `{ok, applied, expected, pending, unknown}`. Aucun nom de fichier exposé |
| `workers` | non | `expiry`, `cadence`, `import`, `chatMaintenance` : `{running, intervalMs, lastRunAt}`. Aucun `lastError` (il peut citer un hôte ou un chemin) |
| `outbox` | non | `{ok, pending, failed, oldestPendingSeconds, smtpConfigured, emailTransport}`. `emailTransport` vaut `"brevo"`, `"smtp"` ou `null` ; `smtpConfigured` est vrai dès que l'un des deux transports est configuré. `failed > 0` ou une ligne `pending` sans transport / de plus de **15 min** rend `degraded` |
| `backup` | conditionnel | `{configured, ok, reason, lastSuccessAt, ageHours, staleAfterHours: 26}`. `configured` exige endpoint + bucket (`BACKUP_S3_*` ou `OPS_BACKUP_S3_*`) **et** `BACKUP_ENCRYPTION_KEY`. Non configurée : `ok: false`, `reason: "backup_not_configured"`, dégradation 200. Configurée : aucune ligne (`backup_missing`) ou plus de **26 h** (`backup_stale`) rend `critical` 503 |
| `s3` | non | sonde **HEAD optionnelle** : `{configured, ok, status, latencyMs}`. Non configurée : `ok: null`. Configurée mais en échec : `degraded` |

Les âges sont calculés par PostgreSQL (`NOW() - …`), pas avec l'horloge du
process : un décalage de fuseau ne peut pas déclarer une sauvegarde périmée à
tort.

### 1.4 Exemple de réponse (valeurs masquées)

```json
{
  "status": "ok",
  "version": "1.1.1",
  "uptime": 3600,
  "timestamp": "2026-11-03T12:00:00.000Z",
  "checks": {
    "db": { "ok": true, "latencyMs": 3 },
    "migrations": { "ok": true, "applied": 47, "expected": 47, "pending": 0, "unknown": 0 },
    "workers": {
      "ok": true,
      "expiry": { "running": true, "intervalMs": 60000, "lastRunAt": "2026-11-03T11:59:00.000Z" },
      "cadence": { "running": true, "intervalMs": 60000, "lastRunAt": "2026-11-03T11:59:00.000Z" },
      "import": { "running": true, "intervalMs": 2000, "lastRunAt": "2026-11-03T11:59:59.000Z" },
      "chatMaintenance": { "running": true, "intervalMs": 21600000, "lastRunAt": "2026-11-03T06:00:00.000Z" }
    },
    "outbox": {
      "ok": true,
      "pending": 0,
      "failed": 0,
      "oldestPendingSeconds": 0,
      "smtpConfigured": true,
      "emailTransport": "brevo"
    },
    "backup": {
      "configured": true,
      "ok": true,
      "reason": null,
      "lastSuccessAt": "2026-11-03T02:00:00.000Z",
      "ageHours": 10,
      "staleAfterHours": 26
    },
    "s3": { "configured": false, "ok": null, "status": null, "latencyMs": null }
  }
}
```

Garanties de non-divulgation :

- aucun DSN, mot de passe, jeton, clé API Brevo, clé S3 ou nom de bucket ;
- aucun endpoint S3, nom d'hôte de base ou chemin de fichier ;
- aucun corps d'e-mail, adresse de destinataire ou donnée prospect ;
- aucune pile d'erreur, aucun message d'erreur brut de worker ;
- `Cache-Control: no-store` sur toutes les réponses du routeur de santé ;
- quota `healthProbeLimiter` (300 / 15 min / IP), indépendant du trafic métier.

---

## 2. Variables d'environnement

### 2.1 Jeton d'exploitation

| Variable | Obligatoire | Rôle |
|---|---|---|
| `OPS_HEALTH_TOKEN` | oui pour activer la route | Secret partagé entre l'API et Better Stack. Absent/blanc : la route répond 404 |

Génération :

```bash
openssl rand -hex 32
```

Coller la valeur dans le gestionnaire de secrets (Railway → Variables), jamais
dans le dépôt, un fichier `.env` partagé ou un ticket.

Rotation : mettre à jour **d'abord** l'en-tête du monitor Better Stack, puis la
variable côté API (ou l'inverse pendant une fenêtre courte), et vérifier
`curl -H "X-Ops-Token: $OPS_HEALTH_TOKEN" …/api/health/ops`. Une valeur
précédente n'est pas acceptée : il n'y a qu'un jeton actif.

### 2.2 Sauvegarde hors site et S3 optionnel

#### Porte de configuration de la sauvegarde

Le job `scripts/backup-offsite.mjs` produit une archive chiffrée AES-256-GCM
puis l'envoie vers S3/R2. La route d'ops considère la sauvegarde **configurée**
si et seulement si ces trois valeurs sont présentes et non blanches :

| Variable | Alias accepté | Rôle |
|---|---|---|
| `BACKUP_S3_ENDPOINT` | `OPS_BACKUP_S3_ENDPOINT` | Endpoint compatible S3/R2/MinIO |
| `BACKUP_S3_BUCKET` | `OPS_BACKUP_S3_BUCKET` | Bucket privé des archives |
| `BACKUP_ENCRYPTION_KEY` | — | Clé AES-256 base64 (32 octets), sans laquelle l'archive n'est pas restaurable |

Variables complémentaires du runner, non évaluées par la porte :
`BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_SECRET_ACCESS_KEY`, `BACKUP_S3_REGION`,
`BACKUP_S3_SESSION_TOKEN`, `BACKUP_S3_FORCE_PATH_STYLE`, `BACKUP_S3_PREFIX`,
`BACKUP_ENCRYPTION_KEY_ID`, `BACKUP_RETENTION_DAYS`.

Sans ces trois valeurs, `backup.configured=false`,
`backup.reason="backup_not_configured"` et la route reste **200 degraded** :
l'absence de sauvegarde hors site est un manque de configuration documenté,
pas une indisponibilité de l'API. Dès que la porte est franchie, l'absence de
ligne `ops_backup_runs` réussie et fraîche redevient **503 critical** : le job
est censé tourner.

**État actuel de la production** : aucune variable `BACKUP_S3_*` /
`OPS_BACKUP_S3_*` n'est configurée. Les sauvegardes restent sur le stockage de
la base (pas de copie hors site), et `/api/health/ops` répond `200 degraded`
avec `backup.reason="backup_not_configured"` — pas 503. Mettre en place le
runner avec `BACKUP_S3_*` + `BACKUP_ENCRYPTION_KEY` fait passer le contrôle en
critique tant qu'aucune sauvegarde réussie n'est enregistrée, puis en `ok`
après la première exécution.

#### Sonde S3 optionnelle

| Variable | Obligatoire | Rôle |
|---|---|---|
| `OPS_BACKUP_S3_ENDPOINT` | si sonde S3 | Endpoint compatible S3/R2/MinIO |
| `OPS_BACKUP_S3_BUCKET` | si sonde S3 | Bucket privé des sauvegardes |
| `OPS_BACKUP_S3_ACCESS_KEY_ID` / `OPS_BACKUP_S3_SECRET_ACCESS_KEY` | si sonde S3 | Identifiants dédiés, jamais réutilisés pour le chat |
| `OPS_BACKUP_S3_REGION` | non | `auto` par défaut (R2) ; région réelle pour AWS |
| `OPS_BACKUP_S3_SESSION_TOKEN` | non | Identifiants STS temporaires uniquement |
| `OPS_BACKUP_S3_FORCE_PATH_STYLE` | non | `true` par défaut (R2/MinIO) |
| `OPS_BACKUP_S3_PROBE_KEY` | non | Objet HEAD à tester. Absent : HEAD du bucket (exige `ListBucket`) ; renseigné : HEAD de cet objet (suffit avec `GetObject`) |

La sonde S3 est **optionnelle** et distincte des `CHAT_S3_*` : le bucket de
sauvegarde n'est pas celui des pièces jointes. Dès qu'une seule variable
`OPS_BACKUP_S3_*` est posée, la sonde est active ; une configuration incomplète
rend la route `degraded` (200), jamais `critical`.

Délai : 2 s maximum. Une panne S3 ne doit jamais retarder le diagnostic base ou
migrations au-delà de ce plafond.

### 2.3 Transport e-mail — SMTP et Brevo HTTP API

Le worker outbox (`server/utils/digest.ts`) choisit son transport dans cet
ordre :

| Priorité | Condition | Transport | `emailTransport` |
|---|---|---|---|
| 1 | `BREVO_API_KEY` non vide | `POST https://api.brevo.com/v3/smtp/email` (HTTPS 443) | `"brevo"` |
| 2 | sinon `SMTP_HOST` non vide | nodemailer SMTP (dev/local) | `"smtp"` |
| — | aucun des deux | aucun envoi | `null` |

`BREVO_API_KEY` est prioritaire même si `SMTP_HOST` est encore défini : la
sonde doit refléter le transport réellement utilisé par le drain. Le champ
`smtpConfigured` est conservé pour compatibilité et vaut `true` dès que l'un
des deux transports est configuré.

Ni la clé API, ni l'hôte SMTP, ni le mot de passe ne sont renvoyés : seuls le
booléen et le nom du transport le sont. Sans transport, des lignes `pending`
dans `email_outbox` sont normales mais rendent la route `degraded` : personne
ne les enverra. Railway bloquant le SMTP sortant, `BREVO_API_KEY` est le
transport attendu en production.

### 2.4 Heartbeat Better Stack

| Variable | Où | Rôle |
|---|---|---|
| `BETTERSTACK_BACKUP_HEARTBEAT_URL` | **runner de sauvegarde uniquement** | URL de heartbeat à appeler après une sauvegarde réussie. Ne pas l'exposer à l'API |

---

## 3. Better Stack — monitor HTTP

### 3.1 Création

1. Better Stack → **Monitors** → **Create monitor** → **HTTP**.
2. URL : `https://<api-prod>/api/health/ops`.
3. Méthode : **GET**.
4. Intervalle : **60 secondes**.
5. **Confirmation : 2 checks** (≈ 2 min avant alerte, pour éviter les faux
   positifs réseau).
6. Timeout : **10 s** (la route borne la base à 2 s et S3 à 2 s).
7. En-tête personnalisé :
   - `X-Ops-Token: <valeur de OPS_HEALTH_TOKEN>` (recommandé), ou
   - `Authorization: Bearer <valeur de OPS_HEALTH_TOKEN>`.
8. Statut attendu : **200**.
9. Pour alerter aussi sur `degraded` en plan gratuit, ajouter `?strict=1` à
   l'URL (voir §3.2) : le statut attendu reste 200, mais tout `degraded`
   devient 503.

Ne jamais placer le jeton dans l'URL. Better Stack l'envoie côté serveur à
chaque probe ; il n'apparaît pas dans la status page.

### 3.2 Alerter aussi sur `degraded` (optionnel)

Un monitor qui n'accepte que `200` **n'alerte pas** sur `degraded` : les
workers arrêtés, l'outbox bloquée et la sonde S3 restent visibles mais ne
pagent pas. Trois stratégies :

- **Mode strict de l'endpoint (recommandé, compatible plan gratuit)** :
  surveiller `https://<api-prod>/api/health/ops?strict=1` avec un statut
  attendu **200**. Tout `degraded` devient **503** et déclenche l'alerte, sans
  modifier le comportement par défaut de la route ni exiger une assertion de
  corps.
- **Pager uniquement sur critique** : garder « statut attendu 200 » sur
  `/api/health/ops` sans `strict`. C'est le réglage recommandé si l'astreinte
  ne doit être réveillée que pour une base ou une sauvegarde indisponible.
- **Assertion de corps** (plans payants) : ajouter une assertion
  `"status":"ok"` (Better Stack → réponse attendue / keyword). Un `degraded`
  déclenche alors l'alerte. À réserver aux équipes qui peuvent traiter un
  worker arrêté en heures ouvrées.

Le statut `critical` renvoie **503** et déclenche l'alerte dans les deux cas.

### 3.3 Routage des alertes

- **E-mail** : au moins une adresse d'équipe (`ops@…`), pas une boîte
  personnelle.
- **Slack** : intégration Better Stack vers `#alertes-crm` (ou équivalent).
- **Escalade** : politique d'astreinte si l'équipe en a une ; sinon, rappel
  e-mail après 15 min.
- **Fenêtre de maintenance** : poser une maintenance Better Stack avant une
  migration longue ou un redéploiement planifié, pour ne pas confondre un
  redémarrage volontaire avec un incident.

### 3.4 Ce que le monitor ne couvre pas

Le monitor HTTP vérifie que l'API répond et que la dernière sauvegarde est
fraîche **dans `ops_backup_runs`**. Il ne prouve pas que le job de sauvegarde
s'est déclenché : c'est le rôle du heartbeat (§4). Il ne teste pas non plus le
parcours utilisateur : garder `/api/health/live` et `/api/health/ready` comme
sondes de plateforme.

---

## 4. Better Stack — heartbeat de sauvegarde

Objectif : détecter un job de sauvegarde qui **ne tourne plus**, même si la
dernière ligne `ops_backup_runs` est encore récente au moment du contrôle.

1. Better Stack → **Heartbeats** → **Create heartbeat**.
2. Période attendue : **24 heures**.
3. Grâce : **2 heures** (soit 26 h au total, aligné sur
   `OPS_BACKUP_STALE_HOURS`).
4. Copier l'URL fournie dans `BETTERSTACK_BACKUP_HEARTBEAT_URL` du runner de
   sauvegarde (secret du job, pas de l'API).

Après chaque sauvegarde **réussie** :

```bash
# Une seule fois, après l'écriture de la ligne ops_backup_runs success.
curl -fsS -m 10 "$BETTERSTACK_BACKUP_HEARTBEAT_URL" >/dev/null
```

Ne pas pinger en cas d'échec : le heartbeat doit expirer et alerter. Le runner
doit d'abord insérer `ops_backup_runs` (`kind='database'`, `status='success'`,
`finished_at`), puis pinger. Ainsi :

- heartbeat valide + ligne fraîche → sauvegarde réellement passée ;
- heartbeat valide + ligne périmée → incohérence à investiguer ;
- heartbeat expiré → job non déclenché ou bloqué ;
- `/api/health/ops` en 503 `backup.ok=false` et `backup.configured=true` →
  sauvegarde configurée mais aucune ligne fraîche en base ;
- `/api/health/ops` en 200 `degraded` avec
  `backup.reason="backup_not_configured"` → aucune sauvegarde hors site
  configurée ; le heartbeat n'a rien à surveiller.

Un exercice de restauration (`restore_drill`) peut avoir son propre heartbeat
(mensuel ou trimestriel) ; il ne remplace pas celui de la sauvegarde
quotidienne.

---

## 5. Status page (optionnelle)

Une status page Better Stack peut publier l'état des monitors sans exposer le
JSON d'exploitation :

- attacher le monitor `/api/health/ops` (le jeton reste côté Better Stack) ;
- ou, si l'on veut une page strictement publique, utiliser deux monitors
  séparés sur `/api/health/live` (process) et `/api/health/ready` (base),
  qui ne demandent aucun jeton ;
- ne jamais publier la réponse brute de `/api/health/ops`, ni un lien contenant
  `OPS_HEALTH_TOKEN`.

La status page est un confort de communication : l'alerte d'astreinte reste le
monitor et le heartbeat.

---

## 6. Diagnostic rapide

| Symptôme | Vérifier |
|---|---|
| 404 sur `/api/health/ops` | `OPS_HEALTH_TOKEN` absent/blanc côté API, ou monitor pointant vers le mauvais environnement |
| 401 | En-tête absent, faute de frappe, jeton tourné sans mettre à jour Better Stack |
| 503 `db.ok=false` | `/api/health/ready`, cockpit admin, logs PostgreSQL, pool `waiting` |
| 503 `migrations.ok=false` | `npm run migrate:status` ; migration en attente = déploiement incomplet. Ne pas éditer `schema_migrations` à la main |
| 503 `backup.ok=false` avec `configured=true` | Sauvegarde configurée mais absente/périmée : job de sauvegarde, `SELECT * FROM ops_backup_runs ORDER BY started_at DESC LIMIT 5;`, espace disque, credentials |
| 200 `degraded` backup avec `configured=false` | `reason="backup_not_configured"` : aucune copie hors site configurée. Attendu en production tant que `BACKUP_S3_*` + `BACKUP_ENCRYPTION_KEY` ne sont pas posés ; ce n'est pas une panne |
| 200 `degraded` workers | Process démarré sans `startServer()` (tests/maintenance), timer arrêté, crash partiel. Vérifier `running` et `lastRunAt` |
| 200 `degraded` outbox | `failed > 0`, aucun transport e-mail (`emailTransport: null`), ou `oldestPendingSeconds > 900`. Vérifier `BREVO_API_KEY` (prioritaire), puis `SMTP_HOST`, les logs `worker outbox`, les rebonds |
| 200 `degraded` S3 | Variables `OPS_BACKUP_S3_*` incomplètes, endpoint/bucket injoignable, permission HEAD insuffisante (`ListBucket` ou `GetObject` selon `PROBE_KEY`) |
| 503 `degraded` avec `?strict=1` | Mode strict actif : un des contrôles non bloquants ci-dessus est en défaut. Lire `status` et `checks` dans le corps pour identifier le contrôle (workers, outbox, S3, sauvegarde non configurée) |

Commandes utiles (lecture seule) :

```sql
-- Dernières sauvegardes
SELECT id, kind, status, started_at, finished_at, size_bytes, error
  FROM ops_backup_runs
 ORDER BY started_at DESC
 LIMIT 10;

-- Outbox
SELECT status, COUNT(*) AS rows, MIN(created_at) AS oldest
  FROM email_outbox
 GROUP BY status;

-- Migrations appliquées
SELECT version, applied_at FROM schema_migrations ORDER BY version;
```

Ne pas exposer ces résultats dans un canal public : `ops_backup_runs.error`
peut contenir un chemin ou un message interne.

---

## 7. Sécurité

- Le jeton est un secret de **monitorage**, pas un jeton utilisateur : il ne
  donne accès à aucune donnée métier, mais il révèle l'état d'exploitation.
  Le traiter comme un secret de production.
- Comparaison hachée + `timingSafeEqual`, jamais `===`.
- Aucun jeton dans l'URL, aucun jeton dans les logs applicatifs, aucune
  journalisation de l'en-tête.
- `Cache-Control: no-store` : un CDN ou un proxy ne doit jamais servir une
  réponse d'ops périmée.
- `healthProbeLimiter` borne l'abus (300 / 15 min / IP).
- Le routeur de santé est monté **avant** `globalApiAuth` ; la route porte sa
  propre authentification. Si l'ordre de montage change, vérifier que
  `/api/health/ops` reste accessible avec le seul jeton d'ops (et non un
  Bearer utilisateur).
- Une rotation de jeton invalide immédiatement l'ancien. Mettre à jour le
  monitor et l'API dans la même fenêtre.

---

## 8. Tests

```bash
npm run typecheck
npx vitest run tests/observability/ops-health.test.ts tests/observability/health.test.ts
```

La suite `ops-health` couvre : 404 sans jeton configuré, 401 sans toucher la
base, 200 `ok` (sauvegarde configurée et fraîche), 200 `degraded` (sauvegarde
non configurée / workers / outbox / S3), 503 `critical` (base, migration en
attente, sauvegarde configurée mais absente ou > 26 h), le mode `?strict=1`
(200 si `ok`, 503 si `degraded` ou `critical`, authentification toujours
requise), la détection du transport e-mail (SMTP seul, Brevo seul, les deux —
Brevo prioritaire —, aucun), les alias `OPS_BACKUP_S3_*` et l'absence de fuite
(DSN, jeton, secrets SMTP/Brevo/S3 et clé de chiffrement, corps d'e-mail,
chemin, pile d'erreur).
