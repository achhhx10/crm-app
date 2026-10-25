# Import asynchrone des prospects (P4.1)

L'écran **Import** n'utilise plus l'endpoint synchrone historique. Un fichier
Excel/CSV crée un **job durable** (`import_jobs`), traité en arrière-plan par un
worker par lots. L'utilisateur peut fermer l'onglet : l'import continue.

## Cycle de vie

```
POST /api/import/jobs  ──► queued ──► running ──► completed
                                      │    │
                                      │    ├──► failed     (fichier illisible, disque, etc.)
                                      │    └──► cancelled  (annulation admin)
                                      └──► queued          (reprise après redémarrage)
```

| Statut | Signification |
| --- | --- |
| `queued` | En attente de prise en charge par le worker. |
| `running` | Traitement en cours ; `processed_rows` avance après chaque lot. |
| `completed` | Terminé ; `imported` / `skipped` / `error_count` sont définitifs. |
| `failed` | Échec non lié à une ligne ; `error` contient un message sûr (≤ 500 car.). |
| `cancelled` | Annulé par un admin ; les lots déjà committés restent importés. |

## Lots, reprise et annulation

- **250 lignes par transaction** : les insertions, les compteurs et le curseur
  `processed_rows` sont écrits dans la même transaction. Un crash ne peut donc
  pas laisser un lot à moitié compté.
- **Reprise** : au redémarrage, le worker remet en file les jobs `running`
  vieux de plus de 10 minutes (fichier toujours présent), avec `attempts`
  conservé et `error = 'reprise après redémarrage'`. Le fichier disparu donne
  un `failed` immédiat. Les jobs `queued` ne sont pas touchés.
- **Annulation** : vérifiée avant chaque lot et verrouillée pendant le lot.
  Un job déjà terminal renvoie **409**.
- **Doublons** : `ON CONFLICT DO NOTHING` (téléphone/e-mail normalisés,
  `place_id`) ⇒ `skipped` + motif `doublon`, jamais un échec de job.
- **Lignes fautives** : nom d'entreprise manquant ou erreur d'insertion ⇒
  `skipped` + entrée `{line, businessName, reason}` ; le job continue.

## API (admin uniquement)

| Méthode | Chemin | Réponse |
| --- | --- | --- |
| `POST` | `/api/import/jobs` | `202 { job }` — multipart `file`, champ optionnel `mapping` (JSON). |
| `GET` | `/api/import/jobs?limit=20` | `{ jobs: [...] }` (20 par défaut, 100 max). |
| `GET` | `/api/import/jobs/:id` | `{ job }` avec `errors` (100 max). |
| `POST` | `/api/import/jobs/:id/cancel` | `{ job }`, **409** si terminal. |
| `GET` | `/api/import/jobs/:id/errors.csv` | CSV `ligne,entreprise,motif` + `X-Import-Errors-Truncated`. |

`file_path` n'est **jamais** renvoyé : le DTO est construit champ par champ
dans `toImportJobDto`. Les téléchargements du rapport sont audités
(`audit_log`, action `export_errors`) sans nom d'entreprise.

## Limites et confidentialité

- 10 Mo, 20 000 lignes maximum (mêmes limites que l'import historique).
- 100 erreurs stockées ; `error_count` conserve le total et
  `errors_truncated = true` signale la coupe.
- Les messages d'échec sont sur liste blanche (`Fichier d'import introuvable`,
  `Le fichier est vide`, etc.) : aucune erreur SQL ni PII n'est persistée.
- Le rapport CSV neutralise les formules tableur (préfixe `'` sur `= + - @`).

## Compatibilité

`POST /api/import/excel` et `POST /api/import/batch` restent inchangés pour les
scripts existants. Le mapping de ligne, les normalisations et la règle de
déduplication sont partagés avec le chemin asynchrone
(`server/services/importJobs.ts`) afin que les deux chemins ne divergent pas.

## Tests

- `tests/import/importJobs.test.ts` — service/reprise/worker sur PGlite.
- `tests/e2e/import-jobs.spec.ts` — routes réelles + états UI (queued,
  running 50 %, completed, annulation, CSV d'erreurs, 403 agent).
- `tests/db/migrations.pglite.test.ts` — table, index, CHECK, SET NULL,
  idempotence de la migration `0010_import_jobs`.
