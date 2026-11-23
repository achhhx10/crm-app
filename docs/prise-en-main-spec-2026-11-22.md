# Prise en main du CRM — spécification

Date : 22 novembre 2026
Périmètre : la prise en main de l'outil pour l'agent. La formation N1 et sa
progression restent un sujet séparé, avec son propre écran et son propre
pourcentage. Aucun mélange entre les deux.

Décisions actées avec l'admin :

- la visite démarre dès que l'agent accède à son espace ;
- elle est bloquante pour le cœur du métier : pas de poste d'appel réel tant
  que les gestes essentiels ne sont pas acquis ;
- la validation est automatique, jamais une case cochée à la main ;
- elle doit survivre aux changements de page : le spotlight ne doit plus
  disparaître quand on clique pour aller à l'écran suivant ;
- l'agent, le manager et l'admin voient la progression ; la notification de
  fin part à l'admin seul ;
- un manager ne suit pas la prise en main : il a déjà été prospecteur avant
  d'être promu ;
- deux prospects de démonstration servent aux étapes qui ont besoin d'une
  fiche, sans toucher aux vraies données ;
- les règles du portefeuille se valident par un petit quiz.

---

## 1. Ce qui casse aujourd'hui

1. Le composant de visite est monté dans les pages (`OnboardingChecklist` sur
   Aujourd'hui, `onboarding-section` dans Réglages). Chaque navigation
   démonte le composant : l'index de l'étape, le spotlight et l'état ouvert
   sont perdus. C'est la cause directe du problème signalé.
2. La progression est dans `localStorage`, par appareil, sans serveur. Le
   manager et l'admin ne la voient pas ; un changement de navigateur la perd.
3. La carte de Réglages est en lecture seule : quatre libellés, aucune action,
   aucun lien, aucune description. Le seul endroit où l'on coche est la
   checklist d'Aujourd'hui, qui disparaît à 100 %.
4. Les quatre étapes sont génériques (« ouvrir mes prospects », « lancer un
   appel ») et ne montrent ni où regarder ni où cliquer. Seule la visite se
   valide automatiquement.
5. « Passer » marque la visite comme vue mais laisse l'étape à faire : la
   carte affiche « à faire » alors que la visite ne se relancera plus.
6. « Réinitialiser » efface tout sans confirmation et réarme la visite.

---

## 2. Objectif

À la fin de la prise en main, l'agent doit savoir, sans hésiter :

- où sont les sept écrans de son espace et à quoi ils servent ;
- comment lire sa priorité du jour et son lot ;
- comment filtrer, trier et ouvrir une fiche prospect ;
- comment lire une fiche et passer d'un onglet à l'autre ;
- comment lancer un appel, suivre le script et enregistrer un compte rendu ;
- quelles sont les règles du portefeuille et ce qu'elles impliquent ;
- où traiter une relance, où ouvrir une vente, où écrire à l'équipe.

La prise en main mesure la maîtrise de l'outil, pas la performance commerciale.
Elle ne remplace ni la formation N1, ni la certification, ni le coaching.

---

## 3. Architecture : un seul orchestrateur, monté au-dessus des routes

Le point non négociable : **la visite ne peut plus vivre dans une page**.

- Un composant unique `OnboardingOrchestrator` est monté dans
  `src/components/layout/Layout.tsx`, à côté de `CommandPalette` et
  `SessionWarning`, donc à l'intérieur du `PrivateRoute` mais **hors** du
  `PageCardEntrance` et du `Suspense` des pages.
- Il est rendu dans un portail `document.body`, avec un z-index au-dessus du
  header et du tiroir prospect : `header z-40`, `drawer z-50`, `tour z-[60]`,
  `toasts z-[70]`.
- Les instances actuelles (`<GuidedTour>` dans `OnboardingChecklist` et dans
  `onboarding-section`) sont supprimées. Il ne doit rester qu'un seul
  orchestrateur dans toute l'application.
- L'orchestrateur possède l'état de la visite : étape courante, statut
  (`active`, `transition`, `paused`, `blocked`, `completed`), route attendue.
  Il ne dépend d'aucune page pour rester monté.
- Les définitions d'étapes vivent dans un module pur
  `src/components/onboarding/steps.ts` : pas de JSX, testable sans DOM.

### Cycle de vie d'une étape

1. L'étape courante est chargée (serveur + cache local).
2. Si sa route ne correspond pas à l'URL, l'orchestrateur affiche une pastille
   « Reprendre la prise en main » et ne vole pas la navigation.
3. Si la route correspond, il attend la fin de la transition de page (0,2 s
   d'animation) puis résout l'ancre.
4. L'ancre est cherchée par `[data-tour="…"]`, avec un `MutationObserver` et
   des tentatives toutes les 250 ms pendant 8 s (chunks lazy, données
   chargées, tiroir qui s'ouvre).
5. Ancre trouvée : spotlight + carte. Ancre absente : carte centrée avec
   « L'élément n'est pas encore affiché », bouton « Réessayer » et bouton
   « Signaler un problème ». L'étape n'est jamais marquée faite dans ce cas.
6. L'action est détectée (voir §7), l'étape est enregistrée, la suivante est
   calculée.
7. Si la suivante est sur une autre route : l'orchestrateur navigue lui-même
   (ou laisse la navigation déclenchée par le clic se terminer), passe en
   `transition`, puis reprend à l'étape 3 sur la nouvelle page.

C'est ce cycle qui règle le bug : le clic sur « Appeler » quitte Aujourd'hui
pour le poste d'appel, mais l'orchestrateur, lui, n'est pas démonté.

### Reprise après rechargement

- L'état est serveur. Au montage, `GET /api/onboarding/me` renvoie l'étape
  courante et le statut.
- Si la visite est en cours, une bannière « Reprendre la prise en main —
  étape 4 sur 13 » apparaît sur Aujourd'hui. L'agent clique, l'orchestrateur
  navigue vers la route de l'étape et reprend.
- Pas de reprise silencieuse au milieu d'une page : l'agent doit comprendre
  pourquoi un spotlight apparaît.

---

## 4. Les ancres

On n'utilise plus de sélecteurs CSS fragiles. Chaque cible reçoit un attribut
`data-tour` stable. Les valeurs ci-dessous sont le contrat entre les pages et
l'orchestrateur.

| Ancre | Fichier | Élément à marquer |
|---|---|---|
| `nav` | `src/components/layout/Sidebar.tsx` | le `<aside aria-label="Navigation principale">` |
| `nav-today` | `Sidebar.tsx` | le lien « Ma journée » |
| `nav-prospects` | `Sidebar.tsx` | le lien « Mes prospects » |
| `nav-phoning` | `Sidebar.tsx` | le lien « Prospection » |
| `nav-followups` | `Sidebar.tsx` | le lien « Relances & suivi » |
| `nav-deals` | `Sidebar.tsx` | le lien « Ventes » |
| `nav-chat` | `Sidebar.tsx` | le lien « Messagerie » |
| `mobile-nav` | `src/components/layout/MobileTabBar.tsx` | la barre d'onglets mobile |
| `today-priority` | `src/pages/TodayPage.tsx` | la section `[data-testid="today-session"]` |
| `today-priority-call` | `TodayPage.tsx` | le lien `[data-testid="today-priority-call"]` |
| `portfolio-card` | `src/components/portfolio/PortfolioCard.tsx` | la carte `[data-testid="portfolio-card"]` |
| `portfolio-rules-link` | `PortfolioCard.tsx` | le lien « Règles de portefeuille » |
| `onboarding-card` | `TodayPage.tsx` | la carte de prise en main |
| `phoning-workspace` | `src/pages/phoning/AgentWorkspacePage.tsx` | le conteneur des trois zones |
| `phoning-script` | `AgentWorkspacePage.tsx` | la zone « Script & objections » |
| `phoning-call` | `AgentWorkspacePage.tsx` | le bouton d'appel principal |
| `phoning-disposition` | `AgentWorkspacePage.tsx` | la zone « Compte rendu » |
| `phoning-save` | `AgentWorkspacePage.tsx` | le bouton « Enregistrer » |
| `contacts-toolbar` | `src/pages/ContactsPage.tsx` | la barre recherche + filtres + vues |
| `contacts-search` | `ContactsPage.tsx` | le champ de recherche |
| `contacts-presets` | `ContactsPage.tsx` | les préréglages « Appeler / Tous / … » |
| `contacts-table` | `ContactsPage.tsx` | l'en-tête du tableau |
| `contact-row-menu` | `ContactsPage.tsx` | le bouton `[data-testid="contact-row-menu"]` |
| `contact-name` | `ContactsPage.tsx` | le bouton du nom dans la première ligne |
| `prospect-drawer` | `src/components/contacts/ProspectDrawer.tsx` | le panneau latéral |
| `prospect-tabs` | `ProspectDrawer.tsx` | la barre des onglets |
| `portfolio-rules` | `src/pages/PortfolioRulesPage.tsx` | le conteneur des règles |
| `rules-quiz` | `PortfolioRulesPage.tsx` | le bloc quiz |
| `followups-worklist` | `src/pages/FollowUpsPage.tsx` | la liste `[data-testid="followups-worklist"]` |
| `followup-postpone` | `FollowUpsPage.tsx` | le bouton « Reporter » d'une relance |
| `deals-board` | `src/pages/AffairesPage.tsx` | le tableau des affaires |
| `deal-card` | `AffairesPage.tsx` | la première carte d'affaire |
| `chat-composer` | `src/pages/ChatPage.tsx` | la zone de saisie du message |

Si une ancre manque au moment du build, le test de contrat échoue : on ne
découvre pas le problème en production.

---

## 5. Le parcours, étape par étape

Treize étapes. Neuf bloquantes (1 à 7, 9 et 10) et quatre non bloquantes
(8, 11, 12 et 13) : l'étape 8 « ouvrir la fiche prospect » se valide par
l'événement d'ouverture du panneau et ne doit pas enfermer l'agent si le
panneau ne s'ouvre pas ; les étapes 11 à 13 s'ajoutent avec l'usage réel.
Durée cible : 10 à 12 minutes.

### Étape 1 — Bienvenue (bloquante)

- Route : `/today`.
- Ancre : aucune, carte centrée.
- Texte : « Bienvenue. En 10 minutes, on vous montre où tout se trouve et
  comment faire votre première journée. Vous pouvez faire une pause, la visite
  reprendra où vous l'avez laissée. »
- Action : bouton « Commencer ».
- Validation : clic sur le bouton.
- Note : c'est le seul écran sans spotlight. Il évite qu'un premier render
  surprenne l'agent avec un rectangle jaune.

### Étape 2 — Votre espace de travail (bloquante)

- Route : `/today`.
- Ancre : `nav` sur desktop, `mobile-nav` sur téléphone.
- Consigne : « Voici vos sept écrans. Agir : Ma journée, Prospection,
  Relances & suivi. Vendre : Mes prospects, Ventes. Apprendre : Formation.
  Équipe : Messagerie. »
- Action : cliquer sur « Ma journée » (`nav-today`).
- Validation : clic sur le lien, route `/today`.
- Pourquoi : savoir revenir à son point de départ.

### Étape 3 — Votre journée (bloquante)

- Route : `/today`.
- Ancres : `today-priority` puis `portfolio-card`.
- Consigne : « La carte Priorité du jour donne le nombre de fiches à traiter.
  Appeler ouvre le poste avec la première fiche. La carte Mon lot rappelle vos
  30 jours, votre couverture et vos appels de la semaine. »
- Action : cliquer sur « Appeler » (`today-priority-call`).
- Validation : clic, puis navigation vers `/phoning`.
- C'est le test de continuité : l'étape 4 doit s'afficher sur la nouvelle page.

### Étape 4 — Le poste d'appel (bloquante)

- Route : `/phoning`.
- Ancres : `phoning-workspace`, `phoning-script`, `phoning-call`.
- Consigne : « À gauche la fiche, au centre le script et les objections, à
  droite le compte rendu. Le bouton d'appel est en bas. On va faire un appel
  de démonstration : aucun vrai numéro, aucune statistique. »
- Action : lancer l'appel de démonstration (`phoning-call`).
- Validation : événement `onboarding.demo-call.started`.
- Pré-requis : mode démo actif ; la file réelle reste bloquée.

### Étape 5 — Le compte rendu (bloquante)

- Route : `/phoning`.
- Ancre : `phoning-disposition`, puis `phoning-save`.
- Consigne : « Choisissez un résultat, écrivez une note, fixez la prochaine
  action et sa date. Enregistrer met la fiche à jour et alimente le suivi.
  C'est le geste le plus important de la prospection. »
- Action : sélectionner une disposition, remplir une note, choisir une date,
  enregistrer.
- Validation : `onboarding.demo-report.saved` (serveur, mode démo).
- Contrôle : le CR démo ne doit apparaître ni dans les stats, ni dans la fiche
  d'un vrai prospect.

### Étape 6 — Trouver un prospect (bloquante)

- Route : `/contacts`.
- Ancres : `contacts-toolbar`, `contacts-search`, `contacts-presets`.
- Consigne : « Rechercher par nom, filtrer par étape ou par ville, ou choisir
  un préréglage. “Appeler” montre les fiches à traiter aujourd'hui. »
- Action : cliquer sur le préréglage « Appeler », puis revenir à « Tous ».
- Validation : `onboarding.contacts.preset` avec `appeler`, puis `tous`.

### Étape 7 — Lire la liste (bloquante)

- Route : `/contacts`.
- Ancres : `contacts-table`, `contact-row-menu`.
- Consigne : « Les colonnes sont toujours les mêmes : Prospect, Téléphone,
  Ville, Étape, Propriétaire, Suivi, Actions. Le menu en bout de ligne permet
  d'appeler, d'ouvrir la fiche ou de la masquer sans quitter la liste. »
- Action : ouvrir le menu d'une ligne (`contact-row-menu`).
- Validation : `onboarding.contact-menu.open`.

### Étape 8 — La fiche prospect (bloquante)

- Route : `/contacts`.
- Ancres : `contact-name`, puis `prospect-drawer`, `prospect-tabs`.
- Consigne : « Le nom ouvre la fiche sans quitter la liste. Vue d'ensemble
  pour la prochaine action, Activité pour l'historique des appels, Notes pour
  le contexte, Coaching pour les retours. »
- Action : ouvrir la fiche, puis l'onglet « Activité ».
- Validation : `onboarding.prospect-drawer.open` puis
  `onboarding.prospect-tab` avec `activity`.
- Le tiroir est un portail : l'orchestrateur doit rester au-dessus, sans
  bloquer les clics dans le tiroir.

### Étape 9 — Les règles du portefeuille (bloquante)

- Route : `/regles-portefeuille`.
- Ancres : `portfolio-rules`, `rules-quiz`.
- Consigne : « Six règles décident de votre lot : 30 jours, 80 % de
  couverture, 100 appels par semaine, 300 conseillés, les congés qui gèlent
  les compteurs, la désassignation des fiches non travaillées. »
- Action : répondre aux trois questions du quiz.
- Validation : `onboarding.rules.quiz-passed` (score 3/3, tentatives
  illimitées).
- Le quiz est côté serveur : les réponses ne sont pas dans le bundle.
- Navigation : l'étape peut être atteinte depuis le lien
  `portfolio-rules-link` de la carte Mon lot, ou par navigation directe si
  l'agent a déjà quitté Aujourd'hui.

### Étape 10 — Les relances (recommandée)

- Route : `/followups`.
- Ancre : `followups-worklist`, `followup-postpone`.
- Consigne : « Les relances dues sont ici. Reporter décale la prochaine action
  sans ouvrir la fiche. »
- Action : reporter une relance de démonstration de 24 h.
- Validation : `onboarding.followup.postponed`.

### Étape 11 — Les ventes (recommandée)

- Route : `/affaires`.
- Ancres : `deals-board`, `deal-card`.
- Consigne : « Une affaire regroupe le montant, l'étape et la signature. Une
  fiche prospect peut devenir une affaire ; le suivi commercial vit ici. »
- Action : ouvrir une affaire.
- Validation : `onboarding.deal.open`.

### Étape 12 — La messagerie (recommandée)

- Route : `/chat`.
- Ancre : `chat-composer`.
- Consigne : « La messagerie sert aux échanges d'équipe. Un message peut être
  signalé à la modération ; une opportunité se remonte depuis la fiche
  prospect. »
- Action : envoyer un message de démonstration.
- Validation : `onboarding.chat.message-sent`.

---

## 6. Le spotlight

- Overlay en portail `document.body`, quatre panneaux autour d'un trou : le
  trou laisse voir et cliquer la cible, les panneaux bloquent le reste sur les
  étapes bloquantes. Sur les étapes recommandées, les panneaux sont
  transparents aux clics.
- Position recalculée sur `scroll`, `resize`, `transitionend` de la page et
  toutes les 250 ms pendant 2 s après l'apparition (animations, ouverture de
  tiroir).
- `scrollIntoView({ block: 'center', behavior: 'smooth' })` si la cible est
  hors viewport, puis mesure après le scroll.
- La carte est placée à droite, à gauche, en bas ou en haut de la cible selon
  la place ; sur mobile, feuille en bas, jamais sur la cible.
- Si la cible est dans un tiroir ou une modale, le z-index du tour passe
  au-dessus (60) et le trou inclut le tiroir.
- `prefers-reduced-motion` : pas de smooth scroll, pas de pulsation.
- Accessibilité : rôle `dialog`, titre, focus sur le bouton principal,
  Tab piégé dans la carte, `aria-live` pour l'annonce de l'étape. Échap ne
  ferme pas une étape bloquante ; il ouvre « Mettre en pause ».
- Pas de « Passer » sur les étapes bloquantes. Deux secours : « Montrez-moi »
  (pulse la cible) et « Je ne trouve pas » (indice textuel + lien vers le plan
  du CRM). Un bouton « Mettre en pause » est toujours disponible ; il ferme
  le spotlight mais laisse la porte du poste fermée.

---

## 7. Validation automatique

Aucune case à cocher. Chaque étape a une ou plusieurs sources de validation :

| Type | Exemple | Source |
|---|---|---|
| Navigation | clic sur « Ma journée » | client, `onboarding.nav.click` |
| Route | arrivée sur `/phoning` après « Appeler » | client, `location` |
| Interaction | préréglage « Appeler », menu de ligne, onglet Activité | client, événement d'UI |
| Serveur | appel démo démarré, CR démo enregistré | serveur, session de démo |
| Quiz | 3 bonnes réponses | serveur, score |
| Recommandé | relance reportée, affaire ouverte, message envoyé | client ou serveur |

Règles :

- Un événement client ne peut valider que les étapes d'interface. Les étapes
  d'appel et de compte rendu passent par le serveur.
- Chaque validation est idempotente : rejouer un clic ne crée pas de doublon.
- Le serveur vérifie que l'étape existe, qu'elle est dans l'ordre autorisé et
  que l'utilisateur est bien l'agent concerné.
- Les événements sont aussi journalisés pour l'analytique : étape vue, étape
  bloquée, abandon, échec du quiz.

---

## 8. Modèle de données et API

### Table `onboarding_progress`

- `id` uuid
- `user_id` uuid, index
- `step_key` text
- `status` text : `pending`, `active`, `completed`
- `source` text : `auto_client`, `auto_server`, `quiz`
- `started_at` timestamptz
- `completed_at` timestamptz
- `attempts` int default 0
- `metadata` jsonb (score du quiz, durée, route)
- contrainte unique `(user_id, step_key)`

### Table `onboarding_runs`

- `user_id` uuid primary key
- `current_step_key` text
- `status` text : `active`, `paused`, `completed`
- `started_at`, `updated_at`, `completed_at`
- `version` int

### Routes

- `GET /api/onboarding/me` : étapes, étape courante, statut, progression.
- `POST /api/onboarding/steps/:key/complete` : validation idempotente.
- `POST /api/onboarding/rules/quiz` : réponses, score, validation.
- `POST /api/onboarding/pause` : met en pause sans débloquer.
- `GET /api/onboarding/team` : manager, son périmètre uniquement.
- `GET /api/onboarding/overview` : admin, tous les agents.
- `POST /api/onboarding/reset` : admin, avec `user_id`, confirmation.
- `GET /api/onboarding/demo` : les deux prospects de démonstration.
- `POST /api/onboarding/demo/call` et `/demo/report` : session de démo.

Toutes les routes sont derrière l'authentification. Un agent ne peut lire que
sa ligne ; le manager ne lit que son équipe ; l'admin lit tout.

---

## 9. Mode démonstration

Deux prospects de démonstration, créés pour l'agent au démarrage de la visite :

- « Boulangerie du Lac (démo) », Neuchâtel, téléphone fictif, étape Identifié.
- « Garage Central (démo) », Sion, téléphone fictif, étape Identifié.

Ils portent `is_demo = true` et sont exclus par défaut de toutes les
requêtes : file, liste, exports, statistiques, commissions, relances réelles.
Ils ne sont visibles que dans le mode démonstration de la prise en main.

Le poste d'appel en mode démo :

- bandeau permanent « Mode démonstration — aucun appel réel, aucune
  statistique » ;
- bouton « Appel de démonstration » au lieu du bouton d'appel réel ;
- script et objections réels ;
- compte rendu enregistré sur la fiche démo uniquement ;
- aucune session téléphonique, aucun coût, aucun événement de performance.

À la fin de la visite, les fiches démo peuvent être conservées pour un rejeu
ou supprimées. Le reset admin les recrée.

---

## 10. Quiz des règles

Trois questions, une bonne réponse par question, tentatives illimitées.

1. Combien de temps dure un lot avant que les fiches non travaillées
   retournent à la file ? 15 jours / 30 jours / 60 jours.
2. Quel pourcentage minimum du lot doit être travaillé ? 50 % / 80 % / 100 %.
3. Que se passe-t-il pendant un congé validé par le manager ? Les compteurs
   continuent / les compteurs sont gelés / le lot est supprimé.

Le score est calculé côté serveur. 3/3 valide l'étape ; en cas d'erreur, la
bonne réponse est affichée et l'agent peut recommencer immédiatement.
L'étape reste bloquante tant que le quiz n'est pas réussi.

---

## 11. Blocage et états de l'agent

### Non certifié N1

- La file réelle est déjà bloquée par le serveur (`trainingGate`).
- Aujourd'hui affiche la formation en cours et le module à faire.
- La prise en main peut démarrer : elle utilise le mode démo, qui ne dépend
  pas de la certification.
- Aucun prospect réel n'est attribué.

### Certifié, en attente d'attribution

- Aujourd'hui affiche « En attente d'attribution — vos prospects arrivent ».
- La prise en main continue en mode démo.
- Les étapes 10 à 12 peuvent rester en attente si elles ont besoin de données
  réelles ; elles ne bloquent pas.

### Prise en main incomplète (étapes 1 à 9)

- Le poste d'appel réel est bloqué : `/phoning` affiche la carte « Terminez la
  prise en main » avec le bouton vers l'étape courante.
- Les boutons « Appeler » de la liste et de la fiche ouvrent la même carte.
- Le serveur refuse un claim réel tant que le run n'est pas `completed`.
- Le mode démo reste accessible.

### Prise en main terminée

- Le poste réel s'ouvre.
- La notification part à l'admin : « Alice a terminé la prise en main —
  attribuer ses prospects. »
- La carte de prise en main disparaît d'Aujourd'hui ; Réglages garde un
  résumé et « Rejouer la visite ».

### Garde-fous

Une visite bloquante peut enfermer un agent si une ancre ne se résout pas.
Trois secours : carte « Réessayer », « Signaler un problème » (crée une
escalade), et un déblocage admin depuis la fiche de l'agent. Un run bloqué
depuis plus de 30 minutes déclenche une alerte interne, pas un déblocage
silencieux.

---

## 12. Visibilité

- Agent : carte « Prise en main » sur Aujourd'hui, anneau de progression dans
  l'en-tête, résumé dans Réglages. Formation : carte séparée, jamais fusionnée.
- Manager : colonne « Prise en main » dans Mon équipe, avec l'étape courante
  et la dernière activité. Aucune action de blocage, aucune relance.
- Admin : colonne dans Équipe, détail par agent, notification à 100 %.
  Réinitialisation possible avec confirmation.
- La progression de la formation N1 garde son écran et son pourcentage ; les
  deux barres ne sont jamais additionnées.

---

## 13. Ce qui est repris de l'existant

- Le spotlight, le calcul de rectangle, la gestion du clavier et le
  propriétaire unique de l'événement dans `GuidedTour.tsx`.
- La tolérance de `onboardingStore` pour les états anciens ou corrompus, comme
  repli local.
- La checklist d'Aujourd'hui comme liste visuelle, mais alimentée par le
  serveur.
- Les ancres `data-testid` existantes deviennent des ancres `data-tour` ; les
  tests qui s'appuient dessus sont conservés.

Ce qui est supprimé : les montages de `GuidedTour` dans les pages, la carte
Réglages en lecture seule, le `localStorage` comme source de vérité, le
« Passer » qui valide à moitié, le reset sans confirmation.

---

## 14. Migration et déploiement

- Feature flag `onboarding_v2`, activé par rôle agent.
- À la première connexion après activation : lecture de `crm_onboarding_v1`.
  Si des étapes sont déjà faites, elles sont mappées sur les nouvelles clés
  (`tour` → `workspace`, `prospects` → `contacts-toolbar`, `first-call` →
  `phoning`, `first-report` → `phoning-report`). Sinon, run neuf.
- La clé locale est conservée en cache mais n'est plus la source de vérité.
- L'ancienne visite reste derrière le flag pendant une version, puis est
  supprimée.
- Rollback : désactiver le flag ; les données serveur restent, la carte
  Réglages revient.

---

## 15. Tests

Unitaires :

- machine à états : étape suivante, route suivante, pause, reprise ;
- résolution d'ancre avec retry et timeout ;
- validation idempotente ;
- score du quiz (3/3, échec, nouvelle tentative) ;
- mapping de migration.

E2E Puppeteer :

1. Première connexion : la carte Bienvenue s'affiche, « Commencer » ouvre
   l'étape 2.
2. Clic sur « Appeler » : navigation vers `/phoning`, le spotlight de l'étape
   4 réapparaît (le test de non-régression principal).
3. Rechargement au milieu de l'étape 4 : bannière « Reprendre », reprise au
   bon endroit.
4. Navigation manuelle vers `/contacts` : pastille « Reprendre », état
   conservé, retour à l'étape.
5. Ancre absente (simuler un chunk lent) : carte « Réessayer », étape non
   validée.
6. Poste bloqué avant la fin des étapes 1 à 9 ; ouvert après.
7. Appel et CR démo : aucune statistique réelle, aucun contact réel modifié.
8. Quiz 2/3 puis 3/3 : étape validée seulement au second essai.
9. Manager : colonne visible, pas de blocage.
10. Admin : notification à 100 %, reset avec confirmation.

Contrat d'ancres : un test parcourt la définition des étapes et vérifie que
chaque `data-tour` existe dans le rendu des pages concernées (test de rendu
statique ou test E2E par route).

---

## 16. Effort

- Orchestrateur, machine à états, continuité inter-pages, ancres : 3 jours.
- Étapes 1 à 5 (Aujourd'hui, poste démo, CR) : 3 jours.
- Étapes 6 à 9 (liste, fiche, règles, quiz) : 2 jours.
- Serveur, visibilité manager/admin, notification : 2 jours.
- Étapes recommandées, migration, tests, flag : 2 jours.

Total : environ 12 jours. Première version utilisable (étapes 1 à 5, serveur,
continuité) en 5 jours.

---

## 17. Points à confirmer avant le code

1. Le quiz des règles : 3 questions, 3/3 exigé, tentatives illimitées.
2. Le mode démo est-il accessible à un agent non certifié ? La spécification
   dit oui, pour lui apprendre l'outil pendant la formation.
3. Les étapes 10 à 12 sont-elles dans la première version ou plus tard ?
4. Le déblocage admin d'un agent bloqué : depuis Équipe, avec confirmation.
5. La notification de fin : in-app seulement, ou in-app + e-mail ?
6. Le run bloqué depuis 30 minutes : alerte interne à qui — admin seul.
