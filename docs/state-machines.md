# Machines à états — catalogue, contrat et exploitation

> Source de vérité : les manifestes purs `server/domain/*.machine.ts` et leurs
> exécuteurs `server/services/*`. Ce document décrit le code au HEAD `58843d6`
> (57 migrations). Ne pas inventer un état : si une valeur n'est pas dans le
> manifeste, le CHECK ou la migration citée, elle n'existe pas.

## 1. Le pattern

Un agrégat = **un manifeste typé + un exécuteur transactionnel unique**.

1. **Manifeste** (`server/domain/<agrégat>.machine.ts`) : listes fermées
   d'états, d'événements et de transitions ; pour chaque transition, `from`,
   `to`, libellé FR, guard, effets et audit attendu. Le manifeste est
   **JSON-safe** : l'UI et l'API le sérialisent sans fonction ni accès base.
2. **Exécuteur unique** (`server/services/<agrégat>.ts`) : seul endroit qui
   écrit la colonne d'état. Il ouvre une transaction, verrouille la ligne
   (`SELECT … FOR UPDATE`), relit l'état sous verrou, refuse un `expectedFrom`
   périmé, applique les effets, puis écrit journal + audit **dans la même
   transaction**. L'événement SSE part **après le COMMIT**.
3. **API de transition** : `POST /:id/transitions` (ou endpoints d'action)
   renvoie `current` et les actions autorisées (`allowedTo` / `allowedEvents`),
   avec des **codes d'erreur stables**.
4. **Journal + audit** : table append-only par agrégat
   (`contact_stage_history`, `deal_transitions`, `queue_item_transitions`,
   `call_session_transitions`) et ligne `audit_log` transversale.
5. **UI pilotée par le manifeste** : les boutons sont dérivés des cibles
   légales (`manualTargets`, `manualEvents`), jamais d'une copie locale des
   états. Un état terminal désactive l'action au lieu de la proposer puis
   d'échouer.
6. **Tests matriciels** : chaque paire déclarée est jouée, chaque paire
   interdite est refusée, plus idempotence, concurrence et migration.

**Pourquoi** : côté UX, aucun bouton mort ni cul-de-sac — l'écran sait quoi
proposer et comment se resynchroniser après un 409. Côté DX, une seule table à
lire pour connaître les règles, un seul exécuteur à modifier. Côté AX, le
manifeste est lisible par un agent ou un script, et les codes stables rendent
les refus exploitables sans parser un message libre.

## 2. Catalogue

Légende : **✅** manifeste complet dans `server/domain` ; **◐** cycle gardé
localement (matrice de route, CHECK, index ou claim) ; **○** vocabulaire fermé
seulement, sans matrice de transition.

| Agrégat | États | Terminaux | Transitions principales | Exécuteur / API | Preuve | Migration |
|---|---|---|---|---|---|---|
| **Prospect** ✅ `contacts.stage` + cycle de vie | `identifie`, `contacte`, `interesse`, `rdv_programme`, `proposition_envoyee`, `signe`, `perdu` ; vie : `merged`, `anonymized`, `archived` | `signe`, `perdu` (manuel) ; `merged`, `anonymized` ; `archived` orthogonal | 20 déplacements libres entre les 5 étapes ouvertes, avant/arrière ; vers `signe`/`perdu` **system-only** (vente) ; fusion → `merged` + archivé ; anonymisation → `anonymized` + archivé ; archive/restauration dédiées | `applyContactTransition` ; `POST /api/contacts/:id/transitions` ; `PUT /api/contacts/:id` et `bulk-stage` passent par le même exécuteur | `contact_stage_history` + `audit_log` | 0051, 0055 |
| **Vente** ✅ `deals.status` | `en_cours`, `signe`, `perdu` | `signe`, `perdu` | `en_cours --sign--> signe` ; `en_cours --lose--> perdu` ; aucun reopen | `applyDealTransition` ; `POST /api/deals/:id/transitions` | `deal_transitions` + `audit_log` | 0052 |
| **File** ✅ `queue_items.status` | `pending`, `claimed`, `in_progress`, `done`, `skipped` | `done`, `skipped` | `claim` : pending→claimed ; `start` : claimed→in_progress ; `release`/`expire` : claimed ou in_progress→pending ; `complete`→done ; `skip`→skipped (depuis pending = système seulement) | `claimOnce`, `applyQueueItemTransitionInTx` ; `POST /api/queue/:id/{claim,release,skip,complete}` | `queue_item_transitions` + `audit_log` | 0056 |
| **Session d'appel** ✅ `call_sessions.state` | `dialing`, `in_call`, `ended` | `ended` | `connect` : dialing→in_call ; `end` : dialing ou in_call→ended (écrit un compte rendu) ; `cancel`→ended (sans compte rendu) ; `expire`→ended (système) | `startSession`, `connectSession`, `endSession`, `cancelSession` ; `POST /api/calls/sessions/{start,:id/connect,:id/end,:id/cancel}` | `call_session_transitions` + `audit_log` | 0056 |
| **Recrutement** ◐ `recruitment_candidates.status` | `invited`, `email_confirmed` (legacy), `pending_admin`, `approved`, `account_created`, `rejected`, `expired` | `account_created`, `rejected`, `expired` | `invited`→`pending_admin` (confirmation) ou `rejected` (annulation agent) ; `pending_admin`→`approved`/`rejected` ; `approved`→`account_created` (mot de passe) ou `rejected` si aucun compte ; expiration 7 j / 30 j | `server/services/recruitment.ts` ; routes recrutement + lien public | `audit_log` pour approve/reject ; expiration non auditée | 0036 |
| **Formation — jeu de rôle** ◐ `training_roleplays.status` | `draft`, `submitted`, `published` | `published` (relecture refusée hors `submitted`) ; `draft` est un renvoi | création `draft` ou `submitted` ; `submitted --publish--> published` ; `submitted --send_back--> draft` (feedback obligatoire) | `createRoleplay`, `reviewRoleplay` ; routes formation | `audit_log` (`review_publish` / `review_send_back`) | 0013, 0028 |
| **Formation — tentative** ◐ `training_attempts` | QCM : scoré à la soumission ; manuel : `pending_review` (dérivé de `reviewed_at IS NULL`) → `graded` | `graded` (sauf forçage admin) | soumission QCM/ouverte/simulation ; notation admin unique ; `force` explicite pour renoter ; max d'essais par quiz | `submitQuizAttempt`, `gradeAttempt` ; routes formation V2 | `audit_log` (`training_attempt_grade`) | 0013, 0028 |
| **Formation — certification** ◐ `training_certifications.status` | `active`, `revoked`, `expired` | `revoked`, `expired` | `active --revoke--> revoked` ; délivrance `active` (assessment ou admin_override) ; une seule active par utilisateur ; `expired` = réparation legacy 0053, pas de job d'expiration | `grantCertification`, `revokeCertification`, `maybeIssueAssessmentCertification` | `audit_log` (`grant`, `revoke`, `auto_issue_assessment`) | 0013, 0028, 0053 |
| **Rendez-vous** ◐ `meetings.status` | `planifie`, `honore`, `annule`, `manque` | `honore`, `annule`, `manque` | `planifie`→une des trois issues ; aucune réouverture ; rejeu idempotent | Matrice locale `server/routes/me.ts`, `PUT /api/me/meetings/:id` | `audit_log` | 0054 |
| **Demandes admin** ◐ `admin_requests.status` | `open`, `answered`, `closed` | `closed` | `open`→`answered` ou `closed` ; `answered`→`closed` ; pas de ré-answer ni réouverture | Matrice locale `server/routes/loop.ts` | `audit_log` | 0054 |
| **Parrainages** ○ `referrals.status` | `contacte`, `en_attente`, `signe`, `perdu` | non déclaré par le code | Aucune matrice : `PUT` accepte tout statut du vocabulaire ; `convertie`/`perdue` normalisés en `signe`/`perdu` | `server/routes/referrals.ts` | — | 0054 (normalisation + CHECK) |
| **Alertes** ◐ `alerts.status` | `open`, `acked`, `closed` | `closed` (`acked` reste stable mais peut être clos par RGPD) | `open --ack--> acked` (idempotent, premier auteur conservé) ; `open` ou `acked`→`closed` (anonymisation RGPD, système) | `POST /api/admin/alerts/:id/ack` ; `anonymizeContact` | `audit_log` (`alert.ack`) | 0054 |
| **E-mail sortant** ◐ `email_outbox.status` | `pending`, `sent`, `failed` | `sent`, `failed` | `pending --send--> sent` ; échec → `pending` avec backoff 1/2/4/8 min, puis `failed` à la 6e tentative ; bail `locked_by` 300 s | `claimOutboxBatch`, `drainOutbox` (`server/utils/digest.ts`) | Pas d'`audit_log` ; `attempts`, `last_error`, `sent_at` | 0054 (bail + `retry_after`) |
| **Imports** ◐ `import_jobs.status` | `queued`, `running`, `completed`, `failed`, `cancelled` | `completed`, `failed`, `cancelled` | `queued`→`running` ; `running`→terminal ; `cancel` depuis `queued`/`running` ; claim `FOR UPDATE SKIP LOCKED` | `claimNextImportJob`, `processImportJob`, `cancelImportJob` | Compteurs et `errors` du job ; pas d'`audit_log` | 0010 |
| **Sauvegardes ops** ○ `ops_backup_runs.status` | `running`, `success`, `failed` | `success`, `failed` | `running`→`success` ou `failed` ; une ligne par exécution | Worker `server/workers/backup.ts` | Ligne de run ; pas d'`audit_log` | 0046 |

Les états `merged` / `anonymized` / `archived` sont **orthogonaux** à l'étape :
`archived` n'empêche pas un changement d'étape ; `merged` et `anonymized` le
refusent. `POST /api/admin/data-quality/unmerge` annule une fusion et remet
`merged_into` + `archived_at` à NULL.

## 3. Contrat API

### Prospect — `POST /api/contacts/:id/transitions`

Corps `{ to, expectedFrom?, reason?, idempotencyKey? }`. `200` →
`{ contact, transition, replayed, changed, previousStage, current, allowedTo }`.
`expectedFrom` est optionnel mais recommandé ; `system` n'est **jamais** lu du
corps. Un `to` égal à l'état courant est un no-op `200`. Refus : `400
invalid_target`, `403 system_only`, `404 not_found`, `409 stale_state |
invalid_transition | contact_merged | contact_anonymized | idempotency_conflict`.
`PUT /api/contacts/:id` reste accepté : l'étape est extraite du patch et passe
par le même exécuteur dans la même transaction.

### Vente — `POST /api/deals/:id/transitions`

Corps `{ event, expectedFrom, reason?, idempotencyKey? }`. `200` →
`{ deal, transition, replayed, current, allowedEvents }`. `expectedFrom` est
**obligatoire** : un client qui ne connaît pas l'état doit relire l'affaire.
Refus : `403 close_deal_required` (avec `barriers`), `404 not_found`, `409
stale_state | invalid_transition | idempotency_conflict`. `PUT /api/deals/:id`
avec `status` est traduit en `sign`/`lose` et refuse un reopen terminal.

### File — actions

| Route | Corps | Réponse |
|---|---|---|
| `POST /api/queue/:id/claim` | — | `200 { source, item, contact, campaign, claim, reasoning }` |
| `POST /api/queue/:id/release` | `{ expectedFrom?, idempotencyKey?, force? }` | `{ ok, item }` |
| `POST /api/queue/:id/skip` | idem | `{ ok, item }` |
| `POST /api/queue/:id/complete` | `{ outcome?, expectedFrom?, idempotencyKey? }` | `{ ok, item, alreadyCompleted, replayed }` |
| `PATCH /api/queue/items/:id` (admin) | `{ assignedTo, force? }` | `{ item }` |

Refus : `404 item_not_found` / `not_found` (volontairement indistincts), `409
not_available`, `stale_state`, `invalid_transition`, `idempotency_conflict`,
`claim_expired`, `active_call`, `quota_concurrent`, `quota_daily_calls`,
`quota_daily_rdv`. `force` n'est jamais une permission d'agent : il exige le
rôle admin et n'est lu que sur `PATCH /items/:id` et les actions de file.

### Session d'appel

| Route | Corps | Réponse |
|---|---|---|
| `POST /api/calls/sessions/start` | `{ contactId?, queueItemId?, campaignId?, clientRef? }` | `201` (ou `200` rejeu) `{ session, contact, replayed }` |
| `POST /api/calls/sessions/:id/connect` | — | `{ session, replayed }` |
| `POST /api/calls/sessions/:id/end` | `{ disposition, objection?, notes?, nextStep?, nextStepAt?, nextStepMode, nextStepReason? }` | session + `call` + `attemptNo` + `replayed` |
| `POST /api/calls/sessions/:id/cancel` | `{ reason? }` | `{ session, replayed }` |

Refus : `409 session_active` (une session active par agent, par prospect et par
item), `session_expired`, `session_already_ended`, `invalid_transition`,
`client_ref_conflict`, `claim_expired` ; `400 next_step_mode_required` si
`nextStepMode` manque. `clientRef` est la clé de rejeu de `start` et du compte
rendu (`calls.clientRef`) ; la transition de session utilise
`session-end:<id>`, la complétion de file `call:<callRef>` (`clientRef` ou
`session:<id>`).

### Manifestes exposés

- `GET /api/queue/machine` → `{ machine: QUEUE_MACHINE_MANIFEST }` ; `GET
  /api/calls/sessions/machine` → `{ machine: CALL_MACHINE_MANIFEST }`.
- `contact` et `deal` ne sont pas exposés en HTTP : l'UI importe directement
  `src/lib/{contactMachine,dealMachine}.ts`, donc l'API et l'écran partagent
  le même manifeste.

### Codes stables

| Code | HTTP | Sens |
|---|---|---|
| `stale_state` | 409 | `expectedFrom` ne correspond plus ; relire `current` |
| `invalid_transition` | 409 | couple état/événement non déclaré |
| `system_only` | 403 | `signe`/`perdu` demandé hors machine de vente |
| `contact_merged` / `contact_anonymized` | 409 | fiche fermée au pipeline |
| `idempotency_conflict` | 409 | clé réutilisée pour une autre intention |
| `claim_expired` | 409 | réservation expirée ; fiche rendue à la file |
| `active_call` | 409 | session `dialing`/`in_call` sur la fiche |
| `session_active` | 409 | seconde session active refusée |
| `session_expired` | 409 | session au-delà de `expires_at` |
| `session_already_ended` | 409 | `/end` sans compte rendu retrouvable |
| `close_deal_required` | 403 | signature sans droit de conclure |
| `quota_*` | 403/409 | plafond journalier ou simultané atteint |
| `not_found` / `not_available` | 404/409 | fiche d'un pair / état non actionnable |

`expectedFrom` est le contrôle optimiste ; `idempotencyKey` est le contrôle de
rejeu. Portée des clés : **globale** pour contact, vente et session ; **par
item** pour la file (`queue_item_transitions (queue_item_id, idempotency_key)`).
Une même clé sur une autre intention est un `idempotency_conflict`, jamais un
succès silencieux.

## 4. Règles produit

- **Prospect** : les cinq étapes ouvertes sont librement atteignables dans les
  deux sens. `signe`/`perdu` ne sont jamais posés manuellement : seule la
  machine de vente écrit `system: true`. Une étape terminale n'est pas
  rouverte ; la vente peut encore corriger d'un terminal à l'autre.
- **Vente** : `signe` et `perdu` sont terminaux, sans reopen. Signer pose
  `signed_at` (jamais effacé), synchronise l'étape du prospect et son
  historique dans la même transaction.
- **File** : `done` et `skipped` sont terminaux. Une relance ou une reprise
  crée un **nouvel** item : l'index unique `(campaign_id, contact_id)` ne porte
  que sur `pending/claimed/in_progress`.
- **Session** : `ended` est terminal. Un rejeu de `/end` renvoie le compte
  rendu existant en `200` ; il ne rouvre pas la session.
- **Un seul claim actif** par item (`queue_claims_one_active`) et **une seule
  session active** par agent, par prospect et par item (index partiels 0056).
- **Quotas atomiques** : `claimOnce` et `startSession` prennent un verrou
  consultatif par agent avant toute lecture de compteur. Ordre global des
  verrous : quota agent (43) → agrégat prospect (42) → item → claim → session.
- **TTL** : claim 15 min par défaut, prolongé au démarrage de la session ;
  session 2 h (`CALL_SESSION_TTL_SECONDS`), toujours postérieure au claim.
- **Complétion tardive** : si le claim expiré est encore détenu par la session
  courante, `/end` termine la fiche et renvoie `200` avec `lateCompletion` ;
  si un autre agent a repris le claim, le compte rendu est conservé mais la
  fiche n'est pas terminée → `409 claim_expired` avec `callRecorded: true` ;
  si l'item est déjà `done`/`skipped`, la complétion est un succès idempotent.
- **Appel en cours** : `release`, `skip`, `complete` et toute réaffectation
  sont refusés en `409 active_call`. Un admin peut réaffecter avec
  `force: true` : le compte rendu factuel est écrit, la session close, puis la
  fiche réaffectée.

## 5. Ajouter ou modifier une transition

1. **Manifeste** — état, événement et transition dans
   `server/domain/<agrégat>.machine.ts`, libellés FR, manifeste JSON-safe.
2. **Exécuteur** — écriture unique : verrou, `expectedFrom`, idempotence,
   journal + audit dans la même transaction ; SSE après COMMIT.
3. **Base** — nouvelle migration si état/événement nouveau (`CHECK NOT VALID`
   puis `VALIDATE`, index partiel) ; jamais d'UPDATE non versionné.
4. **Route** — validation, `expectedFrom`/`idempotencyKey`, refus
   `{ code, current, allowedTo/allowedEvents }`.
5. **UI** — boutons dérivés du manifeste, message FR + reprise par code.
6. **Tests** — matrice, terminalité, idempotence, concurrence, migration legacy.
7. **Déploiement** — migration avant le code, puis `/api/health/ops` (section 7).

## 6. Tests

- **Matrice** : chaque cible déclarée acceptée, chaque autre refusée, aucun
  terminal avec une sortie manuelle.
- **Idempotence** : même clé = même ligne, sans second audit/SSE ; autre
  intention = `idempotency_conflict`.
- **Concurrence** : `FOR UPDATE` et index uniques partiels protègent le chemin
  nominal. PGlite est **mono-connexion** : il ne prouve pas un vrai
  parallélisme. Les tests vérifient transitions conditionnelles, unicité
  claims/sessions et verrous consultatifs via `pg_locks`
  (`tests/queue/concurrency.hardening.test.ts`). Un PostgreSQL de staging reste
  nécessaire pour les deadlocks et l'ordre de verrouillage.
- **Migrations legacy** : appliquer jusqu'à N-1, insérer les lignes que
  l'ancien code acceptait (`idle`, `wrap_up`, claims sans échéance, doublons
  actifs), appliquer N, vérifier réparation et contraintes
  (`tests/queue/migration.0056.test.ts`).
- Suites : `tests/contacts/contact.stage.test.ts`,
  `tests/deals/deal.machine.test.ts`, `tests/queue/state.machine.test.ts`,
  `tests/queue/concurrency.hardening.test.ts`,
  `tests/queue/migration.0056.test.ts`, `tests/training/state.guards.test.ts`,
  `tests/observability/ops.guards.test.ts`, `tests/db/migrations.pglite.test.ts`.
- Commandes ciblées :
```bash
npx vitest run tests/contacts/contact.stage.test.ts tests/deals/deal.machine.test.ts tests/queue/state.machine.test.ts
npx vitest run tests/queue/concurrency.hardening.test.ts tests/queue/migration.0056.test.ts tests/db/migrations.pglite.test.ts
npm run typecheck
```

## 7. Déploiement et exploitation

- **Migrations avant le code** : additives et idempotentes, appliquées au
  démarrage (`dbReady`). Un code déployé avant sa migration peut écrire un état
  que l'ancien CHECK refuse, ou lire un index absent.
- Vérifier après déploiement : `GET /api/health/ops` doit renvoyer
  `migrations.ok: true`, `applied = expected = 58`, `pending: 0`, `unknown: 0`.
- **Ne jamais modifier une migration appliquée** (checksum) ; corriger un
  fichier **non appliqué** est permis, sinon créer une migration corrective.
- Rollback : pas de `down`. Restaurer la sauvegarde (§8 de
  `docs/operations.md`) ou appliquer une migration additive compensatoire.
- Surveiller : taux de `409 stale_state`/`claim_expired`, items bloqués en
  `claimed`/`in_progress`, sessions actives sans claim, outbox `failed`,
  migrations `pending`.

## 8. Écarts connus à ce HEAD

- `QUEUE_ERROR_CODES.itemTerminal` et `notOwned` (`item_terminal`, `not_owned`)
  sont déclarés et traités par l'UI, mais aucun émetteur serveur ne les produit :
  un item terminal renvoie `invalid_transition` ou un succès idempotent.
- `recruitment_candidates.status = 'email_confirmed'` reste dans le CHECK et
  l'UI, mais le parcours actuel passe de `invited` à `pending_admin`.

## 9. Inventaire résiduel (audit du 15 novembre 2026)

Cet inventaire couvre les cycles de vie **hors** des quatre manifestes complets
(Prospect, Vente, File, Appel). « Gardé » signifie qu'une matrice locale ou un
CHECK existe ; « implicite » signifie que l'état est écrit sans machine dédiée.

| Agrégat | États | Statut | Écart restant |
| --- | --- | --- | --- |
| Compte / session | actif, désactivé ; jeton valide/révoqué/expiré | gardé + corrigé | changement de rôle/mot de passe révoque désormais les sessions ; pas d'état « archivé » distinct |
| MFA | désactivé, enrôlement, actif, verrouillé | gardé | désactiver MFA ne révoque pas les autres sessions ; régénération de codes accessible avec une simple session |
| Reset mot de passe | jamais utilisé, utilisé, expiré | gardé + corrigé | un mot de passe posé par admin invalide les liens en circulation |
| Recrutement | invited, email_confirmed, pending_admin, approved, account_created, rejected, expired | gardé | `email_confirmed` jamais écrit ; set-password/cancel non audités |
| Message chat | actif, édité, tombstone | implicite | édition sans CAS `deleted_at IS NULL` ; mentions non recalculées |
| Signalement chat | pending, resolved, dismissed | gardé + corrigé | un tombstone/une suppression clôt tous les pending du message |
| Canal / départ | actif, archivé ; demande pending/approved/rejected | gardé | deux chemins de départ incompatibles (direct vs approbation) ; demandes orphelines |
| Paiement | pending, verified, rejected ; contre-passation négative | gardé | pas d'état `reversed` ; référence `REV-<id>` non protégée |
| Production | à faire, en cours, livré, maintenance | gardé | pas de notification à la transition |
| Campagne | draft, active, paused, closed | **manifeste + corrigé** | `closed` terminal ; audit et `endAt` à la fermeture ; les claims actifs ne sont pas libérés à la fermeture (décision produit) |
| Import | queued, running, completed, failed, cancelled | gardé + corrigé | heartbeat `updated_at`, plafond de reprises |
| Outbox email | pending, sent, failed | gardé | pas de CHECK DB ; `failed` permanent sans endpoint de reprise |
| Sauvegarde | running, success, failed | implicite | une ligne `running` bloquée n'est jamais réparée en `failed` |
| Alerte | open, acked, closed | gardé + corrigé | évaluation automatique toutes les 5 min ; pas de CHECK DB |
| Rendez-vous | planifie, honore, annule, manque | gardé + corrigé | rappels bornés/ordonnés ; pas de synchro d'étape à la création |
| Demande admin | open, answered, closed | gardé | `assigned_to` jamais écrit ; création non auditée |
| Référent | contacte, en_attente, signe, perdu | implicite | transitions libres, pas d'audit, réouverture terminale possible |
| Test candidat | active, accepted, rejected | gardé | purge utilisateur bloquée proprement (409) ; FK RESTRICT conservée |
| Revue d'appel | draft, published | implicite | publication non auditée ; contenu publié encore éditable |
| Session de prospection | active, paused, ended | gardé | `GET /current` mute et ferme les sessions périmées sans audit |
| UI locale | call phase, panneaux, filtres, sélection, offline, PWA | implicite | la file offline réessaie indéfiniment ; sélection conservée après changement de filtre |

### Corrections livrées dans cette passe

1. Révocation des sessions sur changement de rôle/mot de passe et invalidation
   des liens de reset.
2. Création de vente verrouillée à `en_cours` ; une perte ne réécrit plus une
   autre vente signée.
3. Alertes évaluées automatiquement ; certifications expirées matérialisées et
   renouvelables ; rappels de RDV bornés ; imports avec heartbeat et plafond.
4. Campagnes : matrice explicite, audit, `endAt`, pas de réouverture.
5. Chat : tous les signalements pending sont clos à la suppression/tombstone.
6. Archivage/fusion : claims libérés et items skippés par l'exécuteur, avec
   migration `0057`.
7. Performance : routes lourdes déjà lazy, GSAP différé, vendors séparés ;
   charge initiale réduite.

## 10. Décisions produit encore ouvertes

- **Plusieurs ventes par prospect** : l'étape doit-elle refléter « au moins une
  vente signée » (comportement actuel après correction) ou la dernière vente ?
- **Départ d'un canal custom** : conserver le départ direct et supprimer le
  circuit d'approbation, ou imposer l'approbation et migrer les demandes ?
- **Fermeture de campagne** : libérer immédiatement les claims/items actifs, ou
  les laisser pour une reprise ? `closed` est déjà terminal.
- **Purge RGPD d'un ancien candidat** : conserver l'historique de test (409
  actuel) ou l'anonymiser pour permettre la suppression.
- **Paiement rejeté / contre-passation** : autoriser une nouvelle vérification
  ou introduire un état `reversed` et une identité de contre-passation.
- **MFA** : la désactivation doit-elle révoquer toutes les sessions et les
  codes de récupération ?
- **File offline** : plafond de tentatives et état terminal « abandonné ».
