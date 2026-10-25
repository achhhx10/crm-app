# Audit design, UX et features — CRM V2.3

**Périmètre** : version locale `v2`, commit `b1dd141`, complétée par les captures de production.
**Méthode** : lecture des routes, pages, composants, tokens, contrats API ; captures 1440 / 1024 / 390 ; parcours par rôle.
**Limite** : ce n'est pas un test utilisateur. Les constats de code sont fiables ; les impacts sont des hypothèses à valider.

---

## 1. Verdict

| Dimension | Note | Commentaire |
|---|---:|---|
| Maturité fonctionnelle | 4/5 | Très complète, parfois redondante |
| Identité premium | 2,5/5 | Dark + cyan cohérent, mais lit « dashboard » |
| Hiérarchie visuelle | 2/5 | Blocs égaux, pas de héros décisionnel |
| Navigation / IA | 3/5 | Sections claires, mais doublons et impasses |
| Densité / lisibilité | 2,5/5 | Tableaux denses, chiffres mal alignés |
| Boutons / actions | 2,5/5 | Variantes cohérentes, usage incohérent |
| Formulaires | 2,5/5 | Labels et erreurs incomplets |
| États | 2,5/5 | Trois langages de chargement |
| Accessibilité | 2/5 | Progrès réels, mais nombreux manques |
| Responsive | 2,5/5 | Tables et sidebars fragiles |
| Cohérence | 2,5/5 | Beaucoup de composants bruts hors primitive |
| Features | 4/5 | Riches, avec des manques ciblés |

**Le problème n'est pas le manque de features.** C'est la **hiérarchie**, la **densité** et le **système d'actions**. Le premium viendra de la typographie, du rythme, des états et de la data viz — pas de plus d'effets.

---

## 2. constats page par page

| Page | Ce qui marche | Ce qui bloque | Recommandation |
|---|---|---|---|
| **Login** | Écran isolé, formulaire simple | Générique, pas de mot de passe oublié, pas de preuve | En faire un moment de marque : split, promesse, récupération |
| **Ma journée** | Carte session, 3 priorités, N1 | Trop de blocs, CTA formation legacy, pas de point focal | Héros « prochaine action », 3 priorités, reste replié |
| **Mon poste** | Meilleur cockpit : lead, timer, script, disposition | Fiche sans téléphone = impasse, pas de « prochain lead » | Cockpit 3 zones, un primaire, issues explicites |
| **Prospects** | Puissant : presets, vues, 15 filtres, bulk | 5 strates avant la table, tri/résize non clavier | 2 strates + drawer de filtres + table sticky |
| **Fiche prospect** | Historique riche, 8 cartes | 8 cartes égales, 4 boutons d'en-tête, pas de prochaine action | Héros « prochaine action » + 3 onglets + menu « Plus » |
| **Affaires** | KPI, liste/kanban, dialogues | Statut « Perdu » immédiat, devises incohérentes | Primaire unique, confirmation/undo, EUR HT |
| **Formation agent** | Double parcours expliqué, état vide honnête | Deux systèmes visibles, barrières V2 absentes | Un seul parcours lisible + « Mes retours » |
| **Pilotage** | 5 onglets, vraie ambition de décision | 7 cartes égales, fusion sans confirmation | Héros « Décision du jour » + 3 niveaux |
| **Formation admin** | Revue, certification, marchés, stats | 4 213 lignes, 5 KPI, texte de publication faux | Onglets URL, 3 KPI, prochaine revue, impact |
| **Équipe** | Comptes, équipes, départements | 6 dialogues, désactivation sans réaffectation | « Inviter », actions de ligne, réaffectation |
| **Production / paiements** | Dossiers, soldes, export, rejets | Workflow avant seulement, paiement non corrigeable | Contre-passation auditée, commissions off |
| **Manager** | Vue scopée, coaching, certification | Liens morts, plafond 100/50, deux éditeurs | Corriger les liens, paginer, un seul éditeur |
| **Messagerie** | Canaux, directs, mentions, modération | Texte seul, aucune référence métier | Référencer prospect/affaire |

---

## 3. Design system et boutons

### Constats

- Tokens HSL sémantiques, mais couleurs codées en dur (`amber-500`, `emerald-600`, `yellow-500`) et thème clair incohérent au boot.
- Trois échelles de titres (`text-2xl`, `text-xl`, `text-lg`) et beaucoup de `10/11 px`.
- `Input`/`Select` à 40 px, sans `aria-invalid`, `aria-describedby` ni description.
- Tables : aucun `thead` sticky dans le code, 15 tables brutes hors primitive, trois paginations.
- États : texte « Chargement… », skeleton et `Loader2` coexistent ; `role="status"` souvent absent.
- Motion : `prefers-reduced-motion` couvre le CSS mais pas les springs Dialog/Toast/Drawer.
- Sidebar mobile : liens focalisables quand fermée, pas de `inert` / focus trap.
- Destructif : changement de statut immédiat dans Affaires, Referrals, DNC.
- `asChild` perd `loading`, `disabled`, `aria-busy` et `onClick` sur les liens.

### Règles à poser

1. **Une seule action primaire par écran.** Le cyan ne sert pas d'état « sélectionné ».
2. **Trois niveaux typographiques maximum.** Arrêter les 10/11 px hors badges.
3. **Chiffres tabulaires partout** : montants, durées, KPI, colonnes numériques.
4. **Une seule famille d'états** : skeleton page, spinner bouton, `ErrorState`, `EmptyState`.
5. **Tables primitives obligatoires** : caption, `scope`, sticky, tri clavier, pagination unique.
6. **Formulaires complets** : label, `aria-invalid`, `aria-describedby`, erreur sous le champ, dirty guard.
7. **44 px minimum** pour toute cible interactive.
8. **Destructif = confirmation ou undo.**
9. **Couleurs sémantiques uniquement.**
10. **Motion < 200 ms**, avec `useReducedMotion` sur Dialog/Toast/Drawer.

### Matrice de boutons

| Rôle | Style | Usage | Règle |
|---|---|---|---|
| Primaire | Plein accent | Action principale | Un seul par vue |
| Secondaire | Outline | Alternative réelle | Pas de compétition |
| Ghost | Sans fond | Tertiaire, ligne | `aria-label` si icône seule |
| Destructif | Rouge | Suppression, perte, DNC | Confirmation ou undo |
| Lien | Texte | Navigation | Jamais pour une action métier |

Libellés : **verbe + objet**. « Créer l'affaire », « Enregistrer l'appel », « Envoyer la relance ». Pas « Valider ».

---

## 4. Features — priorités

### P0 — avant publication Academy

1. **Écrans d'approbation V2** : `agent_approval` et `language_qualified`. Sans eux, la publication peut fermer durablement le phoning d'une locale.
2. **Badge N1 et CTA formation** : ils lisent le legacy alors que le gate vérifie la V2.
3. **Impact de publication** avant confirmation : agents par locale, révocation ciblée, texte exact.

### P1 — friction quotidienne

4. **Manager** : liens morts, pagination au-delà de 100/50, un seul éditeur de revues.
5. **Phoning** : « Passer / Libérer » sans téléphone, « Prochain lead », présence synchronisée.
6. **Saisie d'appel** : prochaine action obligatoire, dispositions complètes.
7. **Fusion de doublons** : confirmation + undo exposé.
8. **Encaissement vérifié** : correction / contre-passation auditée.
9. **Désactivation** : réaffectation obligatoire du portefeuille.
10. **Fiche prospect** : affaires visibles agent, création d'affaire, partage de devis.

### P2 — valeur ajoutée

11. Monter `TargetProgressCard`.
12. Exposer `createQuote`.
13. Persister la politique de rétention.
14. Afficher le statut `outbox`.
15. Onboarding : invitation email + reset self-service.
16. Chat : référencer prospect/affaire.
17. Terrain : hors-ligne réel.

### À fusionner ou supprimer

- `PipelinePage` et `PhoningPage` non routés.
- Doublon de KPI « Total appels » / « Appels sur la période ».
- Deux éditeurs de revues.
- Deux consoles de formation.
- Trois cockpits admin : Pilotage = décision, Live = supervision, Today = personnel.

---

## 5. Roadmap

### Quick wins — 0 à 2 jours

- Un seul primaire par carte/écran.
- Confirmation ou undo sur les actions destructives.
- 44 px sur les cibles critiques.
- En-têtes de table sticky, chiffres alignés, `tabular-nums`.
- Unifier loading / empty / error.
- Corriger la devise EUR et le `formatChf`.
- Corriger le texte de publication V2.
- `aria-label` sur les boutons icône.
- Fix `asChild` (loading/disabled).
- Retirer le doublon de KPI Calls.

### Structurel — 1 à 2 semaines

- Templates de pages : en-tête, filtres, table, états.
- Contacts : 2 strates + drawer + table sticky.
- Fiche prospect : héros + 3 onglets.
- Phoning : cockpit 3 zones + issues sans téléphone.
- Pilotage : héros « Décision du jour » + 3 niveaux.
- Formation admin : onglets URL + 3 KPI + impact.
- Équipe : invitation, réaffectation, actions de ligne.
- Manager : liens, pagination, approbations V2.
- Système de boutons et libellés.

### Premium — 2 à 4 semaines

- Design system v2 : tokens, typographie, espacements, rayons, motion.
- Trois directions visuelles, maquettes, choix.
- Refonte des 5 écrans phares : Login, Today, Phoning, Contacts, Pilotage.
- Data viz : KPI, sparklines, stages.
- Accessibilité AA complète et responsive 390/768/1024/1440.
- Tests utilisateurs sur les parcours critiques.

---

## 6. Les trois directions

| | A — Ivoire | B — Graphite | C — Signal |
|---|---|---|---|
| Intention | Éditorial, papier, serif | Contrôle, dense, sombre | Pilotage, data, contraste |
| Force | Différenciation, calme, confiance | Continuité, focus, précision | Lecture des données, énergie |
| Risque | Moins « tech », typographie exigeante | Froid, générique si l'accent est faible | Bruit visuel si mal contenu |
| Meilleur pour | Direction, longues sessions | Cockpit, phoning, quotidien | Pilotage, affaires, production |

**Recommandation de travail** : comparer les 30 captures, choisir une direction principale, puis voler une brique aux autres si nécessaire (par exemple A pour le login, B pour le phoning, C pour le pilotage). Ne pas mélanger les trois sans règles.
