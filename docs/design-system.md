# Design system Aigency — Warm Graphite

> Référence : le CRM est la source de vérité. Le kit `aigency_dashboard_kit/` est une inspiration visuelle, pas une couche CSS à importer.

## 1. Intention

Un CRM dense, calme et premium :

- surfaces graphite chaudes en sombre, papier ivoire en clair ;
- orange réservé à l'action et à la sélection ;
- vert / ambre / rouge pour le sens métier ;
- violet et bleu pour les données et l'information ;
- une seule carte « focus » par écran, le reste reste neutre.

Le mode sombre est la signature. Le mode clair est une déclinaison chaude, pas un blanc administratif.

## 2. Tokens

Tous les tokens vivent dans `src/index.css` et sont exposés à Tailwind dans `tailwind.config.ts`.

| Token | Sombre | Clair | Usage |
| --- | --- | --- | --- |
| `--background` | `#1A1D1B` | `#F6F4EF` | fond général |
| `--sidebar` | `#252A26` | `#EDEAE3` | navigation latérale |
| `--card` | `#2C312D` | `#FFFFFF` | cartes, panneaux |
| `--surface-raised` | `#353B36` | `#F3EFE7` | champs, surfaces surélevées |
| `--surface-hover` | `#3B423C` | `#E8E3D9` | survol |
| `--border` | `#444C45` | `#D8D2C7` | séparateurs |
| `--foreground` | `#F3F5F2` | `#1A1D1B` | texte principal |
| `--muted-foreground` | `#A9B0A7` | `#5C635D` | texte secondaire |
| `--primary` | `#F06A3D` | `#B8431E` | action, sélection |
| `--primary-foreground` | `#181B19` | `#FFFFFF` | texte sur action |
| `--primary-text` | `#FF9B78` | `#B8431E` | texte orange accessible |
| `--success` | `#7DD5A3` | `#1F7A4D` | succès |
| `--warning` | `#F2C26F` | `#8A5A00` | attention |
| `--destructive` | `#FF8385` | `#B8323A` | erreur / danger |
| `--info` | `#85B8FF` | `#2C6FB7` | information |
| `--nav-active` | orange | orange | fond de l'item actif |
| `--nav-active-foreground` | `#FF9B78` | `#B8431E` | texte/icône actifs |
| `--nav-rail` | `#F06A3D` | `#B8431E` | rail gauche actif |
| `--brand-blue` | `#76AAFF` | `#2F84FF` | rappel du logo |

Rayons : `--radius` = 10 px pour les contrôles, `--radius-card` = 18 px pour les cartes. Les badges sont des pilules.

## 3. Hiérarchie visuelle

### Niveau 0 — carte neutre

Le cas par défaut. `Card` applique déjà :

- fond `bg-card` ;
- bordure `border-border/80` ;
- rayon `rounded-card` ;
- ombre `shadow-card` ;
- en-tête `bg-surface-raised/40`.

### Niveau 1 — carte repère

Pour une section importante mais non urgente : titre coloré, icône dans une pastille, liseré ou en-tête teinté. Exemples : « Prochaines actions », « File de priorité ».

### Niveau 2 — carte focus

Une seule par écran. Elle porte le regard :

```tsx
<Card className="border-primary/30 border-l-[3px] border-l-primary bg-gradient-to-br from-primary/[0.07] via-card to-card shadow-card-hover">
  <CardHeader className="bg-primary/10">
    <CardTitle className="text-primary-text">Script d’appel</CardTitle>
  </CardHeader>
</Card>
```

Exemples : script d'appel, session active, prochaine leçon, campagne active.

### Niveau 3 — alerte sémantique

Ambre, rouge ou vert uniquement pour un état réel. Une alerte doit toujours porter un libellé ou une icône : la couleur ne suffit jamais.

## 4. Composants

- `Card`, `CardHeader`, `CardTitle`, `CardContent` : surface de base.
- `Button` : `default` (orange), `secondary`, `outline`, `ghost`, `destructive`, `success`.
- `Badge` : pilule teintée, variantes `default`, `secondary`, `success`, `warning`, `info`, `destructive`, `outline`.
- `Input`, `Select`, `Textarea` : fond `surface-raised`, bordure `input`, focus `ring`.
- `Table` : en-tête `surface-raised`, capitales discrètes, survol `surface-hover`, sélection `primary/10`.
- `Dialog` : panneau `rounded-card`, overlay `black/60`, focus piégé.
- `EmptyState` / `ErrorState` : icône teintée, action claire, état annoncé.
- `PageHeader` : un seul `h1`, icône dans une pastille, actions à droite.
- `Sidebar` : 248 px, item actif orange teinté + rail 3 px, rail replié à 72 px.
- `Header` : 64 px, fond translucide, recherche, notifications, apparence.

## 5. Motion

L'entrée des cartes est centralisée dans `src/hooks/useCardEntrance.tsx`.

- sélection : `[data-aigency-card]` dans la page ;
- cartes imbriquées ignorées ;
- plafond de 12 cartes ;
- `opacity 0→1`, `y 26→0`, `scale .985→1` ;
- `duration 0.75`, `stagger 0.06`, `ease expo.out` ;
- `prefers-reduced-motion` respecté via `gsap.matchMedia` ;
- aucune animation rejouée sur un filtre ou une mise à jour de données.

Le changement de page reste géré par Motion dans `Layout.tsx` (fondu + léger déplacement, 200 ms).

## 6. Accessibilité

- Texte courant : contraste ≥ 4,5:1.
- Composants et focus : ≥ 3:1.
- Focus visible sur `--ring`.
- Jamais de couleur seule : libellé, icône ou motif.
- Cibles tactiles ≥ 44 px sur mobile.
- `prefers-reduced-motion` respecté.
- Un seul `h1` par écran.

## 7. Règles d'usage

1. Ne pas écrire de couleur hexadécimale dans un composant : utiliser un token.
2. Ne pas colorer tout le fond d'une carte : préférer l'en-tête, le liseré ou l'icône.
3. Une seule carte focus par écran.
4. L'orange est une action, pas une décoration.
5. Le bleu reste la signature du logo et l'information.
6. Toute nouvelle page réutilise `PageHeader`, `Card`, `Table`, `EmptyState` et `ErrorState`.

## 8. Vérifications

```bash
npm run typecheck
npm run check:ui
npx vitest run tests/ui tests/agent-workspace
npm run build
```

Le test `tests/ui/design-socle.test.ts` vérifie les contrastes des thèmes. `tests/ui/design-tokens.test.ts` verrouille les tokens et le script `theme-init.js`.
