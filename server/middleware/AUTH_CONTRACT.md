# Contrat d'authentification et d'autorisation — F0.2

Ce document fige le contrat que le front (F0.4) et le mobile peuvent consommer
pendant la transition. Il décrit le comportement RÉEL du serveur, pas une cible.

## 1. Jeton d'accès (inchangé)

- `POST /api/auth/login` renvoie `{ token, user }`.
- Le client conserve le jeton dans `localStorage` et l'envoie en
  `Authorization: Bearer <token>`.
- **Aucun cookie httpOnly n'est introduit en F0.2.** Le flux localStorage reste
  donc la seule source de session : F0.4 pourra basculer vers un refresh token
  en cookie sans casser les clients actuels, mais ce n'est pas fait ici.
- Durée de vie : 7 jours. `POST /api/auth/refresh` exige un Bearer valide et
  renvoie un nouveau jeton (quota dédié : 60 / 15 min / IP + utilisateur).

### Claims

```
{ userId, email, role: 'admin' | 'agent', ver, iat, exp }
```

- `role` est canonique. Les jetons émis avant F0.2 portent encore
  `demarcheur` : `middleware/policy.ts` le lit comme `agent`.
- `ver` est la version de session (`users.token_version`). Un jeton sans `ver`
  vaut la version 0, comme la colonne.

## 2. Révocation

`users.token_version` est incrémenté par :

| Action | Route |
| --- | --- |
| Désactivation | `POST /api/auth/users/:id/disable` |
| Réinitialisation admin | `POST /api/auth/users/:id/reset-password` |
| Révocation explicite | `POST /api/auth/users/:id/revoke-sessions` |
| Changement de son propre mot de passe | `PUT /api/auth/me` |

`authMiddleware` compare `ver` à la colonne à chaque requête : tout jeton émis
avant l'incrément répond **401**. Après `PUT /api/auth/me` avec un nouveau mot
de passe, la réponse contient un `token` neuf pour garder le poste courant
connecté ; les autres sessions tombent.

La désactivation incrémente aussi la version : réactiver un compte ne
ressuscite pas les jetons émis avant la coupure.

## 3. Protection globale de `/api`

`middleware/globalAuth.ts` est monté avant tous les routeurs. Toute route
nouvelle est donc protégée par défaut. Seules exceptions :

- `GET /api/health`
- `POST /api/auth/login`
- `GET /api/q/:token` (le jeton d'URL est le secret du devis)
- `GET /api/stream` (jeton SSE court `?t=`, `purpose=stream`)

Une route `/api` inconnue répond **401** à un anonyme (et non 404) : on ne
révèle pas la surface de l'API. Avec une session valide, le 404 JSON historique
reste renvoyé.

## 4. Rôles et périmètres

`ROLES = ['admin', 'manager', 'agent']`. `demarcheur` est un alias d'entrée et
de jeton, jamais une valeur écrite par le nouveau code.

- `requireAdmin` / `requireRole('admin')` : admin uniquement.
- `requireRole('agent')` : agent (y compris jeton `demarcheur`).
- `requireManagerOrAdmin` : manager (espace scopé) ou admin.
- `requireSelfOrAdmin('id')` : la ligne de l'utilisateur, ou admin.
- `canAccessContact(actor, contact)` : admin, ou `contact.assignedTo === actor.userId`.
- `contactScope(actor)` : filtre SQL de liste (admin = aucun filtre).
- `isSameTeam` / `requireTeamScope` : admin, ou `actor.teamId === teamId`.
- Équipes : `GET/POST/PUT/DELETE /api/auth/teams`, `POST/DELETE
  /api/auth/teams/:id/members[/:userId]` — admin uniquement. `users.team_id`
  est l'équipe principale ; `team_members` porte l'appartenance complète et
  `role_in_team`.

Un agent ne lit ni n'écrit les prospects d'un pair, ni la file partagée
(`assigned_to IS NULL`). Les écritures restent décidées par
`utils/ownership.ts` (`canWriteContact`), qui gère en plus le gel d'archive.

## 5. En-têtes et quotas

- Helmet CSP actif (`default-src 'self'`, `script-src 'self'`, pas d'eval).
- CORS : liste blanche `CORS_ORIGIN`, `credentials: true` (compatible cookies
  futurs, aucun cookie utilisé aujourd'hui).
- Login : 20 / 15 min / IP + email. Le limiteur est monté APRÈS
  `express.json()` pour que la clé email soit réellement renseignée.
- Refresh : 60 / 15 min / IP + utilisateur.
- Réinitialisation admin : 10 / 15 min / IP + admin.

## 6. Réponse aux erreurs

- `401 { error: 'Token manquant' | 'Token invalide' | 'Session révoquée…' }` :
  le client doit purger sa session (comportement front/mobile existant).
- `403 { error: 'Accès interdit' }` : session valide, droit insuffisant.
