# Politique de confidentialité — Aigency

> **BROUILLON — à faire valider par un juriste.**
> Version 0.1 — novembre 2026.
> Cette politique couvre la France (RGPD et droit français) et la Suisse
> (nLPD et droit suisse). Elle ne constitue pas un avis juridique. Les mentions
> `[À COMPLÉTER : …]` doivent être renseignées avant diffusion.

## 1. Préambule

Aigency est un **CRM interne de suivi de prospection téléphonique**. La
présente politique explique quelles données personnelles sont traitées dans
l'application, pourquoi, pendant combien de temps et avec qui elles sont
partagées.

Elle s'applique :

- aux **prospects** et contacts professionnels appelés ou suivis dans le CRM ;
- aux **utilisateurs** de l'application (administration, managers, agents) ;
- aux **candidats** qui déposent une demande d'accès ou sont invités à rejoindre
  l'équipe ;
- aux **personnes dont les données figurent dans la messagerie interne** ;
- à toute personne dont les données sont saisies dans un champ libre.

**La vente est conclue hors outil**, par un contrat signé par le propriétaire.
L'application ne permet pas à un prospect de commander, de payer ou de signer un
contrat en ligne. Les encaissements sont saisis par l'administration pour le
suivi interne des paiements et des commissions ; ils ne constituent pas une
prestation de paiement en ligne.

La politique ne couvre pas les traitements réalisés par des sites tiers vers
lesquels l'application renvoie.

## 2. Responsable du traitement

| Élément | Information |
| --- | --- |
| Responsable | `[À COMPLÉTER : raison sociale]`, exploitant la marque Aigency |
| Adresse | `[À COMPLÉTER : siège social]` |
| Représentant légal | `[À COMPLÉTER : nom, prénom, qualité]` |
| Contact protection des données | `[À COMPLÉTER : adresse e-mail dédiée]` |
| Téléphone | `[À COMPLÉTER]` |
| DPO | `[À COMPLÉTER : nom et contact, ou « non désigné »]` |
| Représentant UE (art. 27 RGPD) | `[À COMPLÉTER : si le responsable n'est pas établi dans l'UE]` |
| Représentant CH (art. 14 nLPD) | `[À COMPLÉTER : si le responsable n'est pas établi en Suisse]` |

Le responsable détermine les finalités et les moyens des traitements. Les
prestataires techniques agissent comme sous-traitants, sur instructions
documentées (voir § 7 et le document [`dpa.md`](./dpa.md)).

## 3. Données traitées

### 3.1 Prospects et contacts professionnels

| Catégorie | Exemples | Caractère obligatoire |
| --- | --- | --- |
| Identification | Raison sociale, nom du contact, fonction, civilité | Nécessaire au suivi |
| Coordonnées | Téléphone, e-mail, ville, pays, adresse du site web | Nécessaire à la prospection |
| Informations professionnelles | Activité, secteur, note et nombre d'avis Google, présence d'un site, langue | Utile au ciblage |
| Source | Google Maps, import, recommandation, appel entrant, autre | Traçabilité |
| Interactions | Date et heure des appels, durée, résultat, notes, objections, prochaine étape, rendez-vous | Suivi commercial |
| Pipeline | Étape, affaire, devis, montant, probabilité | Pilotage |
| Opposition | Indicateur DNC (« do not call »), motif, date, source de l'opposition | Obligation de respecter l'opposition |
| Attribution | Agent affecté, historique des affectations, équipe, pays | Organisation interne |

Les champs libres (notes, résumés d'appels, messages) peuvent contenir des
données personnelles supplémentaires. Les utilisateurs doivent n'y saisir que
ce qui est nécessaire au suivi commercial et **ne jamais y inscrire de données
sensibles** (santé, religion, opinions politiques, orientation sexuelle,
données biométriques, etc.).

### 3.2 Utilisateurs de l'application

| Catégorie | Exemples |
| --- | --- |
| Identification | Nom, prénom, adresse e-mail professionnelle |
| Compte | Rôle (admin, manager, agent), équipe, département, pays, préférences |
| Authentification | Empreinte du mot de passe (hachage bcrypt), secret TOTP chiffré, codes de récupération, jetons de session |
| Activité | Connexions, actions sensibles, exports, anonymisations, journal d'audit |
| Formation | Progression, réponses aux quiz, jeux de rôle, examens, certifications, langue |
| Messagerie | Messages, brouillons, pièces jointes, réactions, signalements, accusés de lecture, présence |
| Temps de travail | Sessions de prospection, objectifs, pauses, statistiques d'activité |
| Rémunération interne | Affaires, commissions, encaissements, statut de vérification |

### 3.3 Candidats et recrutement

| Catégorie | Exemples |
| --- | --- |
| Identification | Nom, prénom, e-mail, téléphone, ville |
| Candidature | Message de motivation, date, source (agent ou formulaire public) |
| Consentement | Case de consentement, date et preuve |
| Suivi | Statut (invité, confirmé, en attente, approuvé, refusé, expiré), note administrative |
| Jetons | Jetons de confirmation et de définition de mot de passe, stockés sous forme hachée |

### 3.4 Données techniques

| Catégorie | Exemples |
| --- | --- |
| Journaux | Adresse IP, agent utilisateur, date et heure, route appelée, code de réponse |
| Sécurité | Tentatives de connexion, blocages de débit, événements MFA, erreurs |
| Audit | Auteur, action, entité concernée, avant/après limité, horodatage |
| Sauvegardes | Copie chiffrée de la base, journaux d'exécution |

### 3.5 Données absentes

L'application ne collecte pas, par conception :

- de données de santé, génétiques, biométriques ou d'opinions politiques ;
- de données bancaires complètes (aucun numéro de carte, aucun IBAN) ; les
  encaissements sont suivis par montant, méthode et référence ;
- d'enregistrement audio des appels téléphoniques ; les appels sont consignés
  manuellement (date, durée, résultat, notes) ;
- de données de géolocalisation des utilisateurs en temps réel ;
- de cookies publicitaires ou de traceurs tiers.

Les pièces jointes de la messagerie peuvent contenir des données personnelles
au choix des utilisateurs. Ceux-ci sont tenus de respecter la présente
politique et de limiter les pièces jointes à ce qui est nécessaire.

## 4. Finalités et bases légales

### 4.1 Tableau général

| Finalité | Données concernées | Base légale RGPD (FR/UE) | Base légale nLPD / règles CH |
| --- | --- | --- | --- |
| Prospection téléphonique B2B | Prospects, coordonnées professionnelles, interactions | Intérêt légitime (art. 6.1.f) : développer l'activité commerciale | Intérêt privé prépondérant (art. 31 al. 1 nLPD) |
| Prospection téléphonique B2C | Prospects consommateurs, coordonnées, interactions | Consentement (art. 6.1.a) lorsque requis ; sinon intérêt légitime sous réserve du respect de Bloctel et des règles nationales | Consentement (art. 31 al. 1 nLPD) et art. 3 al. 1 let. b UWG pour la publicité de masse |
| Gestion de la relation prospect | Fiche prospect, appels, notes, rendez-vous, pipeline | Intérêt légitime (art. 6.1.f) ; exécution d'un contrat ou de mesures précontractuelles (art. 6.1.b) le cas échéant | Intérêt privé prépondérant ; exécution du contrat (art. 31 al. 1 nLPD) |
| Gestion des comptes et des accès | Comptes, rôles, authentification, journaux | Exécution du contrat de travail ou de prestation (art. 6.1.b) ; intérêt légitime pour la sécurité (art. 6.1.f) ; obligation légale le cas échéant (art. 6.1.c) | Exécution du contrat ; intérêt privé prépondérant ; obligation légale |
| Formation et certification | Progression, quiz, jeux de rôle, examens, certifications | Exécution du contrat (art. 6.1.b) ; intérêt légitime pour la qualité de service (art. 6.1.f) | Exécution du contrat ; intérêt privé prépondérant |
| Messagerie interne | Messages, pièces jointes, signalements | Exécution du contrat (art. 6.1.b) ; intérêt légitime pour la sécurité et la modération (art. 6.1.f) | Exécution du contrat ; intérêt privé prépondérant |
| Recrutement | Candidatures, consentement, suivi | Mesures précontractuelles (art. 6.1.b) ; consentement pour le formulaire public (art. 6.1.a) | Mesures précontractuelles ; consentement |
| Facturation interne, commissions et encaissements | Affaires, montants, paiements, statut | Obligation légale de conservation comptable (art. 6.1.c) ; exécution du contrat (art. 6.1.b) | Obligation légale ; exécution du contrat |
| Sécurité, audit et prévention des abus | Journaux, événements, alertes | Intérêt légitime (art. 6.1.f) ; obligation légale le cas échéant | Intérêt privé prépondérant ; obligation légale |
| Sauvegardes et continuité | Copie chiffrée de la base | Intérêt légitime (art. 6.1.f) ; obligation de sécurité (art. 32 RGPD) | Intérêt privé prépondérant ; art. 8 nLPD |

### 4.2 Précisions sur l'intérêt légitime

Pour la prospection B2B, l'intérêt légitime repose sur :

- la nature professionnelle du contact et de la relation ;
- le caractère limité des données (coordonnées professionnelles, activité) ;
- l'absence d'effet disproportionné pour la personne ;
- la possibilité simple et gratuite de s'opposer à tout moment ;
- le respect des règles nationales applicables (Bloctel en France,
  Sterneintrag/Robinson en Suisse).

Une **analyse d'intérêt légitime** est tenue à disposition du juriste et des
autorités. Elle doit être datée, versionnée et revue annuellement.

### 4.3 Précisions sur le consentement

Lorsque le consentement est requis :

- il est **libre, spécifique, éclairé et univoque** ;
- il est recueilli par une case à cocher non précochée ou par une déclaration
  explicite ;
- il peut être retiré à tout moment, sans justification et sans conséquence
  sur les traitements antérieurs ;
- la preuve du consentement (date, support, formulation) est conservée aussi
  longtemps que le traitement qui en dépend.

### 4.4 Décisions automatisées et profilage

L'application produit des indicateurs internes (scores, prévisions, priorités
de file, probabilités de conversion). Ces indicateurs **n'ont pas d'effet
juridique** et ne constituent pas une décision automatisée au sens de
l'article 22 du RGPD. Ils servent à organiser le travail des agents et sont
toujours révisables par une personne.

Aucun profilage publicitaire n'est réalisé. Aucune donnée n'est utilisée pour
entraîner un modèle d'intelligence artificielle externe.

## 5. Prospection téléphonique

Les règles opérationnelles détaillées figurent dans
[`prospection-telephonique.md`](./prospection-telephonique.md). En résumé :

- **France** : consultation obligatoire de Bloctel avant toute prospection
  téléphonique auprès d'un consommateur ; respect des horaires légaux ; prise en
  compte des exceptions (consentement préalable, relation contractuelle
  existante) ; conservation de la preuve de consultation.
- **Suisse** : conformité à la nLPD et à l'UWG ; respect du Sterneintrag et de
  la liste Robinson ; consentement préalable pour la publicité de masse ;
  opt-out immédiat.
- **Tous marchés** : identification de l'appelant, objet de l'appel,
  enregistrement de l'opposition, absence de pression et de manœuvre
  trompeuse.

L'opposition est enregistrée dans le CRM (indicateur DNC) et se propage à toutes
les campagnes. Elle est conservée pour éviter tout nouvel appel.

## 6. Destinataires

### 6.1 Destinataires internes

| Rôle | Accès |
| --- | --- |
| Administrateur | Accès complet aux prospects, comptes, campagnes, conformité, audit. |
| Manager | Accès aux prospects et aux appels de son équipe et de son pays, selon son périmètre. |
| Agent | Accès à ses prospects affectés, à sa file de travail, à sa formation et à sa messagerie. |
| Support / maintenance | Accès technique limité, journalisé et justifié. |

Les accès sont nominatifs, limités par rôle et révocables. Le personnel est
soumis à une obligation de confidentialité.

### 6.2 Destinataires externes

Les données peuvent être transmises :

- aux **sous-traitants techniques** décrits au § 7, dans la limite de leurs
  missions ;
- aux **autorités administratives ou judiciaires**, sur demande légale ;
- aux **conseils professionnels** (avocat, expert-comptable, assureur), lorsque
  cela est nécessaire et sous obligation de confidentialité ;
- à un **repreneur** en cas de cession ou de restructuration, sous réserve
  d'une information préalable et du maintien des garanties.

Les données ne sont **jamais vendues, louées ou échangées** à des fins de
prospection tierce.

## 7. Sous-traitants

| Prestataire | Rôle | Données | Localisation | Garanties |
| --- | --- | --- | --- | --- |
| **Railway** | Hébergement de l'API et de PostgreSQL | Toutes les données de l'application | `[À COMPLÉTER : région]` — États-Unis | DPA, clauses contractuelles types, analyse de transfert |
| **Cloudflare Pages** | Front statique, CDN, DNS | Journaux techniques, adresse IP | Réseau mondial — États-Unis | DPA, clauses contractuelles types / DPF à vérifier |
| **Cloudflare R2** | Stockage privé des pièces jointes (option) | Fichiers, images, audio | `[À COMPLÉTER : juridiction]` | DPA, clauses contractuelles types |
| **Brevo** | E-mails transactionnels | Adresses e-mail, noms, contenu | France / UE | DPA |
| **Better Stack** | Supervision et alertes | Métadonnées de disponibilité, aucune donnée prospect | `[À COMPLÉTER : région]` | DPA |
| **Sauvegarde hors site** | Archive chiffrée | Copie complète chiffrée | `[À COMPLÉTER]` | DPA, chiffrement AES-256 |

La liste à jour et les détails contractuels figurent dans le document
[`dpa.md`](./dpa.md), annexe B. Tout nouveau sous-traitant est ajouté à cette
liste avant mise en service.

## 8. Transferts hors de l'Union européenne et de la Suisse

### 8.1 Principe

Les données sont hébergées principalement chez Railway et Cloudflare, deux
prestataires de droit américain. Des transferts hors de l'EEE et hors de
Suisse peuvent donc avoir lieu.

### 8.2 Garanties

| Destination | Mécanisme | État |
| --- | --- | --- |
| États-Unis (Railway) | Clauses contractuelles types de la Commission européenne (décision 2021/914) + additif suisse ; analyse des transferts (TIA) | `[À COMPLÉTER : signature et date]` |
| États-Unis (Cloudflare) | Clauses contractuelles types + additif suisse ; vérifier l'adhésion au Data Privacy Framework | `[À COMPLÉTER : vérification]` |
| Suisse vers UE | Décision d'adéquation de la Commission européenne pour la Suisse ; réciproquement, la Suisse reconnaît l'UE comme adéquate | En vigueur |
| Autres pays | Au cas par cas : décision d'adéquation, clauses types ou garanties appropriées | `[À COMPLÉTER]` |

### 8.3 Mesures complémentaires

En complément des clauses contractuelles, les mesures suivantes sont mises en
œuvre :

- chiffrement TLS 1.2+ en transit ;
- chiffrement des sauvegardes au repos (AES-256) ;
- cloisonnement des accès et authentification forte pour les administrateurs ;
- minimisation des données transmises aux prestataires ;
- journalisation des accès et des exports ;
- vérification annuelle des garanties et des localisations.

Une **analyse d'impact des transferts** est documentée et conservée. Elle est
revue à chaque changement de prestataire, de région ou de sous-traitant.

## 9. Durées de conservation

Les durées ci-dessous sont des propositions cohérentes avec l'usage du CRM.
Elles doivent être validées par le juriste et le métier, puis appliquées par
des procédures de purge ou d'anonymisation.

| Donnée | Durée | Justification |
| --- | --- | --- |
| Prospects actifs | 3 ans à compter du dernier contact | Recommandation CNIL pour la prospection ; à valider |
| Prospects sans réponse après relances | 3 ans à compter du dernier contact, puis anonymisation ou suppression | Limitation de la conservation |
| Liste d'opposition (DNC) | 3 ans à compter de l'opposition | Preuve du respect de l'opposition ; à valider |
| Appels, notes, rendez-vous | 3 ans | Suivi commercial et preuve |
| Affaires, devis, contrats signés hors outil | 10 ans pour les pièces comptables ; données commerciales associées conservées selon la durée contractuelle | Obligation comptable |
| Encaissements et commissions | 10 ans | Obligation comptable |
| Comptes utilisateurs | Durée du contrat ou de la relation + 12 mois, puis anonymisation | Gestion des accès et des contentieux |
| Formation et certifications | Durée du contrat + 3 ans | Preuve de la formation et de la certification |
| Messagerie (messages, pièces jointes) | 3 ans | Collaboration interne ; à valider |
| Signalements de messagerie traités | 365 jours après traitement | Modération et preuve |
| Recrutement (candidatures) | 12 mois à compter de la décision ou du dernier contact | Recommandation CNIL ; à valider |
| Journaux d'audit | 3 ans | Preuve des actions sensibles |
| Journaux techniques | 12 mois | Sécurité et diagnostic |
| Sauvegardes locales | 14 jours | Continuité d'activité |
| Sauvegardes hors site | 30 jours | Reprise après sinistre |
| Cookies et stockage local | Session ou 12 mois selon l'élément | Fonctionnement de l'application |
| File d'appels hors ligne | Jusqu'à synchronisation, et au plus tard 7 jours | Continuité du travail en zone blanche |

### 9.1 Sort des données en fin de durée

À l'expiration de la durée :

- les données sont **supprimées** ou **anonymisées** de manière irréversible ;
- les sauvegardes contenant encore les données sont écrasées selon leur cycle
  de rotation (14 ou 30 jours) ;
- les journaux de preuve de l'anonymisation sont conservés sans données
  personnelles ;
- les obligations légales de conservation (comptabilité, contentieux) priment
  sur la suppression.

L'application dispose d'une procédure d'anonymisation des prospects
(export préalable, remplacement des coordonnées, suppression des notes,
conservation des montants et des dates). Cette procédure est documentée dans
`docs/compliance.md`.

## 10. Vos droits

### 10.1 Droits applicables en France et dans l'UE (RGPD)

| Droit | Contenu |
| --- | --- |
| Accès | Obtenir une copie des données et les informations sur leur traitement. |
| Rectification | Corriger des données inexactes ou incomplètes. |
| Effacement | Demander la suppression, sous réserve des obligations légales. |
| Limitation | Demander le gel temporaire du traitement. |
| Opposition | S'opposer au traitement pour des raisons tenant à sa situation ; opposition absolue à la prospection commerciale. |
| Portabilité | Recevoir ses données dans un format structuré, couramment utilisé et lisible par machine, ou les faire transmettre à un autre responsable. |
| Retrait du consentement | Retirer à tout moment un consentement donné, sans affecter les traitements antérieurs. |
| Directives post-mortem | Définir le sort de ses données après son décès (droit français). |
| Réclamation | Saisir la CNIL. |

### 10.2 Droits applicables en Suisse (nLPD)

| Droit | Contenu |
| --- | --- |
| Information | Savoir si des données sont traitées et obtenir les informations essentielles. |
| Accès | Obtenir une copie des données et les informations sur leur traitement. |
| Rectification | Corriger des données inexactes ou incomplètes. |
| Effacement / destruction | Demander la suppression des données, sous réserve des obligations légales. |
| Opposition | S'opposer au traitement à des fins de marketing direct. |
| Plainte | Saisir le PFPDT. |

La portabilité et la limitation sont appliquées dans la mesure prévue par le
RGPD lorsqu'il est applicable, et par bonne pratique en Suisse.

### 10.3 Comment exercer ses droits

Adresser la demande à :

- e-mail : `[À COMPLÉTER : adresse dédiée]` ;
- courrier : `[À COMPLÉTER : adresse postale]` ;
- objet recommandé : « Demande d'exercice des droits — données personnelles ».

La demande doit permettre d'identifier la personne (nom, coordonnées, élément
permettant de vérifier l'identité). Une réponse est apportée **dans un délai
d'un mois**. Ce délai peut être prolongé de deux mois pour les demandes
complexes, avec information préalable.

L'exercice des droits est **gratuit**. En cas de demande manifestement
infondée ou excessive (répétition, abus), une contribution raisonnable peut
être demandée ou la demande refusée, avec motivation.

### 10.4 Réclamations

| Pays | Autorité | Coordonnées |
| --- | --- | --- |
| France | CNIL | 3 place de Fontenoy, TSA 80715, 75334 Paris Cedex 07 — `https://www.cnil.fr` |
| Suisse | PFPDT | Feldeggweg 1, 3003 Berne — `https://www.edoeb.admin.ch` |

Une réclamation peut être adressée à l'autorité compétente sans passer par le
responsable. Il est toutefois recommandé de contacter d'abord le responsable
pour permettre une résolution rapide.

## 11. Cookies et stockage local

### 11.1 Principe

L'application n'utilise **aucun cookie publicitaire, aucun traceur tiers et
aucune mesure d'audience**. Aucun consentement n'est donc requis pour les
éléments strictement nécessaires au fonctionnement.

### 11.2 Éléments stockés

| Élément | Type | Finalité | Durée |
| --- | --- | --- | --- |
| `crm_token` | localStorage | Jeton de session JWT | Jusqu'à déconnexion ou expiration (7 jours) |
| `crm_user` | localStorage | Informations d'affichage de l'utilisateur connecté | Jusqu'à déconnexion |
| `crm_return_to` | sessionStorage | Retour à la page demandée après connexion | Session du navigateur |
| `crm_session_notice` | sessionStorage | Message d'expiration de session | Session du navigateur |
| `crm_theme` | localStorage | Préférence de thème clair/sombre | 12 mois |
| `crm_density` | localStorage | Préférence de densité d'affichage | 12 mois |
| `crm_offline_calls` | localStorage | File d'appels saisie hors ligne, en attente de synchronisation | Jusqu'à synchronisation ou suppression |
| `crm_offline_sync_journal` | localStorage | Journal de synchronisation de la file hors ligne | Jusqu'à synchronisation ou suppression |
| `crm_phoning_queue` | localStorage | Position dans la file de phoning | Session de travail |
| Cookies Cloudflare | Cookie HTTP | Sécurité et protection contre les bots (`__cf_bm`, le cas échéant) | Selon Cloudflare |

Ces éléments sont **strictement nécessaires** à l'authentification, à la
sécurité, au confort de navigation ou au fonctionnement hors ligne. Ils ne
servent pas à profiler l'utilisateur.

**Point d'attention — file hors ligne.** Lorsqu'un agent saisit un appel sans
connexion, les informations de l'appel (identifiant du prospect, résultat,
notes, prochaine étape) sont stockées dans le navigateur jusqu'à la
synchronisation. Ces données restent sur le poste de travail et ne sont pas
chiffrées par l'application. L'agent doit :

- utiliser un poste protégé par un mot de passe et verrouillé en son absence ;
- éviter d'y saisir des données sensibles ;
- synchroniser dès le retour de la connexion ;
- vider la file en cas de départ ou de changement de poste.

La déconnexion ne garantit pas l'effacement de la file hors ligne : une
procédure de nettoyage doit être appliquée par l'administrateur du poste.

### 11.3 Gestion

L'utilisateur peut supprimer les éléments stockés via les paramètres de son
navigateur. La suppression du jeton de session entraîne la déconnexion. Le
blocage des cookies strictement nécessaires peut empêcher la connexion.

Si une mesure d'audience ou un outil tiers était ajouté, la politique serait
mise à jour et un mécanisme de consentement serait mis en place avant tout
dépôt. Le dépôt documente une option de mesure d'audience auto-hébergée sans
cookie (Umami) ; elle n'est pas activée dans la version actuelle. Son
activation éventuelle serait précédée d'une vérification de l'absence de
cookie, de l'exclusion des données prospect et d'une information des
utilisateurs.

## 12. Sécurité

### 12.1 Mesures techniques

| Mesure | Mise en œuvre |
| --- | --- |
| Chiffrement en transit | HTTPS/TLS 1.2+ ; en-têtes de sécurité. |
| Mots de passe | Hachage bcrypt ; politique de longueur minimale ; pas de stockage en clair. |
| Authentification | JWT signé, expiration ; MFA TOTP pour les administrateurs ; codes de récupération. |
| Gestion des accès | Rôles admin / manager / agent ; principe du moindre privilège ; révocation immédiate. |
| Journalisation | Journal d'audit append-only des actions sensibles ; journaux techniques. |
| Limitation de débit | Rate limiting sur les routes sensibles (connexion, exports, API). |
| Anonymisation | Procédure transactionnelle d'effacement des prospects, avec conservation des preuves comptables. |
| Sauvegardes | Sauvegardes régulières, chiffrées (AES-256), conservées 14 jours en local et 30 jours hors site. |
| Cloisonnement | Séparation front / API / base ; stockage privé des pièces jointes ; pas d'URL publique. |
| Supervision | Sondes de santé, alertes, page de statut ; aucune donnée prospect dans les sondes. |

### 12.2 Mesures organisationnelles

- charte d'accès et de confidentialité signée par les utilisateurs ;
- formation des agents à la protection des données et aux règles de
  prospection ;
- procédure de gestion des incidents ;
- revue annuelle des accès et des sous-traitants ;
- conservation des preuves de consentement et de consultation des listes
  d'opposition ;
- interdiction de copier les données sur un support personnel.

### 12.3 Violation de données

En cas de violation de données personnelles, le responsable :

1. constate et qualifie l'incident ;
2. limite la propagation et préserve les preuves ;
3. évalue le risque pour les personnes ;
4. notifie l'autorité compétente dans les **72 heures** si le risque est
   probable (RGPD) ou sans délai si les conditions nLPD sont réunies ;
5. informe les personnes concernées si le risque est élevé ;
6. documente l'incident et les mesures correctives.

Les sous-traitants notifient le responsable **sans délai injustifié** et au plus
tard dans les **48 heures** suivant la connaissance de l'incident.

## 13. Mineurs

L'application est un outil professionnel destiné aux adultes. Elle n'est pas
conçue pour collecter des données de mineurs. Si une donnée de mineur est
portée à la connaissance du responsable, elle est supprimée ou traitée avec le
consentement du représentant légal lorsque la loi l'exige.

## 14. Modifications

| Version | Date | Modification |
| --- | --- | --- |
| 0.1 | Novembre 2026 | Création du brouillon. |

La politique peut être modifiée pour tenir compte d'une évolution de
l'application, d'un nouveau prestataire, d'une nouvelle obligation légale ou
d'une décision de justice. Les changements substantiels sont portés à la
connaissance des utilisateurs et, le cas échéant, des prospects concernés.

La version en vigueur est datée et conservée dans `docs/legal`. Les versions
antérieures sont archivées pendant **3 ans** pour permettre de démontrer la
conformité.

## 15. Contact

| Objet | Contact |
| --- | --- |
| Protection des données | `[À COMPLÉTER : adresse e-mail]` |
| Exercice des droits | `[À COMPLÉTER : adresse e-mail]` |
| Sécurité | `[À COMPLÉTER : adresse e-mail]` |
| Courrier | `[À COMPLÉTER : adresse postale]` |

---

**Brouillon à faire valider par un juriste. Ne pas diffuser en l'état.**
