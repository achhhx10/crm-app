# V2 — La revue d'appel est un acte de formation

> **Date** : 24 octobre 2026
> **Branche** : `v2` (HEAD `21a68ee` au moment du chantier)
> **Périmètre** : `src/pages/academy/*`, `src/pages/TrainingPage.tsx`,
> `src/pages/CoachingPage.tsx`, `src/lib/permissions.ts`,
> `src/components/layout/Header.tsx`, `src/routes/*`, tests associés.
> **Hors périmètre (non modifié)** : `server/**`, `src/lib/api.ts`, pages admin.

## 1. Le problème

La revue d'appel était un **écran passif séparé** de la formation :

- l'agent avait une entrée de menu « Revues d'appels » (`/coaching`) à côté de
  « Formation » (`/training`) ; deux endroits pour un même sujet, et le retour
  du manager arrivait à côté du parcours au lieu d'y être intégré ;
- la formation s'arrêtait à la certification : une fois certifié, l'agent
  n'avait plus de boucle d'apprentissage alimentée par ses vrais appels ;
- l'éditeur `/coaching` était ouvert à tout utilisateur authentifié, alors
  que l'écriture est réservée au serveur à l'encadrement. Un agent pouvait
  ouvrir un écran d'écriture qui refusait ensuite chaque action.

## 2. La décision

**La revue d'appel est un acte de formation.** L'agent ne « consulte » plus des
revues dans un module à part : il **apprend** dans sa formation, à partir des
retours publiés par son encadrant.

### 2.1 Formation = deux onglets

`/training` porte désormais deux onglets, pilotés par l'URL :

| Onglet | URL | Contenu |
| --- | --- | --- |
| **Parcours** (défaut) | `/training?tab=parcours` (ou `/training`) | L'académie N1 : modules, leçons, quiz, jeux de rôle, examens |
| **Mes retours** | `/training?tab=retours` | Les revues d'appels **publiées** de l'agent : date, appel, note, points forts, axes, tags |

- Une valeur absente ou inconnue retombe sur **Parcours** : un signet abîmé ne
  produit jamais d'écran vide.
- L'onglet survit au F5, au bouton Retour et au partage d'URL.
- Le lien d'une notification de publication pointe toujours sur `/coaching`
  (contrat serveur inchangé) ; la route redirige l'agent vers
  `/training?tab=retours`.

### 2.2 Mes retours : ce qui est montré, ce qui ne l'est pas

- Seules les revues **publiées** sont rendues. Le serveur applique déjà ce
  filtre pour un agent ; l'écran le répète (`publishedReviewsOnly`) pour qu'un
  brouillon ne puisse jamais apparaître même si le payload change.
- Aucun contrôle d'écriture n'est rendu dans cet onglet.
- La fenêtre lue est de **365 jours** (l'API de coaching borne toute période à
  366 jours) ; le libellé le dit (« sur les 12 derniers mois »).
- **Lien vers un module / une leçon** : le serveur de coaching ne porte pas
  encore cette relation. L'écran lit donc uniquement des champs **explicites**
  (`moduleKey`, `moduleTitle`, `lessonId`, `lessonTitle`) s'ils existent un
  jour ; sinon il n'affiche **aucune** correspondance revue → module. Il ne
  déduit jamais un module depuis un tag, une note ou un texte libre.
- À défaut, il propose le **module réellement recommandé par le parcours** :
  premier module commencé (`in_progress` ou pourcentage > 0), sinon premier
  module non terminé. Le libellé dit « d'après votre parcours, pas d'après une
  revue en particulier », et le lien ouvre le module dans l'onglet Parcours.

### 2.3 Navigation agent : 7 → 6 entrées

L'entrée `agent-coaching` (« Revues d'appels ») est **retirée** de la matrice
de navigation agent. Les entrées d'espace de travail de l'agent deviennent :

1. Ma journée
2. Mon poste
3. Mes prospects
4. Affaires
5. Relances & suivi
6. Formation

La messagerie reste une commodité partagée, rendue en plus (soit 7 lignes dans
la barre latérale). `navigationForRole({ role: 'agent' })` ne contient plus
aucune entrée `/coaching`.

### 2.4 `/coaching` : l'éditeur de l'encadrement

`/coaching` reste un écran d'**écriture**, désormais réservé à l'encadrement :

- **admin** : accès global, écritures via `/api/coaching` (contrat inchangé) ;
- **manager** : accès à son périmètre, écritures via `/api/manager` (API
  scopée existante) ; les appels sont chargés par `GET /api/manager/calls` et
  la note n'est pas inventée dans la liste (statut seul) ;
- **agent** : redirigé vers `/training?tab=retours`.

La règle est écrite **deux fois**, comme les autres gardes du projet :

- `routes/features/coaching.tsx` marque la route `coachingEditor: true` ;
  `CoachingEditorRoute` (dans `routes/guards.tsx`) applique admin + manager et
  redirige le reste ;
- `CoachingPage` répète le refus via `coachingAccessDecision` /
  `coachingRedirectTarget` (fonctions pures), pour rester sûre montée hors
  routeur.

Toutes les fonctions d'édition sont conservées : création, mise à jour,
brouillon et publication. Chez le manager, la publication passe par le bouton
« Publier » de l'éditeur (l'onglet « Revues » de l'admin n'est pas dupliqué :
l'API manager n'expose pas de liste de revues).

### 2.5 Header et libellés

La matrice reste la **source unique** des titres (`pageTitleForPath`) :

- `/coaching` → « Revues d'appels » (entrée admin et manager) ;
- `/training` → « Formation » (entrée agent).

Les deux écrans portent leur propre `h1` et restent dans `OWN_HEADER_ROUTES` :
la barre collante ne produit pas de second titre.

## 3. Tests

- `tests/unit/permissions.test.ts` — matrice agent (6 entrées d'espace de
  travail, plus de `agent-coaching`), accès éditeur admin + manager,
  `canEditCoaching`, titres `/coaching` et `/training`.
- `tests/regression/navigation-routes.test.ts` — `/coaching` déclarée,
  `coachingEditor`, aucune route orpheline.
- `tests/e2e/training.spec.ts` — onglets et deep-link `?tab=retours`, revue
  publiée visible, brouillon invisible, module recommandé, lien explicite
  revue → module, redirection agent hors de `/coaching`.
- `tests/coaching/coaching.ui.test.ts` — décision d'accès, mapping d'un appel
  manager (aucune note inventée), tuiles de périmètre.
- `tests/e2e/coaching.spec.ts` — parcours serveur inchangé : brouillon
  invisible côté agent, publication, notification.

Commandes : `npm run typecheck`, `npm test`, `npm run test:e2e`,
`npm run build`.

## 4. Limites connues et suites

- Le lien **revue → module/leçon** n'existe pas côté serveur. L'écran est prêt
  à l'afficher s'il est ajouté (champs optionnels) mais n'invente rien.
- L'API manager n'expose pas de liste de revues : sur `/coaching`, un manager
  travaille depuis la liste des appels de son périmètre (création, mise à jour,
  publication dans l'éditeur). La vue « Revues » reste réservée à l'admin.
- `src/pages/FollowUpsPage.tsx` et `src/pages/TodayPage.tsx` (hors périmètre)
  gardent des liens `/coaching` : ils fonctionnent, mais un agent passe par la
  redirection avant d'arriver à ses retours. Un futur lot peut les pointer
  directement sur `TRAINING_RETURNS_PATH`.
- Aucun commit, push ni déploiement n'a été effectué ; le serveur n'a pas été
  modifié.
