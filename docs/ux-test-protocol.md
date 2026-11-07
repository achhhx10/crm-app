# Protocole de test utilisateur — les 4 écrans agent sur téléphone

**Date** : 7 novembre 2026  
**Statut** : prêt à exécuter  
**Propriétaire** : Produit / UX  
**Version** : 1.0  
**Périmètre** : `/today` (Aujourd’hui), `/phoning` (Poste d’appel), `/contacts` (Prospects), `/affaires` (Ventes)  
**Hors périmètre** : l’assistant d’attribution admin (`/admin/attribution`), le desktop, la gestion de compte et la formation.

Ce protocole valide une chose précise : **un agent commercial, sans formation ni accompagnement, peut-il faire sa journée sur son téléphone personnel dans les quatre écrans refondus ?** Il ne mesure pas la satisfaction générale, ni la qualité commerciale des appels.

---

## 1. Objectif et décisions attendues

### 1.1 Question principale

> Les quatre écrans agent sont-ils utilisables sans formation, sur un téléphone, par un agent pressé qui appelle depuis son propre mobile ?

### 1.2 Questions opérationnelles

1. L’agent trouve-t-il sa priorité du jour et lance-t-il son premier appel en moins de **60 secondes** ?
2. Après un appel, peut-il enregistrer le résultat et enchaîner sur le prospect suivant en moins de **30 secondes** ?
3. Retrouve-t-il un prospect d’une ville donnée sans site web et l’appelle-t-il en moins de **45 secondes** ?
4. Fait-il avancer une vente à l’étape suivante, puis annule-t-il son changement en moins de **30 secondes** ?
5. Retrouve-t-il un prospect appelé la veille et lit-il sa prochaine action en moins de **30 secondes** ?

### 1.3 Décisions prises à l’issue du test

- **Go / no-go** sur la mise en usage courant des quatre écrans.
- **Top 3 des frictions** à corriger en priorité.
- **Plan d’itération** : correctifs, propriétaires, délais, re-test.

---

## 2. Participants et éthique

### 2.1 Profil des participants

| Participant | Profil recherché | Ce que l’on veut observer |
|---|---|---|
| **P1** | À l’aise avec les outils numériques, utilise son smartphone tous les jours, a déjà utilisé un CRM | La vitesse et les raccourcis ; les attentes d’un utilisateur expérimenté |
| **P2** | Moins à l’aise : téléphone surtout pour appeler et envoyer des messages, évite les interfaces complexes | La découvrabilité, la confiance, les mots qui bloquent |

- **2 participants**, **30 minutes chacun**, sur **leur téléphone personnel** (c’est le contexte réel : les agents appellent depuis leur mobile).
- Recrutement de **volontaires**, hors lien hiérarchique direct avec le facilitateur. Ne pas dévoiler le détail des tâches à l’avance.
- Aucun participant n’est évalué sur sa performance. Le test porte sur l’interface, pas sur la personne.
- Prévoir une contrepartie neutre : temps de travail rémunéré ou pause dédiée. Aucun bonus lié au résultat.

### 2.2 Consentement

À lire et faire signer avant la session (texte en annexe A) :

- objet du test et durée ;
- enregistrement **optionnel** de l’écran et de la voix ; refus possible sans conséquence ;
- anonymisation : les participants sont nommés **P1** et **P2** dans toutes les notes et tous les rapports ;
- droit d’arrêter à tout moment, sans justification ;
- conservation des enregistrements et notes brutes **90 jours**, puis suppression ; la synthèse anonymisée est conservée ;
- aucune donnée réelle de prospect, aucun appel réel.

### 2.3 Données et anonymisation

- **Jamais** de nom, e-mail, téléphone, adresse ou contenu d’appel d’un prospect réel dans les notes.
- Le jeu de données est **fictif** et utilise un numéro de test (voir §3.3).
- Les verbatims sont retranscrits sans nom de personne ni nom d’entreprise.
- Les enregistrements sont stockés dans un dossier à accès restreint (produit + UX), supprimés à J+90.
- Le rapport final ne contient que P1/P2, des verbatims anonymisés et des observations.

### 2.4 Ce que le test n’est pas

- Ce n’est pas une évaluation individuelle, un test de recrutement ou un contrôle qualité des appels.
- Ce n’est pas une recette fonctionnelle : les bugs bloquants sont notés, mais la recette technique reste du ressort de l’équipe.
- Ce n’est pas un test d’accessibilité complet : il vérifie l’usage à une main et les cibles tactiles, pas les lecteurs d’écran.

---

## 3. Environnement et jeu de données

### 3.1 Matériel et contexte

- Téléphone personnel du participant, **portrait**, **une main** autant que possible, réseau 4G ou Wi-Fi stable.
- Navigateur habituel du participant (Safari ou Chrome). Noter OS, navigateur et version.
- L’application est ouverte après connexion ; l’agent arrive sur **Aujourd’hui**.
- Notifications système coupées pour éviter les interruptions.
- Pas de desktop, pas de souris, pas de clavier externe.

### 3.2 Compte et environnement

- **Un compte de test par participant**, jamais le compte réel de l’agent.
- Environnement de recette identique à la production (même build), ou production avec un compte de test isolé et un jeu de données fictif.
- La formation initiale est **validée** (`canCall = true`) : le poste d’appel ne doit pas être bloqué par le gate N1, sinon la tâche 1 mesurerait le gate et non la priorité du jour.
- Quota d’appels du jour disponible ; aucun prospect en « Ne pas appeler » dans le jeu de test.
- Réinitialiser le jeu de données entre P1 et P2 (mêmes volumes, mêmes dates relatives).

### 3.3 Jeu de données minimal

Créer un jeu **fictif** de 40 à 60 prospects. Tous les numéros de téléphone pointent vers **le téléphone de test du facilitateur** (ou une ligne de test dédiée). Aucun vrai prospect ne doit pouvoir être appelé.

| Élément | Quantité | Contrainte |
|---|---:|---|
| Prospects dans le portefeuille | 40–60 | Noms d’entreprises fictifs, villes suisses réalistes |
| Prospects à Neuchâtel **sans site** (`pas_de_site`) | 3 | Avec téléphone, non DNC, visibles dans la vue « À appeler » |
| Prospects appelés **hier** | 2 | Un avec « À rappeler » + prochaine action datée ; un avec « RDV obtenu » + prochaine action datée |
| Relances dues aujourd’hui | 5 | Dont **2 en retard** pour que la carte de priorité soit parlante |
| Ventes ouvertes | 6 | Étapes `identifie`, `contacte`, `interesse`, `rdv_programme`, `proposition_envoyee` ; au moins une avec un bouton « Faire avancer » visible sur mobile |
| Ventes terminales | 2 | `signe` et `perdu`, pour vérifier qu’elles ne sont pas proposées à l’avancement |
| Prospects DNC | 0 | Le sujet est traité ailleurs ; ne pas polluer les tâches |
| Formation N1 | Validée | `canCall = true` |

**Point d’attention** : la tâche 3 exige un prospect de Neuchâtel **sans site**. Vérifier que le filtre « Ville = Neuchâtel » et « Site internet = Pas de site » renvoie bien au moins 3 résultats, et que ces prospects sont appelables (téléphone présent, non DNC, non archivés).

### 3.4 Checklist avant chaque session

- [ ] Compte de test connecté ; `canCall = true`.
- [ ] Carte « Ta priorité aujourd’hui » avec au moins 1 rappel dû et 1 en retard.
- [ ] 3 prospects Neuchâtel / Pas de site / téléphone présent.
- [ ] 2 prospects appelés hier avec une prochaine action lisible.
- [ ] 6 ventes ouvertes, dont une déplaçable vers l’étape suivante.
- [ ] Notifications coupées ; batterie suffisante ; réseau stable.
- [ ] Consentement signé ; enregistrement prêt (si accepté).
- [ ] Chronomètre et grille d’observation ouverts.
- [ ] Jeu de données réinitialisé si la session précédente l’a modifié.

---

## 4. Déroulé de la session (30 minutes)

| Phase | Durée | Contenu | Chronométré |
|---|---:|---|---|
| 0. Accueil | 3 min | Remerciements, consentement, vérification du matériel | Non |
| 1. Échauffement | 2 min | « Ouvre l’application et montre-moi comment tu passes d’un écran à l’autre. » | Non |
| 2. Tâche 1 | 1–3 min | Priorité du jour + premier appel | **Oui** |
| 3. Tâche 2 | 1–2 min | Résultat d’appel + prospect suivant | **Oui** |
| 4. Pause courte | 1 min | Retour au calme, pas de feedback | Non |
| 5. Tâche 3 | 1–3 min | Prospect de Neuchâtel sans site + appel | **Oui** |
| 6. Tâche 4 | 1–2 min | Avancer une vente + annuler | **Oui** |
| 7. Tâche 5 | 1–2 min | Prospect appelé hier + prochaine action | **Oui** |
| 8. Debrief | 5 min | 5 questions + SEQ globale | Non |
| 9. Clôture | 2 min | Remerciements, suites, anonymisation | Non |

**Ordre imposé** : les tâches 1 et 2 sont consécutives (l’appel de la tâche 1 sert de contexte à la tâche 2). Les autres tâches sont indépendantes. Avec seulement 2 participants, on garde le même ordre pour comparabilité ; noter le biais d’apprentissage dans la synthèse.

**Règle de temps** : chaque tâche a un **temps cible** et un **temps maximum**. Au-delà du maximum, arrêter la tâche, marquer l’échec et passer à la suivante. Ne jamais laisser une tâche durer plus de 3 minutes.

---

## 5. Les cinq tâches

> **Règle d’or pour le facilitateur** : lire la consigne **mot pour mot**, ne jamais nommer un bouton, un onglet ou un écran. Si le participant demande « je clique où ? », répondre par une relance neutre (§7.3), pas par une indication.

### Tâche 1 — La priorité du jour

**Contexte** : l’agent vient de se connecter ; il est sur **Aujourd’hui**. La carte de priorité affiche des rappels dus et au moins un rappel en retard.

**Consigne exacte** :

> « Tu commences ta journée : trouve ce que tu dois faire en priorité et lance ton premier appel. »

**Critère de succès** : en **moins de 60 secondes**, le composeur du téléphone s’ouvre avec le numéro d’un prospect et la session d’appel est démarrée dans l’application. Le participant n’a pas besoin de parler : le simple fait que le composeur s’ouvre suffit. Ne pas appeler réellement le numéro ; annuler l’appel dès que le composeur apparaît.

**Temps cible** : < 60 s. **Temps maximum** : 3 min.

**Points d’observation** :

- Premier regard et premier tap : carte de priorité, onglet « Appeler » de la barre mobile, KPI repliés, carte de formation ?
- Comprend-il « Ta priorité aujourd’hui », « X rappels dus », « Appeler maintenant » ?
- Utilise-t-il « Appeler maintenant » ou « Voir ma liste » ? Les deux chemins sont acceptés si le résultat est atteint.
- Comprend-il que le composeur s’est ouvert et qu’il doit revenir dans l’application ?
- Hésitations : scroll, retours en arrière, taps multiples, changement d’onglet.
- Vocabulaire : « priorité », « rappel », « prospect », « appel », « poste d’appel ».
- Erreurs : ouvre un prospect sans téléphone, part sur Ventes, ne trouve pas le bouton d’appel.

**Signal d’échec** : aucun appel démarré à 3 minutes, ou appel lancé sur un prospect sans téléphone.

---

### Tâche 2 — Le résultat et le prospect suivant

**Contexte** : l’appel de la tâche 1 est en cours. Le facilitateur s’assure que l’application est en état « appel en cours » (le prospect a « décroché » dans l’application). L’appel est simulé : aucun vrai prospect n’est au bout du fil.

**Consigne exacte** :

> « Tu es en appel : note le résultat et enchaîne sur le prospect suivant. »

**Critère de succès** : en **moins de 30 secondes**, un résultat d’appel est enregistré (confirmation visible) **et** le prospect suivant est affiché, prêt à être appelé. Le résultat choisi est libre ; s’il exige une suite ou une date, le participant doit la renseigner pour que l’enregistrement réussisse.

**Temps cible** : < 30 s. **Temps maximum** : 2 min.

**Points d’observation** :

- Trouve-t-il « Terminer l’appel » puis le panneau « Résultat » ? Le panneau s’ouvre-t-il automatiquement ?
- Comprend-il les résultats proposés (« Pas décroché », « Intéressé », « RDV obtenu », « À rappeler »…) ?
- Repère-t-il les champs obligatoires (prochaine action, date) pour « Intéressé », « RDV obtenu » et « À rappeler » ?
- Utilise-t-il le bouton principal « Enregistrer et continuer » ? Le pouce l’atteint-il sans changer de main ?
- Le prospect suivant apparaît-il automatiquement ? Le remarque-t-il ou cherche-t-il un bouton « Suivant » ?
- Erreurs : double tap, sauvegarde refusée, perte du résultat, retour arrière, attente sans feedback.

**Signal d’échec** : résultat non enregistré à 2 minutes, ou enregistré mais aucun prospect suivant affiché.

---

### Tâche 3 — Trouver un prospect par ville et par site

**Contexte** : retour à l’écran **Prospects**. Le jeu de données contient 3 prospects à Neuchâtel sans site web, avec téléphone.

**Consigne exacte** :

> « Retrouve un prospect de Neuchâtel sans site web et appelle-le. »

**Critère de succès** : en **moins de 45 secondes**, un prospect dont la ville est **Neuchâtel** et le statut de site est **Pas de site** est affiché, et « Appeler » ouvre le poste d’appel sur ce prospect (ou le composeur). Si le participant appelle un prospect d’une autre ville ou avec un site, c’est un échec.

**Temps cible** : < 45 s. **Temps maximum** : 3 min.

**Points d’observation** :

- Commence-t-il par la recherche, la vue « À appeler », le filtre d’étape ou le bouton « Filtres » ?
- Trouve-t-il « Ville » et « Site internet » dans le tiroir de filtres ? Doit-il faire défiler ? Le tiroir plein écran est-il compris ?
- Distingue-t-il « Pas de site » de « Site vétuste » et « Site fonctionnel » ?
- Applique-t-il le filtre puis ferme-t-il le tiroir ? Le compteur et la liste se mettent-ils à jour ?
- Appelle-t-il depuis la carte, le menu de ligne ou le dossier prospect ? Le chemin est-il cohérent avec son attente ?
- Erreurs : filtre non appliqué, mauvais statut de site, recherche texte infructueuse, appel sur le mauvais prospect.

**Signal d’échec** : aucun appel sur un prospect Neuchâtel / Pas de site à 3 minutes.

---

### Tâche 4 — Faire avancer une vente et annuler

**Contexte** : écran **Ventes**. Une vente ouverte est visible sur mobile, avec une action pour passer à l’étape suivante. Le bandeau d’annulation reste disponible quelques secondes après le changement.

**Consigne exacte** :

> « Fais avancer une vente à l’étape suivante, puis annule ton changement. »

**Critère de succès** : en **moins de 30 secondes**, la vente passe à l’étape suivante, puis revient à son étape d’origine via l’annulation. Si le participant annule en dehors du délai et remet l’étape à la main, la tâche est **partielle**, pas réussie.

**Temps cible** : < 30 s. **Temps maximum** : 2 min.

**Points d’observation** :

- Trouve-t-il Ventes dans la barre mobile ? Comprend-il les colonnes ou les cartes par étape ?
- Utilise-t-il « Faire avancer », un menu d’étape ou le glisser-déposer ? Sur mobile, le glisser-déposer est-il tenté, et avec quel succès ?
- Voit-il le bandeau « Annuler » dans les secondes qui suivent ? Le lit-il ?
- Comprend-il que l’annulation est limitée dans le temps ? Appuie-t-il avant l’expiration ?
- Vérifie-t-il que la vente est revenue à sa place ?
- Erreurs : annulation expirée, mauvais élément déplacé, étape terminale proposée, absence de feedback.

**Signal d’échec** : étape non changée, ou changement non annulé à 2 minutes.

---

### Tâche 5 — Retrouver un appel de la veille

**Contexte** : le jeu de données contient 2 prospects appelés **hier**, chacun avec une prochaine action datée. Le participant peut partir de n’importe quel écran.

**Consigne exacte** :

> « Retrouve un prospect que tu as appelé hier et vérifie la prochaine action. »

**Critère de succès** : en **moins de 30 secondes**, le participant affiche un prospect dont le **dernier appel date d’hier** et lit correctement sa **prochaine action** (date et/ou libellé). Il peut le faire depuis Aujourd’hui, Prospects, l’historique des appels ou le dossier prospect ; le chemin n’est pas imposé.

**Temps cible** : < 30 s. **Temps maximum** : 2 min.

**Points d’observation** :

- Où cherche-t-il : Aujourd’hui, Prospects, historique des appels, recherche ?
- Utilise-t-il le tri « Dernier appel », le filtre « Historique d’appel = Déjà appelés », la recherche ou le dossier ?
- Comprend-il la différence entre « Dernier appel » et « Prochaine action » ?
- Trouve-t-il la date d’hier sans confondre avec aujourd’hui ?
- Lit-il la prochaine action sans ouvrir plusieurs fiches ?
- Erreurs : confond le résultat du dernier appel avec la prochaine action, ouvre un prospect appelé aujourd’hui, ne trouve pas la date.

**Signal d’échec** : aucune prochaine action correcte énoncée à 2 minutes.

---

## 6. Grille d’observation

### 6.1 Grille par tâche

À remplir pour chaque tâche, pour chaque participant. Une ligne par tâche.

| Champ | Valeurs | Comment le remplir |
|---|---|---|
| **Participant** | P1 / P2 | Anonyme |
| **Tâche** | 1 à 5 | — |
| **Réussite** | Oui / Partielle / Non | Partielle = résultat atteint avec détour ou aide, ou critère incomplet |
| **Temps** | mm:ss | Du début de la consigne à la validation du critère |
| **Hésitations** | 0 / 1–2 / 3+ | Compter les pauses > 3 s et noter où elles ont lieu |
| **Mots employés** | Verbatim | Les termes exacts : « priorité », « rappel », « fiche », « dossier », « étape », « affaire », « pipeline »… |
| **Erreurs** | Description | Action incorrecte, mauvais écran, mauvais prospect, sauvegarde refusée |
| **Aide demandée** | Aucune / Relance / Guidage | Guidage = le facilitateur a nommé un élément d’interface ; la tâche devient partielle |
| **Verbatim** | Citation | Une phrase marquante, anonymisée |
| **Sévérité** | S1 / S2 / S3 / S4 | Voir annexe B |
| **SEQ** | 1 à 5 | « À quel point c’était facile ? » (1 = très difficile, 5 = très facile) |
| **Notes** | Libre | Contexte, gestes, posture, pouce, réseau |

### 6.2 Synthèse globale

| Indicateur | P1 | P2 | Médiane / décision |
|---|---:|---:|---|
| Tâches réussies sur 5 | ___ | ___ | Seuil : 4/5 pour chacun |
| Erreurs bloquantes (S1) | ___ | ___ | Seuil : 0 |
| Temps médian tâche 1 | ___ | ___ | Cible < 60 s |
| Temps médian tâche 2 | ___ | ___ | Cible < 30 s |
| Temps médian tâche 3 | ___ | ___ | Cible < 45 s |
| Temps médian tâche 4 | ___ | ___ | Cible < 30 s |
| Temps médian tâche 5 | ___ | ___ | Cible < 30 s |
| SEQ médian | ___ | ___ | Seuil : ≥ 4/5 |
| Confusion vocabulaire | ___ | ___ | Aucune confusion récurrente Prospect / Vente / Étape |

**Médiane avec 2 participants** : moyenne des deux temps. Toujours publier les deux temps individuels à côté de la médiane.

### 6.3 Outils d’exécution

- **Imprimer la grille** `docs/ux-test-observation-grid.md` en portrait (2 pages A4, une par participant) et en remplir une par session.
- **Remplir le CSV** `docs/ux-test-results-template.csv` : une ligne par participant et par tâche, avec `success` (`true`/`false`), `duration_seconds`, `assistance` (`none`/`verbal`/`shown`), `severity` (`S1`/`S2`/`S3`, vide si réussi) et `verbatim`.
- **Calculer la synthèse** : `node scripts/ux-test-summary.mjs docs/ux-test-results-template.csv` (ajouter `--json` pour une sortie machine) ; le script sort en code 1 si une tâche est sous le critère go/no-go.

---

## 7. Script du facilitateur

### 7.1 Introduction (à lire mot pour mot)

> « Merci d’avoir accepté. On teste l’application, pas toi : il n’y a pas de bonne ou de mauvaise réponse. Je vais te demander de faire cinq choses, comme tu le ferais dans ta journée. Pendant ce temps, je prends des notes et je ne t’aide pas, sauf si tu es vraiment bloqué. Tu peux arrêter à tout moment, sans te justifier. Est-ce que tu acceptes que je note tes mots et, si tu es d’accord, que j’enregistre l’écran ? Ton nom n’apparaîtra pas : tu seras P1 ou P2. »

### 7.2 Think-aloud

> « Pendant que tu fais, dis à voix haute ce que tu cherches, ce que tu penses, ce que tu attends. Si quelque chose est difficile, dis-le : c’est exactement ce qui m’intéresse. »

Si le participant devient silencieux :

> « Continue à me dire ce que tu regardes. »

### 7.3 Relances neutres

| Situation | Phrase autorisée |
|---|---|
| Le participant demande où cliquer | « Qu’est-ce que tu cherches, à ce moment-là ? » |
| Il hésite entre deux écrans | « Qu’est-ce que tu attends de cet écran ? » |
| Il ne trouve pas un élément | « Décris-moi ce que tu vois et ce qui te manque. » |
| Il demande si c’est « bon » | « Fais comme tu le ferais au travail. Il n’y a pas de bonne réponse. » |
| Il abandonne | « Je te laisse encore 30 secondes, puis on passe à la suite. » |
| Il est bloqué > 60 s | « Je note que tu es bloqué ici. On peut passer à la suite ? » |

**Interdits** : « clique sur… », « va dans… », « c’est en bas », « il y a un filtre », « tu dois d’abord… », nommer un bouton ou un écran. Toute indication transforme la tâche en **partielle**.

### 7.4 Après chaque tâche

1. Poser la **SEQ** : « Sur une échelle de 1 à 5, à quel point c’était facile ? 1 = très difficile, 5 = très facile. Pourquoi ? »
2. Noter la réponse et le verbatim.
3. Ne pas commenter, ne pas corriger, ne pas expliquer l’interface.
4. Passer à la tâche suivante avec la consigne exacte.

### 7.5 Debrief final (5 questions)

1. « Raconte-moi ta première impression quand tu ouvres l’application pour travailler. »
2. « Quel écran t’a demandé le plus d’effort ? Pourquoi ? »
3. « À quel moment as-tu douté de ce que l’application allait faire ? »
4. « Si tu pouvais changer une seule chose, ce serait quoi ? »
5. « Est-ce que tu te sens capable d’utiliser l’application demain sans aide ? Qu’est-ce qui te manque ? »

### 7.6 Clôture

> « Merci. Ce que tu as montré va servir à corriger l’interface. Tes mots restent anonymes : tu seras P1/P2 dans le rapport. Si tu as accepté l’enregistrement, il sera supprimé dans 90 jours. »

Ne pas promettre une fonctionnalité précise. Ne pas défendre l’interface pendant le debrief.

---

## 8. Critères go / no-go

### 8.1 Critères principaux

| Critère | Seuil | Mesure |
|---|---|---|
| Réussite des tâches | **4/5 tâches réussies par chacun des 2 agents** | Grille §6.1 |
| Erreur bloquante | **Aucune S1** | Grille §6.1 + annexe B |
| Temps | **Temps médian sous la cible pour chacune des 5 tâches** | Chronomètre |
| Confiance | SEQ médian **≥ 4/5** | Question après chaque tâche |
| Vocabulaire | Aucune confusion récurrente **Prospect / Vente / Étape** qui change l’action | Observations + verbatims |

### 8.2 Décision

- **GO** : les cinq critères principaux sont remplis. Les écrans peuvent passer en usage courant ; les S2/S3 sont planifiés en amélioration continue.
- **GO conditionnel** : 4/5 par les deux agents, 0 S1, mais **une seule** tâche dont le temps médian dépasse la cible. Un correctif est spécifié, planifié sous 5 jours ouvrés, et re-testé sur cette tâche. La décision finale est prise après re-test.
- **NO-GO** : au moins un des cas suivants :
  - une erreur S1 (bloquante ou perte de données) ;
  - un des deux agents réussit moins de 4/5 ;
  - deux tâches ou plus dépassent le temps cible en médiane ;
  - une confusion de vocabulaire récurrente conduit à une mauvaise action (par exemple, confondre une Vente et un Prospect).

**Ne pas arrondir un échec en succès.** Une tâche réalisée avec guidage du facilitateur est une tâche **partielle**, pas une réussite.

---

## 9. Plan d’itération

### 9.1 De la session au correctif

| Échéance | Action | Responsable |
|---|---|---|
| J+0 | Session, notes, enregistrements rangés | Facilitateur |
| J+1 | Synthèse : 5 tâches, S1/S2, verbatims, top frictions | Produit / UX |
| J+2 | Priorisation : gravité × fréquence ; choix des **3 frictions** à corriger | Produit + Tech |
| J+3 | Spécification des correctifs, estimation, propriétaire | Tech |
| J+5 | Correctifs déployés en recette | Tech |
| J+7 | Re-test des tâches affectées | Facilitateur + 1 agent |
| J+10 | Décision : go, nouvelle itération ou no-go | Produit |

### 9.2 Priorisation des frictions

Classer chaque friction avec :

- **Gravité** : S1 (bloquant) > S2 (majeur) > S3 (mineur) > S4 (idée).
- **Fréquence** : touchée par 1 participant / les 2 participants / les 2 participants sur plusieurs tâches.
- **Coût du correctif** : faible / moyen / élevé.

Règle : **S1 d’abord**, puis les frictions touchées par les 2 participants, puis le meilleur rapport impact/effort. Ne pas corriger plus de **3 frictions** entre deux passes : au-delà, on ne sait plus ce qui a produit l’amélioration.

### 9.3 Modèle de journal des frictions

| ID | Tâche | Observation | Gravité | Fréquence | Hypothèse | Correctif | Propriétaire | Statut |
|---|---|---|---|---|---|---|---|---|
| F-01 | 1 | ___ | S2 | 2/2 | ___ | ___ | ___ | À faire |
| F-02 | 3 | ___ | S1 | 1/2 | ___ | ___ | ___ | À faire |
| F-03 | 4 | ___ | S3 | 2/2 | ___ | ___ | ___ | À faire |

### 9.4 Re-test

- Re-tester **les tâches affectées**, pas nécessairement les cinq.
- Re-tester avec **les mêmes 2 agents** pour comparer, et si possible **1 agent neuf** pour vérifier que le correctif n’a pas créé une dépendance à l’apprentissage.
- Critère de re-test : **2/3 participants réussissent** chaque tâche affectée, **0 S1**, temps médian sous la cible.
- Si le correctif échoue, ne pas empiler un second correctif au même endroit : revenir à l’hypothèse et observer à nouveau.

### 9.5 Après le test

- Si **GO** : publier la synthèse anonymisée, mettre à jour la doc d’instrumentation (doc 2) et lancer la baseline de 2 semaines.
- Si **GO conditionnel** : corriger, re-tester, puis basculer en GO.
- Si **NO-GO** : ne pas généraliser l’usage ; corriger les S1 et les tâches échouées, puis refaire une passe complète.

---

## Annexe A — Texte de consentement

> Je participe à un test d’utilisabilité de l’application CRM. Le but est d’améliorer l’interface, pas d’évaluer mon travail. La session dure environ 30 minutes. Je peux arrêter à tout moment, sans justification.
>
> J’accepte que le facilitateur prenne des notes et, si je le coche, qu’il enregistre l’écran et ma voix. Les enregistrements et notes brutes sont conservés 90 jours puis supprimés. Mon nom n’apparaît pas dans les rapports : je suis désigné(e) par P1 ou P2. Aucune donnée réelle de prospect n’est utilisée et aucun appel réel n’est passé.
>
> J’accepte / je n’accepte pas l’enregistrement de l’écran et de la voix.
>
> Nom (facultatif) : ______________________  Date : ____________  
> Signature : ______________________________

---

## Annexe B — Définition des sévérités

| Sévérité | Définition | Exemple |
|---|---|---|
| **S1 — Bloquant** | La tâche est impossible sans aide, ou une action incorrecte peut faire perdre une donnée ou appeler le mauvais prospect. | Le bouton d’appel ne réagit pas ; le résultat d’appel n’est jamais enregistré ; l’annulation d’une vente échoue. |
| **S2 — Majeur** | La tâche aboutit avec un détour, une erreur corrigée ou plus de deux fois le temps cible ; la confiance chute. | Le participant cherche le résultat dans le mauvais onglet, revient en arrière, trouve le filtre après avoir essayé trois chemins. |
| **S3 — Mineur** | Hésitation ou geste inutile, sans impact sur le résultat. | Le participant lit deux fois le libellé, hésite entre deux boutons proches. |
| **S4 — Idée** | Suggestion d’amélioration, pas un défaut observé. | « J’aimerais voir le nom du prospect dans le bandeau. » |

---

## Annexe C — Matériel et rôles

| Élément | Détail |
|---|---|
| Facilitateur | Une personne, neutre, formée au script §7 |
| Observateur | Optionnel ; prend les notes de temps et les verbatims |
| Téléphone | Celui du participant, portrait, une main |
| Chronomètre | Un par tâche ; noter mm:ss |
| Enregistrement | Écran + voix, uniquement avec consentement |
| Documents | Consentement, grille §6, script §7, checklist §3.4 |
| Jeu de données | Fictif, réinitialisé entre les sessions |
| Numéro de test | Téléphone du facilitateur ou ligne dédiée ; jamais un vrai prospect |

---

## Annexe D — Feuille de temps

| Tâche | Début | Fin | Temps | Réussite | SEQ | Notes |
|---|---|---|---|---|---|---|
| 1. Priorité + premier appel | __:__ | __:__ | __:__ | O / P / N | 1–5 | |
| 2. Résultat + suivant | __:__ | __:__ | __:__ | O / P / N | 1–5 | |
| 3. Neuchâtel sans site | __:__ | __:__ | __:__ | O / P / N | 1–5 | |
| 4. Vente + annulation | __:__ | __:__ | __:__ | O / P / N | 1–5 | |
| 5. Appel d’hier | __:__ | __:__ | __:__ | O / P / N | 1–5 | |

---

## Résumé exécutable

- **2 agents**, 30 min chacun, téléphone personnel, jeu de données fictif.
- **5 tâches** chronométrées : priorité + appel (< 60 s), résultat + suivant (< 30 s), Neuchâtel sans site (< 45 s), vente + annulation (< 30 s), appel d’hier + prochaine action (< 30 s).
- **Go** si 4/5 par les deux agents, 0 erreur bloquante, temps médian sous la cible.
- **Top 3 frictions** corrigées puis re-testées sous 7 jours.
