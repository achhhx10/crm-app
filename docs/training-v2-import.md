# Import du pack Prospection Academy 1.0.0 (Formation V2)

> **Statut** : import **réel effectué sur les trois locales** (`fr-CH`,
> `fr-FR`, `de-DE`) dans la base locale. Les trois programmes sont en `draft`.
> Aucune publication, aucune révocation N1, aucune suppression de l'ancien
> contenu. La vérification chiffrée est dans `docs/training-v2-recette.md`.

## Commande

```bash
# Vérification complète sans base (intégrité + schémas + volumes)
node scripts/import-academy-pack.mjs \
  --zip /Users/devops/Desktop/prospection-academy-v1.0.0.zip \
  --locale fr-CH --dry-run

# Import réel (transaction par locale)
node scripts/import-academy-pack.mjs \
  --zip /Users/devops/Desktop/prospection-academy-v1.0.0.zip \
  --locale fr-CH \
  --database "postgresql://postgres:postgres@localhost:5433/crm"
```

- `--locale` accepte `fr-FR`, `fr-CH`, `de-DE` ou `all`.
- `--database` est obligatoire hors `--dry-run`. Le script ne lit JAMAIS `.env`.
- Le zip est extrait hors dépôt dans
  `<tmp>/opencode/academy-import/run-*` puis supprimé (sauf `--keep-temp`).

## Intégrité du manifest

| Contrôle | Résultat |
|---|---|
| Entrées `manifest.files` | 323 (dont `manifest.json`) |
| Fichiers extraits | 323 |
| SHA-256 + taille recalculés | 322 fichiers comparés, **0 écart** |
| `manifest.json` auto-référent | SHA calculé : `226a9563…0693a76` (le pack stocke `null`, documenté) |
| Fichiers non déclarés / manquants | 0 / 0 |
| SHA-256 global de l'archive | `24e30ac4e622f37ac7fd9781449540ad00fc944cb05a0b5764ccde1c42229907` |

Le manifeste déclare `reviewed_at: null` et `status: review_required` : le pack
est **importable mais non revu**. Ces valeurs sont conservées dans
`training_programs.source_manifest`, sans les transformer en approbation.

## Volumes

Chaque locale produit exactement les mêmes volumes :

| Élément | Par locale | En base (× 3 locales) |
|---|---:|---:|
| Programmes (`prospection-academy`) | 1 | 3 (`draft`, marchés CH/FR/DE) |
| Modules M00 → M09 | 10 | 30 |
| Leçons officielles | 32 | 96 |
| Atelier KPI (hors décompte officiel) | 1 | 3 |
| Quiz de module (`draw_count = 5`) | 10 | 30 |
| Banque QCM | 100 (10/module) | 300 |
| Réponses ouvertes | 30 | 90 |
| Cas décisionnels | 24 | 72 |
| Simulations | 12 | 36 |
| Variantes d'examen (`FINAL-A`, `FINAL-B`) | 2 | 6 |
| Clés de correction (`training_scoring_keys`) | 78 | 234 |
| File de revue (`training_review_queue`) | 27 (17 pack + 10 modules) | 81 |
| Approbations marché (`training_market_approvals`) | 1 (`needs_review`) | 3 couples (CH/fr-CH, FR/fr-FR, DE/de-DE) |
| Compétences → capacités | 23 lignes (16 compétences) | 23 (référentiel partagé) |

Composition des examens (identique A/B) : **14 QCM, 2 ouvertes, 2 décisions,
2 simulations**, `passing_score = 90` (seuil théorie du pack), durée 40 min.

## Décisions d'intégration

1. **Programme** : clé `prospection-academy`, version `1.0.0`, locale = celle
   importée, marché `CH`/`FR`/`DE`, statut **`draft`**. `source_manifest`
   contient `name`, `version`, `sha256` de l'archive, `reviewed_at`, statut,
   locales, marchés et statut légal — pas la liste des 323 fichiers.
2. **Aucune publication** : `training_modules`, `training_lessons`,
   `training_quizzes`, `training_open_answers`, `training_decision_cases`,
   `training_simulations` et `training_exam_variants` sont importés avec
   `is_published = FALSE`. La bascule est réservée à C6.
3. **Module `FINAL`** : jamais créé comme module de cours ; `FINAL-A` et
   `FINAL-B` vont dans `training_exam_variants`.
4. **Atelier KPI** : `M08/KPI_WORKSHOP.md` + `kpi_practice.json` rattachés au
   module existant **M08** sous forme d'une leçon `M08-KPI-WORKSHOP`
   (`kind = exercise`, `order_index = 99`, `duration_minutes = 0`). C'est un
   **33e bloc**, explicitement hors décompte des 32 leçons officielles ; aucun
   12e module n'est créé.
5. **Simulations** : le pack ne porte pas de `module_id`. Les 12 mises en
   situation intégratives sont rattachées à **M09** (module d'intégration).
6. **File de revue** : le vocabulaire SQL (`quiz|open|decision|simulation|final`)
   n'a pas de valeur « claim ». Les 17 entrées de `review_queue.json` sont donc
   enregistrées en `item_type = 'quiz'`, `item_ref = REVIEW-*`, avec le détail
   (scope, source, question, owner, blocking) dans `decision_notes`. Les
   10 entrées de module utilisent `item_ref = 'module:Mxx'`.
7. **Compétences → capacités** : `competencies.json` ne fournit pas de
   capability. Le mapping explicite ci-dessous est appliqué ; `is_critical`
   reprend `competencies[].critical`.

| Compétence | Capacités | Critique |
|---|---|---|
| C-LEGAL | `call`, `view_amounts` | oui |
| C-STOP | `call` | oui |
| C-DATA | `call`, `view_amounts` | oui |
| C-HONEST | `call`, `book_meeting` | oui |
| C-WEB, C-PREP, C-OPEN | `call` | non |
| C-INTEGRATE | `call`, `close_deal` | non |
| C-LISTEN, C-DISCOVERY | `call`, `book_meeting` | non |
| C-QUALIFY, C-BOOK | `book_meeting` | non |
| C-OBJECTION | `close_deal` | non |
| C-CRM | `close_deal`, `view_amounts` | non |
| C-KPI, C-FEEDBACK | `view_amounts` | non |

## Corrigés et données sensibles

`answer_key.json`, `simulation_rubrics.json` et les champs
`scoring_strategy`, `is_critical`, `recommended_dialogue`, `why_it_works`,
`red_flags`, `bad_dialogue_with_commentary` sont écrits **uniquement** dans
`training_scoring_keys` :

- `quiz` : une clé par quiz de module, `payload.answers` indexé par `Q-Mxx-xxx` ;
- `open` : une clé par réponse ouverte (rubric + modèle) ;
- `decision` : une clé par cas (`correct_option_id`, `correct_index`, rationale) ;
- `simulation` : une clé par simulation (scénario complet + rubrique) ;
- `final` : une clé par variante (corrigés des 18 questions + 2 rubriques).

Dans les tables lisibles par l'agent, les colonnes de correction sont **inertes** :
`training_questions.correct_index = 0`, `explanation = ''` ;
`training_decision_cases.correct_index = 0`, `rationale = ''`. Les vraies
valeurs ne sont pas écrites dans ces tables. Le futur service de passage devra
lire `training_scoring_keys` pour corriger le contenu du pack.

### Fichiers jamais exposés au client

- `manifest.json`, `certification_policy.json`, `review_queue.json`,
  `legal_matrix.json`, `source_traceability.json`, `qa/`, `schemas/` ;
- pour chaque locale : `assessments/<locale>/answer_key.json`,
  `assessments/<locale>/simulation_rubrics.json`,
  `assessments/<locale>/exams.json`.

## Marchés et revue

- `training_market_approvals` : `CH/fr-CH`, `FR/fr-FR`, `DE/de-DE`, toutes en
  `needs_review`. `legal_matrix.json` contient 12 règles (4 FR, 4 CH, 4 DE),
  toutes `needs_review` ; leurs identifiants sont dans `evidence`. **Aucune
  approbation automatique.**
- `training_review_queue` : 27 lignes `pending` par locale (17 revues du pack
  + 10 modules), soit 81 au total.

## Idempotence (prouvée)

Deuxième import `fr-CH` sur la même base :

```
fr-CH: OK — 10 modules, 32 leçons, 1 atelier KPI, 10 quiz, 100 QCM,
30 ouvertes, 24 décisions, 12 simulations, 2 examens, 78 clés de correction,
0 revues créées (27 déjà présentes), 0 marchés créés.
```

Comptages SQL après rejeu : 10 modules / 33 leçons (32 + KPI) / 10 quiz /
100 questions / 30 ouvertes / 24 décisions / 12 simulations / 2 examens /
78 scoring keys / 27 revues. Aucun doublon sur `(program_id, key)`,
`(module_id, key)`, `(market, locale)` ni `(key, locale)`.

Le même UPSERT par clés est utilisé pour `fr-FR` et `de-DE` ; l'état local
après import des trois locales est de 30 modules / 99 blocs (96 + 3 KPI) /
30 quiz / 300 QCM / 90 ouvertes / 72 décisions / 36 simulations / 6 examens /
234 scoring keys / 81 revues, sans doublon.

## Ancien contenu (Part A)

Le service `server/services/trainingContent.ts` applique désormais le catalogue
legacy au programme `crm-n1` (`fr`, `fr-v1`) avec les contraintes
`(program_id, key)` et `(program_id, module_id)`. Vérifié en base après
démarrage réel du serveur :

- programme `crm-n1` toujours `published` ;
- **7 modules / 48 leçons / 7 quiz / 42 questions** inchangés ;
- `content_version = fr-v1` ;
- certifications N1 non touchées (aucune révocation).

Le `draw_count` des quiz legacy est fixé à leur nombre de questions (6) pour
conserver le comportement « toutes les questions » ; aucun contenu n'est
supprimé.

## Tests exécutés

| Test | Résultat |
|---|---|
| `npm run typecheck` | OK |
| `npx tsx server/index.ts` + `GET /api/health` | HTTP 200, contenu `fr-v1` appliqué (7/48/7/42) |
| `--dry-run` `fr-FR`, `fr-CH`, `de-DE` | 323 fichiers vérifiés, schémas OK, volumes 10/32/100/30/24/12/2 |
| Zip altéré (test négatif) | refus immédiat : taille + SHA-256 de `CHANGELOG.md`, exit 1, aucune connexion DB |
| Import réel `fr-CH` + SQL | volumes conformes (voir tableau) |
| Import réel `fr-FR` et `de-DE` | volumes conformes (10 modules / 33 blocs / 100 QCM / 30 ouvertes / 24 décisions / 12 simulations / 2 examens / 78 clés) |
| Rejeu `fr-CH` | 0 doublon, 0 revue/marché recréés |
| `npx vitest run tests/db/training-v2.migration.test.ts` | 2/2 verts |
| `npx vitest run tests/training` | 148/148 verts (C8) |

## Écarts et risques restants

1. **Locales suisses incomplètes** : le pack ne fournit pas `de-CH` ni
   `it-CH` ; `fr-CH` n'est localisé qu'à ~32 %. Une relecture native reste
   nécessaire.
2. **Pack non revu** : `reviewed_at = null`, `status = review_required` ;
   les 12 règles légales et les 27 revues par locale restent `pending` /
   `needs_review`. La publication ne doit pas les considérer comme approuvées.
3. **Service de passage** : il lit désormais les corrigés dans
   `training_scoring_keys` (C4) et les tables de contenu du pack gardent des
   colonnes de correction inertes. Le débriefing post-soumission est la seule
   restitution autorisée.
4. **Mapping compétences → capacités** : décision d'intégration (le pack ne
   fournit pas ce champ), à faire valider par le métier.
5. **Simulations sans module_id** : rattachement M09 assumé et documenté.
6. **Atelier KPI** : 33e bloc de leçon par programme ; les compteurs qui
   supposent « 32 leçons » doivent filtrer les clés `Mxx-Lxx` ou exclure
   explicitement `M08-KPI-WORKSHOP`.
