# Gate d'activation Formation V2 (pack Prospection Academy)

> **Statut** : livré par C7. Source de vérité unique : `evaluateTrainingGateV2`
> dans `server/services/training.ts`. Le middleware `server/middleware/trainingGate.ts`
> ne fait que traduire la décision en 403 et journaliser.

## 1. Pourquoi deux modes

Le gate historique N1 reste la règle **tant qu'aucun programme du pack n'est
publié** pour la locale de l'agent. Dès qu'un programme V2 est publié
(`training_programs.status = 'published'` pour `fr-CH`, `fr-FR` ou `de-DE`),
les barrières cumulatives du pack deviennent la seule règle d'activation.

Ce repli est volontaire : il permet de publier le pack sans couper les agents
en activité avant que leurs preuves V2 soient complètes. Le contrat legacy
(`missing.{modules,quizzes,roleplays}`, `resumeUrl`, `blockReason`, `details`)
reste présent dans les deux modes.

## 2. Les barrières (ordre de la décision)

| # | Clé | Preuve exigée |
|---|---|---|
| 1 | `program_published` | programme publié pour la locale de l'agent (sinon `reason = no_published_program`) |
| 2 | `critical_competencies` | chaque compétence `is_critical` du référentiel a au moins une réponse correcte dans une tentative réussie (quiz ou examen) |
| 3 | `modules_completed` | toutes les leçons publiées des modules requis sont terminées |
| 4 | `quizzes_passed` | chaque quiz de module requis est réussi au seuil du quiz |
| 5 | `final_exams` | **FINAL-A et FINAL-B** réussis au seuil du pack (90 %) avec relecture terminée |
| 6 | `simulations` | au moins **2 simulations** distinctes notées par un humain, `passed = TRUE` et score ≥ 85 % |
| 7 | `agent_approval` | ligne `training_agent_approvals` pour (agent, programme) |
| 8 | `language_qualified` | `training_language_qualifications.status = 'qualified'` pour la locale |
| 9 | `market_approved` | `training_market_approvals.status = 'approved'` pour le marché du programme |
| 10 | `certification_valid` | dernière N1 active, non révoquée, non expirée |

Avec `evaluateTrainingGateV2(userId, { contactId })`, une 11e barrière
`prospect_eligible` est ajoutée : DNC, archivé, fusionné, déjà signé/perdu,
hors périmètre (propriétaire ou pays), cooldown actif.

`allowed = barriers.every(b => b.ok)`.

## 3. Payload 403

```json
{
  "error": "training_required",
  "level": "N1",
  "missing": {
    "modules": ["M01"],
    "quizzes": ["M01"],
    "roleplays": 2,
    "exams": ["FINAL-B"],
    "barriers": ["final_exams", "agent_approval"]
  },
  "resumeUrl": "/training",
  "blockReason": "Examens finaux non validés : FINAL-B · Approbation explicite du responsable manquante",
  "details": [{ "code": "final_exams_missing", "label": "…" }],
  "barriers": [{ "key": "final_exams", "ok": false, "reason": "final_exams_missing", "label": "…", "missing": ["FINAL-B"] }],
  "programKey": "prospection-academy",
  "locale": "fr-CH"
}
```

`missing.modules`, `missing.quizzes`, `missing.roleplays`, `resumeUrl` et
`blockReason` sont **inchangés** pour les écrans existants. `barriers`,
`programKey` et `locale` sont additifs.

## 4. Routes gardées

Revérifiées à **chaque tentative** :

- `GET /api/queue/next` (query `contactId`)
- `POST /api/queue/:id/claim` (contact résolu depuis la fiche)
- `POST /api/calls/sessions/start` (body `contactId` ou `queueItemId`)
- `POST /api/calls` (enregistrement d'un appel)

Refus = **403 `training_required`** + payload ci-dessus, **aucune écriture**
(claim, session, appel). L'audit `phoning_blocked` porte `mode`,
`barriers[{key,reason,label}]`, `programKey`, `locale` et la route.

Non gardées, volontairement :

- `POST /api/queue/:id/release|skip|complete` : agissent sur un claim ou une
  session DÉJÀ ouverts ; un agent révoqué en pleine session doit pouvoir
  clôturer et libérer son travail.
- `POST /api/calls/sessions/:id/end` : clôture une session déjà ouverte et
  enregistre un appel réellement passé. Bloquer la clôture perdrait l'appel.

Admin et manager ne sont jamais bloqués ; le manager n'est pas concerné par le
phoning.

## 5. Cache et invalidations

- Décision d'entraînement en cache par agent, TTL **5 s**
  (`TRAINING_GATE_V2_CACHE_TTL_MS`).
- Une **empreinte SQL unique** couvre : programme publié + version, modules,
  quiz, examens, simulations, certifications, tentatives/relectures,
  progression des leçons, approbations agent, qualifications de langue,
  approbations marché et publications.
- Révocation, expiration, approbation retirée, examen validé ou simulation
  notée ⇒ l'empreinte change ⇒ rechargement **immédiat**, sans attendre le TTL.
- Le TTL ne borne que les changements de contenu non couverts explicitement.
- La vérification du prospect n'est **jamais** cachée.
- `invalidateTrainingGate(userId)` vide les caches legacy **et** V2.

## 6. Droit de conclure (`canCloseDeal`)

`evaluateCloseDeal` / `canCloseDeal` restent :

1. `users.can_close = TRUE` ;
2. certification active couvrant `close_deal` ;
3. **en plus**, si un programme V2 est publié pour la locale : FINAL-A et
   FINAL-B validés.

Le refus HTTP (`PUT /api/deals/:id`, etc.) porte `code: "close_deal_required"`,
`barriers` et `blockReason`.

## 7. Lecture du statut

- `GET /api/training/status` — décision complète ; `?contactId=` ajoute la
  barrière prospect.
- `GET /api/training/me` — `gate` ajouté à la réponse existante.
- `GET /api/queue/preview` — lecture seule, mais `certified`/`barriers` sont
  calculés par la MÊME décision que les routes gardées (plus de contradiction
  aperçu / 403).

> **Nuance en mode legacy.** `GET /api/training/status` expose la vue des
> barrières **V2**. Tant qu'aucun programme du pack n'est publié pour la
> locale, il renvoie `allowed: false` avec `program_published` en échec —
> c'est attendu. L'accès réel est décidé par le middleware avec le **repli
> legacy** ; l'état opérant se lit dans `GET /api/training/me →
> status.canCall`. Ne pas conclure « agent bloqué » à partir de `allowed`
> seul.

## 8. Tests

- `tests/training/training.gate.test.ts` — contrat legacy, cache à empreinte,
  audit, non-mutation.
- `tests/training/training-v2.gate.test.ts` — 10 barrières, chaque barrière
  bloque seule, prospect, revérification au claim, aucune mutation, admin /
  manager, expiration / révocation, `canCloseDeal`, audit.
