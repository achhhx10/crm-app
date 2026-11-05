# Formation V2 — architecture, exploitation et limites

**État au 2026-10-25** : académie V2 livrée de bout en bout (schéma, import,
service, API, UI agent, console admin, gate à 10 barrières). Les trois locales
du pack sont importées en **`draft`** ; le programme historique `crm-n1` reste
**`published`** et les **3 certifications N1 actives sont intactes**. Aucune
publication n'a été faite en local.

> Ce document est la vue d'ensemble. Les détails par domaine restent dans
> `docs/training-v2-schema.md`, `docs/training-v2-import.md` et
> `docs/training-v2-gate.md`. La recette chiffrée est dans
> `docs/training-v2-recette.md`.

## 1. Deux académies, une seule vérité

| | Académie legacy | Académie V2 (pack) |
|---|---|---|
| Programme | `crm-n1` (`fr`, `fr-v1`, `published`) | `prospection-academy` (`fr-CH`, `fr-FR`, `de-DE`, `1.0.0`, `draft`) |
| Contenu | 7 modules / 48 blocs / 7 quiz / 42 questions | 10 modules / 33 blocs (32 + atelier KPI) / 10 quiz / 100 QCM par locale |
| Preuve d'activation | certification N1 (`legacy`, `assessment`, `admin_override`) | 10 barrières cumulatives (voir §6) |
| Règle effective | tant qu'aucun programme V2 n'est publié pour la locale de l'agent | dès qu'un programme V2 est publié pour cette locale |

Le gate choisit le mode **à chaque tentative** (`legacy` ou `v2`). Tant
qu'aucun programme V2 n'est publié pour la locale, le **mode legacy** s'applique :
le simple import ne coupe donc pas les agents en activité. La **publication**,
elle, est un acte explicite qui révoque les N1 actives **de la locale publiée**
et bascule cette locale sur les 10 barrières (voir §5.2, D36 et D39).

## 2. Architecture

```
server/db/migrations/0028_training_v2_schema.sql      socle additif (12 tables, dont training_programs ; program_id nullable)
server/db/migrations/0029_training_v2_seed_legacy.sql backfill crm-n1, NOT NULL, unicité par programme
server/db/schema/training.ts                           schéma Drizzle (source de vérité TypeScript)
server/services/trainingV2.ts                          service V2 (catalogue, passage, revue, publication)
server/services/training.ts                            gate legacy + gate V2 (evaluateTrainingGateV2)
server/middleware/trainingGate.ts                      traduction 403/503 + audit + repli legacy
server/routes/trainingV2.ts                            routes agent / admin / manager
scripts/import-academy-pack.mjs                        import idempotent du pack (sans .env)
src/pages/academy/*                                    UI agent (V2 + repli LegacyAcademyPage)
src/components/admin/TrainingReviewConsole.tsx         console admin (revue, marchés, publication)
src/lib/api.ts                                         contrats front (trainingV2/adminTrainingV2/managerTraining)
```

Le contenu pédagogique **ne vit pas dans une migration** : les migrations sont
immuables (checksum), le contenu doit évoluer par `scripts/import-academy-pack.mjs`
et par des versions de programme. `server/services/trainingContent.ts` continue
d'appliquer le catalogue legacy à `crm-n1` au démarrage (`fr-v1`, 7/48/7/42).

## 3. Modèle de données

```
training_programs (key, locale) UNIQUE
  ├─ training_modules (program_id, key) UNIQUE
  │    ├─ training_lessons (program_id, key) UNIQUE
  │    ├─ training_quizzes (program_id, key) UNIQUE
  │    │    ├─ kind='module' → module_id NOT NULL, un seul par module
  │    │    └─ kind='final'  → module_id NULL, variant A|B
  │    ├─ training_questions (program_id, key) UNIQUE
  │    ├─ training_open_answers (module_id, key) UNIQUE
  │    ├─ training_decision_cases (module_id, key) UNIQUE
  │    └─ training_simulations (module_id, key) UNIQUE
  ├─ training_exam_variants (program_id, variant) UNIQUE
  ├─ training_review_queue
  ├─ training_agent_approvals (user_id, program_id) UNIQUE
  └─ training_publications (program_id, locale, version) UNIQUE
```

Tables transverses : `training_attempts` (quiz **ou** production humaine),
`training_scoring_keys` (**server-only**), `training_market_approvals`
(`market`, `locale`), `training_language_qualifications`,
`training_competency_map`.

**Server-only, jamais projeté vers l'agent** : `training_scoring_keys`,
`training_modules.source_path/checksum`, `training_programs.source_manifest`,
les colonnes de décision de la revue et des marchés, et
`training_exam_variants.composition`. Les tables de contenu du pack gardent des
colonnes de correction **inertes** (`correct_index = 0`, `explanation = ''`,
`rationale = ''`) : même une fuite de ces colonnes ne restitue pas un corrigé.

## 4. Import du pack

```bash
# 1) Vérification sans base (intégrité + schémas + volumes)
node scripts/import-academy-pack.mjs \
  --zip /Users/devops/Desktop/prospection-academy-v1.0.0.zip \
  --locale all --dry-run

# 2) Import réel des trois locales (transaction par locale)
node scripts/import-academy-pack.mjs \
  --zip /Users/devops/Desktop/prospection-academy-v1.0.0.zip \
  --locale all \
  --database "postgresql://postgres:postgres@localhost:5433/crm"
```

- `--locale` : `fr-FR`, `fr-CH`, `de-DE` ou `all`.
- `--database` obligatoire hors `--dry-run` ; le script **ne lit jamais `.env`**.
- Le zip est extrait hors dépôt puis supprimé (sauf `--keep-temp`).
- Un rejeu est idempotent : aucun doublon sur `(program_id, key)`,
  `(module_id, key)`, `(market, locale)` ni `(key, locale)`.

### Volumes par locale (état local vérifié)

| Élément | Volume |
|---|---:|
| Programmes `prospection-academy` | 1 (`draft`) |
| Modules de cours M00 → M09 | 10 |
| Leçons officielles | 32 |
| Atelier KPI (`M08-KPI-WORKSHOP`, hors décompte) | 1 |
| Quiz de module (`draw_count = 5`) | 10 |
| Banque QCM | 100 |
| Réponses ouvertes | 30 |
| Cas décisionnels | 24 |
| Simulations | 12 |
| Variantes d'examen (`FINAL-A`, `FINAL-B`) | 2 |
| Clés de correction (`training_scoring_keys`) | 78 |
| File de revue | 27 |
| Approbation marché du programme | 1 (`needs_review`) |

Composition des examens (A et B) : **14 QCM, 2 ouvertes, 2 décisions,
2 simulations**, seuil 90 %, durée 40 min.

L'import ne publie rien : `training_programs.status = 'draft'` et tous les
contenus naissent `is_published = FALSE`.

## 5. Revue et publication

### 5.1 Revue

- 27 entrées par locale : **17 revues du pack + 10 revues de module**, toutes
  `pending`. Le vocabulaire SQL ne possède pas de valeur « claim » : les 17
  entrées `review_queue.json` sont enregistrées en `item_type = 'quiz'` avec la
  référence `REVIEW-*` et le détail dans `decision_notes`.
- Décision admin : `POST /api/admin/training/v2/review/:id/decision`
  (`approve` | `reject`) → `approved`/`rejected`, `decided_at` obligatoire,
  `reviewer_id` et notes, audit `training_review_decision`.
- Une revue `rejected` **bloque** la publication ; elle ne se contourne pas.

### 5.2 Publication (action manuelle)

`POST /api/admin/training/v2/publications` avec
`{ programId, confirm: true, reason: "..." }`.

Contrôles, dans l'ordre :

1. `confirm !== true` → **400 `confirm_required`**.
2. motif < 3 caractères → **400 `reason_required`**.
3. blocages → **409 `publication_blocked`** avec la liste `blockers` :
   - revue vide (`review_queue_empty`), en attente (`review_pending`) ou
     rejetée (`review_rejected`) ;
   - marché inconnu (`market_unknown`), absent (`market_approval_missing`) ou
     non approuvé (`market_not_approved`) ;
   - contenu incomplet (`content_empty`, `content_lessons_missing`,
     `content_quiz_missing`, `content_exam_missing`, `content_open_missing`,
     `content_decision_missing`, `content_simulation_missing`,
     `content_scoring_missing`) ;
   - programme déjà publié (`already_published`) ou archivé (`archived`).

Si tout est réuni, la publication est **une transaction** :

- l'éventuel programme déjà publié pour la même locale passe `archived` ;
- tous les contenus du programme passent `is_published = TRUE` : **modules**
  (hors modules archivés `is_archived = TRUE`), **leçons** (celles des modules
  non archivés), quiz, réponses ouvertes, cas décisionnels, simulations et
  variantes d'examen ;
- le programme passe `published` ;
- un instantané immuable est écrit dans `training_publications` (locale,
  version, statut des marchés, auteur, date, motif) ;
- **seules les certifications N1 actives de la locale publiée sont révoquées**
  avec `revoke_reason = 'program_replaced'`.

Cette dernière étape est la **réinitialisation à la publication** pour la
locale concernée : aucun agent de cette locale n'hérite de la N1 historique ;
chacun doit repasser le parcours et les 10 barrières du pack. **Les autres
locales restent intactes** : publier `fr-CH` ne révoque ni `fr-FR` ni `de-DE`.

Mapping pays → locale effective utilisé pour compter et révoquer :

| Pays | Locale effective |
|---|---|
| `FR` | `fr-FR` |
| `DE` | `de-DE` |
| `CH` | `fr-CH`, avec repli `de-DE` si l'agent est qualifié `de-DE` et non qualifié `fr-CH` |
| autre | `fr-CH` (défaut historique) |

`GET /api/admin/training/v2/publications/impact?programId=` renvoie
`{ locale, agentsAffected }` **avant confirmation** ; la réponse de
`POST /publications` porte le même `impact`. `agentsAffected` compte les agents
distincts dont une N1 active sera révoquée.

Cette réinitialisation n'a lieu **que** lors d'une publication explicitement
confirmée par un admin — jamais à l'import, jamais automatiquement.

**Portée exacte de la révocation (D39).** Le périmètre est celui de la
**locale effective de l'agent**, pas de la locale du cookie ni du pays brut :
`FR` → `fr-FR`, `DE` → `de-DE`, `CH` → `fr-CH` avec repli `de-DE` pour un
agent qualifié `de-DE` et non qualifié `fr-CH`, tout autre pays → `fr-CH`
(défaut historique). Publier `fr-CH` ne révoque donc aucune N1 `fr-FR` ou
`de-DE` ; une locale sans programme V2 publié continue d'utiliser l'accès
legacy `crm-n1` (voir §6.2). C'est le même mapping que le gate et que le
calcul d'impact (dupliqué volontairement, sans dépendance croisée) : une
divergence révoquerait une N1 que le gate considère comme relevant d'une autre
locale.

> **Écart connu (UI).** La console `/admin/formation` affiche encore
> l'avertissement global « toutes les certifications N1 actives sont
> révoquées » et ne consomme pas encore `impact`. Le serveur applique bien la
> révocation ciblée par locale ; l'avertissement est plus large que l'effet
> réel et doit être aligné dans un lot UI ultérieur. Ne pas se fier au texte
> de la modale pour déduire le périmètre.

`POST /api/admin/training/v2/publications/:id/unpublish` archive le programme
et repasse **ses modules, ses leçons** et le reste de ses contenus (quiz,
réponses ouvertes, cas décisionnels, simulations, variantes d'examen) à
`is_published = FALSE`. La symétrie est volontaire : `getCatalog` (catalogue
legacy) lit `is_published` sans filtrer par programme ; laisser les
modules/leçons à `TRUE` polluerait le repli legacy. **La dépublication ne
restaure pas les certifications révoquées** : une nouvelle publication ou une
dérogation admin reste nécessaire.

## 6. Gate d'activation

Source de vérité : `evaluateTrainingGateV2` (`server/services/training.ts`).
Le middleware ne fait que traduire la décision (403 structuré, 503 si le
contrôle est indisponible, audit `phoning_blocked`).

### 6.1 Les 10 barrières

1. `program_published` — programme publié pour la locale de l'agent.
2. `critical_competencies` — chaque compétence `is_critical` a une réponse
   correcte dans une tentative réussie.
3. `modules_completed` — toutes les leçons publiées des modules requis.
4. `quizzes_passed` — chaque quiz de module requis réussi à son seuil.
5. `final_exams` — **FINAL-A et FINAL-B** réussis (90 %) et relus.
6. `simulations` — **2 simulations distinctes** notées par un humain,
   `passed = TRUE`, score ≥ 85 %.
7. `agent_approval` — approbation nominative (agent, programme).
8. `language_qualified` — qualification de langue pour la locale.
9. `market_approved` — marché du programme approuvé.
10. `certification_valid` — dernière N1 active, non révoquée, non expirée.

Avec un `contactId`, une 11e barrière `prospect_eligible` s'ajoute (DNC,
archivé, fusionné, déjà signé/perdu, hors périmètre, cooldown). Elle n'est
**jamais** mise en cache.

### 6.2 Repli legacy et nuance de lecture

- Tant qu'aucun programme V2 n'est publié pour la locale, le gate applique la
  certification N1 historique. Si la locale n'a **aucun programme**, la
  décision est calculée sur le programme legacy publié `crm-n1`
  (`programKey: 'crm-n1'`, barrières V2 inapplicables en `legacy_mode`) :
  les agents `fr-FR`/`de-DE` conservent leur accès. Si un programme existe
  mais reste `draft`, `evaluateTrainingGateV2` renvoie
  `no_published_program` et le middleware assure le repli N1.
- L'état legacy opérant reste `GET /api/training/me → status.canCall`. Les
  écrans agent utilisent `canCall`.
- Cache : TTL 5 s, invalidé par une empreinte qui couvre certifications,
  tentatives/relectures, progression, approbations, langue, marchés,
  programme et publications.

### 6.3 Routes gardées

`GET /api/queue/next`, `POST /api/queue/:id/claim`,
`POST /api/calls/sessions/start`, `POST /api/calls`. Refus = 403
`training_required` + `barriers`, **aucune écriture** hors audit.

## 7. API et écrans

### Agent — `/api/training/v2`

`GET /catalog`, `GET /modules/:key`, `POST /lessons/:id/progress`,
`POST /quizzes/:id/start|attempt`, `POST /attempts/:id/submit`,
`POST /open-answers/:id/attempt`, `POST /decision-cases/:id/attempt`,
`POST /simulations/:id/attempt`, `GET /exams/:variantId`,
`POST /exams/:variantId/start|attempt`, `POST /exam-attempts/:id/submit`,
`GET /me`.

Aucune réponse de passation n'expose un corrigé : les champs
`correct_index`, `rubric`, `expected_points`, `scoring_strategy`, `answer_key`
et `rationale` sont absents des projections. Le débriefing post-soumission
(`correctIndex`, `explanation`) est la seule restitution autorisée.

### Admin — `/api/admin/training/v2`

`GET /programs`, `GET /programs/:id`, `GET /publications`,
`GET /publications/impact?programId=`, `GET /attempts/pending`, `GET /markets`,
`GET /review`, `POST /review/:id/decision`, `POST /attempts/:id/grade`,
`POST /publications`, `POST /publications/:id/unpublish`,
`POST /markets/:market/approval`, `GET /stats`.

Console : `/admin/formation` (onglet V2) — programmes, volumes, file de revue,
matrice des 9 couples marché × locale, blocages de publication, marchés,
tentatives à noter. L'onglet N1 historique reste disponible pour certifier ou
révoquer.

### Manager — `/api/manager/training`

`GET /agents`, `POST /agents/:id/approval`,
`POST /agents/:id/language`, bornés au périmètre département + pays.

## 8. Rollback

Point de restauration : `~/Desktop/CRM-V2.3-backups/2026-10-24-formation/`.
La procédure complète et testée est dans **`ROLLBACK.md`** (même dossier) ;
ne pas improviser un `pg_restore` sans son garde-fou d'hôte.

| Artefact | État contenu | Usage |
|---|---|---|
| `crm_pre_academy.dump` | 0027, 7/48/7/42, N1 actives, `fr-v1` | retour complet **avant** académie |
| `crm_pre_multilocale.dump` | 0029 + `crm-n1` + `fr-CH` seulement | annuler `fr-FR`/`de-DE` en gardant le schéma V2 |
| `sources-pre-academy.tar.gz` | sources au HEAD `db130d6` | annuler les fichiers du lot |

Procédure recommandée (base locale uniquement) :

```bash
BK="$HOME/Desktop/CRM-V2.3-backups/2026-10-24-formation"
export PATH="/Applications/Postgres.app/Contents/Versions/16/bin:$PATH"

# 0) Intégrité + garde-fou d'hôte
cd "$BK" && shasum -a 256 -c SHA256SUMS
psql -h 127.0.0.1 -p 5433 -U postgres -d crm -tAc \
  "select coalesce(host(inet_server_addr()),'local'), current_database();"  # local|crm

# 1) Arrêter le serveur (port 3002) et vérifier 0 connexion applicative
# 2) Sauvegarde de sécurité de l'état courant
pg_dump -h 127.0.0.1 -p 5433 -U postgres -d crm -Fc \
  -f "$BK/crm_avant_rollback.dump"

# 3) Retour strictement identique (le --clean ne supprime pas les objets post-dump)
dropdb -h 127.0.0.1 -p 5433 -U postgres --if-exists crm
createdb -h 127.0.0.1 -p 5433 -U postgres -T template0 -E UTF8 crm
pg_restore --no-owner --no-privileges -h 127.0.0.1 -p 5433 -U postgres -d crm \
  "$BK/crm_pre_academy.dump"
```

Contrôles post-restore : `0027_module_statuses`, 7 modules / 48 leçons / 7 quiz /
42 questions, 3 certifications actives, `fr-v1`, 60 tables. Le détail est dans
`ROLLBACK.md` §4.

> Le dump ne contient **que** la base locale. Ne jamais lancer `pg_restore` sur
> une URL distante ou de production.

## 9. Limites connues

1. **`de-CH` et `it-CH` absents.** Le pack ne fournit que `fr-FR`, `fr-CH` et
   `de-DE`. La Suisse alémanique et italienne n'ont donc aucun contenu dédié ;
   D26 (CH FR/DE/IT) n'est pas couvert par le pack.
2. **`fr-CH` partiellement localisé (~32 %).** Le reste du contenu suisse
   romand est du français de France adapté ; une relecture native est requise
   avant publication.
3. **11 modules dont `FINAL`.** Le curriculum déclare M00 → M09 **+ FINAL**.
   L'import crée 10 modules de cours et 2 variantes d'examen (`FINAL-A`,
   `FINAL-B`) : `FINAL` n'est jamais un module de cours.
4. **Atelier KPI hors décompte.** `M08/KPI_WORKSHOP.md` est rattaché à M08
   comme 33e bloc (`kind = exercise`, `order_index = 99`, 0 min) ; les compteurs
   « 32 leçons » doivent exclure la clé `M08-KPI-WORKSHOP`.
5. **Pack `review_required`.** `reviewed_at = null`, `status =
   review_required`, 12 règles légales et 27 revues par locale non traitées.
   Aucune approbation automatique ; la publication restera bloquée tant que la
   revue et les marchés ne sont pas approuvés manuellement.
6. **État local volontairement non publié.** Les 3 programmes sont `draft` ;
   aucune révocation N1 n'a été prononcée. La publication est une action
   manuelle de l'admin.
7. **Nuance `/api/training/status`.** En l'absence de pack publié, la vue des
   barrières V2 renvoie `allowed: false` ; l'accès réel est décidé par le
   middleware en mode legacy (`canCall`). Ne pas utiliser `allowed` seul pour
   conclure qu'un agent est bloqué.
8. **Attribution des simulations.** Le pack ne porte pas de `module_id` pour
   les 12 simulations : elles sont rattachées à M09 (module d'intégration).
   Décision d'intégration documentée, à valider par le métier.
9. **Avertissement de publication encore global (UI).** La modale de
   publication de `/admin/formation` annonce la révocation de **toutes** les N1
   actives, alors que le serveur ne révoque que la locale effective du
   programme (D39). L'écart est cosmétique côté données — le serveur reste la
   source de vérité — mais trompeur pour l'admin ; il est suivi comme dette UI.

## 10. Tests et recette

- `tests/db/training-v2.migration.test.ts` — 0028/0029, backfill, unicité par
  programme, idempotence.
- `tests/training/training-v2.api.test.ts` — catalogue, passage, projections
  sans corrigé, revue, marchés, publication, dépublication.
- `tests/training/training-v2.gate.test.ts` — 10 barrières, chaque barrière
  bloque seule, prospect, cache, audit, `canCloseDeal`.
- `tests/academy/academy-v2.ui.test.ts` et `tests/training/training.admin.test.ts`
  — UI agent et console admin.
- `docs/training-v2-recette.md` — résultats chiffrés de la recette locale C8
  (serveur réel sur 3002, aucune publication).
