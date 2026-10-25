# G0 — Wireframes V2.3 (P0)

Ces wireframes décrivent la structure, pas le pixel. Les composants existants
doivent être réutilisés (`Card`, `ActionsPanel`, `ProspectDrawer`,
`BulkAssignCitiesDialog`, `TrainingAgentsTable`, etc.).

## 1. Navigation admin

```text
┌──────────────────────────────┐
│ CRM  Prospection             │
│ [avatar] Nom  Admin          │
├──────────────────────────────┤
│ Tableau de bord          /   │
│ Ma journée              /today│
│ Pilotage       /admin/pilotage│
│ Supervision      /admin/live │
│ Prospects           /contacts│
│ Import                /import│
│ Campagnes & scripts          │
│ Équipe                 /users│
│ Formation      /admin/formation│
│ Messagerie              /chat│
│ Conformité    /admin/conformite│
├──────────────────────────────┤
│ Déconnexion        [thème]   │
└──────────────────────────────┘
```

Règles :
- Une entrée active à la fois (pas de `?tab=` dans la navigation).
- Le bloc compte reste centré quand le rail est replié.
- Ventes et Production seront ajoutés en P1/P2, pas dans ce lot. En V2.3, le
  socle `/admin/production` existe comme page admin **inactive** (D20/D21) et
  n'affiche aucun chiffre métier.

## 2. Navigation agent

```text
Ma journée              /today
Mon poste              /phoning
Mes prospects          /contacts
Relances & suivi      /followups
Revues d'appels        /coaching
Formation              /training
Messagerie                /chat
```

## 3. Tableau de bord admin `/`

```text
┌─────────────────────────────────────────────────────────────┐
│ Période : [Mois ▾]  Période analysée : …                    │
├─────────────────────────────────────────────────────────────┤
│ Portefeuille · pipeline · signés/perdus · exclusions        │
├─────────────────────────────────────────────────────────────┤
│ À FAIRE AUJOURD'HUI                                         │
│ ┌──────────────┬──────────────┬──────────────┐              │
│ │ Relances     │ Devis sans   │ Prêts à      │              │
│ │ dues (n)     │ réponse (n)  │ appeler (n)  │              │
│ │ • prospect   │ • prospect   │ • prospect   │              │
│ └──────────────┴──────────────┴──────────────┘              │
├─────────────────────────────────────────────────────────────┤
│ Live feed                                                   │
├─────────────────────────────────────────────────────────────┤
│ CA signé · Devis en cours · Devis créés · Taux de closing   │
├─────────────────────────────────────────────────────────────┤
│ Entonnoir de vente                                          │
├─────────────────────────────────────────────────────────────┤
│ Pilotage par origine                                        │
├─────────────────────────────────────────────────────────────┤
│ Pipeline · Objections                                       │
├─────────────────────────────────────────────────────────────┤
│ Performance par agent                                       │
├─────────────────────────────────────────────────────────────┤
│ Activité récente                                            │
└─────────────────────────────────────────────────────────────┘
```

`ActionsPanel` est chargé par `api.dashboard.actions()` et placé **avant** les
métriques, après la barre de période.

## 4. Ma journée admin `/today`

```text
┌─────────────────────────────────────────────────────────────┐
│ Ma journée                              [date]              │
│ Ce qui m'attend personnellement aujourd'hui.                │
├─────────────────────────────────────────────────────────────┤
│ À FAIRE AUJOURD'HUI                                         │
│ (mêmes 3 groupes que le Dashboard, liens vers les fiches)   │
├─────────────────────────────────────────────────────────────┤
│ Raccourcis admin                                            │
│ ┌────────────────┬────────────────┬────────────────┐        │
│ │ Prospects non  │ Certifications │ Comptes à      │        │
│ │ assignés (n)   │ à traiter (n)  │ vérifier (n)   │        │
│ └────────────────┴────────────────┴────────────────┘        │
├─────────────────────────────────────────────────────────────┤
│ Derniers prospects non assignés                             │
│ • nom · ville · téléphone · [Ouvrir]                        │
├─────────────────────────────────────────────────────────────┤
│ Dernières certifications / décisions                        │
└─────────────────────────────────────────────────────────────┘
```

Cette page ne duplique pas les KPI globaux : ils restent sur `/`. Elle répond à
« que dois-je faire, moi, maintenant ? ».

## 5. Prospects admin `/contacts`

```text
┌─────────────────────────────────────────────────────────────┐
│ Prospects [n]                         [Importer] [Export]   │
├─────────────────────────────────────────────────────────────┤
│ [Recherche…] [Stage] [Langue] [Agent assigné ▾] [Archives]  │
│ Filtres avancés                                             │
├─────────────────────────────────────────────────────────────┤
│ [x] Prospect │ Téléphone │ Ville │ Étape │ Agent assigné │  │
│     Dernier appel │ Prochaine action │ Actions              │
├─────────────────────────────────────────────────────────────┤
│ [x] Nom        │ …        │ …     │ …     │ Non assigné  │  │
│ [x] Nom        │ …        │ …     │ …     │ Alice        │  │
└─────────────────────────────────────────────────────────────┘
```

- « Agent assigné » : `Non assigné` si `assignedTo === null`, sinon le nom
  résolu depuis `team` (les comptes désactivés sont marqués).
- Filtre : « Tous les agents », « Non assignés », puis les comptes.
- La sélection multiple garde les actions « Assigner à… » et « Personne
  (désassigner) ».
- « Affecter par ville » ouvre le dialogue existant en trois temps.

## 6. Formation admin `/admin/formation`

```text
┌─────────────────────────────────────────────────────────────┐
│ Formation — certification                    [Actualiser]   │
├─────────────────────────────────────────────────────────────┤
│ Certifiés · Bloqués · Taux de complétion · Jeux à relire    │
├─────────────────────────────────────────────────────────────┤
│ Agent │ Modules │ Quiz │ Jeux │ Certification │ Activité    │
│ ▸ Nom │ 7/7     │ 7/7  │ 3    │ Complète      │ …           │
│ ▸ Nom │ 5/7     │ 6/7  │ 1    │ Partielle     │ …           │
└─────────────────────────────────────────────────────────────┘

Détail d'un agent :
  Ce qui manque
  Certification : niveau, source, dates, capacités
  [Certifier] [Dérogation admin] [Révoquer]
```

Le bouton « Pilotage » est supprimé. La certification partielle affiche les
capacités accordées et le flag `can_close`.

## 7. Messagerie `/chat`

```text
┌──────────────┬──────────────────────────────────────────────┐
│ Canaux       │ # canal                        [membres]    │
│ # général    ├──────────────────────────────────────────────┤
│ # équipe     │ message auteur · heure                       │
│ # admin      │   texte                                      │
│ + groupe     │   [modifier] [supprimer] (auteur/admin)      │
│              │ message supprimé — tombstone                 │
│              ├──────────────────────────────────────────────┤
│              │ [écrire…]                            [envoyer]│
└──────────────┴──────────────────────────────────────────────┘
```

- Modifier : auteur uniquement, `edited_at`, mention « modifié ».
- Supprimer : auteur ou admin, soft delete, tombstone, audit.
- Groupes : créer, renommer, archiver, restaurer, gérer les membres.

## 8. Rate limit / slider

- Le limiteur global ne s'applique qu'à `/api`, hors `/api/auth/login`,
  `/api/health` et `/api/stream`.
- `loginLimiter` reste seul sur le login.
- `Retry-After` est exposé et affiché par le client.
- Le slider Prévision met à jour l'état local pendant le glissement et
  n'écrit qu'au relâchement (`pointerup`, `keyup`, `blur`), puis recharge une
  fois.
