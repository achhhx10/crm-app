# Recette Formation V2 — résultats C8 (2026-10-24)

**Périmètre** : tests complets, recette locale sans publication, documentation.
**Base** : `postgresql://postgres:postgres@localhost:5433/crm` (Postgres.app).
**Serveur** : local, port **3002**, arrêté après la recette.
**Interdits respectés** : aucun commit, push, deploy, aucun `.env` lu ou
modifié, migrations `0028/0029` non modifiées, aucune publication, aucune
révocation N1.

---

## 1. Partie A — suite complète

| Commande | Résultat | Détail |
|---|---|---|
| `npm run typecheck` | **OK** | `tsc --noEmit`, aucun diagnostic |
| `npm test` | **OK** | **72 fichiers / 885 tests** (dont les 10 tests de `pilotage` débloqués) |
| `npm run test:e2e` | **OK** | **14 fichiers / 125 tests** |
| `npm run build` | **OK** | build Vite + PWA (109 entrées précachées) |
| `npm run test:db` | **OK** | **2 fichiers / 22 tests** (migrations PGlite) |

### Régression corrigée

**`tests/regression/pilotage.test.ts`** — la fixture insérait un module et une
leçon sans `program_id`. Depuis la migration `0029`, la colonne est
`NOT NULL` : la suite échouait à l'initialisation
(`null value in column "program_id" of relation "training_modules"`).
Correction : la fixture récupère le programme legacy `crm-n1` (backfillé par
`0029`) et le rattache explicitement au module puis à la leçon. Aucun
comportement métier modifié, aucune couverture supprimée ; commentaire ajouté
dans le test. Résultat : 10/10 tests de ce fichier, suite complète verte.

Aucun test n'a été supprimé ni assoupli. Aucun contrat métier n'a été changé :
le seul contrat qui avait évolué est le schéma (`program_id` obligatoire),
pas une règle fonctionnelle.

---

## 2. Partie B — recette locale (38 vérifications)

Script de recette exécuté contre le serveur réel démarré sur `3002` avec
`DATABASE_URL` explicite (jamais `.env`) : **38/38 vérifications OK**.
Le serveur a été arrêté ensuite (port 3002 libre).

### 2.1 Programmes et volumes

| Vérification | Attendu | Mesuré |
|---|---|---|
| Programmes `prospection-academy` | 3 | **3** : `de-DE`, `fr-CH`, `fr-FR` |
| Statut | `draft` | **3 × `draft`** |
| Modules / locale | 10 | **10** |
| Leçons / locale | 32 officielles + 1 atelier KPI | **33** (dont 1 `KPI`) |
| Quiz / locale | 10 | **10** |
| QCM / locale | 100 | **100** |
| Réponses ouvertes / locale | 30 | **30** |
| Cas décisionnels / locale | 24 | **24** |
| Simulations / locale | 12 | **12** |
| Examens / locale | 2 (`FINAL-A`, `FINAL-B`) | **2** |
| Clés de correction / locale | 78 | **78** |
| Contenus publiés (`is_published`) | 0 | **0** (modules, leçons, quiz, examens) |
| Publications enregistrées | 0 | **0** |

### 2.2 Catalogue agent

| Vérification | Mesuré |
|---|---|
| `GET /api/training/v2/catalog` (agent) | **200**, `program: null`, `modules: []` |
| Fuite d'un programme draft | **aucune** (`prospection-academy` absent de la réponse) |
| Catalogue legacy `GET /api/training/catalog` | **200**, **7 modules** `crm-n1` |
| Modules du pack dans le legacy | **aucun** |

### 2.3 Console admin

| Vérification | Mesuré |
|---|---|
| Programmes listés | **3** `draft` (+ `crm-n1` publié) |
| `GET /api/admin/training/v2/review` | **81** entrées |
| Répartition | **27** par locale (`fr-CH`, `fr-FR`, `de-DE`) |
| Statuts de revue | **81 `pending`** (0 approuvée, 0 rejetée) |
| `GET /api/admin/training/v2/markets` | **3** approbations (1 par programme) |
| Couples marché/locale | `CH/fr-CH`, `FR/fr-FR`, `DE/de-DE` — **tous `needs_review`** |
| Matrice console | **3 × 3** (3 marchés × 3 locales) = 9 cellules ; 3 portent une approbation |
| `GET /api/admin/training/v2/stats` | `draft: 3`, `reviews.pending: 81`, `marketApprovals.needs_review: 3` |

### 2.4 Publication refusée

| Tentative | Résultat |
|---|---|
| `POST /publications` **sans `confirm`** (`fr-CH`) | **400 `confirm_required`** |
| `POST /publications` **avec `confirm: true`** | **409 `publication_blocked`** |
| Blocages renvoyés | **`review_pending`** + **`market_not_approved`** |
| Statut du programme après tentatives | **`draft`**, `publishedAt: null` |
| Publications enregistrées | **0** |
| Certifications actives après tentatives | **3** (aucune révocation) |

### 2.5 Gate legacy

| Agent | `/api/training/me → status` | `/api/queue/next` |
|---|---|---|
| Alice | `certified: true`, `canCall: true` | **204**, aucun 403 |
| Bob | `certified: true`, `canCall: true` | **204**, aucun 403 |
| Charlie | `certified: true`, `canCall: true` | **204**, aucun 403 |

Les 3 certifications N1 actives restent `admin_override` avec les capacités
`call`, `book_meeting`, `close_deal`, `view_amounts`.

Nuance attendue : `GET /api/training/status` (vue des barrières V2) renvoie
`allowed: false` et `program_published` en échec, car aucun pack n'est publié
pour `fr-CH`. Le middleware, lui, applique le **repli legacy** (`canCall`) —
c'est l'accès réel. Cette distinction est documentée dans
`docs/training-v2.md` §6.2.

### 2.6 Aucun corrigé exposé

| Vérification | Mesuré |
|---|---|
| Réponses agent scannées | **29** (catalog, me, status, modules legacy et V2, 3 agents) |
| Champs interdits trouvés (`correct_index`, `correctIndex`, `rubric`, `rationale`, `scoring_*`, `answer_key`, `expected_points`) | **0** |
| `training_questions` du pack avec corrigé en clair | **0** (`correct_index = 0`, `explanation = ''`) |
| `training_decision_cases` du pack avec corrigé en clair | **0** (`correct_index = 0`, `rationale = ''`) |

Le débriefing post-soumission (`correctIndex`, `explanation`) reste la seule
restitution prévue par le contrat ; il n'est jamais présent dans une lecture
de contenu.

---

## 3. Partie C — documentation livrée

| Fichier | Contenu |
|---|---|
| `docs/training-v2.md` (**nouveau**) | architecture, tables, import, revue, publication, gate, rollback, limites |
| `docs/v2.3/DECISION_REGISTER.md` | décisions **D32 → D38** + notes d'implémentation ; P05/P08/P09/P11 restent `PENDING` |
| `docs/operations.md` | section **19** : import, revue, publication et conséquences, dépublication, gate, rollback |
| `README.md` | parcours legacy + V2, commande d'import, conséquences de publication, liste documentaire |
| `docs/migrations.md` | section **7.4** : `0028`/`0029`, unicité par programme, compatibilité, rollback ; compteurs à jour |
| `docs/v2-recette.md` | lot **6**, migrations `0028/0029`, écrans 19–20, preuves et actions restantes |
| `docs/training-v2-import.md` | statut 3 locales, volumes consolidés, écarts à jour |
| `docs/training-v2-schema.md` | note de compatibilité corrigée (service legacy adapté) |
| `docs/training-v2-recette.md` (**ce fichier**) | résultats chiffrés et actions manuelles |

### Écarts explicitement documentés

- `de-CH` et `it-CH` **absents** du pack (seules `fr-FR`, `fr-CH`, `de-DE`) ;
- `fr-CH` **partiellement localisé (~32 %)** — relecture native requise ;
- **11 modules dont `FINAL`** dans le curriculum ; `FINAL-A/B` sont des
  variantes d'examen, pas un 12e module de cours ;
- **atelier KPI hors décompte** (33e bloc de M08, `order_index = 99`, 0 min) ;
- **pack `review_required`** (`reviewed_at = null`) : 12 règles légales et
  27 revues par locale non approuvées ;
- **nuance `/api/training/status`** vs repli legacy du middleware.

---

## 4. Ce qui est prêt

- Schéma V2 (`0028/0029`) appliqué et idempotent ; legacy backfillé sans perte
  (7 modules / 48 blocs / 7 quiz / 42 questions).
- Import des 3 locales opérationnel, idempotent, sans publication.
- Service et API V2 complets (agent, admin, manager), projections sans corrigé.
- UI agent (`/training`) et console admin (`/admin/formation`) livrées.
- Gate V2 à 10 barrières + barrière prospect, repli legacy vérifié.
- Suite complète verte : typecheck, 885 tests, 125 E2E, 22 tests DB, build.

## 5. Actions manuelles restantes avant publication

1. **Revue de contenu** : traiter les **81 entrées** (27 × 3) — décision
   `approve`/`reject` motivée dans la console. Aucune ne doit rester `pending`
   ni `rejected`.
2. **Approbation des marchés** : passer `CH/fr-CH`, `FR/fr-FR`, `DE/de-DE` de
   `needs_review` à `approved` avec preuve. Aucune approbation automatique.
3. **Validation juridique** : faire vérifier les 12 règles de
   `legal_matrix.json` (4 FR, 4 CH, 4 DE) et les conditions de campagne par
   marché.
4. **Relecture native** : `fr-CH` (~32 % localisé), `de-DE`, et décision sur
   l'absence de `de-CH` / `it-CH`. Relecture métier du mapping
   compétences → capacités (23 lignes, 16 compétences).
5. **Publication** (admin, manuelle) : `confirm=true` + motif. Elle révoque
   **uniquement les N1 de la locale publiée** (`program_replaced`) et bascule
   ses agents sur les 10 barrières. Les autres locales gardent leur N1 et leur
   accès legacy. Lire `GET /publications/impact?programId=` avant de confirmer.
6. **Après publication** : vérifier `training_programs.status = 'published'`,
   la ligne `training_publications`, la révocation des N1 de la locale et le
   mode `v2` du gate (`GET /api/training/status → allowed` selon les preuves
   de chaque agent). Les agents `fr-FR`/`de-DE` non publiés doivent rester
   autorisés via le repli `crm-n1`.
7. **Décisions métier ouvertes** : P05 (RDV qualifié), P08 (édition/rétention
   des messages), P09 (capacités certifiables), P11 (Analyse) restent
   `PENDING` — ne pas les trancher par le code.

---

## 6. Reproduire la recette

```bash
# 1) serveur local (jamais .env)
cd /Users/devops/Desktop/Projects/01-production/crm-app
DATABASE_URL="postgresql://postgres:postgres@localhost:5433/crm" \
PORT=3002 \
JWT_SECRET="<secret local ≥ 32 caractères>" \
NODE_ENV=development npx tsx server/index.ts

# 2) dans un autre terminal : script de recette (hors dépôt)
node /private/var/folders/.../opencode/c8-recette.mjs

# 3) arrêter le serveur
lsof -nP -t -iTCP:3002 -sTCP:LISTEN | xargs kill -TERM
```

Le script de recette n'est pas versionné (artefact de session) ; ses
vérifications sont résumées ci-dessus et rejouables par `curl` avec les
mêmes routes. La base locale reste dans l'état **non publié**.
