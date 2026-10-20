# Opérations — santé, observabilité, sauvegardes et charge

Ce document est le mode d'emploi d'exploitation du CRM. Il décrit ce que
signifient les sondes, ce qu'affiche le cockpit admin, comment les workers se
comportent, et les gestes sûrs en cas d'incident.

Règle générale : **aucune commande de ce document ne doit viser la production
sans avoir été répétée sur une base locale ou de recette**, et aucune n'écrit
de données métier à la main.

---

## 1. Sondes HTTP

| Route | Usage | Base de données | Réponse |
|---|---|---|---|
| `GET /api/health` | contrat historique, compatibilité monitoring | non | `200 {status,uptime,version}` |
| `GET /api/health/live` | liveness plateforme (redémarrer le process ?) | **non** | `200 {status,uptime,version,timestamp}` |
| `GET /api/health/ready` | readiness (router du trafic ?) | `SELECT 1` ≤ 2 s | `200` ou `503` |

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

Aucune sonde ne renvoie de DSN, jeton, chemin de fichier, donnée prospect ou
pile d'erreur. Les chemins publics sont déclarés dans
`server/middleware/globalAuth.ts` ; toute autre route `/api` reste protégée par
défaut.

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

Trois balayages sont démarrés par `startServer()` via
`server/workers/index.ts` :

| Worker | Intervalle | Rôle |
|---|---|---|
| `expiry` | 60 s | libère les `queue_claims` expirés et remet les fiches en `pending` |
| `cadence` | 60 s | remet en file les relances dues et signale les SLA de rappel dépassés |
| `import` | 2 s | reprend les imports interrompus puis traite au plus un job |

Les jobs historiques (outbox e-mail, rappels de rendez-vous, digest) restent
dans `server/index.ts` : un tick de 60 s avec des gardes de 5 minutes.

Un tick ne lève jamais : l'erreur est stockée dans `lastError`, loggée, et le
tick suivant reprend. Un worker « Arrêté » dans le cockpit signifie que son
timer n'est pas démarré (process en test, démarrage partiel, arrêt en cours),
pas nécessairement que la dernière exécution a échoué : les deux informations
sont distinctes (`running` vs `lastError`).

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
export DATABASE_URL="postgresql://postgres@localhost:5432/crm"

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

Ne jamais désactiver l'authentification globale, les sondes ne lisent aucune
donnée métier, et aucun secret ne doit être copié dans un ticket ou un chat
d'incident.
