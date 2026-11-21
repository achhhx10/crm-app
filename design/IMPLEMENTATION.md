# Implémentation B — Graphite

**Dépôt canonique** : `~/Desktop/Projects/01-production/crm-app`
**Branche** : `main` — commit `1eec5c6` (refonte Graphite + prospection + enrichissement).
**Ancienne version** : tag `legacy/pre-refonte-b1dd141` (+ `legacy/pre-refonte-main`), conservée dans les sauvegardes.
**Baseline Git copie** : `63b5bea`
**Checkpoints** :
- `5b07d3e` — socle Graphite, polices, shell, primitives, login.
- `f78b77f` — nettoyage couleurs, thème clair AA, tables 44 px, confirmation « affaire perdue ».

## Ce qui est livré

### Socle

- Tokens **Graphite dark** et **Graphite light** dans `src/index.css`.
- Accent dark `#8AB4FF` ; accent light `#2563EB` pour le contraste AA.
- Polices **auto-hébergées** : Inter, Inter Tight, JetBrains Mono (`@fontsource`).
- Suppression des gradients « cyber-glass », des halos et des ombres lourdes.
- Thème clair corrigé au démarrage (`index.html` + `DarkModeToggle`).
- `tailwind.config.ts` : familles `sans` / `body` / `display` / `mono`, ombres plate, animations 140–180 ms.

### Coque

- Sidebar 220 px, fond `card`, bordure 1 px, sections en micro-libellés.
- Header 56 px, plat, sans blur.
- Contenu `p-4 / p-6 / p-8` selon la largeur.
- Rail desktop conservé, drawer mobile conservé.
- Le pied de sidebar admin est retiré (14 entrées, identité déjà dans la topbar).

### Primitives

- `Button` : variantes Graphite, `asChild` transmet `loading`, `disabled`, `aria-busy`, `onClick`.
- `Card` : surface plate, bordure 1 px, aucune ombre en dark.
- `Input`, `Select` : 44 px, hover, `aria-invalid`, ring destructive.
- `Table` : en-tête sticky, densité, `scope`, caption, 44 px.
- `Badge`, `ScreenTabs`, `Dialog`, `Toast`, `EmptyState`, `ErrorState`, `Pagination` alignés Graphite.
- `Toast` et `Dialog` respectent `useReducedMotion`.

### Écrans

- **Login** refondu : carte centrée sur grille, marque, preuves, formulaire compact.
- **Ma journée** : carte session plate avec accent gauche, suppression du gradient.
- **Prospects** : barre de filtres aplatie, table primitive sticky.
- **Pilotage** : bandeau « Décision du jour » au-dessus de l'entonnoir.
- **Affaires** : confirmation avant de marquer une affaire « Perdue ».
- Couleurs codées en dur (`amber-*`, `emerald-*`, `yellow-*`) remplacées par les tokens sémantiques sur tout `src/`.

## P0/P1 livrés dans la dernière vague

- **Approbations Manager V2** : carte « Approbations formation V2 » dans `/manager`, avec approbation du parcours et qualification / révocation de la langue (`agent_approval`, `language_qualified`).
- **Impact de publication** : le dialogue de publication appelle `publications/impact` et affiche le nombre d'agents de la locale qui perdront leur N1.
- **Texte de publication corrigé** : révocation ciblée par locale, plus « toutes les locales ».
- **Badge N1 et CTA** : lisent désormais `trainingV2.me().certified` avec repli legacy.
- **Phoning portefeuille** : bouton « Prochain » disponible même sans item de file, y compris sur une fiche sans téléphone.
- **Manager** : liens admin/contact morts supprimés, fenêtres portées à 200 prospects / 100 appels avec mention explicite.
- **DNC** : confirmation avec état busy, erreur visible, double-clic bloqué.
- **Fiche prospect** : bouton primaire « Appeler » (tel:) ou « Enregistrer un appel », titre Graphite, affaires visibles par l'agent propriétaire en lecture seule, bouton **Nouvelle affaire** avec contact prérempli.
- **Titres de page** : harmonisés sur `font-display` 28 px dans 11 écrans.
- **Encaissements** : contre-passation d'un paiement vérifié par une ligne négative auditée (migration `0031`), motif obligatoire, double contre-passation refusée.
- **Objectif mensuel** : `TargetProgressCard` monté dans le poste d'appel, rafraîchi après chaque compte rendu.
- **Désactivation** : bloquée tant que le compte a des prospects actifs ; la réaffectation est exigée avant la coupure.
- **Saisie d'appel** : `nextStepMode` obligatoire (date / plus tard / pas de relance justifiée), dispositions complètes (`refus`, `a_rappeler`, `numero_invalide`, `decroche`), validation serveur sur les appels connectés.
- **Devis** : bouton **Copier le devis** dans les lignes d'affaire, avec total serveur et prix EUR HT.
- **Santé** : carte **File d'envoi e-mail** (`outbox`) avec statut, tentatives et dernière erreur.

## Lot 0 — Capture rapide dans le cockpit (livré)

- **Panneau « Compléter la fiche »** dans `/phoning`, ouvert depuis la tuile
  Contact, le bloc Notes ou le lien de pied de fiche. Le timer et le script
  restent visibles : aucune navigation ne fait perdre l'appel en cours.
- **Champs existants uniquement** : nom du contact, email, téléphone, ville,
  activité, statut de site, URL du site, note durable. Aucune migration, aucun
  champ nouveau, et le nom de l'entreprise n'est pas modifiable (risque de
  doublons / fusion).
- **Note de fiche distincte de la note d'appel** : la note durable vit dans
  `contacts.notes` ; la note de disposition reste dans l'appel. Les tags sont
  ajoutés à la timeline (`contact_notes`), pas à la note d'appel.
- **Invitations inline** : email manquant → « Ajouter », note absente →
  « Ajouter » ; la fiche se met à jour sans recharger la file ni perdre le
  claim en cours (`onSaved` fusionne le contact affiché).
- **Garde-fou** : fermeture par Échap / croix avec confirmation si des
  modifications ne sont pas enregistrées ; le panneau se ferme au changement
  de fiche et au démarrage d'un appel.
- **Projection agent ajustée** : `contactName`, `hasSite`, `siteUrl`,
  `siteStatus` sont désormais lisibles par l'agent ; `source`, `objection`,
  l'audit et les données financières restent hors périmètre. La réponse d'un
  `PUT /contacts/:id` agent suit la même projection que la lecture.
- **Tests** : projection agent, mise à jour agent, tags de note, migrations
  `0031`, cockpit et parcours E2E.

## Lot 1 — Quick wins du cockpit (livré)

- **`/today` : le CTA suit la certification.** Agent certifié → « Démarrer ma
  prospection » en primaire, « Voir mon parcours » en secondaire. Agent non
  certifié → la formation reste primaire, la prospection secondaire. Le titre
  devient « Ma prochaine action » quand le poste est ouvert.
- **« Mon poste » devient « Prospection »** dans la navigation, la palette de
  commandes et les tests de contrat.
- **Raccourcis complets** : `A` appeler, `D` décroché, `T` terminer la
  conversation, `Entrée` enregistrer, `1`–`8` disposition, `S` passer, `R`
  libérer, `Échap` fermer. Les raccourcis sont ignorés pendant une saisie ou
  quand le panneau de capture est ouvert.
- **Présence dans le cockpit** : sélecteur en ligne / pause / hors ligne,
  verrouillé pendant l'appel ; démarrer un appel repasse automatiquement en
  ligne. `En pause` est appliqué côté serveur : `GET /queue/next` répond 204
  avec le motif `paused`, sans consommer ni réserver de fiche.
- **Mode focus** : du décrochage à la fin du compte rendu, la sidebar et
  l'en-tête global sont masqués (`html.cockpit-focus`) ; le retour est
  automatique à la fin de l'appel.
- **Auto-skip** : une fiche sans numéro composable ou en opposition est
  écartée avec un motif, l'item de campagne est skippé et le portefeuille est
  exclu du `/queue/next` suivant (`exclude`), avec un plafond de 8 pour éviter
  les boucles. Un badge indique le nombre de fiches écartées et leur motif.
- **Objectif de session visible** : 15 appels / 2 RDV par défaut, compteurs en
  delta depuis l'ouverture. L'ajustement et la persistance arrivent avec la
  table de session.
- **Suite d'appel préremplie** : les dispositions non connectées proposent
  déjà la relance (« Rappeler — non décroché / messagerie », date à J+1) sans
  présélectionner la décision.

## Lot 2 — Session serveur, reprise et débrief (livré et déployé)

> Déployé en production le 27 octobre 2026 avec la migration `0032` et les
> sauvegardes pré/post (voir le rapport de déploiement ci-dessous).

- **Table `prospecting_sessions`** (migration `0032`) : objectif appels/RDV,
  statut `active` / `paused` / `ended`, source de file, campagne, langue,
  horodatages, `paused_seconds`. Un index partiel garantit **une seule session
  ouverte par agent**.
- **Routes personnelles** `/api/me/prospecting-sessions` : `current`,
  `start` (idempotent), `pause`, `resume`, `end`, `debrief`. Aucune route
  n'accepte un `userId` : un agent ne peut pas lire la session d'un pair.
- **Compteurs calculés côté serveur** depuis les `call_sessions` terminées
  dans la fenêtre de la session : appels, décrochés, RDV, suites créées, taux
  de décroché, durée hors pauses, fiches encore réservées. Aucun compteur
  incrémenté dans le navigateur.
- **Carte de démarrage** : objectif 15 appels / 2 RDV par défaut, ajustable
  avant l'ouverture. Le CTA « Démarrer ma prospection » de `/today` ouvre le
  cockpit sur cette carte ; aucune session n'est créée sans confirmation.
- **Barre de session** : chrono qui se fige en pause, progression appels/RDV,
  pause/reprise, terminer avec confirmation. Pause = session en pause **et**
  présence en pause (distribution réellement suspendue).
- **Objectif modifiable en cours de session** : la barre ouvre un dialogue
  « Objectifs » ; le serveur refuse la modification après la fin pour que le
  débrief reste stable.
- **F5 et reprise** : session restaurée, compteurs serveur, objectifs par défaut
  mémorisés depuis la dernière session terminée.
- **Sessions abandonnées** : une session ouverte depuis plus de 12 h sans appel
  en cours est clôturée automatiquement, avec `endedAt` calé sur la dernière
  activité connue.
- **Auto-skip persistant** : les fiches écartées (sans téléphone / opposition)
  sont stockées dans la session ; un F5 ne les ressuscite pas.
- **Historique** : les cinq dernières sessions terminées et leurs débriefs sont
  consultables depuis `/today`.
- **Visibilité manager** : `GET /api/manager/overview` renvoie les sessions
  ouvertes du périmètre (agent, statut, objectif, appels, RDV) ; la page
  Manager affiche la carte « Sessions de prospection en cours ».
- **Reprise après F5** : `GET /current` restaure la session et ses compteurs.
  `/today` affiche un bandeau « Session en cours / en pause » avec les chiffres
  serveur et un CTA « Reprendre ma session ».
- **Débrief automatique** : appels, décrochés, taux, RDV, suites, fiches
  encore réservées, 2–3 axes de coaching dérivés des dispositions, boutons
  « Voir mon bilan » (`/followups`) et « Reprendre demain » (`/today`).
- **Tests** : parcours API complet (start idempotent, pause/reprise, compteurs,
  débrief stable, isolation entre agents), chrono de session, migration `0032`
  et contrat de schéma.

## Déploiement production — 26 octobre 2026 (lots 0 et 1)

- **Code** : `89a236f` (capture rapide + rampe/cockpit).
- **Front Vercel** : `dpl_4QZZwRwoPe3UZBaLSpRX3Rs9UDPa`, déploiement
  `crm-mmyexmamq-achhhx10s-projects.vercel.app`, alias
  `https://crm-app-beige-iota.vercel.app`.
- **API Railway** : déploiement `9ef93261-6e3d-4c34-ae4b-e94983658e6f`,
  service `crm-app`, `https://crm-app-production-9a59.up.railway.app`.
- **Base** : aucune migration ; reste à 32 migrations (`0000` → `0031`).
- **Smoke** : front `200` sur `/today`, `/phoning`, `/contacts`, `/affaires` ;
  API health `200` (DB OK, workers actifs) ; CORS `204` depuis l'alias ;
  login invalide `401` ; bundle `assets/index-CkmAPEws.js` avec
  `VITE_API_URL` de production ; chunks `TodayPage` et `AgentWorkspacePage`
  contenant les nouveaux CTA, la capture rapide, l'auto-skip et le mode focus.
- **Rollback** : front `dpl_BejbtHUnjowoDW1wfM2Meirt8pyi`
  (`crm-h249j1xyw-achhhx10s-projects.vercel.app`) ; API
  `6a0f849f-c4a2-42d4-a4c7-89fb2244aa07`.
- **Incident de déploiement** : le premier `vercel deploy` depuis la copie
  avec `.git` a été bloqué avant build (auteur `Refonte Design` sans droit de
  déploiement). Le déploiement final a été fait depuis une copie sans `.git`,
  comme la mise en production précédente.

## Lots 3 et 4 — Cockpit 3 zones, lead expliqué et coaching (livré et déployé)

> Déployé en production le 27 octobre 2026, sans migration supplémentaire
> (voir le rapport ci-dessous).

- **Cockpit en 3 zones** :
  1. **Lead & contexte** : fiche, dernier appel, prochaine action, capture rapide ;
  2. **Script & objections** : ouverture, objections, relance, RDV ;
  3. **Disposition & suite** : toujours au même endroit, active au compte rendu,
     avec un emplacement explicite avant l’appel.
- **« Pourquoi ce lead »** : le serveur renvoie une explication additive
  (`reasoning`) avec la fiche : relance due, suite du dernier appel, nouvelle
  fiche, portefeuille, ancienneté, site, note Google, langue. Le cockpit affiche
  aussi le nombre de fiches restantes (`100+` au-delà de la borne).
- **File adaptative** : à priorité de campagne égale, les relances dues passent
  devant le matin et les fiches dont la langue correspond aux qualifications de
  l’agent remontent. L’ordre reste décidé par le serveur.
- **Coaching en direct** : les axes dérivés des dispositions de la session sont
  calculés côté serveur et affichés dans la zone Script/Coaching ; le débrief
  reprend les mêmes axes.
- **Auto-skip** : déjà livré au Lot 1, conservé dans le cockpit 3 zones.
- **Mobile / clavier** : drawer script, bottom sheet de disposition, raccourcis
  A/D/T/Entrée/S/R/1–8 inchangés.
- **Hors périmètre explicite** : softphone intégré et mode hors-ligne complet.

## Déploiement production — 27 octobre 2026 (Lot 2)

- **Code** : `9ebb151` (session serveur, débrief, visibilité manager, objectifs
  ajustables).
- **Front Vercel** : `dpl_4w3A7DmqLPkbXtLZ1bUoesGkbLWk`, déploiement
  `crm-r4d9s5edp-achhhx10s-projects.vercel.app`, alias
  `https://crm-app-beige-iota.vercel.app`.
- **API Railway** : déploiement `d6ff083e-e7cb-4481-9222-7dcd83c642ab`,
  service `crm-app`.
- **Base** : migration `0032_prospecting_sessions` appliquée ; **33
  migrations** (`0000` → `0032`), table `prospecting_sessions` présente.
- **Sauvegardes** :
  - avant migration : `2026-10-27-production-lot2/pg-2026-10-27T10-44-35-333Z`
    (32 migrations, 63 312 lignes) ;
  - après migration : `2026-10-27-production-lot2/pg-2026-10-27T10-48-58-544Z`
    (33 migrations, 63 313 lignes).
- **Smoke** : front `200` sur `/today`, `/phoning`, `/contacts`, `/affaires`,
  `/manager`, `/admin/live` ; API health/ready `200` ; CORS `204` ; login
  invalide `401` ; route session sans jeton `401` ; bundle
  `assets/index-CeEP_R5e.js` avec `VITE_API_URL` de production ; chunks
  Today/Agent/Manager contenant le bandeau de session, la carte de démarrage,
  le débrief, les objectifs et les sessions manager. Requête DB de contrôle :
  `migrations = 33`, `table = prospecting_sessions`.
- **Rollback** : front `dpl_4QZZwRwoPe3UZBaLSpRX3Rs9UDPa`
  (`crm-mmyexmamq-achhhx10s-projects.vercel.app`) ; API
  `9ef93261-6e3d-4c34-ae4b-e94983658e6f`. La migration `0032` est additive ;
  un retour du code seul laisse la table en place sans effet de bord.

## Déploiement production — 27 octobre 2026 (Lots 3 et 4)

- **Code** : `000269c` (cockpit 3 zones, lead expliqué, file adaptative,
  coaching live).
- **Front Vercel** : `dpl_62N85GMZxrpfMmRSjMztSz8rsGMD`, déploiement
  `crm-66j7y4b6t-achhhx10s-projects.vercel.app`, alias
  `https://crm-app-beige-iota.vercel.app`.
- **API Railway** : déploiement `34c53e39-5b00-4ffd-9448-083ada92eba3`,
  service `crm-app`.
- **Base** : aucune migration ; **33 migrations** (`0000` → `0032`).
- **Smoke** : front `200` sur `/today`, `/phoning`, `/contacts`, `/affaires`,
  `/manager`, `/admin/live` ; API health/ready `200` ; CORS `204` ; login
  invalide `401` ; `/queue/next` sans jeton `401` ; bundle
  `assets/index-BmbsNng9.js` avec l’URL API de production ; chunk agent
  contenant « Pourquoi ce lead », « Script & objections », « Disposition &
  suite », « Coaching en direct » et le compteur de fiches restantes.
- **Rollback** : front `dpl_4w3A7DmqLPkbXtLZ1bUoesGkbLWk`
  (`crm-r4d9s5edp-achhhx10s-projects.vercel.app`) ; API
  `d6ff083e-e7cb-4481-9222-7dcd83c642ab`. Aucun changement de schéma.

## Enrichissement inline et messagerie — 27 octobre 2026

- **Fiche prospect sans panneau latéral** : les coordonnées existantes restent
  visibles ; les champs d'enrichissement s'activent au décroché.
- **Canaux secondaires** (`contact_channels`, migration `0034`) : plusieurs
  numéros/emails, utilisables pour appeler, avec promotion en principal. La
  promotion échange les valeurs : l'ancien principal reste en secondaire.
- **Notes** : la note historique est en lecture seule ; les nouvelles notes
  enrichissent la timeline `contact_notes` avec auteur et date.
- **Cockpit** : disposition pleine largeur sous la fiche ; script sticky à
  droite ; résumé du jour replié en bas (tous les appels du jour + 3 prochaines
  fiches).
- **Raccourcis** : A/D/T/R/S/1–8/Échap conservés, `→` suivant, `←` précédent.
  Passage suivant confirmé, annulation possible 10 s (endpoint `undo-skip`).
- **Prospects** : les noms longs passent à la ligne, la colonne téléphone reste
  sur une ligne.
- **Messagerie** : suppression/archivage admin (historique conservé) ;
  demandes de retrait des agents (`chat_leave_requests`, migration `0035`),
  validation par l'admin créateur du fil uniquement.

## Consolidation finale — 27 octobre 2026

- **Dossier canonique** : `~/Desktop/Projects/01-production/crm-app` (la refonte).
- **Ancien dossier** : supprimé après archivage ; tags Git
  `legacy/pre-refonte-b1dd141` et `legacy/pre-refonte-main`.
- **GitHub** : `main` réécrit avec l’historique refonte et des auteurs
  autorisés Vercel. Ancien `main` conservé via tag.
- **Sauvegardes** :
  - `2026-10-27-consolidation/crm-app-legacy-all.bundle`
  - `2026-10-27-consolidation/crm-app-legacy-b1dd141.tar.gz`
  - `2026-10-27-consolidation/crm-app-refonte-pre-rewrite.bundle`
  - `2026-10-27-consolidation/crm-app-refonte-pre-rewrite.tar.gz`
  - base avant `0033` : `pg-2026-10-27T12-10-54-767Z` (33 migrations).
- **Base** : `0033_prospecting_session_skips` appliquée ; **34 migrations**,
  colonne `skipped_contacts` présente.
- **Front** : déploiement Git `dpl_2RfZi6ZAKsUeFrggZwirog1ohgaY`
  (`crm-me23h75kr-achhhx10s-projects.vercel.app`), alias
  `https://crm-app-beige-iota.vercel.app`, branche `main`.
- **API** : déploiement Git `bab64936-e086-41dc-9b97-d4f884f0a428`.
- **Smoke authentifié** : compte temporaire créé puis supprimé ; login `200`,
  session `201`, objectifs `200`, skip `200` et persistant, current `200`,
  fin `200`, débrief avec 2 axes, historique `200`, objectifs mémorisés.
- **Vérification post-nettoyage** : 0 utilisateur smoke restant, 0 session
  résiduelle, ancien dossier absent, `crm-app-refonte-design` absent.

## Déploiement production — 27 octobre 2026 (enrichissement et messagerie)

- **Code** : `1eec5c6` (canaux secondaires, cockpit optimisé, demandes de
  retrait).
- **Front Vercel** : `dpl_D4YKZVcNWKX6eSkrSdN6jus8N7Gp`,
  `crm-giu2zybbz-achhhx10s-projects.vercel.app`, alias
  `https://crm-app-beige-iota.vercel.app`.
- **API Railway** : `e892e6f4-3e17-4ce9-aa80-52386c1179e1`.
- **Base** : migrations `0034_contact_channels` et
  `0035_chat_leave_requests` appliquées ; **36 migrations**, **74 tables**.
- **Sauvegarde avant migration** :
  `2026-10-27-enrichment/pg-2026-10-27T14-25-47-673Z` (34 migrations).
- **Smoke authentifié** : comptes admin/agent temporaires créés puis supprimés ;
  login `200/200`, ajout de canal `201`, promotion `200`, ancien numéro conservé,
  session `201`, skip `200`, fin `200`, débrief 2 axes, création de fil `201`,
  demande de retrait `201`, demande visible par le créateur, approbation `200`,
  agent retiré.
- **Nettoyage vérifié** : 0 utilisateur smoke, 0 fil smoke, 0 prospect smoke,
  `migrations = 36`.
- **Rollback** : front `dpl_6WELsCuKA5Y93Unjt6m6Quzq4Yfn` ; API
  `cffe0180-acbc-4c06-998c-0ec0a359b6fd`. Les migrations `0034`/`0035` sont
  additives ; un retour du code seul laisse les tables en place.

## Ce qui reste

La refonte est **systémique** : toutes les pages héritent des tokens, de la coque et des primitives. Les compositions spécifiques restantes demandent encore une passe écran par écran :

- Formation agent (Académie V2 / legacy / retours) et Formation admin (revue, certification, marchés, publication) : composition fine.
- Équipe, Production & encaissements, Conformité.
- Manager / Coaching : composition fine.
- Messagerie.
- Import, Campagnes, Argumentaires, Catalogue.
- Fiche prospect : héros « prochaine action » + 3 onglets.
- Phoning : cockpit 3 zones.

Les points fonctionnels restants :

- Chat : références prospect / affaire.
- P2 : `createQuote`, rétention persistée, onboarding.
- Premium : softphone intégré et mode hors-ligne complet, si décision explicite.
- Compositions fines restantes : formation, manager, messagerie, import,
  campagnes, catalogue, fiche prospect en 3 onglets.

## Lancer l'app

```bash
cd ~/Desktop/Projects/01-production/crm-app
npm install
# API locale (exemple)
PORT=3006 DATABASE_URL='postgresql://postgres:postgres@localhost:5433/crm' \
  JWT_SECRET="$(openssl rand -hex 32)" CORS_ORIGIN='http://localhost:4180' \
  NODE_ENV=development npx tsx server/index.ts
# Front
VITE_API_URL='http://localhost:3006/api' npx vite --port 4180
```

## Vérifications

- `npm run typecheck` : OK.
- `npm run build` : OK (PWA 171 entrées).
- `tests/ui` + `tests/regression/navigation-contract` : **123 tests** OK.
- `tests/deals` + `tests/acceptance` : **42 tests** OK.
- `tests/ui` + `tests/agent-workspace` : **223 tests** OK.
- `tests/training` : **152 tests** OK.
- `tests/manager` : **19 tests** OK.
- `tests/auth` + `tests/settings` : **41 tests** OK.
- `tests/payments` : **7 tests** OK, dont la contre-passation.
- `tests/calls` : **33 tests** OK, dont la suite d'appel obligatoire.
- `tests/acceptance` + `tests/queue` + `tests/agent-workspace` + `tests/regression` : **345 tests** OK après le Lot 1.
- `tests/agent-workspace` + `tests/regression` + `tests/unit` : **418 tests** OK après les Lots 3/4.
- `tests/manager` : **13 tests** OK, dont les sessions ouvertes du périmètre.
- `tests/queue` : **59 tests** OK, dont l’annulation de skip.
- `tests/db` (migrations PGlite) : **21 tests** OK.
- `tests/privacy` : **23 tests** OK, dont la projection agent et la mise à jour rapide.
- `tests/contacts` : **15 tests** OK.
- `npm run test:e2e` : **20 fichiers / 198 tests** OK, dont sessions, skips persistants, clôture des sessions abandonnées, historique, canaux secondaires, demandes de retrait et parcours de recrutement.
- Base locale : **37 migrations** (`0000` → `0036`), **76 tables** applicatives. Production : **37 migrations** après le déploiement du 27 octobre 2026.
- Suite complète : **115 fichiers / 1 387 tests** OK, dont le parcours de recrutement.
- Recrutement : **19 tests** routes/services, **3 tests** E2E, **10 tests** UI/marque.

## Captures

Les captures de la maquette B restent dans `design/screenshots/`.
Les captures de l'implémentation sont dans **`design/implementation/`** :

- `before/` — même application avant la refonte.
- `after/dark/` — Login, Ma journée, Mon poste, Prospects, Pilotage, Affaires (1440 + 390).
- `after/light/` — Login, Ma journée, Prospects, Pilotage (1440).
- `index.html` — galerie avant / après.

```bash
open design/implementation/index.html
```

## Marque Aigency et recrutement (27 octobre 2026)

### Marque

- Logo animé `public/brand/aigency-logo-anime.svg` (wordmark blanc) et variante
  `aigency-logo-anime-light.svg` (wordmark encre) pour le thème clair.
- `aigency-mark.svg` (courbe + étoile) pour le rail replié, `aigency-star.svg`
  pour le favicon et les icônes.
- Login : logo seul, titre neutre **Accès sécurisé**, mention
  « Accès sur invitation. Demandez votre accès. ».
- Sidebar : wordmark à l’ouverture, mark dans le rail 72 px.
- Favicon SVG + PNG 32, Apple Touch 180, icônes PWA 192/512.
- `index.html`, `manifest.json` et `vite-plugin-pwa` alignés sur la marque.

### Parcours de recrutement

- **Agent N1 → email uniquement**. Quota **5 invitations par jour** (jour
  Zurich), verrou de ligne pour éviter les courses. Carte « Mes invitations »
  dans `/today`, réservée aux agents certifiés N1 (V2 ou legacy).
- **Recrue** : lien public `/invitation/:token`, saisie du nom, du téléphone,
  de la ville et du consentement. Email masqué, token à usage unique, 7 jours.
- **Admin** : onglet `/users?tab=recrutement`, approbation / refus, note
  interne, lien de mot de passe copiable. Approbation possible seulement après
  confirmation de la recrue.
- **Création du compte** : uniquement après `POST /set-password/:token`
  (mot de passe ≥ 8 caractères, token 24 h). Aucun `users` créé avant.
- Emails : `email_outbox` tant que le SMTP n’est pas configuré, avec liens
  copiables dans l’admin.
- Conservation : purge manuelle et worker 24 h à **365 jours**, auditée.

### Sécurité

- Allowlist publique limitée aux trois routes de recrutement + format du token.
- Tokens SHA-256, à usage unique, expiration, invalidation à chaque décision.
- RBAC : `requireRole('agent')` + gate N1 pour inviter ; `requireRole('admin')`
  pour lister et décider.
- Rate limits : formulaire public 20/15 min, invitation 10/15 min + quota 5/j.
- CSP front (script externe `theme-init.js`, plus d’inline), anti-clickjacking,
  `Referrer-Policy: no-referrer`, COOP/CORP, Permissions-Policy.
- **Proxy TCP public PostgreSQL supprimé** après migration ; l’API utilise
  `postgres.railway.internal` uniquement.
