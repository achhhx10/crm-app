# Documents légaux — Aigency

> **BROUILLON — à faire valider par un juriste.**
> Version 0.1 — novembre 2026.
> Ce dossier ne constitue pas un avis juridique. Les mentions `[À COMPLÉTER : …]`
> doivent être renseignées avant toute publication, signature ou communication à
> un tiers.

## 1. Objet et périmètre

Aigency est un **CRM interne de suivi de prospection téléphonique**. Il sert à
préparer, exécuter et suivre les appels de prospection, à gérer les prospects,
les rendez-vous, la formation des agents, la messagerie interne et le pilotage
commercial.

Points de périmètre à conserver dans tous les documents :

- **Outil interne.** L'application est réservée aux personnes autorisées par
  Aigency (administration, managers, agents). Elle n'est pas ouverte au public
  et ne permet pas à un prospect de créer un compte ou de commander en ligne.
- **Vente hors outil.** La vente est conclue en dehors de l'application, par un
  contrat signé par le propriétaire. Le CRM ne constitue ni une boutique en
  ligne, ni un service de paiement, ni un espace contractuel client.
- **Pas de CGU/CGV pour l'instant.** Aucune condition générale d'utilisation ou
  de vente n'est rédigée dans ce dossier. Ce point est volontaire : l'outil
  n'est pas proposé au public. Si l'application devenait accessible à des
  clients ou au public, une revue juridique complète serait nécessaire.
- **Marchés : France et Suisse.** Les documents couvrent le RGPD et la loi
  française, ainsi que la nLPD et le droit suisse de la concurrence déloyale
  (UWG) pour la prospection téléphonique.
- **Domaine e-mail à venir.** Le domaine de messagerie sera acheté
  ultérieurement. Les adresses de contact sont donc des champs à compléter.

## 2. Index

| Document | Contenu | Public visé |
| --- | --- | --- |
| [`mentions-legales.md`](./mentions-legales.md) | Éditeur, responsable de publication, hébergeurs, contact, propriété intellectuelle, liens. | Application et documents internes. |
| [`politique-confidentialite.md`](./politique-confidentialite.md) | Données traitées, finalités, bases légales, destinataires, transferts, durées, droits, cookies, sécurité (FR + CH). | Utilisateurs, prospects, candidats. |
| [`dpa.md`](./dpa.md) | Modèle d'accord de sous-traitance (art. 28 RGPD) et annexe des sous-traitants ultérieurs. | Direction, achats, prestataires. |
| [`prospection-telephonique.md`](./prospection-telephonique.md) | Règles FR (Bloctel, horaires, consentement) et CH (nLPD, UWG, Sterneintrag/Robinson), script de refus, liste d'opposition. | Managers, agents, conformité. |
| [`registre-traitements.md`](./registre-traitements.md) | Registre des activités de traitement (art. 30 RGPD) : prospection, CRM, formation, messagerie, recrutement, facturation interne. | Direction, DPO, conformité. |
| `README.md` | Le présent index, le statut et la liste des champs à compléter. | Tous. |

## 3. Statut des documents

| Élément | État |
| --- | --- |
| Rédaction | Faite (version 0.1, brouillon). |
| Identité de l'éditeur | **À compléter** — aucune donnée d'identité n'a été inventée. |
| Coordonnées de contact | **À compléter** — le domaine e-mail n'est pas encore acheté. |
| Hébergeurs et localisations | **À confirmer** — les entités contractantes et régions doivent être vérifiées. |
| Durées de conservation | Proposées et cohérentes entre documents ; **à valider** par le juriste et le métier. |
| Validation juridique | **À faire** — cocher la case après relecture. |
| Signature des DPA prestataires | **À faire** — Railway, Cloudflare, Brevo, Better Stack, R2. |
| Information des personnes | **À faire** — affichage ou remise de la politique de confidentialité. |

Case de validation :

- [ ] Relecture par un juriste compétent en protection des données FR/CH.
- [ ] Validation du responsable de traitement.
- [ ] Date et version figées.

## 4. Identité et champs à compléter

Aucune identité, adresse, numéro d'immatriculation ou coordonnée n'est inventée
dans ce dossier. Les champs ci-dessous doivent être renseignés de manière
cohérente dans **tous** les documents.

### 4.1 Entité

| Champ | Valeur |
| --- | --- |
| Raison sociale exacte | `[À COMPLÉTER : raison sociale]` |
| Nom commercial / marque | Aigency — marque exploitée par `[À COMPLÉTER : entité]` |
| Forme juridique | `[À COMPLÉTER : SAS, SARL, SA, raison individuelle, GmbH, AG…]` |
| Capital social | `[À COMPLÉTER : montant et devise, si applicable]` |
| Siège social | `[À COMPLÉTER : adresse complète]` |
| Pays d'établissement | `[À COMPLÉTER : France / Suisse / autre]` |
| Immatriculation FR | `[À COMPLÉTER : SIREN / SIRET / RCS, si applicable]` |
| Immatriculation CH | `[À COMPLÉTER : IDE / numéro au registre du commerce, si applicable]` |
| TVA | `[À COMPLÉTER : numéro de TVA intracommunautaire ou TVA suisse, si applicable]` |
| Représentant légal | `[À COMPLÉTER : nom, prénom, qualité]` |
| Responsable de publication | `[À COMPLÉTER : nom, prénom, qualité]` |
| Adresse e-mail de contact | `[À COMPLÉTER : adresse@domaine]` — le domaine sera acheté ultérieurement |
| Téléphone | `[À COMPLÉTER : numéro]` |
| Délégué à la protection des données (DPO) | `[À COMPLÉTER : nom et contact, ou « non désigné »]` |
| Représentant UE (art. 27 RGPD) | `[À COMPLÉTER : si le responsable n'est pas établi dans l'UE]` |
| Représentant CH (art. 14 nLPD) | `[À COMPLÉTER : si le responsable n'est pas établi en Suisse]` |
| Assurance responsabilité civile / cyber | `[À COMPLÉTER : assureur, police, plafond]` |

### 4.2 Hébergement et prestataires

| Champ | Valeur |
| --- | --- |
| Entité Railway contractante | `[À COMPLÉTER : Railway Corporation ou entité locale]` |
| Région Railway de l'API et de PostgreSQL | `[À COMPLÉTER : région choisie]` |
| Entité Cloudflare contractante | `[À COMPLÉTER : Cloudflare, Inc. ou entité locale]` |
| Projet Cloudflare Pages | `[À COMPLÉTER : nom du projet]` |
| Juridiction R2 | `[À COMPLÉTER : UE / automatique / autre]` |
| Entité Brevo contractante | `[À COMPLÉTER : Sendinblue SAS ou entité locale]` |
| Entité Better Stack contractante | `[À COMPLÉTER : entité et adresse]` |
| Sauvegarde hors site | `[À COMPLÉTER : fournisseur, région, chiffrement]` |
| Domaine e-mail d'envoi | `[À COMPLÉTER : domaine à acheter]` |

### 4.3 Durées et politiques internes

| Champ | Valeur proposée | À valider |
| --- | --- | --- |
| Durée de conservation des prospects actifs | 3 ans à compter du dernier contact | `[À COMPLÉTER : validation]` |
| Durée de conservation de la liste d'opposition | 3 ans | `[À COMPLÉTER : validation]` |
| Durée de conservation des appels et notes | 3 ans | `[À COMPLÉTER : validation]` |
| Durée de conservation des comptes | Contrat + 12 mois | `[À COMPLÉTER : validation]` |
| Durée de conservation des preuves de formation | Contrat + 3 ans | `[À COMPLÉTER : validation]` |
| Durée de conservation de la messagerie | 3 ans | `[À COMPLÉTER : validation]` |
| Durée de conservation du recrutement | 12 mois | `[À COMPLÉTER : validation]` |
| Durée de conservation de la facturation interne | 10 ans | `[À COMPLÉTER : validation]` |
| Durée de conservation des journaux d'audit | 3 ans | `[À COMPLÉTER : validation]` |
| Durée de conservation des sauvegardes | 14 jours local / 30 jours hors site | `[À COMPLÉTER : validation]` |

## 5. Sous-traitants et prestataires

Liste à maintenir à jour. Les rôles et localisations sont ceux de
l'architecture documentée dans `docs/deployment.md` et `docs/observability.md` ;
ils doivent être confirmés contractuellement.

| Prestataire | Rôle | Données susceptibles d'être traitées | Localisation | Base contractuelle |
| --- | --- | --- | --- | --- |
| **Railway** | Hébergement de l'API Express et de PostgreSQL | Toutes les données de l'application (prospects, appels, comptes, formation, messagerie, recrutement, paiements) | `[À COMPLÉTER : région]` — entité américaine | DPA + clauses contractuelles types |
| **Cloudflare Pages** | Hébergement du front statique, CDN, DNS | Adresse IP, journaux techniques, en-têtes HTTP | Réseau mondial — entité américaine | DPA + clauses contractuelles types / DPF à vérifier |
| **Cloudflare R2** | Stockage objet privé des pièces jointes de messagerie (option) | Fichiers, images, messages vocaux | `[À COMPLÉTER : juridiction]` | DPA + clauses contractuelles types |
| **Brevo** | Envoi des e-mails transactionnels (invitations, réinitialisation, digest) | Adresses e-mail, noms, contenu des messages | France / UE | DPA |
| **Better Stack** | Supervision HTTP, alertes, page de statut | Métadonnées de disponibilité, adresse IP de la sonde, aucune donnée prospect | `[À COMPLÉTER : région]` | DPA |
| **Sauvegarde hors site** | Archive chiffrée de la base | Copie complète chiffrée | `[À COMPLÉTER]` | DPA + chiffrement AES-256 |

> **Règle interne.** Aucun prestataire ne reçoit de données pour son propre
> compte. Toute donnée transmise reste limitée à ce qui est nécessaire à la
> prestation. Aucune donnée n'est vendue, louée ou cédée à des fins de
> prospection tierce.

## 6. Principes de rédaction retenus

1. **Pas d'invention.** Les champs inconnus sont marqués `[À COMPLÉTER : …]`.
2. **Cohérence.** Les mêmes durées, finalités et sous-traitants sont repris dans
   la politique de confidentialité et dans le registre.
3. **Minimisation.** Le registre ne décrit que les données réellement utilisées
   par l'application.
4. **Transparence.** La politique distingue ce qui relève du RGPD (France/UE) et
   de la nLPD (Suisse), sans fusionner artificiellement les deux régimes.
5. **Sobriété.** Aucun cookie publicitaire, aucun traceur tiers, aucune
   mesure d'audience dans l'application à ce jour.
6. **Sécurité dès la conception.** Les mesures décrites correspondent à
   l'implémentation documentée : mots de passe hachés, MFA administrateur,
   séparation des rôles, journal d'audit, chiffrement TLS, sauvegardes
   chiffrées, anonymisation des prospects.

## 7. Ce qui n'est pas couvert

- Conditions générales d'utilisation ou de vente (volontairement absentes).
- Contrats de travail, accords de commissionnement, statuts sociaux.
- Politique de confidentialité destinée à un site public de vente.
- Obligations fiscales, comptables et sociales autres que la conservation des
  pièces de facturation.
- Réglementation sectorielle spécifique (santé, finance, assurance) : à ajouter
  si l'activité évolue.
- Transferts de données vers des pays non couverts par une décision
  d'adéquation : une analyse au cas par cas reste nécessaire.

## 8. Maintenance

| Fréquence | Action | Responsable |
| --- | --- | --- |
| À chaque nouveau prestataire | Mettre à jour la liste, signer le DPA, compléter le registre | Direction |
| À chaque nouvelle fonctionnalité traitant des données | Mettre à jour la politique et le registre | Direction / conformité |
| Annuelle | Revue complète des documents et des durées | Direction / juriste |
| À chaque violation de données | Documenter l'incident, notifier si nécessaire | Direction / DPO |
| À chaque changement d'hébergeur ou de région | Vérifier les transferts et les clauses contractuelles | Direction |

## 9. Contacts internes

| Rôle | Nom | Contact |
| --- | --- | --- |
| Responsable de traitement | `[À COMPLÉTER]` | `[À COMPLÉTER]` |
| Référent protection des données | `[À COMPLÉTER]` | `[À COMPLÉTER]` |
| Référent sécurité | `[À COMPLÉTER]` | `[À COMPLÉTER]` |
| Référent prospection / conformité téléphonique | `[À COMPLÉTER]` | `[À COMPLÉTER]` |

---

**Rappel : brouillon à faire valider par un juriste avant toute utilisation
externe.**
