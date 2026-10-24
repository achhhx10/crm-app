# Formation V2 — schéma et migrations

État : migrations `0028_training_v2_schema` et `0029_training_v2_seed_legacy`
(2026-10-24). Les migrations `0013_training` et `0017_partial_certification`
sont **inchangées** (checksums immuables).

## 1. Pourquoi deux migrations

- `0028_training_v2_schema` : **additive**. Crée `training_programs`, les
  tables neuves et les colonnes V2 (`program_id` d'abord *nullable*). Aucune
  contrainte historique n'est retirée : une base migrée reste lisible par
  l'ancien code.
- `0029_training_v2_seed_legacy` : **backfill**. Crée le programme
  `crm-n1` / locale `fr` / version `fr-v1` / statut `published`, rattache
  toutes les lignes existantes, passe `program_id` en `NOT NULL`, puis
  remplace les unicité globales par des unicité **par programme**.

L'ordre est volontaire : on ne supprime `UNIQUE (key)` qu'après avoir rempli
`program_id`. Aucune table, colonne ou ligne n'est supprimée.

## 2. Modèle

```
training_programs (key, locale) UNIQUE
  ├─ training_modules (program_id, key) UNIQUE
  │    ├─ training_lessons (program_id, key) UNIQUE
  │    ├─ training_quizzes (program_id, key) UNIQUE
  │    │    ├─ kind='module' → module_id NOT NULL, un seul par module
  │    │    └─ kind='final'  → module_id NULL, variant A|B, un seul A et B
  │    ├─ training_questions (program_id, key) UNIQUE
  │    ├─ training_open_answers (module_id, key) UNIQUE
  │    ├─ training_decision_cases (module_id, key) UNIQUE
  │    └─ training_simulations (module_id, key) UNIQUE
  ├─ training_exam_variants (program_id, key) UNIQUE, (program_id, variant) UNIQUE
  ├─ training_review_queue
  ├─ training_agent_approvals (user_id, program_id) UNIQUE
  └─ training_publications (program_id, locale, version) UNIQUE

training_attempts ── quiz_id NULLABLE (QCM/examen) ou assessment_id (production)
training_scoring_keys (assessment_type, assessment_id) UNIQUE — SERVER-ONLY
training_market_approvals (market, locale) UNIQUE
training_language_qualifications (user_id, locale) UNIQUE
training_competency_map (competency_key, capability) PK
```

### Tables ajoutées (0028)

| Table | Rôle |
|---|---|
| `training_programs` | Unité de publication : une locale, une version, un statut. |
| `training_open_answers` | 30 réponses ouvertes par locale (énoncé + note max). |
| `training_decision_cases` | 24 cas décisionnels par locale (contexte, options, bonne décision). |
| `training_simulations` | 12 simulations par locale (scénario + note max). |
| `training_exam_variants` | FINAL-A / FINAL-B par programme + composition du tirage. |
| `training_scoring_keys` | Corrigés et barèmes. **Jamais exposés au client.** |
| `training_review_queue` | File de relecture humaine (pending/approved/rejected). |
| `training_market_approvals` | Approbation d'une locale sur un marché CH/FR/DE. |
| `training_agent_approvals` | Autorisation nominative d'un agent sur un programme. |
| `training_language_qualifications` | Qualification linguistique d'un agent par locale. |
| `training_competency_map` | Compétence du pack → capacité CRM (`call`, `book_meeting`, `close_deal`, `view_amounts`). |
| `training_publications` | Instantané immuable de ce qui a été publié (preuve). |

### Colonnes ajoutées aux tables existantes

- `training_modules` : `program_id`, `locale`, `competencies` (JSONB array),
  `source_path`, `checksum`, `is_archived`.
- `training_lessons` : `program_id` (dénormalisé), `source_path`, `checksum`.
- `training_quizzes` : `program_id`, `kind`, `variant`, `draw_count` (défaut 5),
  `duration_minutes` ; `module_id` devient **nullable**.
- `training_questions` : `program_id`.
- `training_attempts` : `quiz_id` devient **nullable**, plus `assessment_type`,
  `assessment_id`, `variant`, `reviewer_id`, `reviewed_at`, `rubric_scores`.

## 3. Invariants garantis par la base

1. **Unicité par programme** : `UNIQUE (program_id, key)` sur modules, leçons,
   quiz et questions. La clé `m1-preparation` peut donc coexister en `fr-FR`,
   `fr-CH` et `de-DE`. Les anciennes `*_key_uq` globales ont disparu.
2. **Un quiz de module par module** : index unique partiel
   `training_quizzes_program_module_uq (program_id, module_id)
   WHERE module_id IS NOT NULL`.
3. **Un FINAL-A et un FINAL-B par programme** : index unique partiel
   `training_quizzes_program_final_variant_uq (program_id, variant)
   WHERE kind = 'final'` + `UNIQUE (program_id, variant)` sur
   `training_exam_variants`.
4. **Forme d'un quiz** : `kind='module'` ⇒ `module_id NOT NULL`, `variant NULL` ;
   `kind='final'` ⇒ `module_id NULL`, `variant NOT NULL` (CHECK).
5. **Tentative rattachée** : `quiz_id IS NOT NULL OR assessment_id IS NOT NULL`.
   Une production humaine ne peut pas être une tentative vide.
6. **Décision datée** : dans `training_review_queue`, `approved`/`rejected`
   exigent `decided_at`. Une approbation marché `approved` exige `approved_at`.
   Une qualification `qualified` exige `qualified_at`.
7. **Vocabulaires fermés** : statuts, locales, marchés, types d'évaluation et
   capacités sont des CHECK. Toute valeur inconnue est refusée par PostgreSQL.
8. **Aucune perte** : 0028/0029 n'exécutent ni `DROP TABLE`, ni `DELETE`, ni
   `TRUNCATE`. Les seuls `DROP` sont des `DROP CONSTRAINT IF EXISTS` sur des
   contraintes remplacées, dans la même transaction.

## 4. Server-only

Ces tables ne doivent **jamais** être sélectionnées par une route agent :

- `training_scoring_keys` (corrigés, barèmes, tolérances) ;
- `training_modules.source_path` / `checksum` et `training_programs.source_manifest`
  (traçabilité interne) ;
- les colonnes de décision (`training_review_queue.decision_notes`,
  `training_market_approvals.evidence/notes`) ;
- `training_exam_variants.composition` (répartition du tirage).

Une route qui renvoie un quiz doit projeter uniquement `prompt` + `options` ;
`correct_index` et `explanation` restent côté serveur pendant la passation.

## 5. Compatibilité / suite

- Le service `server/services/trainingContent.ts` a été adapté par le lot
  contenu : il fournit `program_id` (`crm-n1`), cible `(program_id, key)` et
  `(program_id, module_id)`, et fixe le `draw_count` legacy au nombre de
  questions. Vérifié au démarrage réel : 7 modules / 48 blocs / 7 quiz /
  42 questions, sans doublon.
- Le passage V2 (C4), l'UI agent (C5), la console admin (C6) et le gate
  (C7) sont livrés. Voir `docs/training-v2.md` pour l'architecture complète et
  `docs/training-v2-recette.md` pour les preuves.
- Sauvegarde/rollback : `~/Desktop/CRM-V2.3-backups/2026-10-24-formation/ROLLBACK.md`.

## 6. Tests

`tests/db/training-v2.migration.test.ts` applique toutes les migrations sur une
base PGlite vide, vérifie les tables/colonnes/contraintes, l'unicité par
programme, le polymorphisme des tentatives, le backfill legacy et le rejeu
idempotent de 0028/0029.
