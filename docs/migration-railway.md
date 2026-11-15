# Migration Railway — nouveau compte trial (P0-1 → P0-3)

> **Runbook de bascule. Aucun secret dans ce fichier.**
> L'export des variables est conservé hors dépôt :
> `~/.config/crm-app/railway-migration.env` (dossier `700`, fichier `600`).
> Ne jamais coller ce fichier, son contenu ou une sortie
> `railway variables` dans un ticket, un log ou un commit.

- **Projet source** : Railway `focused-amazement` (plan `trial`), services
  `crm-app` + `Postgres`, environnement `production`.
- **Cible** : nouveau compte Railway trial, nouveau projet, même dépôt
  `achhhx10/crm-app`, même branche `main`, même build Nixpacks.
- **Périmètre fonctionnel** : conserver l'admin actuel (`users` +
  `user_totp` + `user_recovery_codes`), réimporter les prospects depuis le
  local (P0-5), conserver la formation et les roleplays (P0-4).
- **Principe** : l'ancien projet reste **allumé et intact** jusqu'à validation
  complète (7 jours recommandés). La migration est une bascule, pas une
  destruction.

---

## 1. Règles de sécurité

1. Ne jamais afficher une valeur : les commandes ci-dessous ne manipulent que
   des **noms de variables** ou lisent le fichier d'export en local.
2. Le fichier d'export est la seule copie de travail. Il reste hors du dépôt
   (`~/.config`), n'est jamais ajouté à Git, et sera supprimé ou déplacé dans
   un coffre après décommissionnement de l'ancien projet.
3. Trois secrets **doivent rester identiques** entre l'ancien et le nouveau
   projet :
   - `JWT_SECRET` : sinon toutes les sessions et flux SSE existants sont
     invalidés (les utilisateurs devront se reconnecter) ;
   - `MFA_ENCRYPTION_KEY` : sinon les secrets TOTP restaurés deviennent
     illisibles et tous les admins perdent leur 2FA ;
   - `BACKUP_ENCRYPTION_KEY` : sinon les archives hors site existantes sont
     irrécupérables.
4. Les URLs de base de données ne se copient **jamais** : elles sont
   régénérées sur le nouveau projet (voir §5).
5. Les variables `RAILWAY_*` sont fournies par la plateforme : ne pas les
   recréer.
6. Aucun mot de passe de rôle PostgreSQL, aucun DSN et aucun token ne doit
   apparaître dans l'historique shell. Utiliser `--stdin` ou une session
   Railway (`railway ssh`).

---

## 2. État de l'export (P0-1, 2026-11-09)

| Élément | Valeur |
| --- | --- |
| Fichier | `~/.config/crm-app/railway-migration.env` |
| Permissions | dossier `drwx------` (700), fichier `-rw-------` (600) |
| Variables Railway lues | 44 |
| Variables exportées | **30** |
| Variables exclues | **14** |
| Vérification | 30/30 valeurs identiques à Railway (comparaison par empreinte), 0 vide, 0 doublon |

### 2.1 Exclusions (noms uniquement)

- Plateforme, jamais recréées : `RAILWAY_ENVIRONMENT`,
  `RAILWAY_ENVIRONMENT_ID`, `RAILWAY_ENVIRONMENT_NAME`,
  `RAILWAY_PRIVATE_DOMAIN`, `RAILWAY_PROJECT_ID`, `RAILWAY_PROJECT_NAME`,
  `RAILWAY_PUBLIC_DOMAIN`, `RAILWAY_SERVICE_CRM_APP_URL`,
  `RAILWAY_SERVICE_ID`, `RAILWAY_SERVICE_NAME`, `RAILWAY_STATIC_URL`.
- Base de données, à régénérer sur le nouveau projet : `DATABASE_URL`,
  `MIGRATION_DATABASE_URL`, `ADMIN_DATABASE_URL`.

### 2.2 Variables à recréer (30)

| Groupe | Variables |
| --- | --- |
| Socle HTTP / session | `JWT_SECRET`, `NODE_ENV`, `CORS_ORIGIN`, `PUBLIC_APP_URL` |
| MFA admin | `MFA_ENCRYPTION_KEY`, `MFA_ENFORCE_ADMINS` |
| Ops / santé | `OPS_HEALTH_TOKEN` |
| E-mail | `BREVO_API_KEY`, `SMTP_FROM`, `SMTP_REPLY_TO` |
| Sauvegardes | `BACKUP_ENCRYPTION_KEY`, `BACKUP_ENCRYPTION_KEY_ID`, `BACKUP_RETENTION_DAYS`, `BACKUP_S3_ACCESS_KEY_ID`, `BACKUP_S3_BUCKET`, `BACKUP_S3_ENDPOINT`, `BACKUP_S3_FORCE_PATH_STYLE`, `BACKUP_S3_PREFIX`, `BACKUP_S3_REGION`, `BACKUP_S3_SECRET_ACCESS_KEY` |
| Chat / pièces jointes | `CHAT_STORAGE_DRIVER`, `CHAT_S3_ACCESS_KEY_ID`, `CHAT_S3_BUCKET`, `CHAT_S3_ENDPOINT`, `CHAT_S3_FORCE_PATH_STYLE`, `CHAT_S3_PREFIX`, `CHAT_S3_REGION`, `CHAT_S3_SECRET_ACCESS_KEY` |
| Migrations / npm | `MIGRATE_ON_START`, `NPM_CONFIG_PRODUCTION` |

### 2.3 Clés critiques — présence vérifiée

| Clé | Présente | Remarque |
| --- | --- | --- |
| `JWT_SECRET` | oui | conserver à l'identique |
| `MFA_ENCRYPTION_KEY` | oui | conserver à l'identique |
| `BACKUP_ENCRYPTION_KEY` | oui | conserver à l'identique |
| `OPS_HEALTH_TOKEN` | oui | même jeton possible pour Better Stack |
| `BREVO_API_KEY` | oui | transport e-mail actif |
| `BACKUP_S3_*` | oui (7 clés) | bucket/credentials actuels |
| `CHAT_S3_*` | oui (7 clés) | bucket/credentials actuels |
| `CORS_ORIGIN`, `PUBLIC_APP_URL` | oui | front Cloudflare Pages |
| `SMTP_*` | partiel | `SMTP_FROM` + `SMTP_REPLY_TO` seulement |
| `MFA_ENFORCE_ADMINS`, `MIGRATE_ON_START`, `NODE_ENV`, `NPM_CONFIG_PRODUCTION`, `CHAT_STORAGE_DRIVER`, `BACKUP_*` | oui | à recopier telles quelles |

> **SMTP** : `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER` et
> `SMTP_PASS` sont volontairement absents en production. Le transport actif
> est l'API HTTP Brevo (`BREVO_API_KEY`, Railway bloque le SMTP sortant).
> Ne pas les inventer ; seuls `SMTP_FROM` et `SMTP_REPLY_TO` sont utilisés
> pour l'expéditeur et le reply-to.

---

## 3. Ordre des opérations (vue d'ensemble)

1. Préflight + gel des écritures.
2. Sauvegarde fraîche de l'ancienne base (dump + archive chiffrée).
3. **Export admin-only depuis l'ancien compte** (`users` + `user_totp` +
   `user_recovery_codes`) — avant toute bascule de compte Railway.
4. Création du nouveau projet Railway trial + PostgreSQL.
5. Création du service API depuis le dépôt (`main`, Nixpacks, 1 réplique).
6. Recopie des 30 variables (hors URLs DB).
7. Premier déploiement avec le rôle admin PostgreSQL + migrations au boot.
8. Création de `crm_migrator` / `crm_app`, rejeu des GRANT, vérification.
9. Bascule des URLs DB vers `crm_app` / `crm_migrator` ; `MIGRATE_ON_START=true`
   (le boot applique le DDL avec `crm_migrator` avant d'écouter).
10. Import admin-only dans la nouvelle base.
11. Vérification login + TOTP + recovery.
12. Mise à jour du front Cloudflare Pages (`VITE_API_URL`), rebuild.
13. Mise à jour du monitor Better Stack et de la sauvegarde hors site.
14. Smoke, observation 24–48 h, puis décommissionnement de l'ancien projet.

> **Compte Railway** : `railway login` sur le nouveau compte trial coupe
> l'accès CLI à l'ancien projet. Toutes les opérations sur l'ancien projet
> (préflight, sauvegarde, export admin) doivent être terminées **avant** la
> connexion au nouveau compte, ou réalisées avec un token de projet de
> l'ancien compte (`RAILWAY_TOKEN`).

---

## 4. Préflight (ancien projet)

À exécuter **avant** toute modification :

```bash
# 1. Contexte Railway lié + identifiant du projet source (à conserver)
railway status --json | jq '{project: .name, id: .id, environments: [.environments.edges[]?.node.name]}'
OLD_PROJECT_ID="$(railway status --json | jq -r .id)"

# 2. Nombre de variables (jamais les valeurs)
railway variables --service crm-app --json | jq 'keys | length'   # attendu : 44

# 3. Santé applicative (remplacer par l'URL actuelle)
curl -fsS "$OLD_API/api/health" | jq '{status, db: .checks.db.ok}'
curl -fsS "$OLD_API/api/health/ready" | jq '{status}'
curl -fsS -H "X-Ops-Token: $OPS_HEALTH_TOKEN" "$OLD_API/api/health/ops" \
  | jq '{status, backup: .checks.backup}'

# 4. Migrations (dans le conteneur Railway ou via un tunnel vers l'ancienne base)
MIGRATE_ALLOW_REMOTE=1 npm run migrate:status    # attendu : 48 appliquées, 0 en attente

# 5. Sauvegarde
npm run backup:check
```

Critères de go :

- `/api/health` = 200, base joignable ;
- `/api/health/ops` = 200 (un `degraded` n'est acceptable que pour un motif
  connu : outbox en attente ou `backup_not_configured`) ;
- dernière sauvegarde < 24 h ;
- 48 migrations appliquées, 0 en attente ;
- fenêtre de maintenance posée dans Better Stack ;
- écritures gelées : imports, campagnes, changements de mots de passe et
  enrôlements MFA suspendus pendant la bascule.

> **Sauvegarde fraîche obligatoire** : `npm run backup:db`, vérifier le
> `manifest.json`, puis lancer une archive hors site
> (`node scripts/backup-offsite.mjs --dry-run` puis sans `--dry-run`) et noter
> le stamp produit. Sans cette sauvegarde, ne pas continuer.

### 4.1 Exporter les données admin maintenant (ancien compte)

À faire **avant** `railway login` sur le nouveau compte trial. Les fichiers
restent hors dépôt, dans un dossier `700` :

```bash
install -d -m 700 "$HOME/.config/crm-app/migration"
cd "$HOME/.config/crm-app/migration"

# Session psql locale vers l'ancienne base (pas de secret affiché par le CLI)
railway connect Postgres --ssh --project "$OLD_PROJECT_ID" --environment production
```

Dans psql, exporter les trois tables :

```sql
\copy (SELECT id, name, email, password, role, disabled_at, NULL::integer AS disabled_by, created_at, NULL::integer AS team_id, token_version, country, chat_notify_default FROM users WHERE role = 'admin' AND disabled_at IS NULL) TO 'crm-admin-users.csv' WITH (FORMAT csv, HEADER true)

\copy (SELECT t.* FROM user_totp t JOIN users u ON u.id = t.user_id WHERE u.role = 'admin') TO 'crm-admin-totp.csv' WITH (FORMAT csv, HEADER true)

\copy (SELECT r.* FROM user_recovery_codes r JOIN users u ON u.id = r.user_id WHERE u.role = 'admin') TO 'crm-admin-recovery.csv' WITH (FORMAT csv, HEADER true)

\q
```

Puis verrouiller les permissions :

```bash
chmod 600 "$HOME/.config/crm-app/migration"/crm-admin-*.csv
ls -l "$HOME/.config/crm-app/migration"
```

- `team_id` et `disabled_by` sont neutralisés : les équipes/autres comptes ne
  sont pas restaurés, et les FK ne doivent pas bloquer l'insertion.
- Les fichiers contiennent des hashes et du chiffré : jamais dans le dépôt,
  jamais dans un ticket, à supprimer après import (§8.3).
- Si la liste des colonnes de `users` a évolué, comparer avec `\d users` sur
  la nouvelle base et ajouter les colonnes manquantes de part et d'autre.

---

## 5. Création du nouveau projet et de la base

```bash
railway login                     # nouveau compte trial
railway init --name crm-app-prod
railway add --database postgres
# Service API : via le dashboard, "Deploy from GitHub repo",
# repo achhhx10/crm-app, branche main, root "/".
# Ou en CLI (adapter le slug du dépôt) :
railway add --service crm-app --repo achhhx10/crm-app --branch main
```

Réglages du service API (déjà portés par `railway.json`) :

- builder **Nixpacks**, build command `echo API-only-no-frontend-build` ;
- start command `npm run start` ;
- healthcheck `/api/health`, timeout 120 s ;
- **1 seule réplique** (`numReplicas: 1`) — SSE, workers, rate limit mémoire
  et bus mémoire ne sont pas multi-instance ;
- région : la même que l'ancien projet si le trial le permet (à défaut,
  privilégier une région UE) ;
- générer le domaine public : `railway domain --service crm-app` et noter
  l'URL `<NEW_API>`.

> Vérifier au moment de la création les limites du plan trial (crédit,
> ressources, domaine, volume). Un trial expiré arrête l'API : poser un rappel
> de calendrier avant l'expiration.

---

## 6. Recopie des variables (hors URLs DB)

Le fichier d'export ne contient **que** les 30 variables autorisées. La boucle
suivante ne les affiche jamais : elle lit la valeur dans l'environnement du
sous-shell et l'envoie par `--stdin`.

```bash
bash <<'BASH'
set -euo pipefail
set -a
source "$HOME/.config/crm-app/railway-migration.env"
set +a

for k in $(grep -E '^[A-Z][A-Z0-9_]*=' "$HOME/.config/crm-app/railway-migration.env" | cut -d= -f1); do
  case "$k" in
    DATABASE_URL|MIGRATION_DATABASE_URL|ADMIN_DATABASE_URL) continue ;;
  esac
  printf '%s' "${!k}" | railway variable set "$k" --stdin \
    --service crm-app --skip-deploys >/dev/null
  echo "variable posée : $k"
done
BASH
```

Contrôles après la boucle :

```bash
railway variables --service crm-app --json | jq 'keys | length'  # 30
railway variables --service crm-app --json | jq 'keys | sort'     # noms seulement
```

Ne pas déployer encore : il manque les URLs de base et le premier boot doit
appliquer les migrations.

### 6.1 Ce qu'il ne faut PAS copier

- `RAILWAY_*` (11 variables) : injectées par la plateforme.
- `DATABASE_URL`, `MIGRATION_DATABASE_URL`, `ADMIN_DATABASE_URL` : elles
  contiennent l'ancien hôte/mot de passe et doivent pointer vers la nouvelle
  base (voir §7).
- Les secrets propres à l'ancien projet si vous changez de bucket S3/R2
  (`BACKUP_S3_*`, `CHAT_S3_*`) : recréer des identifiants limités au nouveau
  bucket. Conserver malgré tout `BACKUP_ENCRYPTION_KEY` pour lire les
  archives existantes.

---

## 7. Base, rôles et URLs (régénération)

### 7.1 Premier boot avec le rôle admin

1. Laisser `DATABASE_URL` et `ADMIN_DATABASE_URL` référencer le PostgreSQL
   Railway du nouveau projet :
   ```bash
   railway variable set 'ADMIN_DATABASE_URL=${{Postgres.DATABASE_URL}}' \
     --service crm-app --skip-deploys
   railway variable set 'DATABASE_URL=${{Postgres.DATABASE_URL}}' \
     --service crm-app --skip-deploys
   ```
2. S'assurer que `MIGRATE_ON_START` permet le DDL au premier boot
   (`true` temporaire si l'export contient `false`).
3. Déployer :
   ```bash
   railway up --service crm-app --detach
   ```
4. Vérifier les logs : 48 migrations appliquées, puis
   `/api/health` = 200. Le serveur sort si une migration échoue ; dans ce cas,
   corriger avant de continuer.

### 7.2 Créer `crm_migrator` et `crm_app`

Les deux mots de passe sont générés localement et **jamais affichés** :

```bash
# Garder ces valeurs dans le gestionnaire de secrets, pas dans l'historique.
CRM_APP_PASSWORD="$(openssl rand -base64 32)"
CRM_MIGRATOR_PASSWORD="$(openssl rand -base64 32)"
```

Exécuter le script dans le conteneur Railway (le service a déjà les
dépendances et `ADMIN_DATABASE_URL`). Saisir les deux mots de passe avec
`read -rs` ou depuis le gestionnaire de secrets : aucune valeur en clair dans
l'historique.

```bash
railway ssh --service crm-app
# dans le conteneur :
read -rs CRM_APP_PASSWORD; read -rs CRM_MIGRATOR_PASSWORD
export CRM_APP_PASSWORD CRM_MIGRATOR_PASSWORD
node scripts/db-roles.mjs
unset CRM_APP_PASSWORD CRM_MIGRATOR_PASSWORD
exit
```

Le script est idempotent : il crée les rôles, réassigne les objets de
`public` à `crm_migrator`, révoque `CREATE` sur `public` pour `PUBLIC` et
accorde à `crm_app` les DML + séquences, `schema_migrations` en lecture seule.
Il n'affiche aucun mot de passe.

### 7.3 Vérifier puis basculer les URLs

Toujours dans le conteneur (ou via un tunnel), vérifier les deux connexions.
Saisir les DSN avec `read -rs` (pas d'écho, pas d'historique) :

```bash
read -rs DATABASE_URL; export DATABASE_URL
read -rs MIGRATION_DATABASE_URL; export MIGRATION_DATABASE_URL
node scripts/verify-db-roles.mjs
unset DATABASE_URL MIGRATION_DATABASE_URL
```

Attendu : 22 contrôles OK / 0 KO (`crm_app` non-superuser, `CREATE` refusé,
DML accordé, `schema_migrations` en SELECT seul, objets appartenant à
`crm_migrator`). Puis basculer les variables du service :

```bash
read -rs CRM_APP_DSN        # DSN crm_app, saisi sans écho
printf '%s' "$CRM_APP_DSN" | railway variable set DATABASE_URL --stdin \
  --service crm-app --skip-deploys
unset CRM_APP_DSN

read -rs CRM_MIGRATOR_DSN
printf '%s' "$CRM_MIGRATOR_DSN" | railway variable set MIGRATION_DATABASE_URL --stdin \
  --service crm-app --skip-deploys
unset CRM_MIGRATOR_DSN

railway variable set MIGRATE_ON_START=true --service crm-app --skip-deploys
railway variable delete ADMIN_DATABASE_URL --service crm-app
railway up --service crm-app --detach
```

- `<host-interne>` : hôte privé Railway (`postgres.railway.internal` si le
  service s'appelle `Postgres`), **jamais** l'URL publique.
- `<base>` : nom de la base du nouveau plugin (souvent `railway` ; le lire
  depuis la référence Postgres, sans l'imprimer).
- Après bascule : `/api/health` et `/api/health/ready` doivent rester 200.
- `ADMIN_DATABASE_URL` est supprimé du service après le cutover : il ne doit
  pas rester de connexion superuser dans l'environnement de l'API. Pour
  rejouer `db-roles.mjs` après une future migration, le réinjecter
  temporairement puis le retirer à nouveau.

> Les migrations restent **forward-only**. Après chaque future migration,
> rejouer `node scripts/db-roles.mjs` pour les GRANT par défaut, puis
> `verify-db-roles.mjs`.

---

## 8. Restauration admin-only (`users` + TOTP + recovery)

Objectif : retrouver l'accès administrateur sur la nouvelle base sans
restaurer les données métier (les prospects seront réimportés en P0-5).
La restauration conserve le hash de mot de passe, le secret TOTP chiffré et
les codes de récupération. **`MFA_ENCRYPTION_KEY` doit être identique.**

### 8.1 Pré-requis

- schéma neuf migré jusqu'à `0047` (48 migrations) ;
- `MFA_ENCRYPTION_KEY`, `JWT_SECRET` et `MFA_ENFORCE_ADMINS` déjà posés ;
- trois CSV admin exportés en §4.1 et verrouillés en `600` ;
- sauvegarde fraîche de l'ancienne base (dump `backups/pg-<stamp>/`) ;
- `psql` installé localement ;
- tunnel vers la **nouvelle** base via `railway connect Postgres --ssh`
  (aucun secret affiché par la commande).

### 8.2 Fichiers exportés

Les trois CSV ont été produits en **§4.1** dans
`~/.config/crm-app/migration/` (dossier `700`, fichiers `600`) :
`crm-admin-users.csv`, `crm-admin-totp.csv`, `crm-admin-recovery.csv`.

S'ils manquent, se reconnecter à l'ancien compte Railway (ou utiliser un
token de projet `RAILWAY_TOKEN`) et refaire §4.1 **avant** de poursuivre.

### 8.3 Importer dans la nouvelle base

Récupérer l'identifiant du nouveau projet (`NEW_PROJECT_ID`), se placer dans
le dossier des CSV (les chemins `FROM` sont relatifs), puis ouvrir psql :

```bash
cd "$HOME/.config/crm-app/migration"
railway connect Postgres --ssh --project "$NEW_PROJECT_ID" --environment production
```

```sql
BEGIN;
SET session_replication_role = replica;  -- bypass FK ; nécessite le rôle admin

\copy users (id, name, email, password, role, disabled_at, disabled_by, created_at, team_id, token_version, country, chat_notify_default) FROM 'crm-admin-users.csv' WITH (FORMAT csv, HEADER true)

\copy user_totp (user_id, secret_encrypted, pending_secret_encrypted, pending_ticket_id, enabled_at, last_used_step, failed_attempts, locked_until, created_at, updated_at) FROM 'crm-admin-totp.csv' WITH (FORMAT csv, HEADER true)

\copy user_recovery_codes (id, user_id, code_hash, used_at, created_at) FROM 'crm-admin-recovery.csv' WITH (FORMAT csv, HEADER true)

SELECT setval(pg_get_serial_sequence('users', 'id'), COALESCE((SELECT MAX(id) FROM users), 1), EXISTS (SELECT 1 FROM users));
SELECT setval(pg_get_serial_sequence('user_recovery_codes', 'id'), COALESCE((SELECT MAX(id) FROM user_recovery_codes), 1), EXISTS (SELECT 1 FROM user_recovery_codes));

COMMIT;
SET session_replication_role = DEFAULT;
```

### 8.4 Vérifier sans exposer de secret

```sql
SELECT id, email, role, disabled_at FROM users ORDER BY id;

SELECT u.email,
       (t.enabled_at IS NOT NULL) AS totp_actif,
       count(r.id) FILTER (WHERE r.used_at IS NULL) AS codes_non_utilises
  FROM users u
  LEFT JOIN user_totp t ON t.user_id = u.id
  LEFT JOIN user_recovery_codes r ON r.user_id = u.id
 WHERE u.role = 'admin'
 GROUP BY u.email, t.enabled_at
 ORDER BY u.email;
```

Attendu : l'admin est présent, `totp_actif = true` et
`codes_non_utilises > 0`. Tester ensuite la connexion dans l'UI (mot de passe
puis code TOTP). Ne pas imprimer la réponse JSON de login : elle contient un
jeton. En cas d'échec TOTP :

1. vérifier que `MFA_ENCRYPTION_KEY` est **exactement** celle de l'ancien
   projet ;
2. si la clé a changé, remettre l'ancienne, redémarrer, retester ;
3. en dernier recours seulement : supprimer la ligne `user_totp` et les
   `user_recovery_codes` du compte, puis réenrôler le MFA (avec
   `MFA_ENFORCE_ADMINS=false` temporairement, à rétablir aussitôt).

Ne pas consommer les 10 codes de récupération pour les tests. Si un code est
testé, en régénérer un jeu complet après la connexion
(`POST /api/auth/mfa/recovery-codes/regenerate`).

Une fois la connexion et le TOTP validés, supprimer les CSV :

```bash
# macOS
rm -P "$HOME/.config/crm-app/migration"/crm-admin-*.csv
# Linux
# shred -u "$HOME/.config/crm-app/migration"/crm-admin-*.csv
```

---

## 9. Front Cloudflare Pages, monitor et sauvegarde

### 9.1 Front

Le projet Pages `app-aigency` (auto-deploy GitHub, build `npm run build`,
sortie `dist`) pointe l'API via `VITE_API_URL`, lue **au build** :

1. Dans Cloudflare Pages → Settings → Environment variables, mettre
   `VITE_API_URL=https://<NEW_API>/api` en **production et preview**.
2. Rebuilder et redéployer (push `main`, ou
   `VITE_API_URL=https://<NEW_API>/api npm run build` puis
   `npx wrangler pages deploy dist --project-name app-aigency --commit-dirty=true`).
3. `CORS_ORIGIN` doit contenir l'origine du front (`https://app-aigency.pages.dev`
   et, si utilisées, les previews). Si le domaine du front ne change pas,
   conserver la valeur exportée. `CORS_ORIGIN` est lu au démarrage : redéployer
   l'API après toute modification.
4. `PUBLIC_APP_URL` doit rester l'URL publique du front (liens de reset et
   d'invitation) ; ne pas la pointer vers l'API.

Symptôme d'un `VITE_API_URL` absent/faux : le front appelle `/api` sur Pages
et reçoit du HTML 200 au lieu du JSON.

### 9.2 Monitor Better Stack

1. Mettre à jour le monitor HTTP : URL `https://<NEW_API>/api/health/ops`,
   GET, 60 s, 2 confirmations, timeout 10 s, en-tête `X-Ops-Token` avec la
   valeur de `OPS_HEALTH_TOKEN` (peut rester identique).
2. Statut attendu 200 ; optionnellement, assertion de corps `"status":"ok"`
   pour paginer aussi sur `degraded`.
3. Mettre à jour le heartbeat de sauvegarde s'il est utilisé
   (`BETTERSTACK_BACKUP_HEARTBEAT_URL` / `BACKUP_HEARTBEAT_URL`) : il n'est pas
   dans l'export actuel, donc à recréer si Better Stack en avait un.
4. Poser une maintenance avant la bascule, la retirer après le smoke.

### 9.3 Sauvegarde hors site

- **Option 1 (recommandée)** : réutiliser le bucket et les identifiants
  exportés, avec un préfixe distinct (`BACKUP_S3_PREFIX=<prefix>-v2`) pour
  ne pas mélanger les archives des deux projets.
- **Option 2** : nouveau bucket + nouveaux identifiants ; conserver
  `BACKUP_ENCRYPTION_KEY` identique pour pouvoir relire les anciennes
  archives et ne jamais perdre la clé.
- Vérifier dans le conteneur :
  ```bash
  node scripts/backup-offsite.mjs --dry-run
  node scripts/backup-offsite.mjs
  ```
- Contrôler ensuite `/api/health/ops` : `backup.ok=true` et une ligne
  `ops_backup_runs` `success` fraîche. Un `degraded` avec
  `backup_not_configured` est attendu tant que S3 n'est pas configuré.

---

## 10. Smoke et validation finale

Depuis un poste ou le conteneur :

```bash
curl -fsS "https://<NEW_API>/api/health"        | jq '{status, db: .checks.db.ok}'
curl -fsS "https://<NEW_API>/api/health/ready"  | jq '{status}'
curl -fsS -H "X-Ops-Token: $OPS_HEALTH_TOKEN" \
  "https://<NEW_API>/api/health/ops"            | jq '{status, backup: .checks.backup}'

API_URL="https://<NEW_API>/api" npm run smoke   # le script demandera CRM_EMAIL/CRM_PASSWORD ou CRM_TOKEN
```

Checklist :

- [ ] `/api/health` 200, `/api/health/ready` 200.
- [ ] `/api/health/ops` 200 ; motifs `degraded` connus et acceptés.
- [ ] 48 migrations appliquées, 0 en attente.
- [ ] `verify-db-roles.mjs` : 22/22 OK ; `DATABASE_URL` = `crm_app`,
      `MIGRATION_DATABASE_URL` = `crm_migrator`, `MIGRATE_ON_START=true`.
- [ ] `ADMIN_DATABASE_URL` absent du service API.
- [ ] Login admin + TOTP OK ; codes de récupération non consommés.
- [ ] Front Pages reconstruit avec le nouveau `VITE_API_URL` ; appels API OK
      depuis le navigateur.
- [ ] Monitor Better Stack sur la nouvelle URL ; alerte de test reçue.
- [ ] Sauvegarde hors site réussie et `ops_backup_runs` fraîche.
- [ ] Ancien projet toujours actif, intact, avec sa sauvegarde vérifiée.

---

## 11. Rollback

Le rollback est possible tant que l'ancien projet et l'ancienne base n'ont pas
été supprimés.

| Couche | Action |
| --- | --- |
| Front | Redéployer le build précédent dans Cloudflare Pages avec l'ancien `VITE_API_URL` (ou « Retry deployment » sur le dernier déploiement réussi). |
| Monitor | Repointer Better Stack vers `https://<OLD_API>/api/health/ops` avec l'ancien jeton. |
| API | Réutiliser l'ancien projet Railway (aucune variable modifiée). |
| Base | L'ancienne base n'est jamais touchée par la migration. Les migrations sont forward-only : pas de `down` ; restaurer une sauvegarde si nécessaire. |
| Rôles | Remettre temporairement `DATABASE_URL` sur le rôle admin de l'ancienne base, redémarrer, puis refaire le cutover ; les GRANT restent en place. |
| MFA | Revenir à l'ancienne `MFA_ENCRYPTION_KEY` (si conservée) ; sinon réinitialiser le MFA des comptes. `MFA_ENFORCE_ADMINS=false` ne contourne pas les comptes déjà enrôlés. |
| Sessions | Revenir à l'ancien `JWT_SECRET` si les sessions doivent être préservées ; changer de secret invalide tous les jetons. |

Après un rollback : vérifier `/api/health`, une route métier authentifiée et
le front. Ne supprimer l'ancien projet qu'après **7 jours** de fonctionnement
stable sur le nouveau, avec une dernière archive hors site vérifiée et une
sauvegarde de l'ancienne base conservée.

---

## 12. Points d'attention

- **Ne jamais changer `MFA_ENCRYPTION_KEY`** après restauration : les secrets
  TOTP deviendraient illisibles. Une rotation exige de réinitialiser le MFA de
  tous les comptes.
- **Ne jamais perdre `BACKUP_ENCRYPTION_KEY`** : les archives chiffrées
  existantes seraient irrécupérables. La conserver dans un coffre séparé.
- **Une seule réplique** : ne pas activer le scaling horizontal (SSE, workers,
  rate limit et bus mémoire ne sont pas partagés).
- **Trial Railway** : surveiller le crédit et l'expiration ; prévoir le
  passage à un plan payant avant l'échéance pour éviter l'arrêt du service.
- **Secrets** : ne pas recréer les variables `RAILWAY_*`, ne pas copier les
  URLs DB, ne jamais coller l'export dans un ticket ou un log.
- **Nettoyage** : supprimer les CSV temporaires
  `~/.config/crm-app/migration/crm-admin-*.csv` après import et vérification,
  et vider l'historique shell si une valeur y a été saisie par erreur.
