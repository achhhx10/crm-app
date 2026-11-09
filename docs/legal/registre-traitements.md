# Registre des activités de traitement

> **BROUILLON — à faire valider par un juriste.**
> Version 0.1 — novembre 2026.
> Registre établi en application de l'article 30 du RGPD et de l'article 12
> nLPD (documentation). Les mentions `[À COMPLÉTER : …]` doivent être
> renseignées. Les durées et bases légales doivent être validées.

## 1. Responsable de traitement

| Élément | Information |
| --- | --- |
| Responsable | `[À COMPLÉTER : raison sociale]` |
| Marque | Aigency |
| Siège | `[À COMPLÉTER : adresse]` |
| Représentant légal | `[À COMPLÉTER : nom, prénom, qualité]` |
| Contact protection des données | `[À COMPLÉTER : e-mail, téléphone]` |
| DPO | `[À COMPLÉTER : nom et contact, ou « non désigné »]` |
| Représentant UE (art. 27 RGPD) | `[À COMPLÉTER : si applicable]` |
| Représentant CH (art. 14 nLPD) | `[À COMPLÉTER : si applicable]` |
| Version du registre | 0.1 |
| Date de dernière mise à jour | Novembre 2026 |
| Prochaine revue | `[À COMPLÉTER : novembre 2027]` |

## 2. Vue d'ensemble

| N° | Traitement | Finalité principale | Base légale principale | Durée clé |
| --- | --- | --- | --- | --- |
| T01 | Prospection téléphonique et CRM (gestion des prospects) | Prospecter, qualifier, suivre | Intérêt légitime / consentement B2C | 3 ans après dernier contact |
| T02 | Gestion des comptes et des accès | Sécuriser l'accès, administrer | Contrat / intérêt légitime / obligation légale | Contrat + 12 mois |
| T03 | Formation et certification | Former, certifier, tracer | Contrat / intérêt légitime | Contrat + 3 ans |
| T04 | Messagerie interne | Collaborer, modérer | Contrat / intérêt légitime | 3 ans |
| T05 | Recrutement | Traiter les candidatures | Mesures précontractuelles / consentement | 12 mois |
| T06 | Facturation interne, encaissements et commissions | Suivre les paiements | Obligation légale / contrat | 10 ans |
| T07 | Sécurité, journalisation et audit | Prévenir les abus, investiguer | Intérêt légitime / obligation légale | 12 mois à 3 ans |
| T08 | Sauvegardes et continuité | Restaurer après incident | Intérêt légitime / obligation de sécurité | 14 / 30 jours |

## 3. Fiches détaillées

### T01 — Prospection téléphonique et CRM (gestion des prospects)

| Rubrique | Description |
| --- | --- |
| **Finalité** | Gérer la relation prospect (CRM) : constituer et qualifier une base de prospects ; organiser la prospection téléphonique ; enregistrer les appels, rendez-vous et suites ; suivre le pipeline ; gérer les oppositions. |
| **Base légale (RGPD)** | Intérêt légitime (art. 6.1.f) pour la prospection B2B ; consentement (art. 6.1.a) pour la prospection B2C lorsque requis ; mesures précontractuelles ou contrat (art. 6.1.b) lorsqu'un contrat est signé ; obligation légale (art. 6.1.c) pour les pièces comptables. |
| **Base légale (nLPD)** | Intérêt privé prépondérant (art. 31 al. 1) ; consentement ; exécution du contrat ; obligation légale. |
| **Personnes concernées** | Prospects et contacts professionnels ; consommateurs appelés ; personnes citées dans les notes ; interlocuteurs des rendez-vous. |
| **Catégories de données** | Raison sociale, nom du contact, fonction, téléphone, e-mail, ville, pays, activité, site web, note et nombre d'avis Google, source, langue, étape du pipeline, notes, objections, appels (date, durée, résultat), rendez-vous, affaires, devis, probabilité, agent affecté, historique d'affectation, indicateur DNC et motif. |
| **Données sensibles** | Aucune par conception. Interdiction de saisir des données de santé, biométriques, politiques, religieuses ou syndicales dans les champs libres. |
| **Destinataires internes** | Administrateurs (tout), managers (équipe et pays), agents (portefeuille affecté), support technique (accès limité et journalisé). |
| **Destinataires externes** | Railway (hébergement), Cloudflare (front), Brevo (e-mails), Better Stack (supervision), sauvegarde hors site. Aucune vente ni cession. |
| **Transferts hors UE/CH** | Railway (États-Unis) et Cloudflare (États-Unis) : clauses contractuelles types + additif suisse ; TIA. Voir § 5. |
| **Durée de conservation** | Prospects actifs : 3 ans à compter du dernier contact. Appels, notes, rendez-vous : 3 ans. Liste d'opposition : 3 ans à compter de l'opposition. Affaires et pièces comptables : 10 ans. Puis anonymisation ou suppression. |
| **Mesures de sécurité** | Contrôle d'accès par rôle, journalisation des exports et anonymisations, chiffrement TLS, sauvegardes chiffrées, limitation de débit, procédure d'anonymisation, blocage DNC. |
| **Observations** | La vente est conclue hors outil. Le CRM ne contient pas de contrat signé électroniquement. La prospection B2C est soumise à Bloctel (FR) et aux règles UWG/Sterneintrag/Robinson (CH). La file d'appels hors ligne stocke temporairement des données dans le navigateur ; une procédure de synchronisation et de nettoyage est appliquée. |

### T02 — Gestion des comptes et des accès

| Rubrique | Description |
| --- | --- |
| **Finalité** | Créer, modifier, désactiver et purger les comptes ; authentifier les utilisateurs ; gérer les rôles, équipes, départements et pays ; appliquer la MFA ; journaliser les accès. |
| **Base légale (RGPD)** | Exécution du contrat de travail ou de prestation (art. 6.1.b) ; intérêt légitime pour la sécurité (art. 6.1.f) ; obligation légale le cas échéant (art. 6.1.c). |
| **Base légale (nLPD)** | Exécution du contrat ; intérêt privé prépondérant ; obligation légale. |
| **Personnes concernées** | Administrateurs, managers, agents, personnel de support. |
| **Catégories de données** | Nom, prénom, e-mail professionnel, rôle, équipe, département, pays, préférences, empreinte du mot de passe (bcrypt), secret TOTP chiffré, codes de récupération, jetons de session, dates de connexion, événements d'audit, statut actif/inactif. |
| **Destinataires internes** | Administrateurs, managers pour leur équipe, support technique. |
| **Destinataires externes** | Railway, Cloudflare, Brevo (invitations et réinitialisations), Better Stack (supervision). |
| **Transferts hors UE/CH** | Voir § 5. |
| **Durée de conservation** | Durée du contrat ou de la relation + 12 mois, puis anonymisation ou suppression. Journaux d'audit : 3 ans. Journaux techniques : 12 mois. |
| **Mesures de sécurité** | Mots de passe hachés, MFA TOTP pour les administrateurs, JWT signé avec expiration, révocation de session, séparation des rôles, limitation de débit, journalisation. |
| **Observations** | Les comptes sont nominatifs. Le partage d'identifiants est interdit. La purge d'un compte est une opération administrative tracée. |

### T03 — Formation et certification

| Rubrique | Description |
| --- | --- |
| **Finalité** | Former les agents à la prospection ; suivre la progression ; évaluer les quiz, jeux de rôle, décisions et examens ; délivrer, révoquer et tracer les certifications ; garantir la qualité du service. |
| **Base légale (RGPD)** | Exécution du contrat (art. 6.1.b) ; intérêt légitime pour la qualité et la conformité (art. 6.1.f) ; consentement pour les contenus librement soumis le cas échéant (art. 6.1.a). |
| **Base légale (nLPD)** | Exécution du contrat ; intérêt privé prépondérant ; consentement. |
| **Personnes concernées** | Agents en formation, managers évaluateurs, administrateurs formateurs. |
| **Catégories de données** | Progression par module et leçon, réponses aux quiz, réponses ouvertes, décisions, simulations, examens, résultats, dates, durée, nombre de tentatives, jeux de rôle (texte, audio le cas échéant), certifications (source, statut, date, auteur), langue, notes du formateur. |
| **Destinataires internes** | Administrateurs, managers, formateurs, agent concerné. |
| **Destinataires externes** | Railway, Cloudflare, sauvegarde. |
| **Transferts hors UE/CH** | Voir § 5. |
| **Durée de conservation** | Durée du contrat + 3 ans pour les preuves de certification ; les copies de travail peuvent être supprimées plus tôt. |
| **Mesures de sécurité** | Accès par rôle, journalisation des décisions de certification, intégrité des résultats, sauvegardes. |
| **Observations** | La certification conditionne l'accès au phoning. Une révocation est un veto immédiat et est tracée. |

### T04 — Messagerie interne

| Rubrique | Description |
| --- | --- |
| **Finalité** | Permettre les échanges entre utilisateurs ; partager des pièces jointes ; modérer les signalements ; conserver l'historique utile au travail. |
| **Base légale (RGPD)** | Exécution du contrat (art. 6.1.b) ; intérêt légitime pour la sécurité et la modération (art. 6.1.f) ; consentement pour les contenus sensibles le cas échéant (art. 6.1.a). |
| **Base légale (nLPD)** | Exécution du contrat ; intérêt privé prépondérant. |
| **Personnes concernées** | Utilisateurs internes ; personnes mentionnées dans les messages ; auteurs de pièces jointes. |
| **Catégories de données** | Messages, brouillons, réactions, réponses, pièces jointes (images, audio, PDF, ZIP, DOCX, XLSX), accusés de lecture, présence, signalements, décisions de modération, horodatages. |
| **Destinataires internes** | Membres du canal, administrateurs, modérateurs, support. |
| **Destinataires externes** | Railway ; Cloudflare R2 si le stockage objet est activé ; sauvegarde. |
| **Transferts hors UE/CH** | Voir § 5. |
| **Durée de conservation** | Messages et pièces jointes : 3 ans. Brouillons inactifs : 30 jours. Pièces jointes orphelines : 24 heures. Signalements traités : 365 jours. |
| **Mesures de sécurité** | Accès par canal, contrôle des pièces jointes, quotas, stockage privé, analyse des types MIME, journalisation des signalements, modération. |
| **Observations** | La messagerie n'est pas un espace public. Les utilisateurs doivent éviter d'y placer des données sensibles. Les signalements sont traités par les administrateurs. |

### T05 — Recrutement

| Rubrique | Description |
| --- | --- |
| **Finalité** | Recevoir et traiter les demandes d'accès ; inviter des candidats ; vérifier les profils ; créer les comptes ; conserver la preuve du consentement ; gérer les refus et expirations. |
| **Base légale (RGPD)** | Mesures précontractuelles (art. 6.1.b) ; consentement pour le formulaire public (art. 6.1.a) ; intérêt légitime pour la gestion des candidatures spontanées (art. 6.1.f). |
| **Base légale (nLPD)** | Mesures précontractuelles ; consentement ; intérêt privé prépondérant. |
| **Personnes concernées** | Candidats, personnes invitées, agents parrainants. |
| **Catégories de données** | Nom, prénom, e-mail, téléphone, ville, message de motivation, source, consentement (date et preuve), statut, note administrative, jetons de confirmation et de mot de passe (hachés), dates. |
| **Destinataires internes** | Administrateurs, recruteurs, managers concernés. |
| **Destinataires externes** | Railway, Brevo (e-mails d'invitation), Cloudflare. |
| **Transferts hors UE/CH** | Voir § 5. |
| **Durée de conservation** | 12 mois à compter de la décision ou du dernier contact, puis suppression ou anonymisation. Les jetons expirent après 7 jours (confirmation) ou 24 heures (mot de passe). |
| **Mesures de sécurité** | Quota de demandes, limitation de débit, jetons hachés, vérification d'e-mail, décision administrative tracée, purge automatique. |
| **Observations** | Le formulaire public recueille un consentement explicite. Les candidats peuvent demander la suppression de leur candidature. |

### T06 — Facturation interne, encaissements et commissions

| Rubrique | Description |
| --- | --- |
| **Finalité** | Suivre les affaires signées hors outil ; enregistrer les encaissements ; vérifier ou rejeter un paiement ; calculer et suivre les commissions internes ; produire les états comptables. |
| **Base légale (RGPD)** | Obligation légale de conservation comptable (art. 6.1.c) ; exécution du contrat (art. 6.1.b) ; intérêt légitime pour le pilotage (art. 6.1.f). |
| **Base légale (nLPD)** | Obligation légale ; exécution du contrat ; intérêt privé prépondérant. |
| **Personnes concernées** | Prospects devenus clients ; utilisateurs bénéficiaires de commissions ; personnes citées dans les notes de paiement. |
| **Catégories de données** | Affaire, contact, montant, devise, méthode de paiement (virement, espèces, carte, autre), référence, date, statut (en attente, vérifié, rejeté), motif de rejet, vérificateur, notes, commission, bénéficiaire. |
| **Données sensibles / bancaires** | Aucune donnée de carte, aucun IBAN complet, aucun mot de passe bancaire. La référence de paiement est un identifiant interne. |
| **Destinataires internes** | Administrateurs, direction, expert-comptable. |
| **Destinataires externes** | Railway, sauvegarde, expert-comptable le cas échéant. |
| **Transferts hors UE/CH** | Voir § 5. |
| **Durée de conservation** | 10 ans à compter de la clôture de l'exercice, conformément aux obligations comptables (à confirmer selon le pays). |
| **Mesures de sécurité** | Accès administrateur, journalisation des vérifications et rejets, sauvegardes chiffrées, séparation des rôles. |
| **Observations** | La vente est conclue hors outil. Le CRM ne stocke pas le contrat signé, mais peut en référencer l'existence et le montant. |

### T07 — Sécurité, journalisation et audit

| Rubrique | Description |
| --- | --- |
| **Finalité** | Détecter et prévenir les accès non autorisés, les abus et les incidents ; investiguer ; produire des preuves ; répondre aux demandes des autorités. |
| **Base légale (RGPD)** | Intérêt légitime pour la sécurité (art. 6.1.f) ; obligation légale le cas échéant (art. 6.1.c). |
| **Base légale (nLPD)** | Intérêt privé prépondérant ; obligation légale. |
| **Personnes concernées** | Utilisateurs, prospects, visiteurs, auteurs d'incidents. |
| **Catégories de données** | Adresse IP, agent utilisateur, route, code de réponse, date et heure, durée, identifiant de session, événements d'authentification, échecs MFA, blocages de débit, actions sensibles (export, anonymisation, certification, modification de rôle), erreurs applicatives. |
| **Destinataires internes** | Administrateurs, référent sécurité, support. |
| **Destinataires externes** | Railway, Better Stack (métadonnées de supervision), sauvegarde. |
| **Transferts hors UE/CH** | Voir § 5. |
| **Durée de conservation** | Journaux techniques : 12 mois. Journal d'audit : 3 ans. Preuves d'incident : durée du contentieux + 5 ans. |
| **Mesures de sécurité** | Journal append-only, horodatage, contrôle d'accès, intégrité, sauvegarde, surveillance des 5xx et des échecs de sauvegarde. |
| **Observations** | Les sondes de santé ne contiennent aucune donnée prospect. Les journaux ne doivent pas contenir de mots de passe, de jetons ou de données sensibles. |

### T08 — Sauvegardes et continuité

| Rubrique | Description |
| --- | --- |
| **Finalité** | Restaurer les données après un incident, une erreur ou un sinistre ; assurer la continuité de l'activité. |
| **Base légale (RGPD)** | Intérêt légitime (art. 6.1.f) ; obligation de sécurité (art. 32). |
| **Base légale (nLPD)** | Intérêt privé prépondérant ; art. 8 nLPD. |
| **Personnes concernées** | Toutes les personnes dont les données figurent dans la base. |
| **Catégories de données** | Copie complète chiffrée de la base : prospects, appels, comptes, formation, messagerie, recrutement, paiements, journaux. |
| **Destinataires internes** | Administrateurs, support technique. |
| **Destinataires externes** | Railway (sauvegarde locale), fournisseur de sauvegarde hors site. |
| **Transferts hors UE/CH** | `[À COMPLÉTER : selon le fournisseur de sauvegarde]`. |
| **Durée de conservation** | 14 jours en local ; 30 jours hors site ; rotation automatique. |
| **Mesures de sécurité** | Chiffrement AES-256, clé conservée hors site, accès restreint, test de restauration, journalisation des exécutions, alerte en cas de sauvegarde manquante ou périmée. |
| **Observations** | Une sauvegarde non configurée est un défaut d'exploitation à corriger. La restauration doit être testée au moins une fois par an. |

## 4. Destinataires et sous-traitants

| Prestataire | Traitements concernés | Rôle | Localisation | Garanties |
| --- | --- | --- | --- | --- |
| Railway | T01–T08 | Hébergement API + PostgreSQL | `[À COMPLÉTER : région]` — États-Unis | DPA, clauses types, TIA |
| Cloudflare Pages | T01–T07 | Front statique, CDN, DNS | Mondial — États-Unis | DPA, clauses types, DPF à vérifier |
| Cloudflare R2 | T04 | Stockage des pièces jointes | `[À COMPLÉTER]` | DPA, clauses types |
| Brevo | T02, T05 | E-mails transactionnels | France / UE | DPA |
| Better Stack | T07 | Supervision | `[À COMPLÉTER]` | DPA |
| Sauvegarde hors site | T08 | Archive chiffrée | `[À COMPLÉTER]` | DPA, AES-256 |

Les contrats et les clauses de flux descendant sont décrits dans
[`dpa.md`](./dpa.md).

## 5. Transferts hors de l'Union européenne et de la Suisse

| Destination | Données | Mécanisme | Analyse |
| --- | --- | --- | --- |
| États-Unis — Railway | Toutes les données applicatives | Clauses contractuelles types (2021/914) + additif suisse | TIA à documenter et à conserver |
| États-Unis — Cloudflare | Journaux, front, pièces jointes R2 | Clauses contractuelles types + additif suisse ; vérifier le DPF | TIA à documenter |
| France — Brevo | E-mails, noms | Pas de transfert hors UE | Adéquation / DPA |
| `[À COMPLÉTER]` — Better Stack | Métadonnées | Clauses types si hors UE | TIA |
| `[À COMPLÉTER]` — sauvegarde | Copie chiffrée | Clauses types + chiffrement | TIA |

Mesures complémentaires : minimisation, chiffrement en transit et au repos,
accès restreint, journalisation, vérification annuelle des localisations.

## 6. Mesures de sécurité communes

| Domaine | Mesures |
| --- | --- |
| Accès | Comptes nominatifs, rôles admin/manager/agent, moindre privilège, revue des accès, révocation immédiate. |
| Authentification | Mots de passe bcrypt, JWT signé, MFA TOTP pour les administrateurs, codes de récupération, limitation des tentatives. |
| Chiffrement | TLS 1.2+, sauvegardes AES-256, secrets hors code, clés en variables d'environnement. |
| Traçabilité | Journal d'audit append-only, journaux techniques, horodatage, exports journalisés. |
| Disponibilité | Sauvegardes 14/30 jours, test de restauration, supervision, alertes. |
| Minimisation | Champs limités, pas de données sensibles, purge et anonymisation. |
| Segmentation | Front Cloudflare, API Railway, base PostgreSQL, stockage privé. |
| Formation | Onboarding sécurité, charte d'accès, sensibilisation à la prospection. |
| Incident | Procédure de détection, qualification, notification 72 h, documentation. |
| Sous-traitants | DPA, clauses de flux descendant, audit annuel, liste à jour. |

## 7. Analyse de risque (synthèse)

| Risque | Probabilité | Impact | Mesures principales |
| --- | --- | --- | --- |
| Accès non autorisé à un compte | Moyenne | Élevé | MFA admin, mots de passe forts, limitation de débit, journalisation |
| Fuite de données par export | Moyenne | Élevé | Exports réservés aux admins, journalisation, sensibilisation |
| Appel à un numéro opposé | Moyenne | Moyen | Bloctel, Sterneintrag/Robinson, DNC, checklist, contrôle manager |
| Perte de données | Faible | Élevé | Sauvegardes chiffrées, test de restauration |
| Indisponibilité d'un prestataire | Faible | Moyen | Supervision, plan de reprise, sauvegardes |
| Transfert illicite hors UE | Faible | Élevé | Clauses types, TIA, minimisation, revue annuelle |
| Conservation excessive | Moyenne | Moyen | Purge, anonymisation, revue des durées |
| Incident chez un sous-traitant | Faible | Élevé | DPA, notification 48 h, audit, assurance |

## 8. Droits des personnes

Les droits et leur mise en œuvre sont décrits dans la
[`politique-confidentialite.md`](./politique-confidentialite.md) § 10. Le
registre renvoie aux procédures suivantes :

| Droit | Procédure | Délai |
| --- | --- | --- |
| Accès | Export JSON complet du prospect, ou copie des données du compte | 1 mois |
| Rectification | Modification dans l'interface ou demande écrite | 1 mois |
| Effacement | Anonymisation transactionnelle du prospect, purge du compte | 1 mois |
| Limitation | Gel du traitement, marquage interne | 1 mois |
| Opposition | DNC immédiat, arrêt de la prospection | Immédiat |
| Portabilité | Export JSON/CSV | 1 mois |
| Réclamation | Orientation vers la CNIL ou le PFPDT | Sans délai |

## 9. Historique des mises à jour

| Version | Date | Auteur | Modification |
| --- | --- | --- | --- |
| 0.1 | Novembre 2026 | `[À COMPLÉTER]` | Création du registre. |
|  |  |  |  |

## 10. Validation

| Rôle | Nom | Date | Signature |
| --- | --- | --- | --- |
| Responsable de traitement | `[À COMPLÉTER]` | `[À COMPLÉTER]` | |
| DPO / référent | `[À COMPLÉTER]` | `[À COMPLÉTER]` | |
| Juriste | `[À COMPLÉTER]` | `[À COMPLÉTER]` | |

---

**Brouillon à faire valider par un juriste.**
