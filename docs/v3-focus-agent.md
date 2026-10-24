# V3 — Focus agent : formation et prospection

Date : 25 octobre 2026  
Périmètre : `/today`, `/phoning`, `/contacts`, badge N1 de la Sidebar.  
Contrainte de la vague initiale : aucun changement dans `server/**`, aucune page admin, aucun écran `src/pages/academy/*`, aucun commit/push. Le **correctif de clôture du 25 octobre** lève uniquement la partie serveur du filtre « Aujourd'hui » et le déterminisme des tests (voir §5 et §6).

---

## 1. La plainte initiale

| Problème constaté | Traduction mesurable |
| --- | --- |
| Le premier bouton « Appeler » de `/today` était très loin | premier « Appeler » à ~1 050 px sur un viewport 1280 × 900 |
| `/contacts` ne permettait pas d'appeler | 0 action d'appel dans la ligne, 0 dans le tiroir |
| La formation était un raccourci secondaire | 6e entrée de menu, sans badge, sans prochaine étape |
| `/phoning` commençait par des chiffres | 19 valeurs numériques avant la fiche prospect |
| `/phoning` séparait composer et travailler | un lien `tel:` + un bouton « Démarrer l'appel » = 2 gestes |

---

## 2. Ce qui a changé

### `/today` — « Ma session » avant tout chiffre

- Nouveau bloc **« Ma session »** en première position, avant les KPI :
  - CTA primaire **« Reprendre ma formation »** → `/training?view=legacy&module=<module>` sur la **première leçon non terminée**, sinon le **quiz du module**, sinon les **jeux de rôle** ; le calcul est fait à partir de `GET /api/training/catalog` (statut serveur), pas d'une progression locale ;
  - CTA secondaire **« Démarrer la prospection »** → `/phoning` ;
  - une ligne de contexte : appels du jour, RDV, relances dues, modules N1 terminés ;
  - une barre **N1** et un badge « N1 validée » / « N1 à valider » alignés sur `status.canCall`.
- **Trois actions maximum** ensuite, dans l'ordre du serveur (RDV à préparer, relance en retard, fiche chaude), avec « Appeler » et « Ouvrir ».
- Les KPI du jour sont **repliés** (`<details>`), tout comme la file complète et les raccourcis. L'objectif mensuel non actionnable n'est plus rendu.
- `PersonalKpiTiles`, `NextActionsPanel` et `ShortcutsRow` restent exportés (contrats de test existants), mais ne sont plus le contenu d'ouverture.

### Sidebar — badge N1

- L'entrée **Formation** porte un badge :
  - `N1 ✓` quand `canCall === true` (même si des modules ont été validés par équivalence `admin_override`) ;
  - `N1 43 %` quand le gate est fermé, avec `aria-label` explicite « poste d'appel fermé » ;
  - `N1` pendant le chargement.
- Une seule requête `GET /api/training/me` au montage, rafraîchie toutes les 5 minutes et au focus. Aucun tir pendant une fenêtre de quota.

### `/phoning` — mode focus

- **La fiche passe avant les KPI** : le premier contenu du poste est la fiche (ou l'état vide), puis l'objectif de session ; les indicateurs jour/semaine/mois sont repliés en bas.
- **Un seul CTA « Appeler »** : il démarre la session serveur **puis** compose le numéro (`tel:`). Il n'existe plus de lien `tel:` séparé ni de bouton « Démarrer l'appel ».
- **Objectif de session** (15 appels / 2 RDV par défaut) calculé en deltas depuis l'ouverture du poste, à la place de l'objectif mensuel.
- Après compte rendu, le prospect suivant est chargé automatiquement (comportement conservé et vérifié).
- La carte « Objectif du mois » n'est plus affichée dans le poste.

### `/contacts` — action d'appel

- **Menu de ligne** : « Appeler » est la première action (44 px min), ouvre `/phoning?contact=<id>`.
- **Tiroir prospect** : bouton primaire « Appeler » (44 px min), même destination.
- **Segment « Aujourd'hui »** : les étapes `signe`, `perdu` et `rdv_programme` sont exclues **par le serveur** (`dueTodayCondition`, voir §5). L'écran n'a plus de filtre de défense ni de fenêtre locale à 500 lignes : `total` et la pagination viennent directement de la réponse serveur.

### Accessibilité

- CTA ≥ 44 px (`min-h-[44px]` ou `h-11`/`h-12`).
- `focus-visible` conservé sur les boutons et ajouté aux résumés `<details>`.
- Aucun `<button>` imbriqué dans un `<a>` : les CTA-liens utilisent `Button asChild` + `Link`.

---

## 3. Métriques avant / après

Mesure automatisée : Puppeteer headless, viewport **1280 × 900**, compte agent `alice@crm.com`, page chargée sur le serveur local 3002. Position = `getBoundingClientRect().top + scrollY`.

| Métrique | Avant | Après |
| --- | ---: | ---: |
| `/today` — premier CTA actionnable | ~1 050 px (premier « Appeler ») | **340 px** (« Reprendre ma formation ») |
| `/today` — premier « Appeler » avec une file | ~1 050 px | **~470 px** (bloc « 3 priorités » à 433 px) |
| `/today` — KPI au-dessus de la première action | oui (5 tuiles + objectif) | **non** (KPI repliés à 583 px) |
| `/today` — CTA visibles sans scroll à 900 px | 0 avant ~1 050 px | **2** (formation + prospection) |
| `/phoning` — position de la fiche / état vide | après les 3 cartes KPI (~19 nombres) | **165 px** (avant les KPI) |
| `/phoning` — position des KPI | ~200 px | **382 px**, repliés |
| `/phoning` — gestes pour appeler | 2 (`tel:` puis « Démarrer ») | **1** (« Appeler ») |
| `/contacts` — actions d'appel | 0 | **2** (ligne + tiroir) |
| Sidebar — signal formation | aucun badge | **`N1 ✓`** ou **`N1 <progression> %`** |

### Nombre de clics

| Parcours | Avant | Après |
| --- | ---: | ---: |
| `/today` → prochaine leçon | 3+ (menu Formation → module → leçon) | **1** |
| `/today` → prospection | 1, mais CTA sous la ligne de flottaison | **1**, visible sans scroll |
| `/phoning` → appel démarré | 2 | **1** |
| `/contacts` → appel (ligne) | impossible | **2** (menu → Appeler) |
| `/contacts` → appel (tiroir) | impossible | **2** (ouvrir → Appeler) |
| Compte rendu → prospect suivant | automatique | **automatique** (0 clic) |

---

## 4. Tests

Ajout : `tests/agent-workspace/focus-agent.test.ts` (16 tests).

Couverture :

1. « Ma session » est rendue **avant** les KPI et avant les priorités.
2. Exactement **deux CTA** dans « Ma session ».
3. `nextTrainingStep` choisit la leçon, puis le quiz, puis les jeux de rôle ; jamais un module terminé.
4. Badge N1 : `N1 ✓` si `canCall`, `N1 43 %` sinon, `N1` avant chargement.
5. `/phoning` : un seul `data-testid="lead-call"`, aucun `href="tel:`, aucun « Démarrer l'appel » ; objectif de session et non objectif mensuel ; fiche avant KPI (ordre source verrouillé).
6. `/contacts` : le segment « Aujourd'hui » délègue au serveur l'exclusion de `signe`, `perdu` et `rdv_programme` (preuve d'intégration dans `tests/contacts/contacts.export.test.ts`) ; « Appeler » en première action du menu ; lien `href="/phoning?contact=42"` dans le tiroir.

Commandes exécutées :

| Commande | Résultat |
| --- | --- |
| `npm run typecheck` | OK |
| `npx vitest run tests/agent-workspace/focus-agent.test.ts` | 16/16 |
| `npm run build` | OK (dist reconstruit) |
| `npm run test:e2e` | 158/158 |
| `npm test` | **1 106/1 106** (94 fichiers) après le correctif de clôture — voir §6 |

La passe initiale de cette vague comptait 5 échecs datés (suite lancée entre 23 h 54 et 00 h 04), tous dépendants de l'heure Zurich. Ils sont corrigés par l'horloge figée décrite au §6, sans retirer ni relâcher une assertion.

---

## 5. Filtre « Aujourd'hui » côté serveur (correctif de clôture)

`server/routes/contacts.ts::dueTodayCondition` exclut désormais `signe`, `perdu`, `rdv_programme` et les prospects dont une affaire est close (`deals.status IN ('signe', 'perdu')`), dans les DEUX branches (relance due et jamais appelé). La fin de journée Europe/Zurich est convertie en **UTC naïf** avant comparaison, comme dans `services/followUps.ts` et `services/kpis.ts` : la comparaison ne dépend plus du fuseau de session PostgreSQL/PGlite.

La même liste d'étapes terminales est appliquée à `services/followUps.ts`, donc à `GET /api/me/today`, `GET /api/calls/due`, `GET /api/calls/due-count`, `me.tracking`, au KPI `dueFollowUps` et à l'export CSV (qui réutilise `dueTodayCondition`). `server/utils/today.ts` exclut aussi `rdv_programme` des « leads chauds à appeler ». Les rendez-vous restent visibles dans la section « RDV à préparer », qui est leur place.

Côté UI, `ContactsPage` ne filtre plus la réponse et ne charge plus 500 lignes pour compenser : compteur, liste et pagination sont ceux du serveur, y compris au-delà de 500 lignes. Test de non-régression : `tests/contacts/contacts.export.test.ts` (signé, perdu, RDV programmé et affaire close absents de « Aujourd'hui », dans la liste comme dans l'export).

---

## 6. Déterminisme temporel des tests (correctif de clôture)

**Cause racine.** Deux suites construisaient leurs fixtures avec l'heure réelle puis les classaient par rapport à « aujourd'hui » :

- `tests/agent-workspace/follow-ups-unification.test.ts` insère une promesse à `now − 1 h` et l'attend dans le bucket « aujourd'hui » ;
- `tests/api/admin-agent-workspace.test.ts` insère un appel à `now − 1 h` et l'attend dans `kpis.today.calls`.

Entre 00:00 et 01:00 (Europe/Zurich), `now − 1 h` appartient à la veille : la promesse devient « en retard » et l'appel sort du jour. Le 25 octobre 2026, cela produisait exactement 5 échecs (4 dans `follow-ups-unification`, 1 dans `admin-agent-workspace`), sans aucune régression métier.

**Correctif.** Les deux suites figent l'horloge avant de créer PGlite :

```ts
vi.useFakeTimers({ toFake: ['Date'] });
vi.setSystemTime(new Date('2026-10-25T11:00:00.000Z')); // midi à Zurich
```

PGlite est un WASM dont `now()` lit `Date.now()` : figer `Date` fige donc à la fois les fixtures JS et les bornes SQL. La suite reste déterministe même si elle traverse minuit, et `vi.useRealTimers()` restaure l'horloge dans `afterAll`. Aucune assertion n'a été retirée ni relâchée ; le comportement métier (une promesse de la veille est bien en retard) reste inchangé.

La même pathologie touchait trois autres suites, révélées par les passes complètes de 00 h 58–01 h 40 : `tests/queue/queue.service.test.ts` (2 tests — quota d'appels du jour et « déjà appelés aujourd'hui »), `tests/supervision/live.routes.test.ts` (1 test — `callsToday`/`rdvToday`) et `tests/e2e/admin-live.spec.ts` (1 test — `conversionRate`). Ces requêtes comparent `calls.date` (UTC naïf) à `date_trunc('day', NOW())`, évalué dans le fuseau de session PGlite : entre 00:00 et 02:00 CEST, le « jour » de la session et celui des données diffèrent. Les trois suites figent désormais l'horloge avec le même mécanisme (le fixture SSR d'`admin-live` est ancré au même instant), sans modifier aucune assertion.

Résultat après correctif :

| Commande | Résultat |
| --- | --- |
| `npx vitest run tests/agent-workspace/follow-ups-unification.test.ts tests/api/admin-agent-workspace.test.ts` | 20/20 (les 5 échecs reproduits sont verts) |
| `npx vitest run tests/contacts tests/agent-workspace/focus-agent.test.ts` | 52/52 |
| `npx vitest run tests/queue/queue.service.test.ts tests/supervision/live.routes.test.ts` | 35/35 (les 3 échecs horaires de la passe complète) |
| `npx vitest run --config vitest.e2e.config.ts tests/e2e/admin-live.spec.ts` | 7/7 |
| `npm test` | **1 106/1 106** (94 fichiers) |
| `npm run test:e2e` | **158/158** (17 fichiers) |
| `npm run typecheck` / `npm run build` | OK |

**Risque résiduel (hors périmètre).** `services/queue.ts` et `services/supervision.ts` comparent encore des timestamps naïfs à `date_trunc('day', NOW())`, donc au fuseau de SESSION. En production la session est normalement en UTC et le comportement est correct ; une session PostgreSQL non-UTC décalerait les compteurs « du jour » autour de minuit. Les tests sont désormais figés, mais un correctif serveur dédié reste souhaitable (même conversion UTC naïve que `followUps`, `kpis` et `dueTodayCondition`).

---

## 7. Fichiers touchés

- `src/pages/TodayPage.tsx`
- `src/pages/phoning/AgentWorkspacePage.tsx`
- `src/pages/phoning/LeadCard.tsx`
- `src/pages/ContactsPage.tsx`
- `src/components/contacts/ProspectDrawer.tsx` *(ajout de l'action Appeler ; réservé explicitement pour cette vague)*
- `src/components/layout/Sidebar.tsx` *(badge N1 uniquement)*
- `tests/agent-workspace/focus-agent.test.ts` *(nouveau)*
- `docs/v3-focus-agent.md` *(ce document)*

Correctif de clôture du 25/10/2026 (voir §5 et §6) :

- `server/routes/contacts.ts` — `dueTodayCondition` (étapes terminales, affaire close, borne UTC naïve) ;
- `server/services/followUps.ts` — `rdv_programme` exclu, définition mise à jour ;
- `server/utils/today.ts` — `rdv_programme` exclu des leads chauds ;
- `src/pages/ContactsPage.tsx` — retrait du filtre de défense et de la fenêtre 500 lignes ;
- `tests/agent-workspace/follow-ups-unification.test.ts` — horloge figée + fixture RDV programmé ;
- `tests/api/admin-agent-workspace.test.ts` — horloge figée ;
- `tests/contacts/contacts.export.test.ts` — preuve d'exclusion serveur (liste + export) ;
- `tests/agent-workspace/focus-agent.test.ts` — assertions UI alignées sur la délégation serveur ;
- `tests/queue/queue.service.test.ts`, `tests/supervision/live.routes.test.ts` et `tests/e2e/admin-live.spec.ts` — horloge figée (échecs horaires pré-existants des passes complètes, aucune assertion modifiée).

Non modifiés : `src/pages/academy/**`, pages admin, `src/lib/permissions.ts`, `src/lib/api.ts`, `src/components/layout/Header.tsx`, migrations, `.env`. Aucun commit, push ni déploiement.
