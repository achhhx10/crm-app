# Règles de portefeuille et de disponibilité

> Statut : proposition validée le 22 novembre 2026. Décrit la règle métier, pas l'implémentation.
> Principe directeur : **pas de plafond dur**, des **lots avec échéance**, une **exclusivité** par prospect.

---

## 1. Principes

1. **Un prospect, un agent.** Un prospect attribué n'est appelable que par son propriétaire. La file partagée ne sert qu'aux prospects non attribués ; dès qu'une fiche est attribuée, elle sort du pool commun. « Commercial » couvre les rôles `agent` et `manager` : un manager prospecte aussi, il peut donc détenir un lot. L'admin, jamais.
2. **Pas de maximum de portefeuille.** Un agent performant doit pouvoir recevoir beaucoup de fiches sans qu'on le bloque. Ce n'est pas un plafond qui protège la file, c'est l'échéance du lot.
3. **Un lot a une date.** Chaque attribution crée un lot daté, avec un objectif de couverture. À l'échéance, ce qui n'a pas été travaillé retourne à la file ; ce qui a été travaillé reste à l'agent.
4. **Rien d'automatique sans préavis.** Toute reprise de fiches est annoncée à J-2 (avertissement), puis exécutée à J+0. L'agent peut voir venir.
5. **Le stock et la qualité sont séparés.** L'activité (volume, présence) gère le portefeuille ; la qualité (taux de RDV, conversion) déclenche du coaching, jamais un retrait.

---

## 2. Les six règles

| # | Déclencheur | Condition | Action | Préavis |
|---|---|---|---|---|
| **R1** | J+7 après la certification | Moins de **100 appels** loggés depuis la certification | Le lot entier retourne à la file ; agent marqué « activation échouée » ; manager + admin notifiés | J+5 : avertissement |
| **R2** | 7 jours glissants (après la semaine 1) | Moins de **100 appels** sur 7 jours, **ou** aucune session depuis **5 jours ouvrés** | Retour des fiches **non travaillées** ; les fiches déjà appelées restent à l'agent | J+5 : avertissement in-app + e-mail |
| **R3** | J+30 après l'attribution du lot | Moins de **80 %** des fiches valides du lot appelées au moins une fois | Le reliquat non travaillé retourne à la file (motif « lot non consommé ») | J-3 et J-1 : relance |
| **R4** | Absence | Aucune connexion depuis 7 jours **hors congé validé** | Gel du portefeuille en lecture seule à J+5 ; retour du lot non travaillé à J+7 ; alerte manager | J+5 : gel annoncé |
| **R5** | Départ | Compte désactivé ou supprimé | Retour immédiat de tout le portefeuille à la file ; appels et deals conservés | — |
| **R6** | Qualité | Taux de RDV sous le seuil configuré, sur 200 appels — **règle désactivée par défaut** tant que le seuil n'est pas fixé | **Coaching**, pas de désassignation | Plan de coaching proposé au manager |

**Objectifs affichés à l'agent :** 100 appels minimum par semaine (seuil de maintien), 300 appels conseillés (objectif), soit environ 50 à 60 par jour ouvré.

---

## 3. Ce qui compte comme « travaillée »

- Une fiche est **travaillée** dès qu'au moins **un appel est loggé avec un résultat** (y compris « pas décroché », « messagerie », « numéro invalide »).
- Un **numéro invalide** ne compte pas dans le dénominateur de couverture : il est retiré du lot et signalé à l'admin.
- Une fiche **appelée 10 fois** ne vaut pas 10 fiches travaillées. La règle porte sur les fiches distinctes, pas sur le nombre d'appels.
- Une fiche **signée, perdue ou convertie en rendez-vous** sort du lot et n'entre plus dans le calcul.

---

## 4. Congés

### Flux

1. L'agent dépose une demande : dates de début et de fin, motif facultatif.
2. Le **manager** valide ou refuse. **L'admin peut valider à sa place, à tout moment** — notamment quand le manager est absent. La décision est tracée avec son auteur, et le manager en est notifié même s'il n'a pas décidé.
3. Pendant le congé : compteurs R1, R2 et R4 **gelés**, échéance R3 **repoussée** du nombre de jours de congé.
4. À la fin du congé : les compteurs reprennent au jour 1, sans pénalité.

### Détails

- Le gel s'applique de la date de début 00:00 à la date de fin 23:59, fuseau Europe/Zurich.
- Une demande déposée après coup est acceptée si le manager la valide ; elle ne réactive pas rétroactivement une règle déjà exécutée.
- Un congé chevauchant l'échéance d'un lot repousse l'échéance d'autant.
- Un agent en congé n'apparaît pas dans les alertes « agent inactif » de la supervision.

---

## 5. Ce que l'agent voit (texte exact)

### 5.1 À la réception du premier lot — écran d'accueil

> **Ton lot de prospection**
>
> Ces {N} prospects sont à toi. Personne d'autre ne les appellera.
>
> - **100 appels dans les 7 premiers jours** après ta certification. C'est le minimum pour démarrer. Sinon, le lot retourne à la file.
> - **Ensuite, 100 appels par semaine minimum** — 300 conseillés — et jamais plus de 5 jours ouvrés sans session.
> - **Échéance du lot : 30 jours.** À cette date, les fiches que tu n'as pas appelées retournent à la file. Celles que tu as travaillées restent à toi.
> - **Une fiche est travaillée** dès que tu enregistres un appel avec un résultat. Les numéros invalides ne comptent pas contre toi.
> - **Congé :** demande-le dans l'app. Pendant ton congé, les compteurs sont gelés et l'échéance est repoussée.
> - **Ce qui ne dépend pas de toi :** un taux de rendez-vous faible déclenche un coaching, pas un retrait de portefeuille.
>
> [ J'ai compris ] — coché une fois, conservé dans le journal.

### 5.2 En permanence — carte « Mon lot » dans Ma journée

> **Mon lot · 500 fiches · échéance 22/12**
> 312 travaillées (62 %) · 188 restantes · à ton rythme : terminé le 12/12
> 100 appels cette semaine (minimum atteint) · 300 conseillés
> [ Voir mes règles ]

La carte change de couleur à J-3 (orange) et à J+0 (rouge), jamais avant.

### 5.3 Notifications

- **J-3 avant échéance** : « Il te reste 40 fiches à travailler dans ton lot, échéance dans 3 jours. »
- **J+5 sans rythme** : « Tu n'as pas atteint 100 appels cette semaine. Sans reprise, les fiches non travaillées retourneront à la file dans 2 jours. »
- **Congé validé** : « Ton congé du 2 au 9 décembre est validé. Tes compteurs sont gelés et l'échéance du lot repoussée de 8 jours. »

### 5.4 Où la règle est consultable

- **Formation → Mon parcours** : section « Règles de portefeuille » (lecture seule).
- **Réglages → Mes règles** : la même page, accessible à tout moment.
- **Ma journée → carte Mon lot → « Voir mes règles »**.
- **Fiche prospect** : mention « Attribué le 22/11 · lot #12 · échéance 22/12 ».
- **Messagerie** : rien. Les règles ne se négocient pas par chat.

---

## 6. Ce que le manager voit et fait

- **Demandes de congé** : approuver / refuser, avec l'impact affiché (« gèle le lot d'Alice, repousse l'échéance de 8 jours »).
- **Portefeuilles de son périmètre** : charge, lot, couverture, échéance, drapeau « à risque » à J-3 ou après 5 jours de silence.
- **Reprise manuelle limitée** : le manager peut renvoyer à la file partagée des fiches de son périmètre (départ, réorganisation), avec un motif tracé ; il ne peut pas les transférer à un autre commercial — c'est l'affaire de l'admin.
- **Coaching** : les agents R6 apparaissent dans la file d'écoute.

## 7. Ce que l'admin voit et fait

- **Attribution** : créer un lot (sélection ou filtre), choisir l'agent, fixer l'échéance (30 jours par défaut), confirmer. Toute attribution crée un lot daté.
- **Portefeuilles** : toutes les charges, tous les lots, les reliquats, les motifs de retour.
- **Retrait manuel** : l'admin PEUT retirer des fiches, y compris déjà travaillées (décision du 23 novembre 2026). Le retrait exige un **motif écrit**, crée un lot de type `withdrawal` et reste lisible dans l'historique. Un retrait n'a pas d'échéance et ne remplace jamais une règle automatique.
- **Congés** : vue globale, validation en dernier recours.
- **Journal** : chaque attribution, avertissement, retour de fiches et changement de règle est tracé ; l'historique des lots est consultable depuis l'écran d'attribution.

---

## 8. Cas limites

| Cas | Règle |
|---|---|
| Agent certifié qui ne reçoit aucun lot | R1 ne s'applique pas (pas de lot = rien à perdre) ; alerte admin « à attribuer » à J+1 |
| Agent en congé pendant la semaine 1 | R1 est repoussé d'autant |
| Agent qui change d'équipe | Les lots suivent l'agent ; l'échéance ne change pas |
| Prospect attribué puis désactivé (DNC) | Retiré du lot, ne compte pas dans la couverture |
| Lot de 50 fiches au lieu de 500 | Les mêmes règles s'appliquent ; la couverture est calculée sur la taille réelle du lot |
| Agent qui travaille 200 fiches en 5 jours | Peut recevoir un nouveau lot immédiatement, sans attendre l'échéance |

---

## 9. Décisions prises, et ce qui reste suspendu

**Prises :**

1. **Congé en l'absence du manager** : l'admin peut valider à tout moment. La décision est tracée avec son auteur ; aucune demande ne reste bloquée.
2. **R6 (qualité)** : la règle reste **désactivée** tant que le seuil n'est pas fixé. On mesure d'abord, on décide ensuite.

**Ce que « mesure d'abord » veut dire concrètement :**

- On calcule le taux de RDV par agent (RDV ÷ appels décrochés, et RDV ÷ appels loggés) sans rien déclencher.
- On l'affiche dans Pilotage → Mon équipe, avec la médiane et les quartiles, pas seulement la moyenne.
- Au bout de 30 jours ou de 2 000 appels, l'app propose un seuil (« les 25 % les moins performants sont sous 4,2 % de RDV — veux-tu activer le coaching à 5 % ? »).
- Le seuil reste modifiable à tout moment, et son activation est journalisée.

Ainsi, R6 ne peut pas sanctionner un agent avant que tu aies vu une distribution réelle.


---

## 10. État d'implémentation — 22 novembre 2026

**Livré et vérifié en local**

- Migration `0059_portfolio.sql` : lots (`due_at`, `kind`, clôture), `contacts.portfolio_batch_id` + `assigned_at`, table `leave_requests`.
- `GET /api/portfolio/me` : lot courant, couverture, appels sur 7 jours, congé, risque.
- `GET /api/portfolio/overview` : manager (périmètre) et admin (tous).
- `POST /api/portfolio/batches` : création d'un lot daté, par identifiants ou filtres ; refuse une cible admin ou désactivée.
- `GET /api/portfolio/agents`, `GET /api/portfolio/stats` (R6 en observation, seuil `null`).
- `GET/POST /api/portfolio/leaves`, `PATCH /api/portfolio/leaves/:id/decision`, `POST .../cancel`.
- Worker horaire `server/workers/portfolio.ts` : R1, R2, R3, R4, R5 ; idempotent, notifications dédupliquées, aucune exécution au démarrage.
- Carte « Mon lot » dans Ma journée, page `/regles-portefeuille`, formulaire de congé, validation manager/admin.
- Écran admin `/admin/portefeuilles` : charges, lots, création par filtres.
- Bouton « Créer un lot… » dans la sélection de Prospects : la sélection cochée devient un lot daté.
- Carte « Portefeuilles de l'équipe » dans Mon équipe : rythme insuffisant, lot à J-3, agents en congé.
- Bloc « Qualité — observation (R6) » dans Portefeuilles : médiane, premier quartile, seuil non fixé.
- Contrôle serveur : `assignedTo` doit être un agent ou un manager actif (les managers prospectent) ; un admin est refusé.
- Tests : `tests/portfolio/rules.test.ts` (7 tests), 80 tests Contacts inchangés au vert, typecheck 0 erreur, build Vite OK.

**Non livré dans cette passe**

- L'écran à trois colonnes avec glisser-déposer (file partagée / agents / aperçu) : le flux actuel reste « sélectionner → créer un lot » et « Portefeuilles → filtres ».
- La vue manager des risques de son équipe (l'API `overview` est prête, l'écran n'est pas monté dans « Mon équipe »).
- Les notifications e-mail à 24 h et le push : la notification in-app existe, l'outbox e-mail n'est pas branchée sur ces événements.
- La proposition automatique de seuil R6 après 30 jours : le calcul de distribution existe, la proposition n'est pas affichée.
