# Refonte design — 3 directions, 5 écrans, 30 captures

Copie de travail isolée de `crm-app` (branche `v2`, commit `b1dd141`).
**La source n'est jamais modifiée.** Aucun package n'est installé, aucun build n'est lancé, aucun commit n'est créé.

## Ouvrir

Le plus simple :

```bash
open design/index.html
```

Pour éviter les restrictions `file://` et charger les Google Fonts proprement :

```bash
cd /Users/devops/Desktop/business/websites/crm-app-refonte-design
python3 -m http.server 4173
# Galerie      : http://localhost:4173/design/
# Captures     : http://localhost:4173/design/screenshots/
# Direction A  : http://localhost:4173/design/mockups/direction-a/
```

Aucun `npm install`, aucun serveur Node, aucune dépendance applicative.

## Ce qui est livré

- **3 directions visuelles** : Ivoire, Graphite, Signal.
- **5 écrans par direction** : Connexion, Ma journée, Mon poste, Prospects, Pilotage.
- **30 captures** : chaque écran en **1440 px** et **390 px**.
- **Une planche de composants** : boutons, tables, formulaires, états.
- **4 fichiers de tokens** : couleurs, typographie, espacements, motion.
- **Un audit écrit** : `AUDIT.md` (constats, priorités, roadmap).
- **Un brief de contenu** : `mockups/BRIEF.md` (mêmes données dans les 3 directions).

## Arborescence

```text
design/
  index.html                  Galerie de comparaison A/B/C
  README.md
  AUDIT.md                    Audit design / UX / features
  screenshots/
    index.html                Planche des 30 captures
    a/ b/ c/                  1440 + 390 par écran
  tokens/
    colors.css
    typography.css
    spacing.css
    motion.css
  mockups/
    BRIEF.md                  Contenu commun des 5 écrans
    base.css                  Reset, coque, composants, responsive
    theme-a.css               Direction A — Ivoire
    theme-b.css               Direction B — Graphite
    theme-c.css               Direction C — Signal
    direction-a/
      index.html              Palette, typo, principes, 5 liens
      layout.css              Composition des 5 écrans
      screens.css             Styles de la page index
      login.html
      today.html
      phoning.html
      contacts.html
      pilotage.html
    direction-b/              idem
    direction-c/              idem
  components/
    buttons.html              Variantes, tailles, icônes, états
    tables.html               Confortable + dense, en-tête sticky
    forms.html                Champs, aides, erreurs, choix
    states.html               Badges, tabs, avatars, KPI, vides…
```

## Quelle feuille de style ?

Les 5 écrans chargent toujours, dans cet ordre :

```html
<link rel="stylesheet" href="../base.css">
<link rel="stylesheet" href="../theme-a.css">
<link rel="stylesheet" href="screens.css">
<link rel="stylesheet" href="layout.css">
```

`base.css` importe les quatre fichiers de `tokens/`. Ne pas les lier séparément.
Les thèmes sont portés par l'attribut `data-theme` :

```html
<html lang="fr" data-theme="a">
```

- Une page de direction ne charge que son thème.
- `layout.css` ne change que la composition ; le contenu HTML est identique dans les 3 directions.
- Les pages `components/` chargent les trois thèmes et un petit sélecteur A/B/C change `data-theme` sur `<html>`. C'est la seule JavaScript du socle, et uniquement pour mémoriser le choix.

## Les trois directions

| | Direction A — Ivoire | Direction B — Graphite | Direction C — Signal |
|---|---|---|---|
| Intention | Éditorial, papier, serif | Contrôle, dense, sombre | Pilotage, data, contraste |
| Fond | `#F7F5F0` | `#0B0C0E` | `#F4F6F8` |
| Accent | Bordeaux `#7A2E2E` | Bleu acier `#8AB4FF` | Ambre `#F5A524` |
| Titre | Instrument Serif 44 px | Inter Tight 30 px | Inter 34 px |
| KPI | 34 px mono | 30 px mono | 40 px mono |
| Rayon | 8 px | 8 px | 10 px |
| Ombre | Aucune | Aucune | `0 1px 2px` |
| Signature | Filets, sidebar claire, barre accent | Tables denses, micro-libellés | `.panel-dark`, ambre = donnée |

## Comparer

1. Ouvrir `design/index.html` : trois colonnes, cinq aperçus par direction.
2. Ouvrir `design/screenshots/index.html` : les 30 captures réelles, desktop + mobile.
3. Ouvrir une direction pour sa palette, sa typographie et ses principes.
4. Ouvrir `components/buttons.html` et basculer A/B/C en haut à droite : les mêmes composants changent de thème sans changer de structure.
5. Comparer les mêmes écrans dans les trois directions avant de choisir.

## Responsive et accessibilité

- Référence desktop : 1440 px. Sidebar 248 px, réduite à 220 px à 1100 px.
- À 768 px : sidebar off-canvas sans JavaScript (checkbox + label), topbar avec bouton menu, grilles empilées, tableaux en `overflow-x: auto`.
- À 390 px : actions pleine largeur, titres bornés, marges réduites.
- Cible interactive minimale : 44 px. Focus visible 2 px avec décalage. `prefers-reduced-motion` coupe animations et transitions.
- Contrastes : les couleurs sémantiques sont doublées de variantes `*-ink` pour le texte sur fonds pâles, et chaque thème définit son `--focus` et son `--link`.
- Les tableaux ont un `<caption>` (souvent `sr-only`), des `scope="col"` et des boutons d'action libellés.

## Polices et limites

- Google Fonts est le seul appel réseau : Inter, Inter Tight, Instrument Serif, JetBrains Mono, avec `display=swap` et des fallbacks système complets. Hors ligne, les maquettes restent lisibles avec les polices locales.
- `color-mix()` est utilisé pour les fonds doux et les survols. Navigateurs cibles : Chrome/Edge/Safari/Firefox récents.
- Les maquettes sont **statiques** : aucun appel API, aucune donnée réelle, aucun comportement applicatif.
- Les chiffres, noms et montants sont fictifs. Ils servent à comparer les directions, pas à valider le contenu métier.

## Prochaine étape

1. Choisir une direction (ou une combinaison : A pour le clair, B pour le dark, C pour le pilotage).
2. Passer en mode Build pour implémenter la direction retenue dans la copie.
3. Commencer par les tokens, les boutons, les tables et les formulaires, puis les 5 écrans.
4. Ne pas publier l'Academy avant les correctifs P0 du registre (`agent_approval`, `language_qualified`, impact de publication).

## Exclusions de la copie

`.env` et `.env.*`, `node_modules`, `dist`, `.git`, `backups`, `data`, `test-results`, `.vercel`, `.hive`, `.DS_Store`, `*.log`, `*.dump`, `*.zip`.
La copie n'est pas un dépôt Git et ne contient aucun secret.
