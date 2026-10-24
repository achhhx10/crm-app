# V1 — « Rendre vrai » : vérification finale et documentation

> **Date** : 24 octobre 2026
> **Checkpoint de départ** : `e23d3b7` (`feat(v2.3): manager, production, catalogue, encaissements et académie Prospection Academy`)
> **Base de contrôle** : PostgreSQL locale `postgresql://postgres:postgres@localhost:5433/crm`
> **Serveur de contrôle** : `http://localhost:3002` (laissé en marche, jamais arrêté)
> **Périmètre** : les 8 cellules V1 de l'épic `crm-app--wotxw-mvm9uzj9b2c`, livrées mais **non commitées** au moment de cette vérification.

> **Suite V2 — Affaires (24 octobre 2026)** : les états d'erreur V1-F de
> `DealsPage` et `PipelinePage` sont conservés, mais les deux écrans sont
> fusionnés. `/affaires` est désormais le seul écran commercial (vues Liste et
> Kanban) ; `/pipeline` et `/deals` ne sont plus que des redirections
> role-aware, et l'ancien kanban d'étapes n'est plus routé. Décision, contrats
> et limites : [`docs/v2-affaires.md`](./v2-affaires.md).

La V1 ne rajoute aucune fonctionnalité. Elle supprime les « mensonges d'interface » :
un zéro affiché à la place d'une panne, un export qui ne correspond pas à la vue,
un 429 qui n'est jamais expliqué, une URL inconnue qui téléporte vers l'accueil,
une session qui perd la route demandée, des contrastes illisibles, des
confirmations absentes et un périmètre manager implicite.

---

## 1. Périmètre livré

| Cellule | Thème | Ce qui devait devenir vrai |
| --- | --- | --- |
| **V1-A** | Transport réseau, session, 404 | Délai réseau typé, fenêtre 429 globale qui suspend réellement les requêtes, 401 qui conserve la route et le motif, 404 affichée au lieu d'une redirection silencieuse. |
| **V1-B** | Socle design | Contrastes du thème clair ≥ 4,5:1, zoom mobile autorisé, toasts annoncés (`aria-live`), dialogues nommés (`aria-labelledby`), composant `ErrorState` partagé. |
| **V1-C** | Import CSV et export Prospects | Le modèle téléchargé depuis `/import` s'importe tel quel (0 ligne ignorée) ; l'export respecte `dueToday`, `called` et le portefeuille, donc il correspond à la liste affichée. |
| **V1-D** | Comptes et manager | Un manager sans département est refusé (création, promotion, retrait) ; le périmètre « tout le pays » est nommé (`scopeWarning`) ; tout changement de rôle est audité avec avant/après et acteur ; confirmation avant suppression d'un département. |
| **V1-E** | États d'erreur admin | Dashboard, pilotage, prévisionnel, formation, supervision, conformité et « ma journée » distinguent une panne d'un zéro métier. |
| **V1-F** | États d'erreur agent et fichiers | Prospects, fiche prospect, pipeline, deals, recommandations, terrain et réglages ne transforment plus une erreur en liste vide ni un formulaire vide en formulaire éditable. |
| **V1-G** | Formation | « Renvoyer » un jeu de rôle le sort réellement de la file (`draft`) ; publier demande une confirmation nominative (un clic peut délivrer la N1). |
| **V1-H** | Catalogue | Prix toujours à deux décimales, devise réelle de l'offre, confirmation avant désactivation. |

---

## 2. Correctifs par cellule

### V1-A — Transport réseau, session et 404

- `src/lib/api.ts` : timeout typé (`ApiTimeoutError`), erreur réseau traduite
  (`ApiNetworkError`, toujours un `TypeError` pour compatibilité), fenêtre de
  quota globale alimentée par `Retry-After`, refus local de **toute** requête
  pendant la fenêtre, classification des refus de session
  (`account_missing`, `account_disabled`, `session_revoked`, `expired`) et
  mémorisation de `crm_return_to` **avant** la purge.
- `src/lib/auth.tsx` : le 401 ne recharge plus la page ; `PrivateRoute` laisse le
  routeur rediriger et `LoginPage` consomme le motif + la destination mémorisée.
- `src/components/layout/Layout.tsx` : bandeau 429 global avec compte à rebours
  (`role="status"`), piloté par l'événement `crm:rate-limited`.
- `src/hooks/useLiveEvents.ts`, `src/hooks/useChat.ts`,
  `src/components/NotificationBell.tsx`, `src/components/collab/BriefBanner.tsx` :
  garde `api.isRateLimited()` pour que les pollings s'arrêtent au lieu
  d'entretenir le 429.
- `src/components/SessionWarning.tsx` : seuil d'alerte aligné sur la marge de
  rafraîchissement (jamais « 0 minute »).
- `src/routes/index.tsx`, `src/pages/NotFoundPage.tsx` : route `*` sous
  `PrivateRoute`, page 404 affichée avec l'adresse demandée et un retour adapté
  au rôle.
- `tests/e2e/not-found.spec.ts` : fige le 404 JSON `/api` (monté après tous les
  routeurs et avant le repli SPA). L'ordre était déjà correct dans
  `server/index.ts` au checkpoint ; V1 le protège par un test au lieu de le
  supposer.

### V1-B — Socle design

- `index.html` : `maximum-scale=1.0, user-scalable=no` supprimé ; le zoom
  navigateur est de nouveau autorisé.
- `src/index.css` : tokens sémantiques du thème clair assombris
  (`primary`, `success`, `warning`, `info`, `destructive`), anneau de focus et
  paire `accent` ; champs à 16 px sur mobile pour éviter le zoom iOS.
- `src/components/ui/dialog.tsx` : `aria-labelledby` relié à l'id généré par
  `DialogTitle`, `aria-label` prioritaire, `ConfirmDialog` nommé sans changement
  d'API.
- `src/components/ui/toast.tsx` : régions `role="status"` (poli) et
  `role="alert"` (assertif), bouton de fermeture nommé, durée d'erreur 6–8 s,
  barre gelée en pause, pile plafonnée à 3.
- `src/components/ui/error-state.tsx` : composant partagé `page` / `inline`,
  toujours `role="alert"`, bouton « Réessayer » optionnel.

### V1-C — Import CSV et export Prospects

- `server/services/importJobs.ts` : source unique d'alias d'en-têtes
  (`IMPORT_FIELD_ALIASES`), lecture français/anglais, note à virgule décimale,
  déduction `site_fonctionnel` quand une URL est fournie, mapping explicite
  prioritaire.
- `src/pages/ImportPage.tsx` : le modèle est construit depuis
  `IMPORT_TEMPLATE_HEADERS` (`Nom entreprise`, `Nom du contact`, `Téléphone`,
  `Email`, `Activité`, `Ville`, `Site web`) ; polling à 5 s, backoff
  exponentiel, respect de `Retry-After`, pause après 6 échecs.
- `server/routes/contacts.ts` : l'export applique `dueToday`,
  `excludeCalled`, `called=never|only` et le portefeuille, avec exactement les
  mêmes prédicats que la liste.
- `src/pages/ContactsPage.tsx` : erreur de chargement prioritaire sur le vide,
  bandeau persistant avec reprise, lignes déjà chargées conservées.

### V1-D — Comptes et manager

- `server/routes/auth.ts` : refus 400 d'un manager sans département (création,
  promotion, retrait du département), pays explicite requis, audit
  `role_change` avant/après avec acteur (y compris révocation d'admin).
- `server/services/manager.ts` : `scopeMode: 'department' | 'country'` et
  `scopeWarning` explicite pour les managers historiques sans département.
- `src/pages/UsersPage.tsx` : avertissement bloquant `manager-scope-warning`
  (« TOUS les départements de … »), bouton de soumission désactivé, confirmation
  nommée avant suppression d'un département.

### V1-E — États d'erreur admin

- `DashboardPage` : `ErrorState` pleine page sur échec initial (aucun compteur),
  bandeau « chiffres conservés » + heure du dernier succès sur échec de
  rafraîchissement.
- `AdminPilotagePage` : objectifs, prévisionnel, formation et conformité
  affichent un message et une reprise ; plus de `90/365 j` ni de
  « Aucune entrée » inventés ; les échecs d'écriture laissent un message
  persistant.
- `AdminLivePage` : panne ≠ équipe vide ; badge « Direct » coupé ; distinction
  « aucun commercial » / « hors ligne ».
- `AdminTodayPage` : panne globale = page d'erreur ; panne de formation ciblée
  sans effacer les autres blocs.

### V1-F — États d'erreur agent et fichiers

- `ContactDetailPage` : 404 métier vs panne réseau/5xx/timeout ; la fiche déjà
  affichée est conservée avec un bandeau daté et « Réessayer ».
- `ContactsPage`, `PipelinePage`, `DealsPage`, `ReferralsPage` : fonction d'état
  (`error` prime sur `empty`), messages français, données valides conservées.
- `TerrainPage` : chaque bloc nomme son échec ; les tableaux valides ne sont plus
  écrasés par `[]`.
- `SettingsPage` : sans profil chargé, l'écran affiche l'erreur — jamais un
  formulaire vide qui écraserait le vrai nom.

### V1-G — Formation

- `server/services/training.ts` : `send_back` n'accepte que `draft` (refus 400
  `send_back_status_invalid` sinon) ; le jeu de rôle sort réellement de la file.
- `src/pages/AdminTrainingPage.tsx` : `RoleplayPublishConfirmation` nominative
  (agent + conséquence N1), bouton désactivé si la note n'est plus valide.
- `server/routes/training.ts` : alignement des contrats de relecture.

### V1-H — Catalogue

- `src/pages/AdminCataloguePage.tsx` : `formatOfferPrice` toujours à deux
  décimales (y compris `500 → 500,00`), devise réelle de l'offre et alerte si
  devise inattendue, `ConfirmDialog` avant désactivation (offre inactive →
  réactivation directe), colonne « Modifiée le » triable, état d'erreur avec
  reprise.

### Correctif de clôture — Users

Le critère de sortie n° 1 nomme explicitement l'écran **Users**, mais aucune
cellule ne l'avait traité : `loadPage` avalait encore l'échec et l'écran
affichait « 0 compte(s) » avec un tableau vide. La clôture ajoute le minimum
cohérent avec les autres écrans :

- `usersViewState` / `usersLoadErrorMessage` / `UsersLoadFailure` dans
  `src/pages/UsersPage.tsx` ;
- `ErrorState` pleine page quand aucune donnée n'a pu être lue (aucun compteur,
  reprise) ; bandeau inline « liste conservée » sur un rafraîchissement raté ;
- trois tests dans `tests/auth/users-page.test.ts`.

---

## 3. Critères de sortie V1

| # | Critère | Preuve | Statut |
| --- | --- | --- | --- |
| 1 | Aucun écran ne montre un zéro/vide à la place d'une erreur (Dashboard, Prospects, Fiche prospect, Users, Supervision, Conformité) | `tests/regression/admin-error-states.test.ts`, `tests/contacts/contacts.export.test.ts`, `tests/contacts/contact-detail.error.test.ts`, `tests/compliance/admin-compliance-error.test.ts`, `tests/auth/users-page.test.ts` | **OK** |
| 2 | Le modèle CSV téléchargé depuis `/import` s'importe (0 ligne ignorée) | `tests/import/importTemplate.test.ts` + `tests/import/importJobs.test.ts` (« 2 importées, 0 ignorée » sur PGlite) | **OK** |
| 3 | L'export Prospects correspond à la vue (`dueToday`, `called`) | `tests/contacts/contacts.export.test.ts` (export = liste, ni plus ni moins) | **OK** |
| 4 | Un 429 affiche un délai et suspend le polling | `tests/unit/api-transport.test.ts` (aucun `fetch` pendant la fenêtre) + `tests/unit/transport-ui.test.ts` (bandeau « réessai dans N s ») + gardes dans les hooks | **OK** |
| 5 | Une URL inconnue affiche la 404, pas le cockpit | `tests/e2e/not-found.spec.ts` (serveur 404 par rôle, UI affichée, aucun `Navigate`) + `tests/unit/transport-ui.test.ts` | **OK** |
| 6 | Un 401 ne détruit plus le contexte (retour à la route demandée) | `tests/unit/api-transport.test.ts` (route + query mémorisées, pas de reload, motif classé) | **OK** |
| 7 | Thème clair ≥ 4,5:1 sur les 5 paires corrigées | `tests/ui/design-socle.test.ts` (5 tokens × fond plein + texte sur fond, fonds teintés 10 %, focus 3:1) | **OK** |
| 8 | Manager sans département refusé ou avertissement bloquant | `tests/manager/manager.routes.test.ts` (400 création/promotion/retrait, audit) + `tests/auth/users-page.test.ts` (avertissement bloquant) | **OK** |
| 9 | `Dialog` nommé, toasts annoncés, zoom mobile autorisé | `tests/ui/design-socle.test.ts` (`aria-labelledby`, `role=status/alert`, viewport sans `user-scalable=no`) | **OK** |

---

## 4. Preuves d'exécution

| Commande | Résultat |
| --- | --- |
| `npm run typecheck` | OK — 0 erreur |
| `npm test` | **87 fichiers, 1015 tests** — OK (566 s) |
| `npm run test:e2e` | **15 fichiers, 132 tests** — OK (105 s) |
| `npm run test:db` | **2 fichiers, 22 tests** — OK (96 s) ; migrations 0001 → 0029 sur base vide, rejeu idempotent |
| `npm run build` | OK — `vite build` + PWA, 1 min 42 s |
| Serveur local 3002 | HTTP 200 sur `/`, `/api/health` = `{"status":"ok"}` ; `/api/route-inconnue` = 401 anonyme, 404 avec jeton admin (aucune fuite vers le SPA) |

Les suites PGlite couvrent les migrations et les parcours serveur ; elles ne
remplacent ni un navigateur réel, ni un PostgreSQL managé, ni un test de charge.

---

## 5. Ce qui reste hors V1

- **Aucun commit, push ni déploiement** : la V1 est livrée dans l'arbre de
  travail uniquement, sur le checkpoint `e23d3b7`.
- **Aucune migration** : V1 ne touche ni au schéma, ni aux données.
- **Pas de recette navigateur** : les preuves UI sont des rendus statiques
  (`renderToStaticMarkup`) et les preuves serveur des parcours `supertest` +
  PGlite. Aucun test Puppeteer/Playwright n'est ajouté.
- **Pas de mesure de performance** (temps de réponse, mémoire, charge).
- **Pas de modification de production** : la base cible reste locale.
- **Pas de nouvelle fonctionnalité** : uniquement des corrections d'honnêteté
  d'interface et de robustesse réseau.

---

## 6. Risques connus

1. **Safari 16+ requis pour `AbortSignal.timeout`.** Le transport utilise
   `AbortSignal.timeout()` sans repli. Sur un navigateur plus ancien, l'appel
   lève immédiatement une `TypeError` ; l'écran affichera une erreur de réseau,
   mais **sans protection de délai**. Si Safari < 16 doit être supporté,
   ajouter un polyfill ou un `setTimeout` + `AbortController`.
2. **L'export Prospects ignore encore le masquage par utilisateur.** Le filtre
   `hidden` ne s'applique qu'à `GET /api/contacts` ; l'export CSV peut donc
   contenir un prospect masqué par l'utilisateur. C'est un invariant V2 assumé
   (les métriques, le pipeline et l'export ne changent pas), mais il reste un
   écart de vie privée à trancher avant une exposition large.
3. **Managers historiques sans département = tout le pays.** La création, la
   promotion et le retrait de département sont désormais refusés, et l'API
   expose `scopeMode: 'country'` + `scopeWarning`. Les comptes **déjà** sans
   département conservent néanmoins leur périmètre pays entier tant qu'un
   backfill manuel ne leur attribue pas un département.
4. **Confirmation de publication couverte par rendu statique.** Le composant
   `RoleplayPublishConfirmation` et son texte sont testés en SSR, mais aucun
   parcours navigateur ne clique « Publier → Confirmer ». Le risque résiduel est
   un câblage React (état local) non détecté par le rendu statique.
5. **Serveur 3002 lancé avant les derniers correctifs.** Le processus en écoute
   a démarré à 12:42 ; les correctifs serveur V1 (import, manager, auth,
   formation) sont postérieurs. Il répond (santé + accueil), mais **la preuve
   fonctionnelle vient des suites de tests**, pas de ce processus. Ne pas s'en
   servir pour une recette manuelle sans le redémarrer.
6. **PGlite ≠ PostgreSQL de production.** Les tests ne couvrent ni les
   privilèges/RLS, ni `pg_trgm` selon la build, ni les plans d'exécution, ni les
   sauvegardes.
7. **Les 429 sont testés au niveau transport + rendu.** Le comportement réel du
   limiteur derrière un proxy (IP partagée, `Retry-After` réécrit) n'est pas
   couvert.

---

## 7. État final de l'arbre de travail

Au 24 octobre 2026, après la clôture (aucun commit, aucun push, aucun
déploiement) :

```
git status --porcelain | wc -l
60
```

Les 60 entrées se répartissent ainsi (hors `test-results/`, artefact local
préexistant généré par un runner, laissé en place) :

| Domaine | Fichiers |
| --- | --- |
| **Transport / session / 404 (V1-A)** | `src/lib/api.ts`, `src/lib/auth.tsx`, `src/components/SessionWarning.tsx`, `src/components/layout/Layout.tsx`, `src/components/layout/Sidebar.tsx`, `src/hooks/useLiveEvents.ts`, `src/hooks/useChat.ts`, `src/components/NotificationBell.tsx`, `src/components/collab/BriefBanner.tsx`, `src/pages/LoginPage.tsx`, `src/routes/index.tsx`, `src/pages/NotFoundPage.tsx`, `tests/unit/api-transport.test.ts`, `tests/unit/transport-ui.test.ts`, `tests/e2e/not-found.spec.ts` |
| **Socle design (V1-B)** | `index.html`, `src/index.css`, `src/components/ui/dialog.tsx`, `src/components/ui/toast.tsx`, `src/components/ui/error-state.tsx`, `tests/ui/design-socle.test.ts` |
| **Import / export (V1-C)** | `server/services/importJobs.ts`, `server/routes/contacts.ts`, `src/pages/ImportPage.tsx`, `src/pages/ContactsPage.tsx`, `tests/import/importTemplate.test.ts`, `tests/import/importJobs.test.ts`, `tests/contacts/contacts.export.test.ts` |
| **Comptes / manager (V1-D)** | `server/routes/auth.ts`, `server/services/manager.ts`, `src/pages/UsersPage.tsx`, `tests/auth/users-page.test.ts`, `tests/manager/manager.routes.test.ts` |
| **Erreurs admin (V1-E)** | `src/pages/DashboardPage.tsx`, `src/pages/AdminPilotagePage.tsx`, `src/pages/AdminLivePage.tsx`, `src/pages/AdminTodayPage.tsx`, `tests/regression/admin-error-states.test.ts`, `tests/compliance/admin-compliance-error.test.ts` |
| **Erreurs agent / fichiers (V1-F)** | `src/pages/ContactDetailPage.tsx`, `src/pages/DealsPage.tsx`, `src/pages/PipelinePage.tsx`, `src/pages/ReferralsPage.tsx`, `src/pages/SettingsPage.tsx`, `src/pages/TerrainPage.tsx`, `tests/contacts/contact-detail.error.test.ts`, `tests/deals/deals.error.test.ts`, `tests/pipeline/pipeline.error.test.ts`, `tests/referrals/referrals.error.test.ts`, `tests/settings/settings.error.test.ts`, `tests/terrain/terrain.error.test.ts` |
| **Formation (V1-G)** | `server/services/training.ts`, `server/routes/training.ts`, `src/pages/AdminTrainingPage.tsx`, `tests/training/training.admin.test.ts` |
| **Catalogue (V1-H)** | `src/pages/AdminCataloguePage.tsx`, `tests/ui/admin-catalogue.test.ts` |
| **Documentation / config de test** | `docs/v1-rendre-vrai.md`, `docs/v2-recette.md`, `tests/e2e/health.spec.ts` (mock `api.js` complété pour le nouveau `REFRESH_SKEW_SECONDS`) |

Le serveur `http://localhost:3002` répond toujours (même processus, jamais
arrêté) : `/` → 200, `/api/health` → `{"status":"ok"}`, `/api/route-inconnue`
→ 401 anonyme / 404 avec jeton, `/une/adresse/inconnue` → 200 HTML (le repli
SPA, la 404 étant rendue côté client).
