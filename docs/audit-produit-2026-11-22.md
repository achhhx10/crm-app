# Audit produit & technique — CRM Aigency

> Date : 22 novembre 2026
> Périmètre lu : dépôt `crm-app` (353 fichiers TS/TSX, 35 migrations, 186 fichiers de test, `dist/` du 21 nov.), docs `docs/**`, `.env.example`, `railway.json`, `public/_headers`.
> Non vérifié : comportement en production (pas d'accès aux comptes), mesures de perf réelles, qualité des données en base.

---

## 0. Ce qui est déjà solide (à ne pas casser)

- **Exploitation** : sondes `live` / `ready` / `ops` séparées, workers idempotents, sauvegardes chiffrées hors site + restauration testée (`restore-drill.yml`), migrations idempotentes avec runner dédié et rôle DDL séparé.
- **Sécurité de base** : helmet + CSP par environnement, rate limiting par empreinte de jeton, MFA TOTP chiffrée au repos pour les admins, contrats d'auth documentés (`AUTH_CONTRACT.md`), audit trail.
- **Qualité** : 186 fichiers de test, PGlite pour les tests sans Docker, CI typecheck + tests + e2e serveur + build, audit de câblage UI statique.
- **Produit** : matrice de permissions centralisée, design system, accessibilité traitée (contrastes, `aria-live`, cibles 44 px, focus visible), états d'erreur distingués du zéro métier, états vides soignés.
- **Métier** : taxonomie fermée des dispositions, cadence de rappel, fenêtre d'appel, gate de formation côté serveur, audit d'anonymisation.

Le niveau d'ingénierie est au-dessus de la moyenne des CRM internes. Les manques ci-dessous sont **des manques de périmètre**, pas des défauts de finition.

---

## 1. Manques structurants (par ordre d'impact)

### 1.1 Aucune couche téléphonie — le point le plus coûteux

L'appel se fait par un lien `tel:` (`ContactEnrichmentPanel.tsx`). Conséquences :

- la durée d'appel est **saisie ou estimée**, jamais mesurée (`calls.duration`) ;
- le début/fin d'appel n'est pas corrélé à une ligne téléphonique : un agent qui appelle depuis son mobile personnel laisse zéro trace de l'appel réel ;
- **aucun enregistrement, aucune transcription** : le module coaching et les revues d'appels reposent sur la mémoire et la saisie manuelle ;
- pas de détection des appels manqués, pas de messagerie vocale, pas de double appel ;
- pas de numérotation parallèle / prédictive : le débit dépend du geste de l'agent (copier, composer, revenir).

Recommandation : brancher un softphone WebRTC (Aircall, Ovon, Ringover, Twilio Voice, ou un PBX type FusionPBX) et faire du CRM la **source de vérité de l'appel** : `call.start` côté fournisseur → session serveur ouverte automatiquement, durée et issue importées par webhook, enregistrement stocké (R2/S3), transcription + résumé IA, disposition pré-remplie à valider.

C'est le chantier qui change le produit : sans lui, vous mesurez la **déclaration** de l'agent, pas son activité.

### 1.2 Aucun calendrier

Les RDV vivent dans `calls.next_step_at` / `deals`. Pas d'export ICS, pas de synchronisation Google/Outlook. Un agent a donc deux agendas, et le commercial qui prépare un RDV doit recopier l'adresse et l'heure. Attendu : lien ICS par RDV, puis OAuth Google/Outlook en lecture/écriture, invitations envoyées au prospect.

### 1.3 Monocanal sortant

Le SMTP ne sert qu'au transactionnel (reset, invitation) et l'API Brevo qu'au digest quotidien (`server/utils/digest.ts`). Il n'y a ni séquence e-mail, ni template éditable, ni suivi d'ouverture/réponse, ni parsing des réponses entrantes. Toute la relance est téléphonique alors que la promesse « relances & suivi » suggère du multicanal. Minimum viable : templates + envoi depuis la fiche + journalisation dans la timeline du prospect ; ensuite : séquences et arrêt automatique à la réponse.

### 1.4 Pas d'enrichissement ni de validation de données

- Pas d'appel à l'INSEE/Sirene, Pappers, Google Places, ni d'annuaire inversé : les fiches sont saisies ou importées, jamais enrichies (SIRET, effectif, site web, note Google).
- `normalizePhone` existe mais il n'y a pas de validation de plage (mobile vs fixe), de portabilité, ni de détection de numéros surtaxés.
- Le drapeau `dnc` (do-not-call) existe, mais **aucune ingestion automatisée** des listes d'opposition (Bloctel en France, Sterne en Suisse) : c'est aujourd'hui une saisie manuelle, donc une exposition juridique.

### 1.5 Aucune télémétrie client

`ErrorBoundary` n'envoie rien : une erreur React blanche en production ne remonte nulle part. Pas de Sentry, pas d'OpenTelemetry, pas de Web Vitals, pas de trace d'écran côté client. Côté serveur, la journalisation est textuelle et maison (`requestLogger.ts`, `console.log`), pas structurée JSON avec corrélation de requête. Conséquence : vous apprenez les bugs par les utilisateurs, et vous ne pouvez pas dire « 3 % des sessions échouent sur `/phoning` ».

### 1.6 Pas d'E2E navigateur en CI

La CI désactive explicitement Chromium (`PUPPETEER_SKIP_DOWNLOAD`) et il n'y a pas de Playwright. Les écrans critiques font 1 500 à 4 000 lignes (`ContactsPage.tsx` : 3 995 lignes, `AffairesPage.tsx` : 2 696). Le câblage UI est audité statiquement, mais rien ne vérifie qu'un `Appeler` fonctionne encore après un refactor. 3 scénarios Playwright (login → today → phoning → disposition ; import → fiche ; affaires) couvriraient l'essentiel.

### 1.7 Authentification : jeton en `localStorage`, 7 jours

Choix assumé et documenté (`AUTH_CONTRACT.md`), mais : un XSS lit le jeton, il n'y a pas de rotation de refresh côté cookie, pas d'écran « mes appareils / révoquer », et la MFA n'est obligatoire que pour les admins. Recommandation : cookie `httpOnly; Secure; SameSite=Lax` pour le refresh + access token court en mémoire, révocation par appareil, MFA proposée (pas imposée) aux agents.

### 1.8 Architecture mono-tenant

Aucune colonne `organization_id` / `tenant_id` : les tables (`users`, `contacts`, `teams`, `deals`) sont globales. Si l'objectif est de vendre le CRM à d'autres centres d'appels, c'est un refactor de schéma, de toutes les requêtes, des index et du RBAC — pas une fonctionnalité. À trancher **maintenant**, même pour dire « jamais ».

### 1.9 Pas d'i18n

Aucune bibliothèque de traduction, chaînes françaises en dur, formats de date/monnaie partiellement suisses (`zurichTime.ts`). Or le pack de formation contient `de-DE` et les marchés déclarés sont FR + CH. Une interface allemande est aujourd'hui impossible sans réécriture écran par écran.

### 1.10 Rétention et preuve de conformité incomplètes

La purge planifiée ne concerne que le recrutement (`retention.ts`). Il n'y a pas de purge automatique des prospects inactifs, des appels ni du journal d'audit, alors que le RGPD/nLPD exige une durée. Manquent aussi : la traçabilité de la **source** et de la **base légale** de chaque fiche (d'où vient ce numéro ? quel consentement ?), et un export « preuve de consentement » exploitable en cas de contrôle.

### 1.11 Pas d'API publique ni de webhooks

Aucune clé d'API, aucun webhook sortant. Toute intégration (site web, formulaire, Zapier/Make/n8n, outil de facturation) passe par un import manuel.

### 1.12 Mobile : PWA seulement, hors-ligne limité au terrain

Le service worker précache l'app, mais la file d'écriture hors-ligne n'existe que sur `/terrain` (`offlineQueue`). Un agent qui perd le réseau en plein appel perd son compte rendu.

---

## 2. Ce que je changerais dans l'existant (sans nouveau périmètre)

1. **Découper `ContactsPage` / `AffairesPage`** en conteneur + sous-vues ; 4 000 lignes dans un fichier rendent chaque correction risquée et chaque revue lente.
2. **Journalisation JSON structurée** (pino) avec `request_id`, `user_id`, `route`, `latency` : prerequisite de toute alerte sérieuse.
3. **Un seul module d'accès aux listes** : la recherche est en `ILIKE '%x%'` partout (`queue.ts`, `manager.ts`, `auth.ts`), avec repli si `pg_trgm` manque. Les index trigram existent, mais le comportement dépend de l'extension : à figer (migration qui échoue si l'extension manque, en production du moins).
4. **Contrats de dates** : les timestamps naïfs comparés à `date_trunc('day', NOW())` restent une dette signalée dans `docs/v3-focus-agent.md` §risque résiduel. Un fuseau de session non-UTC décale les compteurs du jour autour de minuit.
5. **Écrans vides** : vérifier que `/today` et `/phoning` restent utiles avec 0 prospect (l'état vide est traité, mais un agent sans file n'a aujourd'hui aucune action de repli autre que la formation).
6. **Onboarding mesuré** : le module existe, mais aucune métrique « temps jusqu'au premier appel » ni « première N1 » — c'est pourtant l'indicateur qui prédit la rétention d'un agent.

---

## 3. Séquence proposée

| Priorité | Chantier | Effort | Effet |
|---|---|---|---|
| P0 | Softphone WebRTC + webhooks durée/enregistrement, disposition pré-remplie | 4–6 sem. | Mesure réelle de l'activité, base du coaching IA |
| P0 | Sentry (front + back) + logs JSON | 3–5 j | Fin des bugs découverts par les utilisateurs |
| P0 | Playwright : 3 parcours en CI | 3–4 j | Filet sur les écrans critiques |
| P1 | ICS + Google/Outlook | 2 sem. | Un seul agenda, moins de RDV manqués |
| P1 | Templates e-mail + journalisation timeline | 2 sem. | Relance multicanal minimale |
| P1 | Ingestion Bloctel/Sterne + validation de numéros | 1–2 sem. | Risque juridique réduit |
| P1 | Auth : cookie httpOnly, révocation appareil, MFA agents | 1 sem. | Surface XSS réduite |
| P2 | Enrichissement Sirene/Pappers/Places | 2–3 sem. | Moins de saisie, meilleure qualification |
| P2 | Multi-tenant (si revente) | 2–3 mois | Change le modèle économique |
| P2 | i18n (fr/de) | 3–4 sem. | Marché alémanique |
| P2 | Purge RGPD + preuve de consentement | 2 sem. | Conformité démontrable |

---

## 4. Matrice de vérification

Chaque absence a été vérifiée deux fois : par le concept et par ses synonymes/vendeurs, puis contre `.env.example`, les migrations et les dépendances. Commit de référence : `5eab15b`, arbre de travail modifié en cours d'audit (suppression de `PhoningPage.tsx`, `components/bits/*`, `recharts`, `tw-elements`, `@dnd-kit`).

| Surface | Verdict | Preuve |
|---|---|---|
| Téléphonie | **absente** | 0 occurrence de `twilio`, `aircall`, `ringover`, `ovon`, `asterisk`, `sip.js`, `webrtc` ; seul `tel:` dans `ContactEnrichmentPanel.tsx` |
| E-mail | **partiel** | SMTP transactionnel + API Brevo pour le digest (`BREVO_API_KEY`, `utils/digest.ts`) ; 0 séquence, 0 template, 0 suivi de réponse |
| Calendrier | **absent** | 0 occurrence de `VCALENDAR`, `.ics`, `googleapis.com/calendar`, `graph.microsoft.com` |
| Facturation SaaS | **absente** | 0 occurrence de `stripe`, `paddle`, `mollie`, `checkout.session` ; la table `payments` est de la paie/commission interne (`production.ts`) |
| i18n | **absente** | aucune dépendance `i18next` / `react-intl` / `next-intl` ; aucun dossier `locales` |
| Multi-tenant | **absent** | aucune colonne `organization_id` / `tenant_id` / `workspace_id` dans `server/db/schema/*` |
| Télémétrie client | **absente** | 0 occurrence de `@sentry`, `posthog`, `web-vitals`, `bugsnag` ; `ErrorBoundary.tsx` sans appel réseau |
| E2E navigateur | **absent** | `PUPPETEER_SKIP_DOWNLOAD` en CI, `playwright` absent de `package.json` |
| Rétention | **partielle** | `retention.ts` ne couvre que le recrutement ; workers = `alerts`, `backup`, `cadence`, `import`, `queue` (aucun worker de purge métier) |
| API publique / webhooks | **absents** | `apiKey` et `webhook` n'apparaissent que pour Brevo |
| Auth | **à durcir** | jeton en `localStorage` 7 j (`src/lib/api.ts`), aucun `httpOnly`/`sameSite` côté serveur, MFA imposée aux seuls admins |
| Enrichissement | **absent** | `normalizePhone` existe sans `libphonenumber` ni validation E.164 ; aucun `sirene`, `pappers`, `places` |
| Hors-ligne | **partiel** | `offlineQueue` importé par `TerrainPage.tsx` uniquement |
| SSO / passkeys | **absents** | 0 occurrence de `passkey`, `webauthn`, `saml`, `oidc` |
| Export prospects | **présent** | `GET /api/contacts/export` (admin) ; pas d'export « preuve de consentement » |

---

## 5. Spécification du P0

### 5.1 Téléphonie (4 à 6 semaines)

1. **Migration additive** `0036_telephony.sql` : table `telephony_calls` (`id`, `call_id` FK unique, `provider`, `provider_call_id` unique, `direction`, `status`, `started_at`, `answered_at`, `ended_at`, `duration_s`, `recording_key`, `recording_consent_at`). Aucune colonne existante réécrite, donc rejouable et sans verrou long.
2. **Route** `server/routes/telephony.ts` :
   - `POST /api/telephony/webhook` — corps **brut** (le body parser JSON global doit être contourné pour cette route), signature HMAC vérifiée avant tout parsing, idempotence par `provider_call_id` (le fournisseur rejoue) ;
   - `GET /api/telephony/token` — Bearer, renvoie un jeton court du fournisseur pour le SDK navigateur.
3. **Flux** : le `POST /api/calls/sessions/start` existant renvoie en plus `dial: {provider, token, to}`. Le front appelle le SDK. Webhook `answered` → session `in_call`. Webhook `completed` → durée **calculée côté serveur** (jamais celle envoyée par le client), issue `no-answer`/`busy`/`failed` → disposition `pas_decroche` proposée, session fermée.
4. **Enregistrement** : `recording.completed` → téléchargement → R2 sous `calls/<id>/<uuid>`, en réutilisant `chatStorageS3.ts` et la clé `BACKUP_ENCRYPTION_KEY`. Lecture conditionnée à `recording_consent_at`.
5. **Transcription** : worker `transcribe` (Whisper ou local) → texte, résumé et objections rattachés à `call_reviews` qui existe déjà. C'est ce qui alimente le coaching sans ressaisie.
6. **Consentement** : annonce vocale avant enregistrement (TwiML `<Say>` ou serveur), texte configurable par marché FR/CH.
7. **Tests** : fixtures de webhook signées, PGlite, rejeu du même événement = aucun doublon, webhook derrière une limite dédiée et non `globalLimiter`.

### 5.2 Télémétrie (3 à 5 jours)

- `@sentry/react` + `@sentry/node`, `release` = SHA du commit, `tracesSampleRate: 0.1`, `beforeSend` qui **scrubbe** `Authorization`, e-mails et téléphones (ce sont des données de prospects).
- `ErrorBoundary` → `Sentry.captureException` avec route et rôle.
- `pino` + `pino-http` : `request_id` déjà présent dans `requestLogger.ts`, `redact` sur `authorization` et `cookie`, transport HTTP vers Better Stack (déjà utilisé).
- Deux alertes pour commencer : taux d'erreur > 1 % sur 5 min, p95 de `GET /api/queue/next` > 800 ms.

### 5.3 Playwright (3 à 4 jours)

Trois specs, pas plus : `auth → today → phoning → disposition` ; `import → fiche` ; `affaires kanban → signature`. `storageState` par rôle, base de test en service Docker dans le job CI, trace conservée en artefact en cas d'échec.

### 5.4 Gains rapides (< 1 jour chacun)

- `GET /api/calls/:id/ics` (VCALENDAR, ~30 lignes) + bouton « Ajouter à mon agenda ».
- `normalizePhone` → `libphonenumber-js` : E.164 + type mobile/fixe.
- Sentry front seul, si le back attend.
- Worker de purge des prospects inactifs > 36 mois, sur le patron idempotent des workers existants.

---

## 6. Questions ouvertes

1. **Modèle** : outil interne d'Aigency, ou produit revendu à d'autres centres d'appels ? (décide le multi-tenant, l'i18n, la facturation)
2. **Volume** : combien d'agents simultanés, combien d'appels/jour, combien de fiches en base ? (décide téléphonie, quotas, perf)
3. **Téléphonie actuelle** : quel opérateur/PBX ? Les agents appellent depuis le poste, un mobile, un softphone existant ? Y a-t-il un enregistrement disponible quelque part ?
4. **Objectif à 3 mois** : plus d'appels par agent, plus de RDV par appel, ou moins de turnover ? Ce n'est pas le même produit.
5. **Qui maintient** : vous seul, une équipe, un prestataire ? (décide le niveau de dette acceptable)
6. **Contraintes légales** : les appels sont-ils enregistrés avec consentement aujourd'hui ? Visez-vous le marché allemand ?
7. **Budget outillage** : êtes-vous prêt à payer un fournisseur téléphonie (~15–35 €/agent/mois) et un Sentry (~26 €/mois) ?
