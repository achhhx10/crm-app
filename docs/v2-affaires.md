# V2 — Affaires : un seul objet de vérité commercial

> **Date** : 24 octobre 2026
> **Branche** : `v2` (HEAD `b0887c2` au moment du chantier)
> **Périmètre** : `src/pages/AffairesPage.tsx`, `src/pages/DealsPage.tsx`,
> `src/pages/PipelinePage.tsx`, `src/lib/permissions.ts`,
> `src/components/layout/Header.tsx`, `src/routes/agent.tsx`, tests associés.

## 1. Le problème

Deux écrans racontaient l'activité commerciale, et aucun ne la racontait en
entier :

| Écran | Ce qu'il montrait | Ce qu'il taisait |
| --- | --- | --- |
| `/pipeline` | Un kanban de **7 étapes de prospection** (`contacts.stage`) | Aucun montant, aucune signature, aucun propriétaire |
| `/deals` | Les **affaires** (montant, type de site, statut, signature, lignes de devis) | Absent du menu : accessible seulement par URL |

Un commercial voyait donc un « pipeline » sans argent, et un module d'affaires
invisible. Les deux vocabulaires (« pipeline », « deal ») désignaient le même
sujet à des niveaux différents, sans que l'interface le dise.

## 2. La décision

**Une affaire EST un deal.** Il n'y a qu'un seul objet commercial, une seule
table (`deals`), et un seul écran : **`/affaires`**.

- `/affaires` propose deux vues du même jeu de données :
  - **Liste** — contact, montant EUR (2 décimales), type de site, statut,
    propriétaire, date de création, date de signature, actions ;
  - **Kanban** — trois colonnes : **En cours / Signé / Perdu**.
- Le suivi par **étape de prospection** n'est plus un écran autonome : il reste
  dans **Prospects** (le champ `stage` y est déjà éditable, y compris sur la
  fiche prospect). Une étape n'est pas un montant ; les mélanger produisait le
  pipeline sans chiffre d'affaires.
- `/pipeline` et `/deals` **redirigent** vers `/affaires` : les signets de la V1
  continuent de fonctionner, sans second écran à maintenir.
- L'entrée de menu « Pipeline » devient « **Affaires** », pour l'admin **et**
  pour l'agent. L'admin garde son icône historique ; l'agent gagne l'entrée qui
  lui manquait.
- L'ancien kanban d'étapes (`PipelinePage.tsx`) reste dans le dépôt — sa
  mécanique de déplacement et ses messages d'erreur documentent un
  comportement encore utile — mais **aucune route ne le monte**. Il n'est donc
  plus accessible, ce qui est le contrat : une route morte ne doit pas rester
  cliquable.

## 3. Redirections role-aware

| Rôle | `/pipeline` | `/deals` | `/affaires` |
| --- | --- | --- | --- |
| admin | → `/affaires` | → `/affaires` | écran |
| agent | → `/affaires` | → `/affaires` | écran (ses affaires) |
| manager | → `/manager` | → `/manager` | redirigé vers `/manager` |

La décision vit dans une seule fonction, `affairesLandingForRole`
(`src/lib/permissions.ts`), utilisée par le composant `AffairesRedirect`. Un
manager n'a pas de périmètre commercial propre : l'API ne lui renverrait aucune
affaire, et un écran vide serait un mensonge de plus.

## 4. Fonctionnalités conservées de `DealsPage`

- statistiques : total, affaires signées, CA total, CA signé sur la période,
  taux de closing ;
- filtres : période (presets + personnalisée), recherche, statut, propriétaire
  (admin) ;
- création d'une affaire (sélection du prospect, montant, type de site,
  statut) ;
- édition (montant, type de site, statut) ;
- lignes de devis (`DealLinesDialog`) ;
- suppression réservée à l'admin, avec confirmation nominative ;
- états d'erreur V1 : l'erreur prime sur le vide, un rafraîchissement raté
  conserve les lignes déjà affichées et date le dernier succès.

## 5. Ce qui a été ajouté

- **Tri** par montant, date de création et date de signature (en-têtes
  cliquables, `aria-sort` renseigné). Les valeurs absentes restent en fin de
  liste quel que soit le sens.
- **Pagination** 20 par page sur la vue Liste.
- **La période filtre désormais la LISTE**, et plus seulement les statistiques.
  C'est ce que le sélecteur laissait croire dans l'ancien écran ; le libellé
  « Ce mois » par défaut masque donc les affaires plus anciennes — le compteur
  « X affichées sur Y au total » et le bouton « Tout » rendent l'écart visible.
- **Filtre propriétaire** (admin) avec « Non attribuées ».
- **Kanban** : cartes avec contact, montant, propriétaire, type de site, dates ;
  changement de statut par boutons explicites (*Rouvrir / Signer / Perdre*) et
  par **drag-and-drop**.
- **Échec explicite** : un changement refusé nomme l'affaire, le statut visé et
  la cause (dont le refus métier `close_deal_required`), puis indique que le
  statut précédent a été restauré. Un bouton « Réessayer le changement » rejoue
  l'action.
- **Accessibilité** : aucune carte du kanban n'est un `<Link>` contenant des
  `<button>` ; le nom du contact est un lien, les actions sont ses frères.

## 6. Limite assumée : fenêtre de chargement

L'API `GET /deals` ne filtre aujourd'hui que par `page`, `limit` et
`contactId`. Les filtres de l'écran (recherche, statut, propriétaire, période)
et le tri s'appliquent donc sur une **fenêtre complète chargée côté client** :
100 affaires par requête, plafond **1 000**, les plus récentes (l'API trie par
`created_at DESC`).

Quand le portefeuille dépasse ce plafond, l'écran **le dit** explicitement au
lieu de laisser croire que la liste est exhaustive. Prochaine étape naturelle :
pousser ces filtres dans `GET /deals` (statut, propriétaire, période, tri) et
supprimer le plafond client. Ce chantier est volontairement hors périmètre ici
(le serveur n'est pas modifié).

## 7. Vérifications

```bash
npm run typecheck
npm test
npm run test:e2e
npm run build
```

Tests dédiés :

- `tests/unit/permissions.test.ts` — entrées « Affaires » (admin + agent),
  absence de « Pipeline », destination role-aware ;
- `tests/regression/navigation-routes.test.ts` — `/affaires` déclarée,
  `/pipeline` et `/deals` montent `AffairesRedirect`, aucune route orpheline
  hormis les redirections de signets ;
- `tests/deals/affaires.logic.test.ts` — montants à 2 décimales, filtres
  (recherche sans accents, statut, propriétaire, période en jour local), tri,
  pagination, regroupement kanban, messages d'échec, chargement par pages ;
- `tests/deals/deals.error.test.ts` — erreur ≠ vide (contrat V1-F conservé) ;
- `tests/e2e/affaires.spec.ts` — rendu SSR de la Liste et du Kanban : colonnes,
  montants formatés, cartes déplaçables, boutons de statut, absence de
  `<button>` dans un `<a>`, redirections et navigation.

## 8. Ce qui n'a pas changé

- Le schéma `deals` et les routes serveur : aucune migration, aucun contrat
  d'écriture modifié.
- Le suivi `contacts.stage` et la fiche prospect.
- La formation, la supervision et les autres écrans de la Vague 2.
