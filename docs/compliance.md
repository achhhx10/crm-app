# Conformité par prospect (RGPD / revDSG)

Deux opérations réservées à l'administrateur, montées sous
`/api/admin/compliance` par `server/routes/compliance.ts` :

| Route | Effet |
| --- | --- |
| `GET /contacts/:id/export` | Export JSON complet, attaché (`prospect-<id>-rgpd.json`), audité. |
| `POST /contacts/:id/anonymize` | Effacement irréversible des données personnelles. |

L'export CSV d'opt-out existant (`/admin/compliance/optouts.csv`, dans
`routes/quality.ts`) reste inchangé.

## Export

`buildContactExport` renvoie `formatVersion`, `exportedAt`, `contactId`,
`contact` et quatorze sections : appels, sessions, deals, devis, notes,
assignations, historique de stage, rendez-vous, parrainages, file, événements,
alertes, demandes admin et journal d'audit. `counts` est dérivé des tableaux
réellement renvoyés.

- Jamais de `users.password`, jamais d'autre prospect.
- La réponse porte `Cache-Control: no-store`.
- Chaque export écrit une ligne d'audit `export_contact` (format + sections +
  compteurs, jamais le payload).

## Anonymisation

`POST` exige `{ "confirm": true, "reason": "5 à 300 caractères" }`.
Codes : 400 payload invalide, 404 inconnu, 409 prospect fusionné (anonymiser le
survivant), 200 succès — y compris pour une seconde demande (idempotence par
`contacts.anonymized_at`).

Dans une seule transaction :

- le contact devient `Prospect anonymisé #<id>`, toutes les coordonnées et le
  texte libre sont mis à NULL, `has_site='non'`, `source='anonymized'`,
  `dnc=1`, `dnc_reason='anonymisation'`, archivé et daté ;
- les notes/relances des appels et sessions, notes internes, adresses et notes
  de rendez-vous, identités des parrainages, libellés de devis, résumés
  d'événements/alertes et messages de demandes admin sont effacés ;
- les fiches de file passent en `skipped` et les claims actifs sont libérés
  (`release_reason='anonymized'`).

Sont **conservés** : deals et montants, affectations, historique de stage,
résultats/dates/durées d'appel, et le journal d'audit (append-only).

L'audit `anonymize` ne contient que des noms de champs et des compteurs :
`{ anonymizedAt, reason, fields, counts }`. Aucune valeur d'origine n'y est
recopiée, sans quoi l'effacement serait annulé par le journal lui-même.

## Anonymisation d'un compte commercial

Deux gestes distincts, à ne pas confondre :

- **Supprimer** (`POST /api/auth/users/:id/purge`) : la ligne `users` disparaît.
  Le trigger `users_snapshot_attribution` fige alors le **nom réel** dans les
  artefacts (notes, appels, rendez-vous, étapes, journal). C'est adapté à un
  compte créé par erreur, pas à une demande d'effacement.
- **Anonymiser** (`POST /api/auth/users/:id/anonymize`, admin uniquement) :
  la personne est effacée, **le travail reste**. Le compte devient
  `Compte supprimé #<id>` : nom, e-mail et mot de passe remplacés, sessions
  révoquées (`token_version + 1`), compte désactivé, équipe et département
  retirés. Les notes sur les prospects, appels, rendez-vous, changements
  d'étape et affaires sont conservés et rattachés au pseudonyme ; les colonnes
  « snapshot » qui portaient le nom réel (`author_name`, `user_name`,
  `changed_by_name`, `actor_name`) sont réécrites avec le pseudonyme.
  L'entrée d'audit `anonymize` ne contient aucune donnée personnelle
  (`{ erased: true, pseudonym, counts }`).

Refus dans les deux cas : son propre compte, un compte admin, et un compte qui
détient encore des prospects actifs (409) — désactiver d'abord, la règle R5
libère le portefeuille, puis anonymiser.

## Migration

`0012_contact_anonymization.sql` est additive : `contacts.anonymized_at` et
`call_sessions.anonymized_at` (marqueur permettant d'effacer `next_step` sans
violer les contraintes de suite commerciale). La contrainte de
`queue_claims.release_reason` est élargie à `anonymized`, sans retirer aucune
valeur existante.
