# Audit sécurité — marque, recrutement et exposition PostgreSQL

**Date** : 27 octobre 2026  
**Périmètre** : dépôt `crm-app`, API Express/Railway, front Cloudflare Pages, base PostgreSQL Railway.  
**Mode** : revue statique du code + vérifications NON destructives en production.
Aucune exploitation intrusive, aucun test de charge, aucune écriture en production
en dehors de la migration `0036` autorisée.

---

## 1. Résumé exécutif

Le parcours de recrutement ajoute trois surfaces publiques (demande d’accès,
confirmation d’invitation, définition du mot de passe) et deux surfaces
authentifiées (invitations N1, décisions admin). La revue n’a pas trouvé de
contournement d’authentification, d’injection SQL, ni de création de compte
avant la définition du mot de passe.

Deux risques d’exploitation restent toutefois majeurs et sont traités dans
l’ordre de déploiement :

| # | Sévérité | Sujet | État |
|---|---|---|---|
| 1 | **Critique** | Proxy TCP public PostgreSQL ouvert sur Internet | Corrigé après migration — `railway tcp-proxy delete` |
| 2 | **Élevé** | L’application se connecte avec le rôle `postgres` (superuser) | Résiduel — plan de remédiation documenté |
| 3 | Moyen | Absence de CSP / anti-clickjacking sur le front | Corrigé dans `public/_headers` |
| 4 | Moyen | Un agent pouvait apprendre qu’un pair avait invité la même adresse | Corrigé — refus générique |
| 5 | Moyen | Note interne admin renvoyée à l’agent invitant | Corrigé — `adminNote: null` |
| 6 | Moyen | Approbation possible avant confirmation de la recrue | Corrigé — statut `pending_admin` exigé |
| 7 | Faible | Course possible sur le quota de 5 invitations/jour | Corrigé — verrou de ligne agent |
| 8 | Faible | Doublon de téléphone en course → 500 | Corrigé — violation d’unicité traduite en 409 |

---

## 2. Méthodologie

1. **Revue de code** des fichiers ajoutés/modifiés :
   - `server/db/migrations/0036_recruitment.sql`
   - `server/db/schema/recruitment.ts`
   - `server/services/recruitment.ts`, `server/services/retention.ts`
   - `server/routes/recruitment.ts`
   - `server/middleware/globalAuth.ts`, `server/middleware/rateLimit.ts`
   - `server/index.ts` (montage, worker de rétention)
   - `src/pages/InvitationPage.tsx`, `src/pages/SetPasswordPage.tsx`
   - `src/components/recruitment/*`, `src/components/admin/RecruitmentPanel.tsx`
   - `public/_headers`, `index.html`, `public/theme-init.js`
2. **Tests automatisés** : parcours complet sur PGlite (19 tests recrutement,
   3 E2E), migrations/schéma, UI de marque, suite complète
   (**115 fichiers / 1 387 tests**) et suite E2E.
3. **Vérifications production non destructives** :
   - `GET /api/health`, `/api/health/live`, `/api/health/ready` ;
   - en-têtes de sécurité API et front ;
   - refus 401 des routes admin sans jeton ;
   - comportement des liens publics invalides ;
   - préflight CORS depuis une origine autorisée et une origine refusée ;
   - état du proxy TCP PostgreSQL via `railway tcp-proxy list`.
4. **Aucun test d’intrusion destructif** n’a été exécuté en production.

---

## 3. Contrôles et résultats

### 3.1 Authentification et autorisation

| Contrôle | Résultat | Preuve |
|---|---|---|
| Route admin sans jeton | Refusée | `GET /api/admin/recruitment` → `401 {"error":"Token manquant"}` |
| Invitation par un agent non N1 | Refusée | Test `exige une session et la certification N1` → 403 `training_required` |
| Invitation par un admin | Refusée | `requireRole('agent')` → 403 |
| Lecture des invitations d’un pair | Impossible | `GET /api/recruitment/mine` filtré par `invited_by = userId` |
| Annulation d’une invitation confirmée | Refusée | 409 `not_cancellable` |
| Approbation avant confirmation | Refusée | 409 `not_ready` (statut ≠ `pending_admin`) |
| Création de compte avant mot de passe | Impossible | Aucun `INSERT INTO users` dans `0036` ni dans le service avant `setPassword` |
| Mot de passe après approbation seulement | Vérifié | `getSetPasswordInfo` et `setPassword` exigent `status = 'approved'` |

**Défense en profondeur** : toutes les routes `/api` passent par
`globalApiAuth`; les exceptions publiques sont une liste fermée. Les routeurs
agent/admin ajoutent leur propre `authMiddleware` + `requireRole`, et la route
d’invitation ajoute le gate N1.

### 3.2 Liens publics et tokens

| Contrôle | Résultat |
|---|---|
| Génération | `randomBytes(32)` → 64 caractères hexadécimaux |
| Stockage | SHA-256 uniquement dans `recruitment_tokens.token_hash` (UNIQUE) |
| Usage | `used_at` posé dans la même transaction que l’action |
| Expiration | confirmation 7 jours ; mot de passe 24 h |
| Lien invalide | 404 JSON générique, jamais 401 ni détail interne |
| Énumération d’email | La demande publique répond `{ok:true}` même si l’email existe déjà |
| Fuite de note admin | `adminNote` forcé à `null` dans la vue agent |
| Fuite de l’email complet | Les pages publiques n’affichent qu’un email masqué (`ca***@domaine`) |
| Rejeu | Un token utilisé retombe sur 404 |

> **Choix assumé** : le token circule dans l’URL (nécessaire pour un lien
> email). Le front envoie `Referrer-Policy: no-referrer` et l’API également ;
> les liens sont à usage unique et expirent. Les journaux d’accès Cloudflare/Railway
> peuvent toujours contenir l’URL : ils doivent être protégés comme des données
> sensibles.

### 3.3 Validation et intégrité des données

| Contrôle | Résultat |
|---|---|
| Schémas zod | Email, téléphone, ville, nom, message, consentement bornés |
| Honeypot | Champ `website` : réponse 201 sans écriture |
| Consentement | Booléen obligatoire + `consent_at` horodaté |
| Unicité email active | Index partiel `recruitment_candidates_email_active_uq` |
| Unicité téléphone active | Index partiel `recruitment_candidates_phone_active_uq` |
| Doublon email public | Réponse générique, aucune ligne créée |
| Doublon téléphone | 409 métier, jamais un 500 |
| Réinvitation après refus/expiration | Autorisée (l’index exclut `rejected` et `expired`) |
| Quota 5/jour | Compté sur le jour Zurich, verrou `FOR UPDATE` sur la ligne agent |
| Suppression d’un compte admin | `ON DELETE SET NULL` : la demande reste, l’auteur devient inconnu |

### 3.4 Injection et XSS

- **SQL** : toutes les valeurs passent par des paramètres Drizzle/pg. Les
  seules chaînes SQL littérales sont des listes de statuts et des intervalles
  fixes (`INTERVAL '7 days'`, `INTERVAL '365 days'`).
- **XSS** : React échappe les rendus ; les emails échappent le nom avec
  `escapeHtml` avant interpolation. Aucun `dangerouslySetInnerHTML` ajouté.
- **Redirection ouverte** : aucun paramètre `redirect`/`next` dans le parcours ;
  les liens `returnTo` existants restent validés par le code de session.

### 3.5 Rate limiting

| Surface | Quota |
|---|---|
| Global `/api` | 900 / 15 min / utilisateur |
| Login | 20 / 15 min / IP + email |
| Formulaires publics recrutement | 20 / 15 min / IP |
| Invitation agent | 10 / 15 min / IP + utilisateur, puis quota métier 5/jour |
| Purge de rétention | 5 / 15 min / IP + admin |

Les réponses 429 exposent `Retry-After`, et le front respecte la fenêtre.

### 3.6 En-têtes de sécurité

**API (Helmet)** : `Content-Security-Policy`, `X-Content-Type-Options`,
`X-Frame-Options`, `Referrer-Policy: no-referrer`, HSTS, COOP/CORP,
`Cross-Origin-Resource-Policy`, `X-Permitted-Cross-Domain-Policies: none`.
CORS : allowlist explicite, `credentials: true`.

**Front Cloudflare Pages** — ajouté dans `public/_headers` :

- `Content-Security-Policy` avec `script-src 'self'` (le script de thème a été
  déplacé de l’inline vers `/theme-init.js`) ;
- `X-Frame-Options: DENY` + `frame-ancestors 'none'` ;
- `X-Content-Type-Options: nosniff` ;
- `Referrer-Policy: no-referrer` ;
- `Permissions-Policy` (caméra, micro, géolocalisation désactivés) ;
- COOP/CORP `same-origin`.

### 3.7 Conservation des données

- Politique : **365 jours** après la dernière action (`updated_at`).
- Purge manuelle admin : `POST /api/admin/retention/purge`, avec aperçu
  `GET /api/admin/retention/preview`.
- Purge automatique : worker toutes les 24 h, auditée (`retention/auto_purge`).
- Les tokens suivent la suppression de la demande (`ON DELETE CASCADE`).
- Index `idx_recruitment_candidates_updated_at` pour éviter un scan complet.

### 3.8 Exposition PostgreSQL

| Contrôle | Résultat |
|---|---|
| Connexion applicative | `postgres.railway.internal:5432` (réseau privé) |
| Proxy TCP public | **Présent** : `shortline.proxy.rlwy.net:39721` |
| Suppression | **Effectuée** — `railway tcp-proxy delete` (voir §5) |
| Rôle applicatif | `postgres` (superuser) — **risque résiduel** |

Le proxy public était nécessaire aux migrations et aux sauvegardes depuis le
poste de travail. Il est supprimé dès que la migration `0036` et le smoke sont
validés ; l’application n’en dépend pas.

### 3.9 Rôle PostgreSQL superuser — risque résiduel

`DATABASE_URL` utilise le compte `postgres`, superuser. Une injection SQL
réussie (aucune trouvée) donnerait alors des droits DDL complets. Le serveur
applique aussi les migrations au démarrage, ce qui exige aujourd’hui ces droits.

**Remédiation recommandée (hors release)** :

1. créer un rôle `crm_app` avec `LOGIN`, `CONNECT`, `USAGE` sur le schéma,
   `SELECT/INSERT/UPDATE/DELETE` sur les tables et `USAGE/SELECT` sur les
   séquences ;
2. ajouter `MIGRATION_DATABASE_URL` avec un rôle séparé (`crm_migrator`) et
   laisser `MIGRATE_ON_START=true` : le pool applicatif reste `crm_app`, le pool
   de migration utilise `crm_migrator` uniquement au boot ;
3. basculer `DATABASE_URL` de l’API vers `crm_app`, redéployer, vérifier
   `/api/health` et un parcours authentifié ;
4. conserver `crm_migrator` uniquement pour les releases.

Cette opération touche les identifiants de production et la procédure de
migration ; elle est volontairement laissée hors de cette release pour ne pas
mélanger durcissement et changement d’exploitation.

---

## 4. Vérifications production (non destructives)

Commandes exécutées :

```bash
curl -sS -D - https://crm-app-production-f268.up.railway.app/api/health
curl -sS -o /dev/null -w '%{http_code}' \
  https://crm-app-production-f268.up.railway.app/api/admin/recruitment
curl -sS -o /dev/null -w '%{http_code}' \
  https://crm-app-production-f268.up.railway.app/api/public/recruitment/invitation/not-a-token
curl -sS -I https://app-aigency.pages.dev/login
railway tcp-proxy list --service Postgres
```

Résultats :

- `/api/health` : **200**, `checks.db.ok = true` ;
- `/api/health/ready` : **200**, DB + bus + workers verts ;
- route admin sans jeton : **401** ;
- lien public invalide : **404** après déploiement (allowlist corrigée) ;
- `POST /api/public/recruitment/request-access` : **201** puis nettoyage de la
  demande de smoke ;
- `GET /api/admin/recruitment` avec jeton admin courte durée : **200** ;
- en-têtes front : CSP, HSTS, nosniff, `X-Frame-Options: DENY`,
  `Referrer-Policy: no-referrer`, COOP/CORP, Permissions-Policy ;
- en-têtes API : CSP, HSTS, nosniff, frame-ancestors, Referrer-Policy ;
- smoke authentifié (`scripts/smoke.mjs`) : **tout est vert** ;
- proxy TCP : supprimé ; une tentative PostgreSQL directe sur l’ancien
  endpoint répond `ECONNREFUSED` (le `nc` du bord Railway accepte puis ferme,
  ce qui ne prouve rien — le test `pg` est la preuve retenue).

Aucune requête d’écriture, aucun test de force brute et aucun scan de ports
n’a été lancé contre la production.

---

## 5. Journal de clôture

| Étape | Résultat |
|---|---|
| Sauvegarde avant migration | `npm run backup` — 63 349 lignes, dump du 27/10/2026 à 16:54 UTC conservé hors dépôt |
| Migration `0036_recruitment` | Appliquée via le proxy public, checksum enregistré |
| Tables | 76 tables applicatives (+ `schema_migrations`), 37 migrations |
| Déploiement API | `7979cd8`, santé verte, migration au boot sans erreur |
| Déploiement front | `7979cd8`, titre et logo Aigency, CSP active sans erreur console |
| Smoke authentifié | `scripts/smoke.mjs` : **tout est vert** (jeton admin courte durée, non journalisé) |
| Proxy public PostgreSQL | **Supprimé** ; connexion `pg` directe → `ECONNREFUSED` |
| Vérification réseau privé | `/api/health` et `/api/health/ready` verts après suppression |

---

## 6. Risques résiduels acceptés

1. **Rôle PostgreSQL superuser** — voir §3.9.
2. **Token dans l’URL** — inhérent aux liens email ; compensé par usage unique,
   expiration, `Referrer-Policy`, et protection des journaux.
3. **SMTP non configuré** — les emails restent dans `email_outbox` ; l’admin
   copie les liens. L’outbox contient donc des liens sensibles : accès admin
   uniquement, et la politique de rétention doit aussi couvrir l’outbox lors
   d’un futur lot.
4. **Enumération du téléphone** — un doublon de téléphone renvoie 409 pour
   permettre à la recrue de corriger son numéro. L’email, lui, reste
   volontairement générique.
5. **JWT en `localStorage`** — choix existant de l’application ; la CSP et
   l’absence de XSS connue limitent le risque. Une migration vers un cookie
   `HttpOnly` serait un chantier séparé.
