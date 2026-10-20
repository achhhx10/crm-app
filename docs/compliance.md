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

## Migration

`0012_contact_anonymization.sql` est additive : `contacts.anonymized_at` et
`call_sessions.anonymized_at` (marqueur permettant d'effacer `next_step` sans
violer les contraintes de suite commerciale). La contrainte de
`queue_claims.release_reason` est élargie à `anonymized`, sans retirer aucune
valeur existante.
