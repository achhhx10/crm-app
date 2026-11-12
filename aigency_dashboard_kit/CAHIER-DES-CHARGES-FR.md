# AIGENCY — Cahier des charges de refonte du dashboard

## 1. Objectif
Moderniser l'interface du CRM Aigency en s'inspirant du langage visuel de la vidéo Ardeno : **fond anthracite légèrement chaud, cartes gris graphite, orange corail comme accent principal, textes presque blancs et vert pour les résultats positifs**. Garder la signature bleue du logo Aigency (Y / étoile) de manière discrète. Ne pas copier les fonctionnalités immobilières. Les codes HEX ci-dessous sont une adaptation cohérente, pas un relevé certifié pixel par pixel de la vidéo.

## 2. Règle absolue
C'est une **refonte d'interface, pas une refonte du fonctionnement**. Conserver tous les utilisateurs, droits, routes, API, base de données, formules, transactions, listes, import CSV, exports, appels externes, données et workflows en production. Aucun KPI fictif dans le produit final. Ne pas utiliser les données de démonstration comme de vraies données.

## 3. Palette et règles de couleur
| Élément | Couleur |
|---|---|
| Fond | `#1A1D1B` |
| Barre latérale | `#252A26` |
| Carte | `#2C312D` |
| Carte surélevée / champ | `#353B36` |
| Survol | `#3B423C` |
| Bordure | `#444C45` |
| Texte principal | `#F3F5F2` |
| Texte secondaire | `#A9B0A7` |
| Accent principal (CTA, navigation active) | `#F06A3D` |
| Texte sur bouton orange | `#181B19` |
| Texte orange sur fond sombre | `#FF9B78` |
| Succès / encaissé | `#7DD5A3` |
| À surveiller | `#F2C26F` |
| Danger / erreur | `#FF8385` |
| Information | `#85B8FF` |
| Rappel bleu du logo Aigency | `#76AAFF` |

L'orange doit signaler **une action ou une sélection**, le vert un résultat positif, le rouge une erreur et le bleu une information. Ne jamais coder une information uniquement par la couleur : ajouter une étiquette lisible.

## 4. Architecture recommandée

**Navigation latérale (≈248 px)** : logo, Tableau de bord, Prospection, Prospects, Rendez-vous, Pipeline, Clients et projets, CA encaissé, Statistiques, Équipe/agents, Académie, Paramètres. N'afficher que les modules déjà disponibles et autorisés pour le rôle ; ne pas inventer les fonctions manquantes.

**Barre supérieure** : titre, courte description, recherche, période, pays, agent attribué, bouton principal « Ajouter un prospect ».

**Ligne 1 — KPIs** : CA encaissé, leads qualifiés, rendez-vous confirmés, taux de conversion. Afficher une période et une comparaison sans mélange de définitions.

**Ligne 2 — Visualisations** : évolution de l'activité et du CA (8 colonnes sur 12), entonnoir prospects → contacts → RDV → devis → ventes encaissées (4 colonnes).

**Ligne 3 — Opérationnel** : tâches urgentes, rappels dus, performance des agents, objections à traiter, derniers événements.

**Ligne 4 — Prospects** : tableau dense mais lisible, filtres, tri, recherche, statut, prochain rappel, commercial responsable, actions rapides.

## 5. Vues selon rôles
- **Administrateur** : performance globale multi-pays, segmentation, revenus encaissés, rendez-vous, agents, commissions dues, retards et alertes.
- **Setter** : appels, prospects attribués, qualification, rendez-vous planifiés, rappels à faire et objections.
- **Seller** : rendez-vous, opportunités, propositions, contrats, paiements réellement encaissés et commissions lorsqu'elles sont dues.

Respecter les autorisations existantes. Ne pas assimiler **contrat signé**, **facture émise** et **CA encaissé**. La rémunération est basée sur le **CA encaissé**, selon les règles de gestion actuelles. Traiter avec soin les encaissements partiels, remboursements, devises, dates et attributions.

## 6. Typographie et dimensions
- Police : Inter, puis `system-ui` en secours.
- Titre principal : 25–32 px / graisse 700.
- Titre de carte : 14–16 px / 600.
- Grand chiffre KPI : 24–32 px / 700, chiffres tabulaires.
- Texte courant : 13–14 px ; légendes utiles ≥12 px.
- Grille de 12 colonnes ; espacement 16–20 px ; échelle interne 4/8/12/16/24/32/40 px.
- Rayon des cartes : 18 px ; boutons/champs : 11 px ; badges arrondis.
- Bordures fines, ombres discrètes, pas de verre flou excessif ni de néons omniprésents.

## 7. Micro-interactions et animations
- Affichage initial des cartes ou après changement de grande page : `opacity 0 → 1`, `translateY 26px → 0`, `scale .985 → 1` ; décalage de 60 ms entre cartes ; durée d'environ 0,75 s ; `ease: expo.out`.
- Survol bouton/carte : 150–180 ms ; clic visuellement réactif.
- Onglets, tri, filtres et états de chargement : transitions sobres, environ 200–300 ms.
- Ne pas rejouer toutes les animations quand une donnée se met à jour ; ne pas retarder la lecture des chiffres.
- Respecter impérativement `prefers-reduced-motion`.

## 8. Responsive et accessibilité
- Écran large : navigation latérale, 4 KPIs par ligne, graphiques 8/4.
- Tablette : KPIs 2 par ligne, graphiques les uns sous les autres.
- Téléphone : 1 KPI par ligne, navigation compacte, tableaux scrollables dans leur propre conteneur.
- Tester 1440, 1024, 768, 390 et 320 px.
- Contraste textuel standard visé ≥4,5:1 ; contrastes importants d'interface ≥3:1 ; focus visible ; navigation clavier et labels adaptés.
- Pour le bouton orange, préférer un texte anthracite plutôt que blanc.
- États indispensables : chargement, vide, erreur, hors-ligne, réussite, action désactivée.

## 9. Architecture technique
- Analyser d'abord le projet existant : framework, composants, thème, navigation, gestion d'état, sécurité, API, tests.
- Créer des tokens sémantiques puis mettre à jour des composants réutilisables (Sidebar, Header, KPICard, ChartCard, DataTable, FilterBar, StatusBadge, EmptyState, Modal).
- Le fichier `aigency-theme.css` est un socle de style **non destructif** : il s'applique dans un conteneur `data-aigency-theme` et utilise des classes `ag-*`.
- Pour les animations, `aigency-motion.ts` est un exemple facultatif utilisant GSAP ; l'installer avec `npm install gsap` si pertinent, ou rester sur la bibliothèque de motion déjà utilisée par l'application.
- Tester les permissions, dates, devises, résultats de requêtes et exactitude des KPI avant/après.
- Ne pas casser la compatibilité mobile, le multilingue FR/CH/DE, ni les imports CSV.

## 10. Critères d'acceptation
1. Identité visuelle cohérente sur toutes les pages concernées.
2. Navigation, recherche, filtres, exports et modifications de données toujours opérationnels.
3. Chiffres identiques aux sources de données et unités/périodes explicites.
4. Chargement, vide, erreur, succès et droits insuffisants gérés.
5. Accessibilité, responsive, clavier, contraste et réduction des mouvements validés.
6. Aucune donnée fictive visible dans l'environnement de production.

## 11. Contenu du kit
- `aigency-theme.css` : palette, boutons, cartes, champs, tableaux, grilles et responsive.
- `aigency-motion.ts` : animation progressive facultative des cartes, compatible GSAP.
- `preview.html` : exemple visuel statique avec **données fictives**.
- `README.md` : version anglaise de la spécification.

**Pour adapter le design au véritable dashboard**, il faut les captures d'écran ou le code du projet. Sans eux, ce kit est une base esthétique et technique, pas un patch garanti clé en main.
