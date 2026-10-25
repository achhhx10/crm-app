# Brief commun — 5 écrans × 3 directions

## Règles

- **Même contenu, même données, même hiérarchie fonctionnelle** dans les 3 directions.
- Seule la direction artistique change : palette, typographie, densité, formes, profondeur, motion.
- Données **fictives** uniquement. Jamais de données de production.
- Aucun code applicatif, aucun appel API. HTML/CSS statique.
- Accessibilité : labels, focus visible, contrastes AA, cibles 44 px, `prefers-reduced-motion`.
- Responsive : 1440 px (référence) et 390 px (mobile). Tableaux en `overflow-x: auto`.
- Icônes : SVG inline, trait 1,75, 18×18. Pas de librairie externe.
- Polices : les imports sont déjà dans `base.css` (Inter, Instrument Serif, JetBrains Mono). Fallbacks système.
- Chaque page utilise :
  - `<html lang="fr" data-theme="a|b|c">`
  - `../base.css`
  - `../theme-a|b|c.css`
  - `screens.css` (local à la direction)
- La coque applicative utilise les classes de `base.css` : `.app`, `.sidebar`, `.main`, `.topbar`, `.content`, `.page-header`, `.page-title`, `.page-subtitle`, `.actions`, `.card`, `.card-header`, `.card-body`, `.kpi`, `.table-wrap`, `.btn`, `.badge`, `.tabs`, `.field`, `.input`, `.select`, `.progress`, etc.
- Les classes spécifiques à la direction sont préfixées : `a-`, `b-`, `c-`.

## Marque et personne

- Marque : **Prospection** — CRM commercial.
- Baseline : « La prospection, sans friction. »
- Admin : **Camille Roux**.
- Agent : **Aurélie Blindaeur**.
- Date : **dimanche 25 octobre 2026**.

## Navigation de la coque

Sidebar (agent) :
- AGIR : Ma journée, Mon poste, Relances & suivi
- VENDRE : Mes prospects, Affaires
- APPRENDRE : Formation (badge N1)
- ÉQUIPE : Messagerie

Sidebar (admin, pour Pilotage) :
- PILOTAGE : Ma journée, Pilotage (actif), Supervision, Conformité
- OPÉRATIONS : Prospects, Import, Affaires, Campagnes, Argumentaires, Catalogue, Production
- ORGANISATION : Équipe, Formation, Messagerie

Topbar : fil d'Ariane, recherche ⌘K, notifications, avatar.

## 1. Login

- Pas de coque. Écran plein.
- Panneau gauche : marque, baseline, 3 preuves sobres :
  - « Pensé pour les équipes commerciales exigeantes »
  - « Vos données restent les vôtres »
  - « Formation et certification intégrées »
- Panneau droit : carte de connexion.
- Titre : « Reprendre la prospection. »
- Sous-titre : « Connectez-vous à votre espace de travail. »
- Champs : Email, Mot de passe.
- Lien : « Mot de passe oublié ? »
- Bouton primaire : « Se connecter ».
- Bouton secondaire : « Demander un accès ».
- Mention : « Maquette design — données fictives ».
- Footer : « Prospection · Genève · 2026 ».

## 2. Ma journée (agent)

- Eyebrow : « MA JOURNÉE · DIMANCHE 25 OCTOBRE ».
- Titre : « Bonjour Aurélie. »
- Sous-titre : « Votre prochaine action : rappeler Atelier Lumen. Ensuite, 3 priorités et 12 appels vous attendent. »
- Actions : primaire « Commencer ma session », secondaire « Voir mon parcours ».
- Héros « Prochaine action » :
  - « Rappeler Claire Morel — Atelier Lumen »
  - « Qualifiée hier · relance prévue aujourd'hui »
  - Boutons : « Appeler maintenant » (primaire), « Reporter à demain » (ghost).
  - Méta : « 10:30 · +41 22 555 18 40 ».
- 3 priorités :
  1. Rappeler Atelier Lumen — Aujourd'hui, 10:30 — badge « À faire ».
  2. Envoyer le devis Nordwind Studio — Aujourd'hui, 14:00 — badge « Devis ».
  3. Relancer Maison Cadence — Demain, 09:00 — badge « Relance ».
- Progression N1 : « Parcours N1 · 4 / 7 modules · 62 % », bouton « Reprendre ».
- Brief : « Semaine 43 — priorité PME suisses », texte court, bouton « J'ai lu ».
- KPI : 12 appels, 3 RDV, 1 affaire, 42 prospects.

## 3. Mon poste (phoning)

- Eyebrow : « MON POSTE · SESSION EN COURS ».
- Titre : « Atelier Lumen ».
- Sous-titre : « Claire Morel · Qualifiée · Dernier contact hier à 16:42 ».
- Timer : « 04:12 », état « Appel en cours ».
- Fiche lead : téléphone, ville, étape, propriétaire, dernière note.
- Script : « Ouverture — 30 secondes », 3 étapes numérotées.
- Panneau « Résultat de l'appel » :
  - 4 choix : « Intéressé », « À rappeler », « Pas décroché », « Refus ».
  - « Prochaine action » : select (Rappeler, Envoyer le devis, Planifier un RDV).
  - Note : textarea.
  - Primaire : « Enregistrer et suivant ».
- File : « 8 leads restants », boutons « Passer » et « Libérer ».
- KPI : 12 appels, 3 RDV, 1 refus.

## 4. Prospects

- Eyebrow : « PROSPECTS · 1 248 FICHES ».
- Titre : « Prospects ».
- Sous-titre : « Votre portefeuille, filtré pour l'action du jour. »
- Primaire : « Ajouter un prospect ».
- Recherche : « Rechercher un nom, une ville, un téléphone… ».
- Filtres rapides : Tous, Mes prospects, À relancer, RDV, Clients.
- Bouton « Filtres » avec badge « 3 ».
- Table : Prospect, Ville, Étape, Dernier contact, Relance, Propriétaire, Montant, Actions.
- 6 lignes :
  1. Atelier Lumen — Lausanne — Qualifié — Hier — Aujourd'hui — Aurélie — 12 400 €.
  2. Nordwind Studio — Genève — Devis — 22 oct. — 28 oct. — Camille — 8 900 €.
  3. Maison Cadence — Nyon — À relancer — 18 oct. — En retard — Aurélie — 4 200 €.
  4. Helvetia Labs — Zurich — RDV — 24 oct. — 27 oct. — Camille — 18 600 €.
  5. Studio Orbe — Fribourg — Nouveau — 23 oct. — 30 oct. — Aurélie — —.
  6. Cobalt & Co — Berne — Client — 12 oct. — — — Camille — 24 000 €.
- Deux lignes sélectionnées (Atelier Lumen, Nordwind Studio) et barre bulk visible :
  « 2 sélectionnés · Assigner · Relancer · Exporter ».
- Pagination : « 1–25 sur 1 248 », précédent/suivant.

## 5. Pilotage (admin)

- Eyebrow : « PILOTAGE · OCTOBRE 2026 ».
- Titre : « Pilotage ».
- Sous-titre : « Décider avec les chiffres, pas malgré eux. »
- Onglets : Synthèse (actif), Qualité, Objectifs, Prévisionnel, Conversion.
- Héros « Décision du jour » :
  - « 3 affaires représentent 62 % du pipeline à risque. »
  - « Les relancer cette semaine peut sécuriser 48 000 €. »
  - Boutons : « Voir les affaires » (primaire), « Analyser » (secondaire).
- KPI : CA signé 84 200 € (+12,4 %), Pipeline 312 000 €, Conversion 18,4 %, RDV 24.
- Graphique : entonnoir horizontal — Prospects 36 825, Contacts 842, Qualifiés 214, Devis 68, Signés 24.
- Table « Performance par agent » : Agent, Appels, RDV, Affaires, CA, Taux.
  - Aurélie Blindaeur — 128 — 14 — 6 — 42 800 € — 22 %.
  - Yacine Bensmaïne — 96 — 9 — 3 — 21 400 € — 16 %.
  - Camille Roux — 64 — 7 — 2 — 20 000 € — 14 %.
- Carte « Objectifs » : CA 84 200 / 120 000 € (70 %), RDV 24 / 40 (60 %).
- Carte « Alertes » : 3 relances en retard, 2 devis sans réponse, 1 agent bloqué.

## Livrables par direction

- `login.html`
- `today.html`
- `phoning.html`
- `contacts.html`
- `pilotage.html`
- `screens.css`
- `index.html` mis à jour avec les 5 liens.

Chaque page doit être **ouvrable directement** dans un navigateur, sans serveur.
