# Mentions légales — Aigency

> **BROUILLON — à faire valider par un juriste.**
> Version 0.1 — novembre 2026. Les mentions `[À COMPLÉTER : …]` doivent être
> renseignées avant toute publication. Aucune identité, adresse ou coordonnée
> n'a été inventée.

## 1. Objet de l'application

Aigency est une **application interne de gestion de la prospection
téléphonique** : file d'appels, fiches prospects, suivi des appels, pipeline,
formation des agents, messagerie interne et pilotage commercial.

L'application est accessible à un cercle fermé d'utilisateurs autorisés. Elle
ne propose pas de vente en ligne, ne permet pas de conclure un contrat à
distance et n'ouvre pas d'espace client. **La vente est conclue hors outil, par
un contrat signé par le propriétaire.**

Les présentes mentions légales ont pour objet d'identifier l'éditeur et
l'hébergeur de l'application, conformément aux obligations d'information
applicables. Elles ne valent ni conditions générales d'utilisation, ni
conditions générales de vente.

## 2. Éditeur

| Élément | Information |
| --- | --- |
| Raison sociale | `[À COMPLÉTER : raison sociale exacte]` |
| Nom commercial / marque | Aigency |
| Forme juridique | `[À COMPLÉTER : SAS, SARL, SA, raison individuelle, GmbH, AG…]` |
| Capital social | `[À COMPLÉTER : montant et devise, si applicable]` |
| Siège social | `[À COMPLÉTER : numéro, rue, code postal, ville, pays]` |
| Immatriculation FR | `[À COMPLÉTER : SIREN / SIRET / RCS et ville du greffe, si applicable]` |
| Immatriculation CH | `[À COMPLÉTER : IDE et registre du commerce, si applicable]` |
| Numéro de TVA | `[À COMPLÉTER : TVA intracommunautaire ou TVA suisse, si applicable]` |
| Adresse e-mail | `[À COMPLÉTER : adresse@domaine]` — le domaine sera acheté ultérieurement |
| Téléphone | `[À COMPLÉTER : numéro]` |
| Site / application | `[À COMPLÉTER : URL de l'application]` |

> **Note.** La marque Aigency peut être exploitée par une entité différente de
> la raison sociale. La mention « Aigency » ne vaut pas, à elle seule,
> identification de l'éditeur. Le champ « Raison sociale » doit être renseigné
> avec l'entité juridique qui exploite l'application.

## 3. Responsable de publication

| Élément | Information |
| --- | --- |
| Nom et prénom | `[À COMPLÉTER]` |
| Qualité | `[À COMPLÉTER : propriétaire, gérant, président, directeur…]` |
| Adresse de contact | `[À COMPLÉTER : adresse postale ou e-mail]` |
| Téléphone | `[À COMPLÉTER]` |

Le responsable de publication est la personne physique responsable du contenu
diffusé par l'application. Il peut être distinct du représentant légal ; dans
ce cas, le mandat doit être documenté.

## 4. Hébergement

L'application repose sur une architecture séparée : un front statique hébergé
par Cloudflare Pages, une API et une base PostgreSQL hébergées par Railway, un
service d'e-mail transactionnel Brevo, une supervision Better Stack et, en
option, un stockage objet Cloudflare R2 pour les pièces jointes de messagerie.

Conformément aux obligations d'information, les hébergeurs sont identifiés
ci-dessous. Les adresses exactes et les entités contractantes doivent être
confirmées avant publication.

### 4.1 Hébergement du front

| Élément | Information |
| --- | --- |
| Prestataire | Cloudflare, Inc. |
| Service | Cloudflare Pages (front statique), CDN et DNS |
| Adresse | `[À COMPLÉTER : adresse du siège]` |
| Pays | États-Unis |
| Site | `https://www.cloudflare.com` |
| Téléphone | `[À COMPLÉTER : coordonnées de l'entité contractante]` |

### 4.2 Hébergement de l'API et de la base

| Élément | Information |
| --- | --- |
| Prestataire | Railway Corporation |
| Service | Hébergement de l'API Express et de PostgreSQL |
| Adresse | `[À COMPLÉTER : adresse du siège]` |
| Pays | États-Unis |
| Site | `https://railway.com` |
| Téléphone | `[À COMPLÉTER : coordonnées de l'entité contractante]` |

### 4.3 Stockage objet (option)

| Élément | Information |
| --- | --- |
| Prestataire | Cloudflare, Inc. — Cloudflare R2 |
| Service | Stockage privé des pièces jointes de messagerie |
| Adresse | `[À COMPLÉTER : adresse du siège]` |
| Pays | États-Unis |
| Juridiction du bucket | `[À COMPLÉTER : UE / automatique / autre]` |

### 4.4 E-mail transactionnel

| Élément | Information |
| --- | --- |
| Prestataire | Brevo (Sendinblue SAS) |
| Service | Envoi des e-mails transactionnels (invitations, réinitialisation de mot de passe, digest) |
| Adresse | `[À COMPLÉTER : adresse du siège]` |
| Pays | France |
| Site | `https://www.brevo.com` |

### 4.5 Supervision

| Élément | Information |
| --- | --- |
| Prestataire | Better Stack (`[À COMPLÉTER : entité contractante]`) |
| Service | Supervision HTTP, alertes et page de statut |
| Adresse | `[À COMPLÉTER : adresse du siège]` |
| Pays | `[À COMPLÉTER : Tchéquie / autre]` |
| Site | `https://betterstack.com` |

> **Point de vigilance.** Les hébergeurs américains peuvent impliquer un
> transfert de données hors de l'Union européenne et de Suisse. Les garanties
> applicables (clauses contractuelles types, Data Privacy Framework, additive
> suisse) sont décrites dans la politique de confidentialité et doivent être
> vérifiées contractuellement. Voir `politique-confidentialite.md` § 8.

## 5. Contact

| Objet | Contact |
| --- | --- |
| Question générale sur l'application | `[À COMPLÉTER : adresse e-mail]` |
| Exercice des droits sur les données | `[À COMPLÉTER : adresse e-mail dédiée]` |
| Sécurité / incident | `[À COMPLÉTER : adresse e-mail ou numéro]` |
| Courrier postal | `[À COMPLÉTER : adresse du siège]` |

Le domaine de messagerie n'étant pas encore acheté, les adresses ci-dessus
doivent être remplacées par des adresses professionnelles avant toute
communication externe. Il est recommandé de créer des alias distincts
(`contact@`, `privacy@`, `security@`) plutôt qu'une adresse personnelle.

## 6. Propriété intellectuelle

### 6.1 Éléments protégés

L'application, sa structure, son code source, ses interfaces, ses textes, ses
scripts de prospection, ses contenus de formation, sa charte graphique, ses
logos et la marque Aigency sont protégés par le droit de la propriété
intellectuelle.

Sauf mention contraire, ces éléments sont la propriété exclusive de
`[À COMPLÉTER : entité propriétaire]` ou sont exploités par elle avec
l'autorisation de leurs titulaires.

### 6.2 Utilisation autorisée

L'utilisateur autorisé dispose d'un droit d'accès strictement personnel,
limité à ses fonctions et révocable. Il ne peut ni copier, ni reproduire, ni
modifier, ni distribuer, ni revendre, ni décompiler l'application ou ses
contenus, sauf autorisation écrite préalable.

Les comptes sont nominatifs. Le partage d'identifiants, la cession d'accès et
l'extraction massive de données sont interdits.

### 6.3 Logiciels tiers

L'application utilise des composants open source (React, Express, PostgreSQL,
Drizzle, etc.) soumis à leurs licences respectives. Ces licences continuent de
s'appliquer. Aucune clause des présentes mentions ne restreint les droits
accordés par ces licences.

### 6.4 Données des prospects

Les données saisies dans le CRM restent la propriété de l'exploitant de
l'application, dans les limites du droit applicable. Les prospects disposent
des droits décrits dans la politique de confidentialité. Aucune cession de
base de données à un tiers n'est autorisée.

## 7. Données personnelles et cookies

Le traitement des données personnelles est décrit dans la
[`politique-confidentialite.md`](./politique-confidentialite.md). Elle précise
les données collectées, les finalités, les bases légales, les destinataires,
les transferts, les durées de conservation, les droits et les cookies.

Les demandes d'exercice des droits doivent être adressées au contact indiqué
au § 5. Une réponse est apportée dans un délai d'un mois, prolongeable de deux
mois en cas de demande complexe.

## 8. Liens hypertextes

L'application peut contenir des liens vers des sites tiers (par exemple des
sites de prospects, des ressources de formation ou des outils externes). Ces
sites ne sont pas contrôlés par l'éditeur. L'éditeur n'est pas responsable de
leur contenu, de leurs pratiques de confidentialité ou de leur disponibilité.

La mise en place d'un lien vers l'application depuis un site tiers ne vaut pas
autorisation ou approbation de ce site.

## 9. Disponibilité et maintenance

L'application est un outil interne. L'éditeur s'efforce d'en assurer la
disponibilité, sans garantie de service continu. Des interruptions peuvent
survenir pour maintenance, mise à jour, incident ou cas de force majeure.

Aucune obligation de résultat n'est consentie aux utilisateurs. Les conditions
d'utilisation internes, les droits d'accès et les règles de sécurité sont
définies par la direction et rappelées aux utilisateurs lors de leur
onboarding.

## 10. Droit applicable et juridiction

| Élément | Information |
| --- | --- |
| Droit applicable | `[À COMPLÉTER : droit français / droit suisse / autre, selon le siège de l'éditeur]` |
| Juridiction compétente | `[À COMPLÉTER : tribunal du siège de l'éditeur, sous réserve des règles impératives]` |
| Langue de référence | Français |

Les relations avec les prospects et les clients sont régies par les contrats
signés hors outil. Les présentes mentions ne créent aucun droit contractuel
supplémentaire au profit d'un utilisateur ou d'un tiers.

## 11. Signalement d'un contenu ou d'un incident

Pour signaler un contenu illicite, une atteinte à un droit, un incident de
sécurité ou un usage abusif :

- e-mail : `[À COMPLÉTER : adresse de signalement]` ;
- objet recommandé : `[SIGNALEMENT]` ;
- courrier : `[À COMPLÉTER : adresse postale]`.

Les signalements sont traités dans les meilleurs délais. Les incidents de
sécurité sont documentés et, lorsque la réglementation l'exige, notifiés aux
autorités compétentes (CNIL en France, PFPDT en Suisse) et aux personnes
concernées.

## 12. Mise à jour

| Version | Date | Modification |
| --- | --- | --- |
| 0.1 | Novembre 2026 | Création du brouillon. |

Les mentions légales peuvent être modifiées à tout moment. La version en
vigueur est celle accessible dans l'application ou dans le dossier
`docs/legal`. Les utilisateurs sont informés des changements substantiels.

---

**Brouillon à faire valider par un juriste avant publication.**
