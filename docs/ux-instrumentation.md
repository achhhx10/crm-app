# Instrumentation UX — taxonomie d’événements et plan de mesure

**Date** : 7 novembre 2026  
**Statut** : spécification prête à implémenter (lot séparé, aucun code dans ce document)  
**Propriétaire** : Produit / Data  
**Périmètre** : `/today`, `/phoning`, `/contacts`, `/affaires`, `/admin/attribution`  
**Objectif** : mesurer l’usage réel des écrans refondus sans collecter de données personnelles.

Ce document décrit **quoi** mesurer, **comment** nommer les événements, **quelles propriétés** sont autorisées, **quelles règles de confidentialité** s’appliquent et **dans quel ordre** implémenter. Il ne contient aucune dépendance et ne remplace pas le protocole de test utilisateur (`docs/ux-test-protocol.md`), qui reste la seule source pour le taux de succès qualitatif des tâches.

---

## 1. Principes

1. **Mesurer des décisions, pas des personnes.** Chaque événement doit répondre à une question produit ou à un seuil d’alerte. Si un événement ne sert à aucune décision, il n’est pas collecté.
2. **Aucune PII, aucun contenu.** Pas de nom, e-mail, téléphone, adresse, nom d’entreprise, note d’appel, transcription ou audio. Voir §4.
3. **Événements fermés.** Noms et propriétés issus d’une liste blanche. Toute valeur inconnue est rejetée côté client et côté collecteur.
4. **Valeurs catégorielles, pas de texte libre.** Booleans, énumérations, compteurs et tranches. Jamais de chaîne saisie par l’utilisateur.
5. **Silence côté agent.** L’analytics ne bloque jamais une action, ne montre jamais d’erreur et ne ralentit pas la navigation. Un échec de collecte est silencieux.
6. **Minimisation.** On n’instrumente que les écrans agent et l’assistant d’attribution. Pas de login, pas de réglages, pas de messagerie, pas de pages admin hors attribution.
7. **Mesure interne, pas surveillance.** Les données servent à améliorer le produit, jamais à évaluer individuellement un agent. Voir §4.5.

---

## 2. KPI

Les cibles sont des **ordres de grandeur à confirmer par la baseline de 2 semaines**. Un KPI sans minimum de 20 événements n’est pas interprété.

| # | KPI | Définition | Formule / source | Cible | Vague |
|---|---|---|---|---|---|
| 1 | **Temps jusqu’au premier appel** | Délai entre l’arrivée sur l’écran de travail et le premier appel démarré dans la session | `call_started` − premier `today_viewed` / `call_workspace_opened` / `contacts_view_changed` de la session | p50 < **60 s**, p90 < **120 s** | 1 |
| 2 | **Taux de succès des 5 tâches** | Succès observé dans le protocole utilisateur | Test utilisateur, 2 agents ; pas une métrique analytics | **4/5 par agent** | Test |
| 3 | **Temps par tâche** | Délai entre les événements de début et de fin de chaque parcours | Voir §2.1 | Voir §2.1 | 1–2 |
| 4 | **Usage des filtres vs tiroir** | Les agents trouvent-ils les prospects par les filtres, la recherche ou le dossier ? | `contacts_filters_opened`, `contacts_search_used`, `contact_drawer_opened`, `contact_call_clicked.source` | À établir en baseline ; objectif : aucun chemin en impasse | 2 |
| 5 | **Taux d’erreur API perçu** | Part des sessions agent avec au moins une erreur visible | `error_shown` / sessions actives | < **2 %** ; alerte > **5 %** | 1 |
| 6 | **Abandons du poste d’appel** | Sessions où le poste est ouvert mais aucun appel n’est démarré sous 120 s | `call_workspace_opened` sans `call_started` dans la même session à 120 s | < **15 %** ; alerte > **30 %** | 1 |
| 7 | **Recours à l’annulation** | Fréquence des annulations après un changement | `deal_stage_undo` / `deal_stage_changed` ; `attribution_undone` / `attribution_applied` | Ventes < **5 %** ; attribution < **10 %** | 1–2 |
| 8 | **Adoption mobile** | Part des sessions agent sur téléphone, et part des appels démarrés sur mobile | `surface = mobile` / sessions agent ; `call_started` mobile / `call_started` total | ≥ **70 %** des sessions ; ≥ **80 %** des appels | 1 |

### 2.1 Temps par tâche — proxys de production

Le test utilisateur mesure les 5 tâches en conditions contrôlées. En production, on mesure des **proxys** :

| Tâche | Proxy analytics | Cible |
|---|---|---|
| 1. Priorité + premier appel | `today_viewed` → `call_started` | p50 < 60 s |
| 2. Résultat + suivant | `call_result_saved.wrap_up_duration_bucket` (ouverture du panneau Résultat → sauvegarde) | p50 < 30 s |
| 3. Neuchâtel sans site + appel | `contacts_filters_opened` ou `contacts_search_used` → `contact_call_clicked` → `call_started` (même `flow_id`) | p50 < 45 s |
| 4. Vente + annulation | `deal_stage_changed` → `deal_stage_undo` (même `move_id`) | p50 < 30 s |
| 5. Appel d’hier + prochaine action | Pas de proxy fiable : lecture d’information, pas d’action mesurable ; reste qualitatif (test) et via `contact_drawer_opened` | Test uniquement |

**Règle de lecture** : un temps de tâche ne prouve pas le succès. Il indique une friction. Le succès vient du test utilisateur et, pour certaines tâches, d’un enchaînement d’événements explicite (par exemple `call_result_saved` suivi de `next_lead_loaded`).

### 2.2 Définitions opérationnelles

- **Session** : onglet ouvert, identifié par un `session_id` aléatoire stocké en `sessionStorage`, effacé à la fermeture de l’onglet. Aucun lien avec un utilisateur.
- **Session agent active** : session avec au moins un événement sur `/today`, `/phoning`, `/contacts` ou `/affaires`.
- **Premier appel** : premier `call_started` de la session, tous points d’entrée confondus.
- **Erreur perçue** : tout rendu d’un bandeau, état ou toast d’erreur visible par l’agent. Ce n’est pas le taux de 5xx serveur ; les deux se comparent, ils ne se confondent pas.
- **Abandon du poste** : `call_workspace_opened` sans `call_started` dans les 120 s, avec au moins un autre événement de navigation ensuite. Une simple ouverture puis fermeture immédiate compte comme abandon.

---

## 3. Taxonomie d’événements

### 3.1 Enveloppe commune

Chaque événement porte l’enveloppe suivante, ajoutée par le collecteur `track()` :

| Propriété | Type | Règle |
|---|---|---|
| `event_id` | UUID v4 | Généré côté client, sert à dédupliquer |
| `event_name` | enum | Liste blanche §3.2 |
| `schema_version` | entier | `1` au démarrage |
| `session_id` | chaîne aléatoire 16 | `sessionStorage`, aucun lien avec un compte |
| `app_version` | semver | Version du build front |
| `env` | `prod` / `staging` / `dev` | Filtre des tableaux de bord |
| `surface` | `mobile` / `tablet` / `desktop` | Déduit du viewport, pas de l’User-Agent brut |
| `locale` | `fr` | Langue de l’interface |
| `route` | enum | `/today`, `/phoning`, `/contacts`, `/affaires`, `/admin/attribution` ; **sans query string ni hash** |
| `ts_client` | ISO 8601 | Horodatage client |

**Identifiants de corrélation** : `flow_id`, `move_id`, `operation_id` sont des UUID v4 aléatoires, générés au moment de l’action, conservés au plus dans la session, jamais reliés à un contact, une vente ou une personne. Ils permettent de relier un clic à son résultat sans identifiant métier.

### 3.2 Catalogue

Les événements **en gras** sont ceux de la vague 1 (§5).

| Événement | Écran | Déclencheur exact | Propriétés (non-PII) |
|---|---|---|---|
| **`today_viewed`** | `/today` | Montage de l’écran après le premier rendu des données, pas au prefetch | `surface`, `priority_count_bucket`, `overdue_bucket`, `training_blocked` (bool), `arrival` (`nav` / `direct` / `back` / `login`) |
| `priority_cta_clicked` | `/today` | Clic sur « Appeler maintenant » ou « Voir ma liste » | `cta` (`call` / `list`), `priority_count_bucket`, `overdue_bucket`, `surface` |
| **`call_workspace_opened`** | `/phoning` | Écran monté avec un prospect chargé (pas l’état vide, pas le gate formation) | `entry_point`, `lead_source`, `flow_id`, `has_script` (bool), `surface` |
| **`call_started`** | `/phoning` | Session d’appel démarrée côté serveur **et** composeur ouvert | `entry_point`, `lead_source`, `flow_id`, `attempt_bucket`, `open_to_start_bucket`, `surface` |
| **`call_result_saved`** | `/phoning` | Enregistrement réussi du résultat (réponse 2xx) | `result`, `wrap_up_duration_bucket`, `duration_bucket`, `next_step_set` (bool), `next_step_dated` (bool), `note_present` (bool), `save_latency_bucket`, `flow_id`, `surface` |
| `next_lead_loaded` | `/phoning` | Nouveau prospect affiché après l’enregistrement (auto ou manuel) | `previous_result`, `load_delay_bucket`, `lead_source`, `flow_id`, `surface` |
| `contacts_view_changed` | `/contacts` | Changement de la vue « À appeler » / « Tous » ou du filtre Étape | `view` (`today` / `all`), `stage_filter`, `search_active` (bool), `result_count_bucket`, `surface` |
| `contacts_filters_opened` | `/contacts` | Ouverture du tiroir « Filtres » | `active_filter_count`, `trigger` (`button` / `deep_link`), `result_count_bucket`, `surface` |
| **`contact_call_clicked`** | `/contacts` | Clic sur « Appeler » d’une carte, d’une ligne ou du dossier prospect | `source` (`card` / `row` / `drawer`), `view`, `filters_active` (bool), `flow_id`, `surface` |
| **`deal_stage_changed`** | `/affaires` | Déplacement réussi vers une autre étape (bouton, menu ou glisser-déposer) | `from_stage`, `to_stage`, `method` (`advance_button` / `select` / `drag`), `undo_offered` (bool), `move_id`, `amount_bucket`, `surface` |
| **`deal_stage_undo`** | `/affaires` | Clic sur « Annuler » dans le bandeau d’annulation | `from_stage`, `to_stage`, `delay_bucket`, `move_id`, `method`, `surface` |
| `attribution_previewed` | `/admin/attribution` | Réponse d’aperçu reçue à l’étape 3, compteur cohérent | `step`, `scope_kind`, `target_kind`, `has_phone_only` (bool), `count_bucket`, `operation_id`, `surface` |
| `attribution_applied` | `/admin/attribution` | Confirmation réussie (2xx) | `scope_kind`, `target_kind`, `count_bucket`, `over_cap` (bool), `duration_bucket`, `operation_id`, `surface` |
| `attribution_undone` | `/admin/attribution` | Clic sur « Annuler » du panneau de confirmation | `count_bucket`, `delay_bucket`, `operation_id`, `surface` |
| **`error_shown`** | Tout écran du périmètre | Rendu d’un bandeau, état ou toast d’erreur visible | `screen`, `operation`, `error_kind`, `http_status` (nombre ou 0), `flow_id` (si applicable), `surface` |
| `empty_state_shown` | Tout écran du périmètre | Rendu d’un état vide | `screen`, `state_kind`, `filters_active` (bool), `surface` |
| `contact_drawer_opened` | `/contacts` | Ouverture du dossier prospect | `source` (`card` / `row`), `initial_tab` (`overview` / `activity` / `notes` / `coaching`), `has_next_action` (bool), `surface` |
| `contacts_search_used` | `/contacts` | Recherche validée (Entrée ou debounce 800 ms) | `query_length_bucket`, `result_count_bucket`, `surface` |
| `call_workspace_tab_changed` | `/phoning` | Changement d’onglet mobile Prospect / Script / Résultat | `from_tab`, `to_tab`, `call_active` (bool), `surface` |
| `attribution_step_viewed` | `/admin/attribution` | Affichage d’une étape de l’assistant | `step`, `operation_id`, `surface` |

### 3.3 Énumérations et tranches autorisées

**Écran (`screen`)** : `today`, `call_workspace`, `contacts`, `deals`, `attribution`, `other`.

**Étapes de vente (`stage`)** : `identifie`, `contacte`, `interesse`, `rdv_programme`, `proposition_envoyee`, `signe`, `perdu`.

**Résultats d’appel (`result`)** : `pas_decroche`, `messagerie`, `pas_interesse`, `interesse`, `rdv_obtenu`, `refus`, `a_rappeler`, `numero_invalide`.

**Onglets du poste (`from_tab` / `to_tab`)** : `prospect`, `script`, `result`.

**Points d’entrée (`entry_point`)** : `today_call`, `today_list`, `mobile_tab`, `contacts_card`, `contacts_row`, `contacts_drawer`, `direct_link`, `other`.

**Source de prospect (`lead_source`)** : `portfolio`, `queue`, `unknown`.

**Erreur (`error_kind`)** : `network`, `auth`, `forbidden`, `not_found`, `validation`, `server`, `unknown`.

**Opération (`operation`)** : `load_today`, `load_contacts`, `start_call`, `save_result`, `load_next_lead`, `move_stage`, `undo_stage`, `load_attribution`, `apply_attribution`, `undo_attribution`, `other`.

**État vide (`state_kind`)** : `no_priority`, `no_contacts`, `no_filter_results`, `no_deals`, `no_lead`, `no_preview`, `other`.

**Portée d’attribution (`scope_kind`)** : `unassigned`, `city`, `refine`.

**Destinataire (`target_kind`)** : `agent`, `pool`.

**Tranches** :

| Tranche | Valeurs |
|---|---|
| `count_bucket` | `0`, `1-5`, `6-20`, `21-100`, `100+` |
| `duration_bucket` | `<15s`, `15-30s`, `30-60s`, `1-3min`, `3min+` |
| `latency_bucket` | `<200ms`, `200-500ms`, `500ms-2s`, `2s+` |
| `amount_bucket` | `<1k`, `1k-5k`, `5k-20k`, `20k+`, `unknown` |
| `delay_bucket` (annulation vente) | `<2s`, `2-5s` |
| `delay_bucket` (annulation attribution) | `<30s`, `30s-5min` |
| `query_length_bucket` | `1-3`, `4-10`, `11+` |
| `attempt_bucket` | `1`, `2-3`, `4+` |
| `open_to_start_bucket` | `<10s`, `10-30s`, `30-60s`, `60s+` |

`priority_count_bucket`, `overdue_bucket`, `result_count_bucket` et `count_bucket` partagent les valeurs de `count_bucket`. `wrap_up_duration_bucket`, `load_delay_bucket` et `duration_bucket` partagent les valeurs de `duration_bucket`. `save_latency_bucket` et `latency_bucket` partagent les valeurs de `latency_bucket`.

### 3.4 Ce qui n’est jamais envoyé

- Nom, prénom, raison sociale, nom de contact.
- E-mail, téléphone, adresse, ville, code postal, pays.
- Notes, contenu d’appel, transcription, résumé, audio, message.
- Identifiant brut de contact, de vente ou d’utilisateur.
- Requête de recherche, texte libre, valeur d’un champ de formulaire.
- URL complète avec `?contact=42`, `?deal=…`, jeton ou paramètre de session.
- IP en clair, géolocalisation fine, empreinte d’appareil.
- Données d’un autre site, cookie publicitaire, identifiant cross-site.

---

## 4. Règles de confidentialité

### 4.1 Liste blanche et validation

- **Côté client** : `track()` refuse tout événement absent de la liste blanche et toute propriété absente du schéma de l’événement. Les propriétés inconnues sont supprimées, pas envoyées.
- **Côté collecteur** : deuxième validation indépendante. Un événement invalide est rejeté avec un code 4xx, sans être stocké ni journalisé avec son contenu.
- **Types** : booléen, nombre entier, énumération. Pas de tableau, pas d’objet imbriqué, pas de texte libre. Les chaînes énumérées sont limitées à 40 caractères.
- **Déduplication** : `event_id` unique ; le collecteur ignore un doublon pendant 10 minutes.

### 4.2 Anonymisation

- Aucun identifiant utilisateur n’est envoyé. Les corrélations utilisent `flow_id`, `move_id` et `operation_id`, aléatoires et non persistants au-delà de la session.
- Si un jour une référence métier est **indispensable** (par exemple pour relier un événement à une action serveur), utiliser un HMAC-SHA256 avec un **sel journalier**, tronqué à 12 caractères hexadécimaux. Le sel n’est jamais stocké avec les événements et est détruit après 24 h. Aucune table de correspondance n’est conservée.
- L’IP n’est pas nécessaire. Configurer l’instance pour ne pas la stocker ; au plus, conserver un pays agrégé, jamais une ville ou une région.

### 4.3 Cookies et traceurs

- **Aucun cookie** analytics, aucun identifiant publicitaire, aucun traceur tiers.
- Umami self-hosted est sans cookie par défaut ; vérifier la configuration de la version déployée (pas de cookie de session analytics, pas de fingerprinting).
- Script servi en **first-party** (sous-domaine ou reverse proxy du domaine de l’application), pas depuis un CDN tiers.
- Respecter **Do Not Track** ; prévoir un **opt-out** dans les réglages de l’agent, mémorisé localement, qui désactive `track()` et le chargement du script.
- Pas de session replay, pas de heatmap, pas d’enregistrement d’écran dans l’outil analytics. Les enregistrements du test utilisateur sont séparés et consentis (doc 1).

### 4.4 Conservation et accès

| Donnée | Conservation | Accès |
|---|---|---|
| Événements bruts | **13 mois** | Produit + 1 ingénieur, MFA |
| Agrégats / tableaux de bord | **26 mois** | Produit, direction |
| Journaux du collecteur (sans payload) | **30 jours** | Ingénierie |
| Enregistrements du test utilisateur | **90 jours** | Produit / UX uniquement |

- Export uniquement agrégé. Pas d’export nominatif, pas de partage à un tiers, pas de transfert hors UE/CH.
- Suppression sur demande : un agent peut demander la suppression de ses événements de session ; comme ils ne sont pas liés à son compte, la suppression se fait par fenêtre temporelle et par `session_id` fourni par l’outil, sans possibilité de reconstruire une personne.

### 4.5 Consentement et cadre légal

- L’analytics est un **outil d’amélioration produit interne**, pas un dispositif de contrôle individuel. Il ne doit jamais alimenter une évaluation, une sanction ou un classement d’agent.
- Informer les agents : notice interne, réglages, et rappel lors de l’onboarding. Expliquer ce qui est collecté, pourquoi, combien de temps, et comment se désinscrire.
- Base légale : intérêt légitime pour l’amélioration d’un outil de travail, avec minimisation et opt-out. En Suisse, vérifier la conformité **LPD** et l’article **328 CO** (protection de la personnalité du travailleur) ; pour les utilisateurs UE, vérifier le **RGPD**. Faire valider par le conseil juridique / DPO avant mise en production.
- Si un comité d’entreprise ou une représentation du personnel existe, l’informer avant le lancement.
- Mettre à jour la politique de confidentialité et le registre des traitements.
- Ne pas collecter de données sensibles, de santé, d’opinion ou de données de clients.

---

## 5. Priorisation — les 8 événements à implémenter d’abord

Critères : **impact** sur une décision ou un KPI (H/M/L), **effort** d’implémentation (S/M/L). Les 8 premiers couvrent le parcours critique et les garde-fous ; les autres attendent la vague 2.

| Rang | Événement | Impact | Effort | Pourquoi d’abord |
|---:|---|---|---|---|
| 1 | **`call_started`** | H | S | Cœur du KPI « temps jusqu’au premier appel » et du volume d’appels ; un seul point d’appel |
| 2 | **`today_viewed`** | H | S | Point de départ du chronomètre et de l’entonnoir Aujourd’hui |
| 3 | **`call_workspace_opened`** | H | S | Dénominateur des abandons du poste et des points d’entrée |
| 4 | **`call_result_saved`** | H | S | Fin de la tâche 2, qualité des données, erreurs de sauvegarde |
| 5 | **`contact_call_clicked`** | H | S | Fin de la tâche 3, choix carte / ligne / dossier |
| 6 | **`deal_stage_changed`** | M | S | Adoption de Ventes et tâche 4 |
| 7 | **`deal_stage_undo`** | M | S | Garde-fou : un taux d’annulation élevé signale un geste ambigu ou une erreur |
| 8 | **`error_shown`** | H | M | Taux d’erreur perçu ; nécessite d’unifier les états d’erreur |

**Vague 2, dans cet ordre** :

1. `contacts_filters_opened` — premier ajout de la vague 2, car il complète le KPI « filtres vs tiroir » ; à glisser dans la vague 1 si l’équipe a la capacité.
2. `priority_cta_clicked` — efficacité de la carte de priorité.
3. `next_lead_loaded` — enchaînement après un appel, tâche 2.
4. `contacts_view_changed` — usage des vues « À appeler » / « Tous ».
5. `attribution_previewed`, `attribution_applied`, `attribution_undone` — assistant admin.
6. `empty_state_shown` — qualité des états vides.
7. `contact_drawer_opened`, `contacts_search_used`, `call_workspace_tab_changed`, `attribution_step_viewed` — diagnostics fins.

**Règle de capacité** : si l’équipe ne peut livrer que 8 événements avant la baseline, livrer les 8 ci-dessus. La baseline des KPI « filtres vs tiroir » et « attribution » démarre alors plus tard ; ne pas mélanger des fenêtres incomplètes.

---

## 6. Outil recommandé et schéma d’appel

### 6.1 Umami self-hosted

**Recommandation** : **Umami self-hosted**, l’instance déjà utilisée par l’équipe (ou une instance dédiée au CRM si l’on veut isoler les données). C’est le meilleur compromis pour ce besoin :

- auto-hébergé, données maîtrisées, pas de tiers ;
- sans cookie par défaut, orienté vie privée ;
- événements personnalisés et propriétés ;
- léger, pas de session replay ni de publicité ;
- suffisant pour 8 KPI et une petite équipe.

**À vérifier dans la version déployée** : absence de cookie analytics, non-conservation de l’IP, respect de Do Not Track, exclusion des query strings et des hash, possibilité de filtrer les domaines. Si une option manque, la contourner côté collecteur plutôt que de l’accepter.

**Alternatives** : Plausible CE (self-hosted, sans cookie, plus simple mais propriétés personnalisées moins souples) ; PostHog self-hosted (puissant, mais plus lourd ; désactiver session replay, autocapture et identifications). Ne pas utiliser Google Analytics ni un pixel publicitaire.

### 6.2 Deux identifiants de site

| Environnement | Identifiant | Tableau de bord |
|---|---|---|
| Production | `website-id` production | Inclus |
| Recette / staging | `website-id` staging | Exclu, filtre `env = staging` |

Ne jamais mélanger les deux dans les mêmes graphiques.

### 6.3 Chargement du script

- Charger le script uniquement pour un utilisateur **authentifié** et **rôle agent** sur `/today`, `/phoning`, `/contacts`, `/affaires` ; pour un **admin**, uniquement sur `/admin/attribution`.
- Ne pas charger sur `/login`, `/settings`, `/chat`, les autres pages admin, les écrans de formation ou les erreurs globales.
- Script `defer`, first-party, avec les attributs de confidentialité de la version (Do Not Track, exclusion de la recherche, exclusion du hash).
- En développement et en test : `track()` désactivé par défaut. Aucun événement de test ne doit polluer la production.
- Sur une SPA, le changement de route ne doit pas produire un doublon de `today_viewed` : garde par montage / changement de route, pas par simple re-render.

### 6.4 Schéma d’appel `track(event, props)`

Contrat côté application :

```text
track(event: EventName, props?: Record<string, string | number | boolean>): void
```

Règles du contrat :

1. `event` est validé contre la liste blanche ; sinon, l’appel est ignoré en silence.
2. `props` est validé contre le schéma de l’événement ; les clés inconnues sont supprimées.
3. L’enveloppe §3.1 est ajoutée automatiquement.
4. Les valeurs sont converties en énumérations, booléens, entiers ou tranches ; toute chaîne non énumérée est rejetée.
5. Aucune exception ne remonte à l’appelant : `track()` ne doit jamais casser un clic, une navigation ou un enregistrement.

### 6.5 Batch et échec silencieux

- **File en mémoire** : au plus **50 événements**. Au-delà, supprimer les plus anciens.
- **Flush** : tous les **5 secondes** ou dès **20 événements**.
- **Départ de page** : utiliser `navigator.sendBeacon` sur `pagehide` / `visibilitychange` pour ne pas perdre le dernier lot.
- **Transport** : un seul POST vers un collecteur **same-origin** (`/api/ux-events`), qui valide et transmet à Umami. Si l’instance Umami accepte un batch natif, le collecteur peut être un simple proxy ; sinon, il découpe le lot. Le client ne parle jamais directement à un tiers.
- **Échec** : **un seul retry** maximum, puis abandon du lot. Aucun message visible, aucun blocage, aucune boucle de retry. En production, pas de `console.log` du payload ; en développement, un log de debug derrière un flag.
- **Ordre** : ne pas garantir l’ordre entre lots ; les événements portent `ts_client` et `event_id`.
- **Déduplication** : côté collecteur, `event_id` + fenêtre de 10 minutes.
- **Limites** : taille maximale de lot (par exemple 32 Ko), rate limit par `session_id`, réponse `204` en succès. Un lot invalide est rejeté sans contenu dans les logs.

### 6.6 Test de l’instrumentation

- Test unitaire du schéma : événement inconnu rejeté, propriété inconnue supprimée, type invalide rejeté.
- Test manuel sur téléphone : réseau lent, mode avion, navigation rapide, fermeture d’onglet, retour arrière.
- Vérifier qu’aucune requête ne contient de nom, téléphone, e-mail, note, URL avec query string ou identifiant brut.
- Comparer `call_result_saved` au nombre d’appels enregistrés côté serveur sur une journée ; l’écart doit être expliqué (adblock, réseau, usage desktop).
- Vérifier que `env = dev` n’apparaît jamais dans les tableaux de bord de production.

---

## 7. Plan de mesure

### 7.1 Calendrier

| Phase | Durée | Contenu | Règle |
|---|---|---|---|
| 0. Implémentation | Semaine 0 | Vague 1, collecteur, tableau de bord, alertes | Aucune baseline tant que les événements ne sont pas validés |
| 1. Baseline | **2 semaines** | Gel des changements UX (sauf S1) | On mesure l’existant ; on ne compare pas encore |
| 2. Revue | Semaine 3 | Lecture de la baseline, cibles confirmées, top 3 frictions | Une seule décision par revue |
| 3. Itération | Semaines 4–5 | Correctifs, mesure, re-test ciblé | Comparer des fenêtres de 2 semaines |
| 4. Bilan | Semaine 6 | Go / no-go sur la généralisation, vague 2 | Documenter les écarts |

La baseline démarre après **2 jours de rodage** (vérification des volumes, des doublons et des schémas). Ne pas inclure la journée de déploiement.

### 7.2 Revue hebdomadaire (30 minutes)

**Participants** : produit, data/ingénierie, un agent représentatif (si possible).  
**Ordre du jour** :

1. **5 minutes — santé de la collecte** : volume, doublons, événements rejetés, absence de PII.
2. **10 minutes — 8 KPI** : tendance, segmentation `surface` et `entry_point`, écarts vs baseline.
3. **5 minutes — erreurs** : top 3 `error_shown`, opérations concernées.
4. **5 minutes — parcours** : `today_viewed` → `call_started`, `call_workspace_opened` → `call_started`, `deal_stage_changed` → `deal_stage_undo`.
5. **5 minutes — décision** : une seule action, un propriétaire, une échéance.

**Règles de lecture** :

- Ne pas conclure sur un jour ; attendre **2 semaines** ou un minimum de **20 événements** par segment.
- Toujours regarder la médiane et le p90 ; une moyenne cache les blocages.
- Segmenter par `surface` (mobile/desktop) et `entry_point` ; un mauvais résultat global peut cacher un bon mobile et un mauvais desktop, ou l’inverse.
- Un KPI stable avec une friction qualitative identifiée reste un sujet : l’analytics ne remplace pas le test.

### 7.3 Seuils d’alerte

| Signal | Seuil | Fenêtre | Action |
|---|---|---|---|
| `error_shown` / sessions | > **5 %** (minimum 20 sessions) | 30 min | Alerte Slack `#crm-alerts` ; vérifier l’API et les derniers déploiements |
| Aucun événement reçu | **2 h** pendant 08:00–18:00 Europe/Zurich | 2 h | Vérifier le collecteur, Umami, le réseau |
| `call_started` / `call_workspace_opened` | < **60 %** (minimum 20 ouvertures) | 1 jour | Investiguer : régression du poste, gate formation, erreur de chargement |
| Temps jusqu’au premier appel (p90) | > **120 s** | 3 jours consécutifs | Investiguer Aujourd’hui et le parcours d’entrée |
| `deal_stage_undo` / `deal_stage_changed` | > **10 %** (minimum 20 changements) | 1 jour | Vérifier l’ambiguïté du geste, le délai d’annulation, les erreurs |
| `attribution_undone` / `attribution_applied` | > **10 %** (minimum 10 opérations) | 1 jour | Vérifier l’aperçu, le compteur et la confirmation |
| Événements rejetés par le collecteur | > **1 %** | 1 h | Alerte ingénierie : schéma, déploiement, client obsolète |
| Erreurs 5xx du collecteur | > **1 %** | 15 min | Alerte ingénierie ; l’échec reste silencieux côté agent |

Les alertes sont **techniques** (Slack/email d’astreinte), pas des notifications dans l’application agent. Ne jamais interrompre un appel en cours avec un message analytics.

### 7.4 Qualité des données

- **Contrôle quotidien** : nombre d’événements par `event_name`, par `env`, par `surface` ; détection des pics et des zéros.
- **Contrôle hebdomadaire** : échantillon de 20 événements, vérification manuelle de l’absence de PII et de la cohérence des propriétés.
- **Réconciliation** : `call_result_saved` vs appels enregistrés côté serveur ; `deal_stage_changed` vs écritures `deals` ; `attribution_applied` vs opérations d’attribution. Un écart > 10 % doit être expliqué.
- **Version** : tous les événements portent `app_version` ; un pic d’anciennes versions signale un cache ou un déploiement partiel.
- **Rétention** : purge automatique des événements bruts à 13 mois ; vérifier que la purge tourne.

### 7.5 Décisions et gouvernance

- **Une seule expérimentation à la fois** par écran, pour attribuer l’effet.
- **Pas de cible individuelle** : les KPI sont agrégés par écran, surface et point d’entrée, jamais par agent nommé.
- **Pas de classement d’agents** à partir de ces données. Toute demande de ce type est refusée et escaladée au DPO.
- **Revue trimestrielle de confidentialité** : liste des événements, propriétés, rétention, accès, opt-out.
- **Suppression d’un événement** : si un événement ne sert plus à une décision, le retirer du schéma et purger les données associées selon la politique de rétention.

---

## 8. Checklist d’implémentation

### 8.1 Avant la mise en production

- [ ] Liste blanche des 8 événements de la vague 1 figée.
- [ ] Schéma de chaque événement : propriétés, types, énumérations, obligatoires.
- [ ] `track()` : validation, enveloppe, file, batch, `sendBeacon`, échec silencieux.
- [ ] Collecteur same-origin : validation indépendante, rate limit, `204`, logs sans payload.
- [ ] Umami : instance, `website-id` prod/staging, first-party, options de confidentialité vérifiées.
- [ ] Chargement conditionnel : agent authentifié, routes allowlistées, pas d’admin hors attribution.
- [ ] Opt-out dans les réglages ; respect de Do Not Track.
- [ ] Tests : schéma, absence de PII, réseau lent, mode avion, navigation SPA, fermeture d’onglet.
- [ ] Tableau de bord : 8 KPI, filtres `surface` / `entry_point`, 28 jours.
- [ ] Alertes : Slack technique + email d’astreinte.
- [ ] Revue juridique / DPO : finalité, minimisation, information, opt-out, rétention.
- [ ] Notice interne et information des agents.

### 8.2 Première semaine

- [ ] Vérifier les volumes et l’absence de doublons.
- [ ] Vérifier la réconciliation avec les données serveur.
- [ ] Corriger les schémas et les déclencheurs qui produisent du bruit.
- [ ] Livrer la vague 2, en commençant par `contacts_filters_opened`.
- [ ] Démarrer la baseline après 2 jours de rodage.

### 8.3 Après la baseline

- [ ] Revue des 8 KPI vs cibles.
- [ ] Top 3 frictions (test + analytics) et correctifs.
- [ ] Re-test ciblé du protocole utilisateur.
- [ ] Décision go / no-go documentée.
- [ ] Mise à jour de ce document avec les seuils réels observés.

---

## 9. Résumé

- **8 KPI** : temps jusqu’au premier appel, succès des 5 tâches, temps par tâche, filtres vs tiroir, erreur perçue, abandons du poste, recours à l’annulation, adoption mobile.
- **16 événements de référence** + 4 événements de diagnostic, tous avec propriétés non-PII.
- **8 événements prioritaires** : `call_started`, `today_viewed`, `call_workspace_opened`, `call_result_saved`, `contact_call_clicked`, `deal_stage_changed`, `deal_stage_undo`, `error_shown`.
- **Aucune PII** : pas de nom, e-mail, téléphone, adresse, contenu d’appel, texte libre, identifiant brut, URL avec query string.
- **Umami self-hosted**, first-party, sans cookie, avec `track(event, props)`, batch, `sendBeacon` et échec silencieux.
- **Baseline de 2 semaines**, revue hebdomadaire, seuils d’alerte et gouvernance anti-surveillance individuelle.
