# G0 — Audit d'écart V2.3

**Date** : 23 octobre 2026
**Périmètre** : dépôt local `crm-app`, arbre V2 non commité.
**Nature** : lecture seule du code et de la documentation existante. Aucun
serveur, aucune base, aucun test lancé pour ce rapport.

## 1. Constat général

La V2 n'est pas une réécriture : le cœur métier (prospects, appels, pipeline,
fiches, formation, supervision) est présent. Les régressions sont
principalement de **navigation**, de **parcours quotidien admin** et de
**gouvernance** (certification, messagerie, rate limit).

Le dépôt est très sale : environ 71 fichiers modifiés et 46 non suivis. Aucun
commit de sauvegarde n'a été créé. Toute modification structurelle doit rester
locale et ne jamais être commitée sans validation.

## 2. Écarts par domaine

### 2.1 Navigation

| Constat | Preuve | Décision |
|---|---|---|
| `ADMIN_HOME_PATH = '/admin/pilotage'` | `src/lib/permissions.ts` | Doit devenir `/` (D03). |
| `NAV_MATRIX` admin = 9 entrées, sans Tableau de bord, Prospects, Import, Ventes, Production | `src/lib/permissions.ts` | Ajouter les pages canoniques P0 ; Ventes/Production en P1/P2. |
| `DashboardPage` existe et est admin, mais n'est pas dans la matrice | `src/pages/DashboardPage.tsx`, `src/routes/agent.tsx` | Ajouter « Tableau de bord » `/`. |
| `TodayPage` redirige les admins vers Pilotage | `src/pages/TodayPage.tsx` | Remplacer par une vraie Ma journée admin (D04). |
| Conformité = `/admin/pilotage?tab=conformite` | `src/lib/permissions.ts` | Double actif avec Pilotage ; sortir en route dédiée ou retirer du menu (D19). |
| `ActionsPanel` n'est importé nulle part | `src/components/bits/ActionsPanel.tsx` | Rebrancher sur le Dashboard (D03). |
| `api.dashboard.actions()` existe déjà | `server/routes/dashboardKpis.ts`, `src/lib/api.ts` | Aucun nouvel endpoint nécessaire. |

### 2.2 Tableau de bord / Ma journée

- Le Dashboard charge 9 appels API en parallèle, sans `actions`.
- `ActionsPanel` attend `items` et `thresholds` ; le serveur renvoie exactement
  cette forme.
- Le Dashboard n'affiche pas de titre `<h1>` (le Header le fournit).
- La Ma journée agent est riche (KPI, prochaines actions, briefs, raccourcis,
  objectif, file, RDV, demandes), mais aucune section n'est repliable.
- La Ma journée admin n'existe pas.

### 2.3 Prospects

- `ContactsPage` a une table de 7 colonnes : Prospect, Téléphone, Ville, Étape,
  Dernier appel, Prochaine action, Actions.
- Les champs V1 (activité, note Google, opportunité, site) sont dans le drawer,
  pas dans la ligne. Le score d'opportunité reste le tri par défaut sans être
  affiché.
- Le filtre « commercial » existe, avec « Tous les commerciaux », « File
  partagée » et les comptes. Il manque le libellé explicite « Non assignés ».
- L'affectation par sélection (`bulkAssign`) et par ville
  (`BulkAssignCitiesDialog`) existent déjà, avec aperçu et confirmation.
- Le serveur applique bien `ownershipCondition` : un agent ne voit que
  `assigned_to = lui`. Le filtre `assignedTo=unassigned` est serveur.
- Il manque la colonne « Agent assigné » et le libellé « Non assignés ».

### 2.4 Formation / certification

- Le schéma `training_certifications` ne porte ni capacités ni scope.
- Le serveur accepte `source = assessment | admin_override` ; l'UI envoie
  toujours `assessment` et n'expose pas la dérogation.
- Le gate de phoning est binaire : `certified` autorise tout, rien ne distingue
  `call`, `book_meeting` et `close_deal`.
- Aucun flag `can_close` n'existe sur `users`.
- La console Formation contient un bouton « Pilotage » circulaire.
- La révocation est motivée et auditée : à conserver.

### 2.5 Messagerie

- `chat_messages` n'a ni `edited_at`, ni `deleted_at`, ni `deleted_by`.
- Aucune route d'édition ou de suppression de message.
- Les canaux custom, les membres, le renommage et l'archivage existent déjà.
- Il manque la restauration d'un canal archivé et l'audit des mutations de
  canal.

### 2.6 Rate limit / 429

- `globalLimiter` = 300 / 15 min / IP, monté **avant** `express.json`, le
  statique, `/login` et les routes API.
- `/api/stream` est compté par le limiteur global.
- Le login consomme le budget global **et** le `loginLimiter` (20 / 15 min).
- `Retry-After` n'est pas explicitement exposé au front.
- Le slider Prévision appelle `setProbabilities` puis `load()` à chaque
  `onChange`, soit deux requêtes par pas.

### 2.7 UI

- « Voir en lecture seule » dans Supervision peut déborder.
- Le bloc « Mon compte » n'est pas centré en rail replié.
- Le bouton « Pilotage » dans Formation est inutile.
- Conformité peut être active en même temps que Pilotage.
- Le slider Prévision sature le serveur.

## 3. Risques

| Risque | Gravité | Mitigation |
|---|---|---|
| Modifier la navigation casse les tests de contrat | Moyenne | Mettre à jour `tests/unit/permissions.test.ts` et `tests/regression/navigation-routes.test.ts` dans le même lot. |
| La Ma journée admin duplique le Dashboard | Moyenne | Dashboard = global + actions ; Ma journée = tâches personnelles et raccourcis. |
| La certification partielle exige une migration | Haute | Migration additive, valeurs par défaut = certification complète pour l'existant. |
| La messagerie exige une migration | Haute | Migration additive `edited_at` / `deleted_at` / `deleted_by`, soft delete uniquement. |
| Le rate limit mal réglé bloque la recette | Haute | Exclure login/health/stream/statique du global ; conserver `loginLimiter` ; exposer `Retry-After`. |
| L'arbre est déjà très modifié | Haute | Aucun commit/push ; sauvegarde locale avant toute migration. |

## 4. Ordre d'exécution recommandé

1. **G0** : ce rapport + registre + wireframes.
2. **P0.1** : navigation, Dashboard, Ma journée admin.
3. **P0.2** : Prospects (colonne agent, filtre non assignés, libellés).
4. **P0.3** : rate limit + slider.
5. **P0.4** : correctifs UI.
6. **P0.5** : certification partielle (migration additive + UI + gate).
7. **P0.6** : messagerie (migration additive + API + UI).
8. **Tests** : typecheck, unitaires, e2e, build.

## 5. Conditions de sortie G0

- [x] Décisions D01–D23 écrites.
- [x] Écarts et risques identifiés.
- [x] Wireframes des écrans P0.
- [ ] Validation utilisateur des wireframes.
- [ ] Autorisation explicite de modifier le code.
