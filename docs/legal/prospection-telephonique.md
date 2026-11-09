# Prospection téléphonique — règles FR et CH

> **BROUILLON — à faire valider par un juriste.**
> Version 0.1 — novembre 2026.
> Ce document est un guide opérationnel interne. Il ne remplace ni la loi, ni
> l'avis d'un juriste. Les mentions `[À COMPLÉTER : …]` doivent être
> renseignées et les points signalés « à vérifier » confirmés avant campagne.

## 1. Objet

Fixer les règles que les agents et les managers appliquent avant, pendant et
après un appel de prospection téléphonique, pour les marchés **France** et
**Suisse**.

L'objectif est double :

- respecter les droits des personnes et les règles de prospection ;
- protéger Aigency contre les sanctions, les plaintes et les atteintes à sa
  réputation.

Les règles s'appliquent à tous les appels sortants réalisés depuis le CRM,
quel que soit le canal de collecte du numéro (import, Google Maps, formulaire,
recommandation, salon, etc.).

## 2. Distinguer B2B et B2C

| Critère | B2B | B2C |
| --- | --- | --- |
| Personne appelée | Professionnel dans le cadre de son activité | Consommateur ou particulier |
| Numéro | Ligne professionnelle | Ligne personnelle |
| Données | Coordonnées professionnelles | Coordonnées personnelles |
| Risque | Modéré | Élevé |
| France | Pas de Bloctel ; règles RGPD et opposition | Bloctel obligatoire ; horaires légaux ; consentement selon le cas |
| Suisse | nLPD + UWG ; opt-out | nLPD + UWG ; consentement pour la publicité de masse ; Sterneintrag/Robinson |

**En cas de doute, traiter l'appel comme du B2C** et appliquer les règles les
plus protectrices. Un numéro de mobile peut être professionnel ou personnel :
le contexte de collecte et la fiche prospect doivent permettre de le
déterminer. Si ce n'est pas le cas, demander confirmation au début de l'appel
ou renoncer.

## 3. France

### 3.1 Bloctel — obligation préalable

La prospection téléphonique auprès d'un **consommateur** est subordonnée à la
consultation préalable de la liste d'opposition **Bloctel**.

| Point | Règle |
| --- | --- |
| Base légale | Article L223-1 du Code de la consommation ; loi n° 2014-344 du 17 mars 2014. |
| Champ | Consommateurs inscrits sur Bloctel. |
| Obligation | Consulter Bloctel **avant** tout appel de prospection B2C. |
| Moment | Avant chaque campagne et, en pratique, avant chaque appel si le numéro n'a pas été vérifié récemment. |
| Preuve | Conserver la date, l'heure, le numéro consulté et le résultat de la consultation. |
| Durée de conservation de la preuve | `[À COMPLÉTER : 3 ans recommandé, à confirmer]` |
| Inscription du consommateur | Gratuite, sur `https://www.bloctel.gouv.fr`. |
| Exception | Consentement préalable, relation contractuelle existante (sauf opposition), demande du consommateur, etc. Les exceptions doivent être documentées. |

**Procédure interne :**

1. Extraire la liste des numéros de la campagne.
2. Interroger Bloctel pour chaque numéro B2C.
3. Exclure les numéros inscrits, sauf exception documentée.
4. Conserver la preuve de consultation (fichier horodaté, capture ou export).
5. Archiver la preuve avec la campagne.
6. Vérifier à nouveau avant toute nouvelle campagne.

Un numéro inscrit sur Bloctel **ne doit pas être appelé**, même s'il figure
déjà dans le CRM. L'opposition interne (DNC) et Bloctel se cumulent : le plus
protecteur s'applique.

### 3.2 Horaires autorisés

Pour la prospection téléphonique auprès des consommateurs, les appels sont
interdits en dehors des plages suivantes :

- **10 h – 13 h** ;
- **14 h – 20 h** ;
- **jours ouvrés** (du lundi au vendredi, hors jours fériés).

La rédaction exacte de l'article L221-29 du Code de la consommation et son
articulation avec les jours ouvrables doivent être confirmées par le juriste.
**Politique interne Aigency : aucun appel B2C le samedi, le dimanche, les jours
fériés, avant 10 h ou après 20 h, et aucune pause déjeuner entre 13 h et
14 h.** En cas de doute, ne pas appeler.

Les appels B2B ne sont pas soumis à ces horaires légaux, mais respectent les
horaires de bureau et les règles de courtoisie (voir § 8).

### 3.3 Consentement et exceptions

| Situation | Appel possible ? | Preuve à conserver |
| --- | --- | --- |
| Consommateur inscrit sur Bloctel, sans exception | **Non** | Date et résultat de la consultation Bloctel |
| Consommateur ayant donné son consentement préalable | Oui, si le consentement est documenté | Date, support, formulation, preuve |
| Relation contractuelle existante, sans opposition | Oui, si le message porte sur des produits ou services analogues | Contrat, date, absence d'opposition |
| Demande expresse du consommateur | Oui | Trace de la demande |
| Numéro professionnel | Oui, dans le cadre B2B | Source et contexte professionnel |
| Personne ayant déjà demandé à ne plus être appelée | **Non** | Liste d'opposition interne |

Le consentement doit être **libre, spécifique, éclairé et univoque**. Une case
précochée, une mention cachée ou un silence ne valent pas consentement.

### 3.4 Sanctions et contrôles

Le non-respect de Bloctel et des règles de prospection peut entraîner :

- des sanctions administratives et pénales ;
- une amende pouvant atteindre **375 000 € pour une personne morale**
  (montant à vérifier et à actualiser) ;
- des demandes de dommages et intérêts ;
- un contrôle de la DGCCRF ;
- une atteinte à la réputation.

Les agents ne doivent jamais contourner la liste, falsifier une preuve ou
appeler un numéro exclu « pour vérifier ».

## 4. Suisse

### 4.1 nLPD

La loi fédérale sur la protection des données (nLPD, RS 235.1), entrée en
vigueur le 1er septembre 2023, s'applique aux traitements qui produisent des
effets en Suisse, même si le responsable est établi à l'étranger.

Principes applicables à la prospection :

| Principe | Application |
| --- | --- |
| Licéité | Disposer d'une justification : consentement, intérêt privé prépondérant, obligation légale, contrat. |
| Bonne foi | Ne pas tromper la personne sur l'identité de l'appelant ou l'objet de l'appel. |
| Proportionnalité | Ne collecter que les données nécessaires à la prospection. |
| Finalité | Utiliser les données pour la prospection annoncée, pas pour un usage incompatible. |
| Exactitude | Mettre à jour les coordonnées et les oppositions. |
| Sécurité | Protéger les données contre les accès non autorisés (art. 8 nLPD). |
| Transparence | Informer la personne de l'identité du responsable et de la finalité. |
| Privacy by design | Limiter les données et les accès dès la conception. |

### 4.2 UWG — publicité téléphonique

L'article 3 al. 1 let. b de la loi contre la concurrence déloyale (UWG,
RS 241) qualifie de déloyal le fait de recourir à des procédés de **publicité
de masse** par téléphone **sans le consentement préalable** de la personne
concernée.

En pratique :

- pour une campagne de prospection téléphonique B2C, obtenir un **consentement
  préalable documenté** ou pouvoir démontrer qu'il n'y a pas de publicité de
  masse ;
- ne pas appeler les numéros marqués d'une **étoile** dans l'annuaire
  (Sterneintrag) ;
- respecter la **liste Robinson** du marketing direct suisse ;
- en cas de doute sur la qualification de « publicité de masse », considérer
  l'appel comme soumis à consentement.

Le consentement peut être recueilli par formulaire, case à cocher, inscription
à une liste d'intérêt ou demande de rappel. Il doit être conservé et pouvoir
être retiré facilement.

### 4.3 Sterneintrag

Le **Sterneintrag** est l'étoile placée devant un numéro dans l'annuaire
téléphonique suisse pour signaler que la personne ne souhaite pas recevoir de
publicité téléphonique.

| Point | Règle |
| --- | --- |
| Signification | Le titulaire du numéro refuse la publicité par téléphone. |
| Obligation | Ne pas appeler un numéro étoilé. |
| Vérification | Vérifier l'annuaire ou la base de numéros avant la campagne. |
| Preuve | Conserver la date et le résultat de la vérification. |
| Exception | Aucune exception commerciale ; seule une demande expresse de la personne peut justifier un appel, et elle doit être documentée. |

### 4.4 Liste Robinson

La **liste Robinson** est tenue par l'association suisse du marketing direct.
Elle permet aux personnes de refuser la publicité ciblée.

| Point | Règle |
| --- | --- |
| Nature | Mesure d'autorégulation, pas une loi. |
| Obligation | La consulter avant une campagne de marketing direct. |
| Effet | Ne pas contacter les personnes inscrites. |
| Limite | L'inscription ne remplace pas le consentement requis par l'UWG. |
| Preuve | Conserver la date et le résultat de la consultation. |

### 4.5 Opt-out immédiat

En Suisse comme en France, toute personne peut demander à ne plus être
appelée. La demande doit être traitée **immédiatement** :

1. arrêter l'appel en cours ;
2. noter l'opposition dans le CRM (indicateur DNC) ;
3. confirmer oralement que l'opposition est enregistrée ;
4. ajouter le numéro à la liste d'opposition interne ;
5. ne plus jamais appeler ce numéro, sauf demande expresse ultérieure de la
   personne.

Aucune justification ne doit être demandée. Aucune tentative de rétention ne
doit être faite.

### 4.6 Sanctions

- La nLPD prévoit des amendes pouvant atteindre **CHF 250 000** pour les
  personnes physiques (art. 60 et suivants), ainsi que des actions civiles.
- L'UWG prévoit des actions civiles et des sanctions pénales pour concurrence
  déloyale.
- Les autorités compétentes sont le **PFPDT** pour la protection des données
  et les **tribunaux civils et pénaux cantonaux** pour l'UWG. La Commission de
  la concurrence (COMCO) intervient sur le droit des cartels, pas sur l'UWG.
- Les montants et procédures doivent être vérifiés avec le juriste.

## 5. Règles communes à tous les appels

### 5.1 Avant l'appel

- Vérifier que le numéro n'est pas sur la liste d'opposition interne.
- Vérifier Bloctel (B2C France) ou Sterneintrag/Robinson (Suisse).
- Vérifier que l'appel est dans les horaires autorisés.
- Vérifier la source du numéro et le contexte (B2B/B2C).
- Préparer l'argumentaire et le script de refus.
- Vérifier que l'agent est certifié pour le phoning.

### 5.2 Pendant l'appel

- S'identifier : prénom, nom, société Aigency.
- Indiquer l'objet de l'appel de manière claire.
- Ne pas masquer l'identité de l'appelant ni le numéro.
- Ne pas utiliser de manœuvre trompeuse, de fausse promesse ou de pression.
- Laisser la personne parler et respecter un refus immédiat.
- Ne pas enregistrer l'appel sans consentement (aucun enregistrement n'est
  réalisé par l'outil).
- Ne pas collecter de données sensibles.
- En cas de refus, appliquer le script de refus (§ 6.2).

### 5.3 Après l'appel

- Consigner le résultat, la durée et les notes utiles.
- Enregistrer immédiatement toute opposition.
- Mettre à jour la prochaine étape.
- Ne pas rappeler un numéro opposé.
- Signaler au manager toute situation ambiguë.

## 6. Scripts

### 6.1 Ouverture

> « Bonjour, je suis `[prénom nom]` d'Aigency. Je vous appelle au sujet de
> `[objet précis]`. Avez-vous quelques instants pour en parler ? »

Si la personne demande comment ses coordonnées ont été obtenues :

> « Vos coordonnées professionnelles proviennent de `[source : annuaire, site
> web, import, recommandation]`. Si vous le souhaitez, je peux vous expliquer
> comment les faire supprimer. »

Ne jamais inventer une source. Si la source n'est pas connue, le dire et
proposer de vérifier.

### 6.2 Script de refus et d'opposition

À utiliser dès que la personne exprime un refus, une gêne ou une demande de
ne plus être contactée.

> « Je comprends. Je note votre refus et je ne vous appellerai plus. Pouvez-vous
> me confirmer que vous ne souhaitez plus être contacté par téléphone par
> Aigency ? »

Après confirmation :

> « C'est noté. Votre numéro est ajouté à notre liste d'opposition. Vous ne
> recevrez plus d'appel de notre part. Si vous changez d'avis, vous pourrez
> nous contacter à `[adresse e-mail]`. Bonne journée. »

Règles :

- ne pas demander la raison du refus ;
- ne pas proposer une autre offre pour contourner le refus ;
- ne pas promettre un rappel « plus tard » ;
- ne pas raccrocher brutalement ;
- enregistrer l'opposition **pendant ou immédiatement après** l'appel.

### 6.3 Personne déjà inscrite sur une liste d'opposition

> « Je constate que vous êtes inscrit sur une liste d'opposition. Je vous
> présente mes excuses pour ce dérangement. Je ne vous appellerai plus et je
> vérifie que votre numéro est bien exclu de nos campagnes. »

Enregistrer l'appel comme « opposition » et vérifier la source de l'erreur
(numéro non consulté, liste obsolète, import). Le manager est informé.

### 6.4 Mauvais numéro ou mauvais interlocuteur

> « Je suis désolé de vous avoir dérangé. Je ne vous appellerai plus. Bonne
> journée. »

Ne pas demander le nom, l'adresse ou d'autres données. Si le numéro est
manifestement erroné, le marquer comme invalide et ne pas le réutiliser.

### 6.5 Personne qui demande des informations sur ses données

> « Vous pouvez exercer vos droits d'accès, de rectification ou d'effacement
> en écrivant à `[adresse e-mail dédiée]`. Je peux vous transmettre cette
> adresse par écrit si vous le souhaitez. »

Ne pas tenter de traiter la demande de droits au téléphone au-delà de
l'orientation. Transmettre au référent protection des données.

## 7. Liste d'opposition interne

### 7.1 Principe

Toute opposition, quel que soit le canal (téléphone, e-mail, courrier, message,
formulaire), est enregistrée dans une **liste d'opposition centralisée**.

L'opposition est **globale** : elle s'applique à toutes les campagnes, tous les
agents, tous les pays et tous les canaux de prospection téléphonique.

### 7.2 Données à conserver

| Champ | Contenu |
| --- | --- |
| Numéro | Numéro de téléphone (ou empreinte si le numéro ne peut pas être conservé) |
| Date et heure | Date de l'opposition |
| Canal | Téléphone, e-mail, courrier, message, formulaire |
| Source | Campagne, agent, import, site web |
| Motif | `[À COMPLÉTER : facultatif, ne pas forcer la personne à le donner]` |
| Preuve | Référence de l'appel, copie du message, note |
| Pays | FR / CH / autre |
| Statut | Actif / levé sur demande expresse |

### 7.3 Conservation

- Durée proposée : **3 ans** à compter de l'opposition.
- L'opposition peut être conservée plus longtemps si nécessaire pour se
  défendre contre un contentieux.
- La conservation minimale du numéro (ou d'une empreinte) est justifiée par
  l'obligation de respecter l'opposition (art. 21.3 RGPD ; art. 31 nLPD).
- **Ne pas supprimer l'opposition lors de l'anonymisation d'un prospect** :
  l'anonymisation efface les coordonnées de la fiche, mais la liste
  d'opposition doit conserver le numéro ou une empreinte pour bloquer les
  futurs appels. Cette liste est séparée et son accès est restreint.

### 7.4 Utilisation

- Vérification automatique ou manuelle avant chaque campagne.
- Blocage dur : un numéro opposé ne peut pas être appelé, même par un autre
  agent.
- Export CSV pour la conformité et les contrôles.
- Journalisation de chaque ajout, modification ou suppression.
- Revue trimestrielle des doublons et des numéros invalides.

### 7.5 Levée de l'opposition

Une opposition ne peut être levée que sur **demande expresse de la personne**,
documentée (e-mail, courrier, formulaire). Un agent ne peut pas lever une
opposition de sa propre initiative.

## 8. Appels B2B

Les appels B2B ne sont pas soumis à Bloctel ni aux horaires légaux B2C, mais
restent soumis au RGPD, à la nLPD et aux règles de courtoisie.

| Règle | Application |
| --- | --- |
| Identification | Donner son nom, sa société et l'objet de l'appel. |
| Source | Pouvoir indiquer d'où vient le numéro professionnel. |
| Horaires | Appeler pendant les heures de bureau : `[À COMPLÉTER : ex. 9 h–12 h et 14 h–18 h]`. |
| Opposition | Respecter immédiatement toute demande de ne plus être appelé. |
| Pertinence | Contacter la personne en lien avec son activité professionnelle. |
| Données | Ne pas collecter de données personnelles inutiles. |
| Preuve | Conserver la source et l'opposition. |

Un professionnel peut être appelé sur sa ligne professionnelle pour un sujet
en lien avec son activité. Si la ligne est manifestement personnelle, appliquer
les règles B2C.

## 9. Bonnes pratiques

1. **Préparer l'appel** : connaître la fiche, la source et l'objectif.
2. **Être bref et clair** : annoncer l'objet en moins de trente secondes.
3. **Écouter** : ne pas réciter un script sans tenir compte des réponses.
4. **Respecter le non** : un refus est définitif pour la campagne et pour les
   suivantes.
5. **Ne pas insister** : deux tentatives maximum sur un même numéro, à des
   moments différents, sauf demande de rappel.
6. **Ne pas laisser de message vocal** sans autorisation ou sans cadre clair.
7. **Ne pas appeler depuis un numéro masqué**.
8. **Ne pas enregistrer** l'appel sans consentement.
9. **Ne pas prendre de notes sensibles** dans les champs libres.
10. **Signaler** les numéros étoilés, Bloctel ou opposés rencontrés par erreur.

## 10. Journalisation et preuve

### 10.1 Données à journaliser

| Élément | Pourquoi |
| --- | --- |
| Date et heure de l'appel | Vérifier les horaires |
| Numéro appelé | Vérifier l'opposition et la traçabilité |
| Agent | Responsabilité |
| Campagne | Contexte |
| Résultat | Suivi commercial |
| Opposition | Preuve du respect du refus |
| Source du numéro | Licéité de la collecte |
| Vérification Bloctel / Sterneintrag / Robinson | Preuve de la consultation |
| Durée de l'appel | Analyse et preuve |
| Notes | Suivi, sans données sensibles |

### 10.2 Conservation

- Appels et notes : **3 ans** (à valider).
- Preuves de consultation Bloctel/Robinson : **3 ans** (à valider).
- Liste d'opposition : **3 ans** à compter de l'opposition (à valider).
- Journaux d'audit : **3 ans**.

### 10.3 Accès

Les journaux sont accessibles :

- aux administrateurs et au référent conformité ;
- aux managers, pour leur équipe ;
- aux agents, pour leurs propres appels ;
- aux autorités, sur demande légale.

Tout export est journalisé.

## 11. Checklist avant une campagne

- [ ] Définir le marché (FR / CH) et le public (B2B / B2C).
- [ ] Vérifier la source des numéros et la base légale.
- [ ] Pour la France B2C : consulter Bloctel et conserver la preuve.
- [ ] Pour la Suisse : vérifier Sterneintrag et la liste Robinson.
- [ ] Exclure les numéros de la liste d'opposition interne.
- [ ] Vérifier les horaires autorisés.
- [ ] Vérifier que les agents sont certifiés et briefés.
- [ ] Vérifier que le script d'ouverture et le script de refus sont à jour.
- [ ] Prévoir la journalisation et l'export des preuves.
- [ ] Faire valider la campagne par le manager.
- [ ] Après la campagne : mettre à jour les oppositions, archiver les preuves,
      analyser les incidents.

## 12. Responsabilités

| Rôle | Responsabilité |
| --- | --- |
| Direction | Valider les règles, les durées et les campagnes sensibles. |
| Manager | Vérifier la checklist, briefer les agents, contrôler les preuves. |
| Agent | Appliquer le script, respecter l'opposition, journaliser. |
| Référent conformité | Tenir la liste d'opposition, auditer, former. |
| Référent protection des données | Traiter les demandes de droits et les incidents. |
| Prestataire télécom | `[À COMPLÉTER : aucune responsabilité de prospection à sa charge]` |

## 13. Tableau comparatif FR / CH

| Point | France | Suisse |
| --- | --- | --- |
| Liste d'opposition B2C | Bloctel (obligatoire) | Sterneintrag + Robinson (à respecter) |
| Consentement B2C | Selon le cas ; Bloctel s'applique | Consentement pour la publicité de masse (UWG) |
| Horaires B2C | 10 h–13 h et 14 h–20 h, jours ouvrés | Pas d'horaire légal général ; politique interne |
| B2B | Pas de Bloctel ; RGPD | nLPD + UWG ; opt-out |
| Autorité | CNIL / DGCCRF | PFPDT / tribunaux civils et pénaux |
| Sanctions | Jusqu'à 375 000 € (personne morale, à vérifier) | Jusqu'à CHF 250 000 (personnes physiques, nLPD) + UWG |
| Preuve de consultation | À conserver | À conserver |

## 14. Références

- France : Code de la consommation, art. L221-29 et L223-1 ; loi n° 2014-344
  du 17 mars 2014 ; RGPD, art. 6, 21 et 32 ; recommandations CNIL sur la
  prospection.
- Suisse : nLPD (RS 235.1), art. 6, 8, 14, 25, 31 ; UWG (RS 241), art. 3 al. 1
  let. b ; PFPDT ; Sterneintrag ; liste Robinson.
- Interne : [`politique-confidentialite.md`](./politique-confidentialite.md),
  [`registre-traitements.md`](./registre-traitements.md),
  [`dpa.md`](./dpa.md).

---

**Brouillon à faire valider par un juriste avant application.**
