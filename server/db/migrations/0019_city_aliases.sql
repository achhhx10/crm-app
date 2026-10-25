-- 0019_city_aliases
--
-- VILLES — FORME CANONIQUE ET ALIAS (V2.3, décision D14).
--
-- `contacts.city` reste le texte affiché, mais l'application le normalise
-- avant toute écriture : espaces compactés, puis résolution via cette table.
-- Le couple (alias_key → canonical) fusionne les variantes de casse, d'accents
-- et de ponctuation sans imposer de règle de couverture géographique.
--
-- CE QUE CETTE MIGRATION NE FAIT PAS :
--   * elle n'affecte aucun prospect ;
--   * elle ne crée aucune règle « ville → agent » ;
--   * elle ne fusionne pas des communes distinctes (Brugg/Brügg restent deux
--     villes, décision humaine).
--
-- Aucune donnée métier n'est supprimée : seules des orthographes sont
-- alignées sur une forme canonique.

CREATE TABLE IF NOT EXISTS city_aliases (
  -- Clé normalisée calculée par l'application (minuscules, sans accents ni
  -- ponctuation). C'est elle qui rend « Neuchatel » et « NEUCHÂTEL » égaux.
  alias_key TEXT PRIMARY KEY,
  -- Forme saisie, conservée pour l'affichage et l'audit.
  alias TEXT NOT NULL,
  -- Forme canonique écrite dans `contacts.city`.
  canonical TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMP NOT NULL DEFAULT NOW(),
  CONSTRAINT city_aliases_alias_check
    CHECK (char_length(btrim(alias)) BETWEEN 1 AND 120),
  CONSTRAINT city_aliases_canonical_check
    CHECK (char_length(btrim(canonical)) BETWEEN 1 AND 120)
);

CREATE INDEX IF NOT EXISTS idx_city_aliases_canonical
  ON city_aliases (canonical);

-- Alias historiques déjà corrigés par 0001. Les clés sont identiques à celles
-- que produit `cityAliasKey()` côté serveur. `ON CONFLICT` rend le passage
-- idempotent et ne remplace jamais une décision prise plus tard par un admin.
INSERT INTO city_aliases (alias_key, alias, canonical, created_by) VALUES
  ('neuchatel',    'Neuchatel',    'Neuchâtel',    NULL),
  ('vesenaz',      'Vesenaz',      'Vésenaz',      NULL),
  ('quartino',     'quartino',     'Quartino',     NULL),
  ('viganello',    'VIGANELLO',    'Viganello',    NULL),
  ('echandens',    'Echandens',    'Échandens',    NULL),
  ('les acacias',  'les acacias',  'Les Acacias',  NULL),
  ('bourguillon',  'BOURGUILLON',  'Bourguillon',  NULL),
  ('chez le bart', 'Chez-Le-Bart', 'Chez-le-Bart', NULL),
  ('ependes',      'Ependes',      'Épendes',      NULL)
ON CONFLICT (alias_key) DO NOTHING;

-- Compacte les espaces existants AVANT la résolution d'alias. Un nom de ville
-- ne doit pas créer deux entrées à cause de doubles espaces ou d'une fin de
-- chaîne. Aucune casse ni aucun accent n'est inventé ici.
UPDATE contacts
   SET city = btrim(regexp_replace(city, '\s+', ' ', 'g'))
 WHERE city IS NOT NULL
   AND city <> btrim(regexp_replace(city, '\s+', ' ', 'g'));

-- Aligne les variantes connues sur la forme canonique. La comparaison est
-- volontairement bornée aux alias DÉCLARÉS : aucune heuristique de type
-- « Saint- » / « St- » n'est appliquée automatiquement.
UPDATE contacts c
   SET city = a.canonical
  FROM city_aliases a
 WHERE c.city IS NOT NULL
   AND lower(btrim(c.city)) = lower(btrim(a.alias))
   AND c.city <> a.canonical;
