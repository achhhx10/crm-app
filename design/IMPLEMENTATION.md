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

## Ce qui reste

La refonte est **systémique** : toutes les pages héritent des tokens, de la coque et des primitives. Les compositions spécifiques restantes demandent encore une passe écran par écran :

- Formation agent (Académie V2 / legacy / retours).
- Formation admin (revue, certification, marchés, publication).
- Équipe, Production & encaissements, Conformité.
- Manager, Coaching.
- Messagerie.
- Import, Campagnes, Argumentaires, Catalogue.
- Fiche prospect : héros « prochaine action » + 3 onglets.
- Phoning : cockpit 3 zones et issues « fiche sans téléphone ».

Les P0/P1 fonctionnels du registre (`agent_approval`, `language_qualified`, impact de publication, badge N1, pagination manager, encaissement corrigeable) restent un chantier séparé.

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
- Suite complète : **non terminée dans cet environnement** (très longue, interrompue par deux redémarrages du serveur). Les sous-ensembles ci-dessus couvrent les composants, les tokens, les tables, la navigation et les affaires.
- `tests/e2e` : non relancés après la refonte ; à exécuter avant la mise en production.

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
