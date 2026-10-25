-- 0014_contact_preferences
--
-- ESPACE PROSPECT — PRÉFÉRENCES D'AFFICHAGE PAR UTILISATEUR (Lot 3).
--
-- Cette migration est ADDITIVE et idempotente :
--   * elle ne réécrit aucune table existante ;
--   * elle ne supprime aucune ligne ;
--   * elle ne prend aucun verrou long sur `contacts` (40 000 lignes en base
--     réelle) : deux tables NEUVES, deux index NEUFS, zéro lecture de la table
--     `contacts` — l'opération est un CREATE TABLE, pas un UPDATE ;
--   * elle peut être rejouée telle quelle sans effet de bord.
--
-- POURQUOI UNE TABLE (et pas une colonne sur `contacts`)
-- --------------------------------------------------------
-- « Masquer » un prospect est une PRÉFÉRENCE DE VUE, pas une propriété de la
-- donnée. Les deux notions sont impossibles à distinguer si on les range dans
-- la même colonne :
--   * une colonne `contacts.hidden` ferait disappear la fiche pour TOUT le
--     monde — y compris de l'admin, y compris des métriques. Or un prospect
--     masqué par un rep doit rester visible par l'admin et par ses pairs ;
--   * une colonne `contacts.hidden_by` ne suffirait pas : il faudrait un
--     historique « qui a masqué, quand » pour l'audit, et il faudrait gérer
--     le cas « masqué par A puis par B ».
--
-- D'où la table `contact_preferences` : une LIGNE par (utilisateur, prospect)
-- masqué. Le prospect porte l'information (« il y a quelqu'un pour qui il est
-- masqué »), l'utilisateur porte le reste (« pour moi, il est masqué »).
--
-- RÈGLE MÉTIER — LE MASQUAGE NE CHANGE AUCUN CHIFFRE
-- ----------------------------------------------------
-- Masquer un prospect ne modifie NI `contacts`, NI `calls`, NI `deals`. C'est
-- une ligne de préférence, donc :
--   * le contrat de métriques (`server/services/metrics.ts`) reste inchangé ;
--   * le pipeline, les KPI, le portefeuille et l'export restent inchangés ;
--   * l'admin voit toujours TOUT, y compris ce qu'un rep a masqué.
-- Le filtre d'exclusion vit dans la route `GET /api/contacts` (une seule
-- place), et N'EST JAMAIS appliqué aux métriques, au pipeline ni à l'export.
-- Cette invariance est verrouillée par un test (`tests/contacts/`).
--
-- VOCABULAIRE FERMÉ
--   contact_preferences.hidden_at  — horodatage du masquage (jamais NULL)
--   contact_saved_views.is_default — une seule vue par défaut par utilisateur
--                                   (index partiel unique, cf. plus bas)

-- ---------------------------------------------------------------------------
-- 1) Préférences par utilisateur : les prospects masqués
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS contact_preferences (
  id SERIAL PRIMARY KEY,
  -- L'utilisateur qui expressed la préférence. CASCADE : la préférence
  -- disparaît avec le compte, elle n'a aucun sens sans lui.
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  -- Le prospect concerné. CASCADE : un prospect supprimé (ou fusionné puis
  -- purgé) ne laisse pas une préférence orpheline.
  contact_id INTEGER NOT NULL REFERENCES contacts (id) ON DELETE CASCADE,
  -- Horodatage du masquage. Toujours renseigné : une ligne sans date ne dit
  -- pas QUAND le prospect a été masqué, et l'audit s'appuie dessus.
  hidden_at TIMESTAMP NOT NULL DEFAULT NOW(),
  -- Un utilisateur ne masque pas deux fois le même prospect : la seconde
  -- écriture est un UPSERT (voir la route), pas une seconde ligne.
  CONSTRAINT contact_preferences_user_contact_uq UNIQUE (user_id, contact_id)
);

-- Anti-join de la liste des prospects : `EXISTS (SELECT 1 FROM
-- contact_preferences WHERE user_id = $1 AND contact_id = contacts.id)`.
-- L'index (user_id, contact_id) est celui de la contrainte unique — il suffit
-- donc à l'anti-join ; cet index sert au balayage inverse (« tous les
-- masquages de ce prospect », audit admin).
CREATE INDEX IF NOT EXISTS idx_contact_preferences_contact
  ON contact_preferences (contact_id);

-- ---------------------------------------------------------------------------
-- 2) Vues enregistrées, par utilisateur
-- ---------------------------------------------------------------------------
--
-- Une « vue » est un jeu de filtres nommé (« à appeler aujourd'hui »,
-- « mes rendez-vous », « premium Lausanne »). Elle est stockée côté serveur,
-- par utilisateur : elle survit au poste, au navigateur et au téléphone, et
-- elle ne se mélange pas d'un rep à l'autre.

CREATE TABLE IF NOT EXISTS contact_saved_views (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  -- Nom lisible de la vue.
  name TEXT NOT NULL,
  -- Filtres de la liste, au format des query params de `GET /api/contacts`
  -- (`stage`, `city`, `reach`, `called`, `dueToday`…). JSONB : la forme des
  -- filtres évolue sans DDL, et `jsonb_typeof` garantit qu'on ne stocke
  -- jamais autre chose qu'un objet.
  filters JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Vue appliquée par défaut à l'ouverture de l'écran Prospects.
  is_default BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMP NOT NULL DEFAULT NOW(),
  -- Deux vues ne peuvent pas porter le même nom pour un même utilisateur.
  CONSTRAINT contact_saved_views_user_name_uq UNIQUE (user_id, name),
  CONSTRAINT contact_saved_views_filters_object_check CHECK (jsonb_typeof(filters) = 'object'),
  CONSTRAINT contact_saved_views_name_check CHECK (length(btrim(name)) > 0)
);

CREATE INDEX IF NOT EXISTS idx_contact_saved_views_user
  ON contact_saved_views (user_id);

-- AU PLUS UNE vue par défaut par utilisateur. Index PARTIEL : il ne porte que
-- les lignes `is_default = TRUE`, donc il reste minuscule (une ligne par
-- utilisateur au maximum) et la contrainte ne peut pas être violée par les
-- vues secondaires.
CREATE UNIQUE INDEX IF NOT EXISTS idx_contact_saved_views_one_default
  ON contact_saved_views (user_id)
  WHERE is_default = TRUE;
