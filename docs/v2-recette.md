# Recette V2 — lots 0 à 5

Ce document décrit la recette locale de la V2 : ce qui est visible pour chaque
lot, les migrations ajoutées, les invariants de sécurité et de vie privée, les
preuves de vérification et le parcours écran par écran.

La recette a été exécutée sur une base PostgreSQL locale (`crm-postgres-local`,
port **5433**, base `crm`) et avec les suites de tests PGlite. **Aucune commande
de cette recette n'a lu ni utilisé la `DATABASE_URL` de production.** Le runner
de migrations refuse d'ailleurs tout hôte non local sans dérogation explicite.

## 1. Lots et fonctionnalités visibles

| Lot | Fonctionnalité visible | Écrans / API | Critère de recette |
| --- | --- | --- | --- |
| **0** | Supervision admin en lecture seule, sans usurpation du poste agent | `/admin/live`, `/admin/agents/:id` ; cockpit agent `/phoning` | L'admin voit l'activité et l'audit ; il ne claim pas, n'appelle pas et n'écrit pas à la place d'un agent. L'agent conserve son cockpit. |
| **1** | « Mon suivi » : historique personnel de l'agent | `/followups` ; `GET /api/me/tracking` | Chiffres de la période, tendance, relances dues et axes de coaching sont ceux du lecteur uniquement. |
| **2** | Académie N1 et gate serveur du phoning | `/training`, `/admin/formation` ; `GET /api/queue/next`, `POST /api/queue/:id/claim`, `POST /api/calls/sessions/start` | Le parcours N1 est visible et validable ; un agent non certifié est refusé par l'API, pas seulement par l'interface. |
| **3** | Espace prospect : panneau latéral, masquage personnel, vues enregistrées | `/contacts` ; `GET/POST/PUT/DELETE /api/contacts/saved-views`, `POST /api/contacts/:id/hide`, `POST /api/contacts/:id/unhide` | Le panneau s'ouvre par le nom ; le masquage est propre à l'utilisateur ; les vues survivent au navigateur ; les chiffres ne changent pas. |
| **4** | Messages directs et canaux personnalisés, Briefs 2.0 | `/chat`, `/admin/chat/directs` ; briefs dans `/today` et publication admin | Un direct n'est lisible que par ses deux membres ; l'admin ne voit que des métadonnées ; les briefs structurés, priorisés et expirants sont publiés et acquittés. |
| **5** | Pilotage « Formation × performance » | `/admin/pilotage` (bloc `pilotage-training-performance`) | Les cohortes `certified`, `in_progress`, `blocked` sont croisées avec les KPI de la période ; les taux sur petit échantillon sont masqués. |
| **6** | Formation V2 — académie remplacée, 3 locales, revue et gate | `/training`, `/admin/formation` (onglet Formation V2) ; `/api/training/v2/*`, `/api/admin/training/v2/*` | Les 3 programmes sont importés en `draft`, l'agent ne voit pas les brouillons, la console liste 81 revues et 3 approbations marché `needs_review`, la publication est refusée sans `confirm` puis tant que revue/marchés sont incomplets, et les 3 N1 actives continuent de phoner. |

### Lot 0 — stabilisation et supervision

- L'admin n'ouvre pas `/phoning` : le cockpit agent est réservé au rôle `agent`.
- La supervision passe par `/admin/live` puis `/admin/agents/:id` ; la consultation
  est en lecture seule et laisse une trace d'audit.
- L'ownership des prospects reste porté par `contacts.assigned_to` ; une
  réservation de file ne crée pas un propriétaire (voir `docs/ownership.md`).
- Le deep link `/phoning?contact=<id>` ne révèle jamais l'existence d'un
  prospect d'un pair : un accès refusé reste un `404`.

### Lot 1 — « Mon suivi »

- `/followups` est le pendant « historique » de `/today`.
- La page affiche les KPI personnels, la tendance journalière, les relances
  échues du lecteur et les axes de coaching issus des revues publiées.
- Aucun chiffre d'un collègue n'est agrégé dans cette vue agent.

### Lot 2 — Académie N1 et gate serveur

- Le catalogue compte **7 modules**, **48 leçons/exercices/checklists** et
  **42 questions** de quiz ; la N1 exige tous les modules obligatoires, tous
  leurs quiz réussis et **3 jeux de rôle publiés**.
- Une certification `legacy` valide suffit ; une certification `assessment` est
  délivrée par le parcours ; une `admin_override` est une dérogation tracée.
- Le gate protège les trois routes de prise de travail. Un refus renvoie un
  `403 { error: 'training_required', level: 'N1', missing, resumeUrl }`.
- Une tentative bloquée ne crée aucun claim et ne modifie aucune fiche ; seule
  une ligne d'audit `phoning_blocked` est écrite.
- Une révocation est un veto : l'empreinte de certification invalide le cache
  dès l'appel suivant. Une panne du contrôle ferme l'accès en `503`.

### Lot 3 — espace prospect

- Le panneau `ProspectDrawer` s'ouvre par le **nom** de la ligne, avec les
  onglets `overview`, `activity`, `notes`, `coaching`.
- Le masquage écrit une ligne `contact_preferences (user_id, contact_id)` :
  il est personnel, réversible et n'altère ni `contacts`, ni `calls`, ni `deals`.
- Le filtre `hidden` de `GET /api/contacts` est le seul endroit qui applique
  l'exclusion ; métriques, pipeline, KPI et export restent inchangés.
- Les vues enregistrées sont stockées côté serveur, par utilisateur ; une seule
  vue peut être par défaut.

### Lot 4 — chat et briefs

- Un canal `direct` est unique pour une paire ordonnée (`min:max`) et n'est
  lisible/écrivable que par ses deux membres. L'admin reçoit `403` sur le
  contenu et ne voit que les métadonnées via `GET /api/admin/chat/directs`
  (participants, nombre de messages, dernier horodatage — jamais le corps ni
  un aperçu).
- Les canaux `custom` ont une appartenance explicite (`chat_channel_members`) ;
  les canaux `general`, `team` et `admin` gardent leur appartenance dérivée.
- Un canal archivé disparaît de la liste, reste lisible par ses membres et
  refuse les nouvelles écritures (`409`) ; aucune ligne n'est supprimée.
- Les briefs acceptent cinq rubriques structurées + une note, une priorité
  `normal|important|urgent` et une expiration facultative. Un brief expiré reste
  dans l'historique et acquittable, mais ne compte plus dans le badge « à lire »
  ni dans `?pending=1`. Les briefs historiques (`sections = NULL`) restent
  lisibles via le parseur de repli.

### Lot 5 — formation × performance

- Le bloc est rendu uniquement pour un admin (`scope = 'admin'`) ; un agent ne
  reçoit ni cohortes ni chiffres.
- Trois cohortes : `certified` (N1 valide), `in_progress` (parcours commencé,
  pas certifié), `blocked` (aucune certification et parcours non commencé).
- Les KPI (appels, décrochés, RDV, contrats, conversion, moyennes par agent)
  sont calculés côté serveur ; l'écran ne recompte rien.
- Un échantillon inférieur au seuil affiche « petit échantillon » et masque les
  taux ; le caveat « corrélation, pas causalité » est rendu dans la page.

### Lot 6 — Formation V2 (import, revue, gate)

- Les **3 locales** du pack Prospection Academy sont importées en `draft` :
  `fr-CH`, `fr-FR`, `de-DE`. Chaque programme porte 10 modules de cours,
  33 blocs (32 leçons + atelier KPI), 10 quiz, 100 QCM, 30 ouvertes,
  24 décisions, 12 simulations et 2 examens.
- L'agent ne voit **aucun** programme `draft` dans `GET /api/training/v2/catalog`
  (`program: null`) ; il continue de voir le catalogue legacy `crm-n1`
  (7 modules).
- La console `/admin/formation` (onglet Formation V2) liste les 3 programmes,
  **81 entrées de revue** (27 × 3, toutes `pending`) et la matrice
  **3 × 3 marchés × locales** ; les 3 couples portés par un programme
  (`CH/fr-CH`, `FR/fr-FR`, `DE/de-DE`) sont `needs_review`.
- `POST /api/admin/training/v2/publications` est refusé **sans `confirm`**
  (`400 confirm_required`), puis refusé **avec `confirm`** si la revue ou le
  marché sont incomplets (`409 publication_blocked`, `review_pending` +
  `market_not_approved`). Aucune publication, aucune révocation.
- Le **gate legacy** reste actif pour les 3 agents certifiés :
  `GET /api/training/me → status.canCall = true` et `GET /api/queue/next` ne
  renvoie pas `403`. La vue des barrières V2 (`/api/training/status`) reste
  fermée tant que le pack est brouillon — c'est attendu.
- Aucun corrigé n'est exposé : les colonnes `correct_index`/`explanation`/
  `rationale` des tables de contenu sont inertes et le scan des réponses agent
  (29 réponses) ne trouve aucun champ de corrigé.

## 2. Migrations 0013 à 0029 — points clés

| Version | Contenu | Additif | Idempotent | Impact verrou |
| --- | --- | --- | --- | --- |
| `0013_training` | 9 tables de formation, index, contraintes ; backfill des certifications N1 `legacy` | Oui : créations uniquement, aucune table existante réécrite | Oui : `CREATE TABLE/INDEX IF NOT EXISTS`, backfill `WHERE NOT EXISTS` + frontière de date | Une lecture de `users`, puis insertion ; pas de réécriture de table |
| `0014_contact_preferences` | `contact_preferences`, `contact_saved_views`, index | Oui : deux tables neuves, aucun `ALTER` sur `contacts` | Oui : `CREATE TABLE/INDEX IF NOT EXISTS` | Aucune lecture de `contacts` ; deux `CREATE TABLE` |
| `0015_chat_direct` | `created_by`, `is_archived`, `direct_key` sur `chat_channels` ; `chat_channel_members` ; index et contraintes | Oui : colonnes nullables/defaultées, table neuve, vocabulaire `kind` élargi | Oui : `ADD COLUMN IF NOT EXISTS`, `CREATE ... IF NOT EXISTS`, contraintes recréées sous condition | Métadonnées seulement ; contraintes `NOT VALID` pour éviter un balayage |
| `0016_brief_sections` | `sections`, `priority`, `expires_at` sur `briefs` ; contraintes ; index d'expiration | Oui : `body` conservé, `sections`/`expires_at` nullables, `priority` avec défaut | Oui : `ADD COLUMN IF NOT EXISTS`, `DROP CONSTRAINT IF EXISTS` puis `ADD` | `DEFAULT 'normal'` sans réécriture sur PostgreSQL 11+ ; index court |
| `0028_training_v2_schema` | `training_programs` + 11 tables V2, `program_id` nullable sur modules/leçons/quiz/questions, tentative polymorphique | Oui : créations et colonnes nullables, aucune contrainte retirée | Oui : `CREATE TABLE/INDEX IF NOT EXISTS` | Création de tables + `ALTER TABLE` courts |
| `0029_training_v2_seed_legacy` | programme `crm-n1`, backfill `program_id`, `NOT NULL`, unicité `(program_id, key)`, index FINAL par programme | Oui : aucune suppression de ligne/table ; seuls `DROP CONSTRAINT IF EXISTS` remplacés | Oui : `ON CONFLICT DO NOTHING`, `UPDATE ... WHERE program_id IS NULL`, contraintes idempotentes | `UPDATE` borné aux lignes sans `program_id`, puis métadonnées |

Points de conception :

- **0013** ne met pas le contenu pédagogique en migration : les 7 modules,
  leçons et questions vivent dans `server/services/trainingContent.ts` et sont
  appliqués par UPSERT au démarrage. Seule la structure et le backfill legacy
  sont en SQL.
- **Le backfill legacy ne concerne que les comptes présents au moment de la
  migration.** Un compte créé après n'a aucune certification et reste bloqué
  par le gate tant qu'il n'a pas terminé la N1 ou reçu une dérogation.
- **0014** matérialise le masquage comme une préférence de vue, pas comme une
  propriété du prospect : l'admin et les pairs continuent de voir la fiche.
- **0015** n'efface rien : l'archivage est réversible et les messages restent
  en base. La clé `direct_key` est `min(user_id):max(user_id)`.
- **0016** garde `body` pour les anciens consommateurs ; `sections` nullable est
  le marqueur « brief historique ».
- Le runner applique chaque fichier dans sa propre transaction. Aucune migration
  n'utilise `CONCURRENTLY` (interdit dans une transaction). Le rollback est
  **forward-only** : sauvegarde vérifiée ou migration compensatoire.

### Absence d'accès production

Aucune migration 0013 → 0016 n'a été appliquée à la production dans le cadre de
cette recette. Le CLI `scripts/migrate.mjs` ne charge pas `.env` et refuse les
hôtes non locaux (`localhost`, `127.0.0.1`, `::1`, `0.0.0.0`) sauf
`MIGRATE_ALLOW_REMOTE=1` ou `--allow-remote`. Cette dérogation n'a pas été
utilisée.

## 3. Invariants de sécurité et de vie privée

| Sujet | Invariant |
| --- | --- |
| Rôles | Le serveur ne renvoie que `admin` ou `agent` ; `demarcheur` est un alias d'entrée normalisé en `agent`. |
| Navigation | La matrice `src/lib/permissions.ts` est un contrat d'affichage ; les routes et l'API gardent leurs gardes serveur. |
| Cockpit agent | `/phoning` est strictement réservé au rôle `agent` ; l'admin supervise en lecture seule. |
| Gate N1 | Contrôle serveur sur les trois routes de prise de travail ; `403` structuré ; aucune mutation hors audit ; admin jamais bloqué ; révocation immédiate ; panne = `503`. |
| Ownership | Un agent ne voit que ses prospects ou ceux qu'il a claimés ; un prospect d'un pair reste un `404`. |
| Masquage | Préférence par utilisateur ; le filtre ne s'applique qu'à `GET /api/contacts` ; métriques, pipeline et export inchangés ; l'admin voit tout. |
| Vues enregistrées | Stockées côté serveur, par utilisateur ; une seule vue par défaut ; aucun accès aux vues d'un pair. |
| Messages directs | Lecture/écriture réservées aux deux membres ; admin limité aux métadonnées, sans corps ni aperçu ; contenu admin = `403`. |
| Canaux custom | Appartenance explicite ; un non-membre reçoit `403` ; l'admin ne contourne pas l'appartenance. |
| Briefs | Publication admin ; lecture selon l'audience ; acquittement par agent ; les expirés sortent du compteur « à lire » mais restent dans l'historique. |
| Audit | Les refus de phoning et les actions de certification sont tracés dans `audit_log`, lisible par l'admin uniquement. |
| Secrets | Aucun DSN, jeton ou secret n'est exposé par les sondes ou les écrans ; `JWT_SECRET` doit faire au moins 32 caractères. |

## 4. Preuves de vérification

| Vérification | Commande | Résultat |
| --- | --- | --- |
| Tests unitaires et d'intégration | `npm test` | **87 fichiers, 1015 tests** — OK (V2.3 + Formation V2 + vérifications V1) |
| Parcours E2E serveur | `npm run test:e2e` | **15 fichiers, 132 tests** — OK |
| Migrations PGlite | `npm run test:db` | **2 fichiers, 22 tests** — 0013 → 0029 appliquées sur base vide ; second passage idempotent ; 0015/0016, 0019 à 0021, puis 0023 à 0029 présentes dans l'ordre attendu |
| Typecheck | `npm run typecheck` | OK |
| Build front | `npm run build` | OK |
| Base locale | `crm-postgres-local` (PostgreSQL 16, port 5433, base `crm`) | 4 comptes de démo, 7 modules legacy (48 leçons, 42 questions), 3 programmes V2 `draft` (10 modules / 33 blocs / 100 QCM par locale), 3 certifications N1 `active` |
| Recette Formation V2 | serveur local 3002 + script `c8-recette.mjs` | **38 vérifications OK** (3 programmes draft, 81 revues, 3 marchés `needs_review`, publication refusée 400 puis 409, gate legacy 3/3, 0 corrigé) |
| Smoke local ciblé | contrôles santé/auth/files/prospects/pipeline/chat/formation/pilotage | 33/33 |

Les tests DB utilisent PGlite (PostgreSQL WASM) et ne nécessitent ni Docker ni
PostgreSQL. Les E2E sont des parcours **serveur** (supertest + PGlite), pas des
tests navigateur.

## 5. Recette écran par écran

| # | Écran | Route | Rôle | Action | Attendu |
| --- | --- | --- | --- | --- | --- |
| 1 | Connexion | `/login` | admin / agent | Se connecter avec un compte de démo | Redirection vers l'espace du rôle ; aucun menu de l'autre espace. |
| 2 | Aujourd'hui | `/today` | agent | Lire les KPI, les actions et les briefs | Chiffres personnels ; briefs non lus ; acquittement possible. |
| 3 | Académie | `/training` | agent | Ouvrir un module, répondre au quiz, soumettre un jeu de rôle | Progression enregistrée ; quiz réussi ; jeu de rôle en attente de relecture. |
| 4 | Revues d'appels | `/coaching` | agent | Consulter une revue publiée | La revue et ses axes sont visibles ; aucune revue d'un pair. |
| 5 | Phoning | `/phoning` | agent | Prendre une fiche puis démarrer un appel | Claim et session autorisés si N1 valide ; `403 training_required` sinon. |
| 6 | Mon suivi | `/followups` | agent | Choisir une période | KPI, tendance, relances dues et axes de coaching du lecteur uniquement. |
| 7 | Mes prospects | `/contacts` | agent | Ouvrir le panneau par le nom, masquer puis rétablir, enregistrer une vue | Panneau à 4 onglets ; masquage personnel ; vue restaurée après rechargement ; total métriques inchangé. |
| 8 | Messages | `/chat` | agent | Ouvrir un direct, créer/lire un canal custom, tenter d'écrire dans un canal archivé | Direct privé ; canal custom réservé aux membres ; écriture archivée refusée (`409`). |
| 9 | Métadonnées des directs | `/chat` (bouton admin) | admin | Ouvrir « Métadonnées des messages directs » | Participants, volume et date ; aucun contenu ni aperçu. |
| 10 | Pilotage | `/admin/pilotage` | admin | Parcourir les onglets et le bloc « Formation × performance » | Cohortes et KPI serveur ; petit échantillon masqué ; caveat affiché. |
| 11 | Supervision | `/admin/live` puis `/admin/agents/:id` | admin | Ouvrir la fiche d'un agent | Lecture seule ; aucune action de claim/appel ; trace d'audit. |
| 12 | Console formation | `/admin/formation` | admin | Certifier un agent, puis révoquer avec un motif | Certification `admin_override` tracée ; révocation effective au prochain appel ; motif obligatoire. |
| 13 | Équipe et campagnes | `/users`, `/admin/campaigns` | admin | Vérifier les comptes et les campagnes | Aucun accès agent ; les écrans restent accessibles à l'admin. |
| 14 | Tests candidats | `/users` (carte « Tests candidats ») | admin | Créer un test (100 par défaut), suivre la progression, refuser puis libérer les cooldowns | Lot réservé ; refus = compte désactivé, non-travaillés au pool, travaillés en cooldown ; historique conservé. |
| 15 | Production | `/admin/production` (onglet Production) | admin | Créer un dossier depuis une affaire signée, valider les transitions | Workflow à faire → en cours → livré → maintenance ; historique et audit. |
| 16 | Catalogue | `/admin/catalogue` | admin | Créer une offre, l'ajouter à un devis, ajouter une ligne libre | Prix EUR HT ; montant du deal recalculé côté serveur ; offre désactivable. |
| 17 | Encaissements | `/admin/production` (onglet Encaissements) | admin | Saisir puis vérifier un encaissement | Statut pending → verified/rejected ; montant EUR ; aucune commission. |
| 18 | Manager | `/manager` | manager | Voir l'équipe, réassigner un prospect, certifier, coacher | Uniquement le périmètre département + pays ; routes admin refusées. |
| 19 | Console Formation V2 | `/admin/formation` (onglet Formation V2) | admin | Ouvrir les 3 programmes, la file de revue, la matrice des marchés, lancer une publication sans `confirm` puis avec `confirm` | 3 programmes `draft` ; 81 revues `pending` ; 3 couples marché `needs_review` ; 400 `confirm_required` puis 409 `publication_blocked` ; aucune révocation. |
| 20 | Académie agent V2 | `/training` | agent | Ouvrir le catalogue | Le pack brouillon n'apparaît pas ; le parcours legacy reste disponible ; aucun corrigé dans la réponse. |

## 5 bis. Vérifications V1 — « Rendre vrai »

La clôture V1 (24 octobre 2026, checkpoint `e23d3b7`) a rejoué les neuf
critères de sortie de l'épic « Rendre vrai ». Aucun ajout de fonctionnalité :
ces vérifications portent sur l'honnêteté des états d'interface, la fidélité de
l'import/export et le transport réseau.

| # | Vérification | Preuve | Résultat |
| --- | --- | --- | --- |
| 1 | Une panne ne devient jamais un zéro ou un vide (Dashboard, Prospects, Fiche prospect, Users, Supervision, Conformité) | `tests/regression/admin-error-states.test.ts`, `tests/compliance/admin-compliance-error.test.ts`, `tests/contacts/contact-detail.error.test.ts`, `tests/contacts/contacts.export.test.ts`, `tests/auth/users-page.test.ts` | OK |
| 2 | Le modèle CSV téléchargé depuis `/import` s'importe tel quel, 0 ligne ignorée | `tests/import/importTemplate.test.ts` + `tests/import/importJobs.test.ts` (PGlite) | OK |
| 3 | L'export Prospects correspond à la vue (`dueToday`, `called`, `excludeCalled`) | `tests/contacts/contacts.export.test.ts` | OK |
| 4 | Un 429 affiche un délai et suspend le polling | `tests/unit/api-transport.test.ts`, `tests/unit/transport-ui.test.ts` | OK |
| 5 | Une URL inconnue affiche la 404 (serveur et interface), pas le cockpit | `tests/e2e/not-found.spec.ts`, `tests/unit/transport-ui.test.ts` | OK |
| 6 | Un 401 conserve la route demandée, le motif et ne recharge pas la page | `tests/unit/api-transport.test.ts` | OK |
| 7 | Thème clair ≥ 4,5:1 sur les cinq paires corrigées (et focus 3:1) | `tests/ui/design-socle.test.ts` | OK |
| 8 | Manager sans département refusé, ou avertissement bloquant | `tests/manager/manager.routes.test.ts`, `tests/auth/users-page.test.ts` | OK |
| 9 | `Dialog` nommé, toasts annoncés (`aria-live`), zoom mobile autorisé | `tests/ui/design-socle.test.ts` | OK |

Détail, correctifs et risques résiduels : `docs/v1-rendre-vrai.md`.

## 6. Limites connues et actions restantes

### Limites de la recette

- PGlite ne couvre ni les performances réelles, ni les plans d'exécution, ni les
  privilèges/RLS d'un PostgreSQL managé, ni `pg_trgm` selon la build, ni les
  sauvegardes/restaurations.
- Les E2E sont des parcours serveur ; ils ne remplacent pas une recette
  navigateur sur mobile, Safari ou un proxy de production.
- Le gate met en cache la décision avec un TTL de sécurité de 5 s. Une
  révocation ou une nouvelle certification est détectée à l'appel suivant ; une
  expiration par date ou un changement de catalogue peut attendre ce TTL.
- Le masquage d'un prospect ne modifie ni les métriques, ni le pipeline, ni
  l'export : c'est volontaire et verrouillé par test. L'export CSV peut donc
  encore contenir un prospect masqué par l'utilisateur.
- **V1 — Safari 16+** : le transport repose sur `AbortSignal.timeout()` sans
  polyfill. Les navigateurs plus anciens affichent une erreur réseau mais
  perdent la protection de délai (voir `docs/v1-rendre-vrai.md`).
- **V1 — managers historiques** : les comptes déjà créés sans département
  conservent un périmètre « tout le pays » ; l'API l'expose (`scopeMode:
  'country'`, `scopeWarning`) mais un backfill manuel reste nécessaire.
- **V1 — confirmation de publication** : le dialogue nominatif de publication
  d'un jeu de rôle est couvert par rendu statique, pas par un clic navigateur.
- L'admin ne peut pas lire le contenu d'un message direct ; il n'existe pas de
  modération de contenu dans cette version.
- Un brief expiré reste visible dans l'historique ; il n'est pas supprimé.
- Sur une base neuve, les comptes créés après `0013` n'ont pas la certification
  `legacy` : il faut suivre la N1 ou accorder une dérogation admin.
- **Formation V2** : les 3 programmes du pack sont en `draft` ; aucun agent ne
  les voit et aucune N1 n'a été révoquée. La publication, la revue des 81
  entrées et les approbations de marché restent des actions manuelles.
- `fr-CH` n'est localisé qu'à ~32 % ; `de-CH` et `it-CH` sont absents du pack.
  Une relecture native et une validation juridique par marché sont requises.
- `GET /api/training/status` décrit les barrières V2 et reste `allowed: false`
  tant que le pack est brouillon ; l'accès réel en mode legacy se lit dans
  `GET /api/training/me → status.canCall`.

### Actions restantes avant mise en production

1. Sauvegarde vérifiée (`npm run backup:db`, `npm run backup:check`) avant toute
   application de migration.
2. Appliquer `0013` → `0029` par le redémarrage normal (`dbReady`) ou le CLI,
   puis contrôler `npm run migrate:status`.
3. Vérifier `JWT_SECRET` (≥ 32 caractères, valeur générée), `CORS_ORIGIN` et
   l'absence de `DEV_SEED_TOKEN` sur l'environnement cible.
4. Exécuter le smoke en lecture sur l'environnement cible, avec une URL
   explicite, puis surveiller les logs de démarrage (migrations + contenu de
   formation).
5. Ne pas rejouer `npm run seed` sur un environnement partagé : les comptes de
   démonstration sont strictement locaux.
6. **Formation V2 — avant toute publication** : faire relire les 81 entrées de
   revue, approuver explicitement le marché de chaque locale, faire valider le
   mapping compétences → capacités et les 12 règles juridiques, puis prévenir
   les équipes de la locale que sa publication révoque **ses** N1 actives
   (`program_replaced`) — les autres locales restent intactes. Vérifier
   `GET /publications/impact?programId=`. La publication reste un geste manuel
   de l'admin.
