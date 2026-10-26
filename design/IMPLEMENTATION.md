# Implémentation B — Graphite

**Copie** : `~/Desktop/business/websites/crm-app-refonte-design`
**Source** : `crm-app`, branche `v2`, commit `b1dd141` — intacte.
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
- P2 : `createQuote`, rétention persistée, onboarding, hors-ligne terrain.
- Compositions fines : fiche prospect en 3 onglets, cockpit phoning en 3 zones.

## Lancer l'app

```bash
cd ~/Desktop/business/websites/crm-app-refonte-design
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
- `npm run build` : OK (PWA 169 entrées).
- `tests/ui` + `tests/regression/navigation-contract` : **123 tests** OK.
- `tests/deals` + `tests/acceptance` : **42 tests** OK.
- `tests/ui` + `tests/agent-workspace` : **223 tests** OK.
- `tests/training` : **152 tests** OK.
- `tests/manager` : **19 tests** OK.
- `tests/auth` + `tests/settings` : **41 tests** OK.
- `tests/payments` : **7 tests** OK, dont la contre-passation.
- `tests/calls` : **33 tests** OK, dont la suite d'appel obligatoire.
- `npm run test:e2e` : **18 fichiers / 180 tests** OK, y compris les parcours agent, capture rapide, conversion, affaires, formation et administration.
- Base locale : **32 migrations** (`0000` → `0031`).
- Suite unitaire complète : **non relancée en entier** dans cet environnement (très longue). Les sous-ensembles ciblés ci-dessus couvrent les composants, les tokens, les tables, la navigation, les affaires, la formation, le manager, l'authentification et les paramètres.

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
