# Registre de décisions — CRM V2.3

**Statut** : base d'exécution validée le 23 octobre 2026.
**Règle** : une décision `CONFIRMED` ne peut être rouverte que par une nouvelle
décision explicite. Les sujets non tranchés restent `PENDING` et ne doivent pas
être inventés dans le code.

| ID | Sujet | Décision | Statut |
|---|---|---|---|
| D01 | Base documentaire | Claude V2.2 fusionné est la base d'exécution ; GPT6 est la couche de durcissement. | CONFIRMED |
| D02 | Page canonique | Une seule page canonique par usage. Aucun doublon V1/V2. | CONFIRMED |
| D03 | Accueil admin | `/` = Tableau de bord global, avec « À faire aujourd'hui ». | CONFIRMED |
| D04 | Ma journée admin | `/today` = Ma journée personnelle de l'admin, distincte du Tableau de bord. | CONFIRMED |
| D05 | Ma journée agent | `/today` = Ma journée de l'agent ; c'est son accueil. | CONFIRMED |
| D06 | Pilotage / Supervision | `/admin/pilotage` et `/admin/live` restent deux pages distinctes. | CONFIRMED |
| D07 | Analyse | Analyse est d'abord un onglet de Pilotage, pas une page de premier niveau. | CONFIRMED |
| D08 | Prospects admin | Page « Prospects » avec la table V1, filtres, colonne « Agent assigné », filtre « Non assignés ». | CONFIRMED |
| D09 | Prospects agent | Page « Mes prospects » ; seuls les prospects assignés à l'agent, filtrage serveur obligatoire. | CONFIRMED |
| D10 | Affectation | La table d'abord, le panneau Équipe ensuite ; critères, aperçu, confirmation. | CONFIRMED |
| D11 | Certification | Certification complète ou partielle, par capacités (`call`, `book_meeting`, `close_deal`, `view_amounts`, etc.). | CONFIRMED |
| D12 | Droit de conclure | `call` et `book_meeting` : certification partielle suffisante. `close_deal` : flag admin `can_close` **ET** certification complète ou scope `close_deal`. | CONFIRMED |
| D13 | Révocation | Retrait immédiat, motivé, audité. | CONFIRMED |
| D14 | Ville | Attribut normalisé + alias. Aucune règle automatique de couverture. Indicateur non bloquant « villes sans agent actif ». | CONFIRMED |
| D15 | Manager P2 | `team_manager` avec périmètre département et/ou pays. Voit, réassigne, certifie, coache. Pas de validation de paiement ni de paramètres globaux. | CONFIRMED |
| D16 | Candidat test | 100 vrais prospects par défaut. Aucune durée fixe. Décision manuelle quand les 100 sont traités ou quand l'admin juge les données suffisantes. | CONFIRMED |
| D17 | Refus candidat | Soft delete, historique conservé, non-travaillés au pool, travaillés en cooldown. | CONFIRMED |
| D18 | Messagerie | Modification et suppression de messages, gestion des groupes, tombstone, audit. | CONFIRMED |
| D19 | Correctifs UI | « Voir en lecture seule », « Mon compte » centré en rail replié, bouton « Pilotage » dans Formation, double actif Conformité, slider Prévision. | CONFIRMED |
| D20 | Après-vente / production | Dans le périmètre ferme, pas conditionnel. | CONFIRMED |
| D21 | Commissions | Sur CA encaissé vérifié, jamais sur un montant signé non encaissé. | CONFIRMED |
| D22 | Incertitudes | Aucune décision arbitraire : les sujets non tranchés restent `unconfigured`, `draft` ou `disabled`. | CONFIRMED |
| D23 | Git / production | Aucun commit, push, déploiement ou usage de la production sans validation explicite. | CONFIRMED |
| D24 | Cooldown candidat | 30 jours après refus ; libération anticipée possible par l'admin, libération automatique des cooldowns échus. | CONFIRMED |
| D25 | Reporting | Devise EUR, base HT. L'historique existant est considéré comme EUR (pas de conversion). | CONFIRMED |
| D26 | Pays/langues | Suisse (FR/DE/IT), France (FR), Allemagne (DE). | CONFIRMED |
| D27 | Manager | Nouveau rôle `manager`, scope département ET pays (intersection si les deux sont renseignés), départements admin. | CONFIRMED |
| D28 | Catalogue | Offres simples (nom, description, prix EUR HT, actif) + lignes libres sur les devis. | CONFIRMED |
| D29 | Production | Workflow signé → à faire → en cours → livré → maintenance, validation admin à chaque transition. | CONFIRMED |
| D30 | Encaissements | Vérification admin manuelle, auditée ; aucun calcul de commission. | CONFIRMED |
| D31 | Commissions | Module laissé DÉSACTIVÉ à la demande ; aucun taux ni montant de commission publié. D21 reste la règle si réactivation un jour. | CONFIRMED |
| D32 | Académie V2 | Le pack **Prospection Academy 1.0.0** remplace le cursus legacy comme parcours cible. Le programme `crm-n1` reste `published` et le gate legacy reste la règle tant qu'aucun programme du pack n'est publié pour la locale de l'agent. | CONFIRMED |
| D33 | Locales du pack | Trois locales sont livrées et importées : `fr-FR`, `fr-CH`, `de-DE`. `de-CH` et `it-CH` ne sont **pas** fournis ; la couverture suisse reste partielle (écart documenté dans `docs/training-v2.md` §9). | CONFIRMED |
| D34 | Périmètre du pack | 10 modules de cours M00 → M09 **+ FINAL** (2 variantes d'examen), 32 leçons officielles, 100 QCM, 30 réponses ouvertes, 24 cas décisionnels, 12 simulations et 2 examens par locale. L'atelier KPI M08 est un bloc hors décompte ; `FINAL` n'est pas un module de cours. | CONFIRMED |
| D35 | Import et revue | L'import est **idempotent**, strictement en `draft` (`is_published = FALSE`), et crée 27 entrées de revue par locale (17 pack + 10 modules) ainsi que les 3 couples d'approbation marché `CH/fr-CH`, `FR/fr-FR`, `DE/de-DE`, tous `needs_review`. Aucune approbation n'est automatique. | CONFIRMED |
| D36 | Publication et réinitialisation | Publier exige `confirm=true`, un motif, la revue complète et le marché approuvé. La publication archive l'ancien programme de la locale, publie le contenu et **révoque les N1 actives de cette locale uniquement** (`program_replaced`) : ses agents repassent le parcours, les autres locales gardent leur N1. L'impact est exposé avant confirmation par `GET /publications/impact`. Action **manuelle** de l'admin, jamais déclenchée par l'import. | CONFIRMED |
| D37 | Barrières d'activation | Les **10 barrières cumulatives** du pack (programme publié, compétences critiques, modules, quiz, FINAL-A/B, 2 simulations, approbation agent, langue, marché, certification) sont la règle en mode V2. La barrière prospect s'y ajoute pour le phoning. `close_deal` exige en plus FINAL-A/B si un programme V2 est publié. | CONFIRMED |
| D38 | Console de revue | La console admin `/admin/formation` porte la revue V2 : programmes et volumes, file de revue, matrice des 9 couples marché × locale, blocages de publication, approbations de marché et notation des productions. L'onglet N1 historique est conservé. | CONFIRMED |
| D39 | Publication ciblée par locale | Une publication ne révoque que les N1 actives des agents dont la **locale effective** est celle du programme : `FR` → `fr-FR`, `DE` → `de-DE`, `CH` → `fr-CH` avec repli `de-DE` si l'agent est qualifié `de-DE` et non qualifié `fr-CH`, autre pays → `fr-CH`. Les autres locales conservent leur N1 et, si elles n'ont aucun programme V2, leur accès legacy `crm-n1`. L'impact est exposé avant confirmation (`GET /publications/impact` → `{ locale, agentsAffected }`) et renvoyé par `POST /publications`. **Écart connu** : la console `/admin/formation` affiche encore un avertissement global « toutes les N1 actives sont révoquées » et ne consomme pas encore `impact` ; le serveur reste la source de vérité. | CONFIRMED |

## Sujets PENDING

| ID | Sujet | Statut |
|---|---|---|
| P05 | Critères exacts d'un RDV qualifié | PENDING |
| P08 | Fenêtre d'édition et rétention des messages | PENDING |
| P09 | Liste exacte des capacités certifiables | PENDING |
| P11 | Analyse : onglet ou page de premier niveau | PENDING (onglet par défaut) |


### Notes d'implémentation P0 (sans clore les PENDING)

- **P08** : l'édition et le tombstone sont implémentés, mais **aucune fenêtre
  d'édition ni durée de rétention n'est configurée**. Les messages restent
  modifiables/supprimables selon les droits et les tombstones sont conservés
  avec le fil. Une purge future devra être décidée puis ajoutée explicitement.
- **P09** : le lot P0 implémente les quatre capacités nommées par D11/D12
  (`call`, `book_meeting`, `close_deal`, `view_amounts`). La liste *exacte* et
  son éventuelle extension restent PENDING : le serveur refuse toute capacité
  hors de cette liste tant qu'une nouvelle décision ne l'a pas élargie.
- **D14** : `contacts.city` est normalisé à l'écriture (espaces + alias
  canoniques) et l'indicateur non bloquant « villes sans agent actif » est
  exposé dans l'onglet Qualité des données. Aucune règle automatique de
  couverture n'a été ajoutée ; l'alias est une décision admin auditée.
- **D20/D21** : la production est active avec le workflow D29, le catalogue
  D28 et les encaissements vérifiés manuellement D30. Les commissions restent
  désactivées (D31) : aucun taux ni montant n'est publié. La règle D21 (CA
  encaissé vérifié) reste la référence si le module est réactivé un jour.
- **D15/D27** : le rôle `manager` est scopé par département et pays
  (intersection quand les deux sont renseignés). Il voit, réassigne, certifie
  et coache uniquement les agents de son périmètre ; il n'accède ni aux
  paiements, ni aux paramètres globaux, ni aux autres départements/pays.
- **D16/D17** : le test candidat est un lot de prospects réels (100 par défaut)
  réservé à un agent, sans date de fin. La décision est manuelle. Le refus
  désactive le compte (soft delete), rend les non-travaillés au pool et place
  les travaillés en cooldown 30 jours (D24), avec libération anticipée possible
  par l'admin et libération automatique des cooldowns échus.
- **D32/D33/D34** : le pack Prospection Academy 1.0.0 est importé dans trois
  programmes distincts (`fr-CH`, `fr-FR`, `de-DE`), tous en `draft`. Le legacy
  `crm-n1` (`fr`, `fr-v1`) reste `published` ; le gate conserve donc le mode
  legacy tant que le pack n'est pas publié. Les volumes par locale sont
  10 modules / 33 blocs (32 leçons + atelier KPI) / 10 quiz / 100 QCM /
  30 ouvertes / 24 décisions / 12 simulations / 2 examens.
- **D35** : l'import est un script hors serveur (`scripts/import-academy-pack.mjs`)
  qui ne lit jamais `.env`, vérifie l'intégrité SHA-256 du manifeste, puis
  écrit par transaction et par locale. Un rejeu ne duplique rien. Les contenus
  restent `is_published = FALSE` et le programme en `draft` : l'import ne
  publie **jamais**.
- **D36** : la publication passe par `POST /api/admin/training/v2/publications`
  avec `confirm=true` et un motif. Elle est refusée si une revue est `pending`
  ou `rejected`, si le marché n'est pas `approved`, ou si le contenu est
  incomplet. Quand elle aboutit, elle archive l'ancien programme de la locale,
  publie tout le contenu, écrit un instantané dans `training_publications` et
  **révoque les N1 actives de cette locale uniquement**
  (`revoke_reason = 'program_replaced'`). Mapping pays → locale : `FR` →
  `fr-FR`, `DE` → `de-DE`, `CH` → `fr-CH` avec repli `de-DE` pour un agent
  qualifié `de-DE` et non qualifié `fr-CH`. Aucune révocation n'est faite à
  l'import ; la publication reste un geste manuel de l'admin.
- **D37** : `evaluateTrainingGateV2` est la source unique. Les 10 barrières
  sont cumulatives ; `allowed = barriers.every(ok)`. Quand une locale n'a
  **aucun programme V2**, le gate évalue le programme legacy publié `crm-n1`
  (barrières V2 non applicables en `legacy_mode`) ; le middleware conserve le
  mode `legacy` et `canCall`. Si un programme existe mais reste `draft`, le
  gate renvoie `no_published_program` et le middleware assure le repli N1. La
  révocation reste un veto immédiat dans les deux modes (empreinte de
  certification, TTL 5 s pour le reste).
- **D38** : `/admin/formation` expose la console V2 (revue, marchés, blocages,
  publication) tout en conservant l'onglet N1. La matrice des marchés montre
  les **9 couples** (3 marchés × 3 locales) ; seuls les couples portés par un
  programme ont une ligne d'approbation, et aucun n'est approuvé par défaut.
- **D39** : le mapping pays → locale effective est dupliqué volontairement à
  l'identique dans `resolveGateLocale` (`server/services/training.ts`) et dans
  `agentEffectiveLocaleSql` (`server/services/trainingV2.ts`) : le gate et la
  révocation doivent compter les mêmes agents. `publishProgram` calcule la
  liste des agents avant la transaction puis restreint l'`UPDATE` à ces
  `user_id` ; `revokedCertifications` et `impact.agentsAffected` portent sur
  des agents distincts. Le repli legacy du gate n'ajoute **pas** la barrière
  `prospect_eligible` : une fiche d'un pair doit rester un `204` silencieux
  (non-divulgation), pas un `403 prospect_out_of_scope`. L'avertissement de la
  modale UI reste global (écart connu, sans effet sur les données).

## Règles d'application

1. Un écran sans données suffisantes affiche un état vide explicite, jamais un
   chiffre inventé.
2. Un refus métier est une réponse lisible (403/409), pas une panne.
3. Toute mutation d'affectation, de certification, de suppression ou de
   paramètre global est auditée.
4. Le serveur est la source de vérité des périmètres ; l'interface ne fait que
   refléter ce que le serveur autorise.
