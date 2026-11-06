# Ownership des prospects et file de travail

Ce document fixe le modèle d'assignation. Il doit être lu avant toute
modification de `queue_items.assigned_to`, de `contacts.assigned_to` ou du
tirage `/api/queue/next`.

## Règle unique

**`contacts.assigned_to` est LA source de vérité de l'ownership.**

`queue_items.assigned_to` n'est qu'une **réservation de distribution** :
« l'administrateur souhaite que cette fiche de cette campagne soit travaillée
par X ». Une réservation ne crée pas, à elle seule, un propriétaire.

Conséquences :

- une fiche sans item de campagne reste visible pour son propriétaire ;
- une réservation ne peut pas rendre une fiche inréclamable : soit le contact
  est libre (claim normal), soit l'item est réservé à l'agent (claim autorisé),
  soit le contact appartient déjà à l'agent ;
- une distribution ne vole jamais un contact déjà possédé ;
- une réaffectation explicite déplace l'item **et** le contact.

## Écritures et alignement

| Opération | Contact | Item(s) de file |
| --- | --- | --- |
| `PUT /contacts/bulk-assign` (ids) | écrit `assigned_to` | réservations `pending` sans claim actif alignées |
| `PUT /contacts/bulk-assign` (villes) | écrit `assigned_to` par lot | même alignement, lot par lot |
| `POST /contacts/bulk-assign/filter/preview` | **aucune écriture** (lecture seule) | aucune |
| `PUT /contacts/bulk-assign/filter` | écrit `assigned_to` par lot (`null` = pool partagé) | même alignement, lot par lot ; un claim actif n'est jamais déplacé |
| `POST /contacts/bulk-assign/:batchId/undo` | restaure l'état d'avant le lot (5 min) | réservations réalignées |
| `PUT /contacts/:id` | écrit `assigned_to` ; `null` = désassignation vers la file partagée | alignement de la fiche (réservations `pending` libérées) |
| `enqueueContacts` | inchangé | nouvel item réservé au propriétaire existant |
| `distributeCampaign` | contacts **libres uniquement** ; ownership écrit dans la transaction | item réservé au même agent |
| `claimNext` / `claimItem` | contact libre → agent ; réservation à l'agent → transfert journalisé | claim atomique |
| `reassignItem(item, agent)` | ownership transféré à l'agent | item réservé à l'agent |
| `reassignItem(item, null)` | **inchangé** (pas de désassignation) | réservation libérée |

La **désassignation d'une fiche unique** est un cas normal depuis A3 :
`PUT /api/contacts/:id` avec `assignedTo: null` remet le prospect dans la file
partagée, journalise le mouvement (`single_update`) et libère les réservations
`pending`. Le champ doit être **présent** avec la valeur `null` ; son absence
signifie « ne pas toucher au propriétaire ». `reassignItem(item, null)` reste,
lui, une libération de réservation de file : il ne désassigne pas le contact.

L'**affectation par filtres** (A1/A2) écrit `contact_assignments.batch_id` sur
chaque mouvement et crée une ligne dans `contact_assignment_batches` (périmètre
`filters`, `matched`, `changed`, cible, auteur). C'est ce `batch_id` qui rend
l'annulation exacte pendant 5 minutes, sans rejouer les filtres. L'aperçu
n'écrit rien. Détail opérationnel : `docs/operations.md` §27.

Les raisons d'historique sont définies dans
`server/utils/ownership.ts` (`AssignmentReason`) : `single_update`,
`bulk_assign`, `portfolio_reset`, `backfill`, `merge`, `campaign_distribution`,
`queue_reassign`, `queue_claim`, `queue_claim_transfer`.

Le code partagé vit dans `server/services/ownership.ts` :

- `assignContactOwner` : changement d'un propriétaire, verrouillé par
  `SELECT … FOR UPDATE`, idempotent, journalisé ;
- `syncQueueReservationsForContacts` : aligne les réservations `pending` sans
  claim actif ;
- `reserveQueueItemForAgent` : item + contact dans la même transaction ;
  `requireUnassigned` annule la réservation si le contact a été affecté
  entre-temps.

## Tirage `/api/queue/next`

Ordre de décision :

1. **Deep link** (`?contactId=`) : renvoie le claim actif de l'agent sur ce
   prospect s'il existe.
2. **Claim atomique** d'un item de campagne éligible (campagne active, dates,
   règle de distribution, équipe, DNC/archivé/fusionné, quotas, réservation).
3. **Diagnostic** : quota atteint (`quota_concurrent`, `quota_daily_calls`,
   `quota_daily_rdv`) ou distribution manuelle (`manual`). Un quota arrête
   aussi le portefeuille.
4. **Portefeuille** (uniquement sans `campaignId`) : contact
   `assigned_to = agent`, sans item dans une campagne **non fermée**, et exclu
   s'il est DNC, archivé, fusionné, en étape terminale (`signe`, `perdu`), déjà
   appelé aujourd'hui par cet agent, ou sous claim actif d'un pair.

Une fiche de portefeuille est renvoyée avec `source: "portfolio"` et des
identifiants synthétiques (`item.id = 0`, `campaign.id = 0`, `claim.id = 0`).
Aucun claim n'est écrit : il n'y a pas de ligne de file à verrouiller.
`services/calls.ts` accepte déjà `queueItemId = null`. « Passer » et
« Libérer » sont masqués pour ces fiches.

### Deux « portefeuilles » distincts — divergence connue

| | Portefeuille de la FILE (`claimPortfolioLead`) | Portefeuille des MÉTRIQUES (`services/metrics.ts`) |
| --- | --- | --- |
| archivé / fusionné | exclu | exclu |
| DNC | exclu | exclu |
| étape terminale (`signe`, `perdu`) | exclu | **inclus** (c'est `hiddenTerminal`) |
| téléphone vide | **NON exclu** | exclu |
| périmètre | `assigned_to = agent` | `assigned_to = agent` (agent) / tous (admin) |

Conséquence à connaître : un agent peut recevoir dans « Mon poste » une fiche
SANS numéro, alors que la page Prospects ne la lui affiche pas (le contrat de
métriques la compte dans `missingPhone`, donc hors du portefeuille
actionnable). Le comportement est **figé par un test de caractérisation**
(`tests/acceptance/lot0-acceptance.test.ts`, cas « DIVERGENCE CONSCIENTE ») :
il rend l'écart visible sans le corriger. L'alignement des deux périmètres
relève d'une décision produit, pas d'un correctif de stabilisation.

Le 204 transporte son motif dans `X-Queue-Reason` (`no_items`, `manual`,
`quota_*`). `server/index.ts` doit exposer cet en-tête en CORS, et
`src/lib/api.ts` le lit via `queue.nextDetailed()`.

## Deep link `/phoning?contact=<id>`

1. `GET /queue/next?contactId=<id>` (claim actif, claim, ou portefeuille) ;
2. si 204, le front retombe sur `GET /contacts/:id`, qui applique le contrôle
   d'accès (`canAgentAccessContact`). Un prospect d'un pair reste un 404 : le
   204 ne confirme jamais son existence.

L'URL est nettoyée après ouverture (`contact` retiré) pour qu'un rechargement
ne rejoue pas le lien.

## Contrats additifs

- `QueueNextResult.source?: "queue" | "portfolio"` — les clients antérieurs
  l'ignorent ;
- `X-Queue-Reason` sur les 204 de `/queue/next` ;
- aucune migration destructive, aucun changement de forme des routes
  existantes.

## Preuves

`tests/queue/queue.service.test.ts` couvre : visibilité assignée, réservation
incohérente (item B / contact A), distribution sans vol, réaffectation,
portefeuille soumis aux quotas, exclusions DNC/archivé/fusionné/terminal/déjà
appelé. `tests/queue/queue.routes.test.ts` couvre le contrat HTTP, le deep link
et `X-Queue-Reason`.

`tests/integrity/reassignment.test.ts` couvre l'affectation par filtres :
aperçu en lecture seule, plafond de 5 000, protection des fiches travaillées,
vol d'un autre propriétaire, `expectedCount` divergent (409) et annulation
(410 après 5 minutes, conflit signalé). `tests/contacts/contacts.routes.test.ts`
couvre la désassignation d'une **fiche unique** (`assignedTo: null`) et
`tests/regression/navigation-routes.test.ts` +
`tests/unit/permissions.test.ts` verrouillent l'écran admin unique
`/admin/attribution`.

`tests/acceptance/lot0-acceptance.test.ts` est la RECETTE du lot 0 : elle
rejoue les cinq critères d'acceptation de bout en bout sur l'application
Express réelle et PGlite (lead affecté servi par `/queue/next`, contrat de
métriques unique Prospects/Pipeline/Dashboard, plafond de 50 cartes, motifs
`no_items`/`manual`/`quota_*`, deep link `/phoning?contact=<id>` sans fuite
d'existence, navigation admin sans action agent, supervision en lecture seule
auditée).
