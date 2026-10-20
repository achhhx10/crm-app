-- 0008_scripts_context.sql
--
-- Scripts 2.0 — contexte d'utilisation des argumentaires.
--
-- ADDITIF : deux colonnes nullables ajoutées à `scripts`, aucun schéma
-- existant n'est réécrit. `stage` permet de proposer une ouverture propre au
-- stade du prospect ; `objection` rattache une réponse à l'objection canonique
-- enregistrée dans le compte rendu d'appel (`pas_de_temps`, `deja_equippe`,
-- `faut_en_parler`…). Les deux restent NULL pour les scripts historiques.
--
-- IDEMPOTENT : ADD COLUMN IF NOT EXISTS, CREATE INDEX IF NOT EXISTS et seeds
-- protégés par `WHERE NOT EXISTS` sur la clé fonctionnelle (langue, type,
-- titre) — le même triplet que l'index unique `idx_scripts_unique`, donc un
-- second passage ne peut pas créer de doublon. Pas de ON CONFLICT : l'index
-- unique est partiel/historique et le runner applique ce fichier dans UNE
-- transaction.
--
-- Le runner enregistre le checksum : ce fichier ne doit plus être modifié une
-- fois appliqué.

-- ---------------------------------------------------------------------------
-- 1. Contexte
-- ---------------------------------------------------------------------------

ALTER TABLE IF EXISTS scripts ADD COLUMN IF NOT EXISTS stage TEXT;
ALTER TABLE IF EXISTS scripts ADD COLUMN IF NOT EXISTS objection TEXT;

-- Filtre de lecture du poste d'appel : langue + script actif + type + stade.
-- `stage` en dernier parce qu'il est le prédicat le plus sélectif après
-- `active` (deux valeurs seulement) ; l'ordre suit aussi la requête réelle
-- `WHERE language = ? AND active AND kind = ? AND (stage IS NULL OR stage = ?)`.
CREATE INDEX IF NOT EXISTS idx_scripts_context
  ON scripts (language, active, kind, stage);

-- ---------------------------------------------------------------------------
-- 2. Seeds FR — trois objections que le terrain rencontre le plus
-- ---------------------------------------------------------------------------
-- Les trois textes reprennent volontairement les réponses du panneau
-- historique (`src/pages/phoning/script.ts`) : le script serveur remplace le
-- fallback, il ne doit pas changer le discours de l'agent.
--
-- `stage` reste NULL : une objection ne dépend pas du stade du prospect.

INSERT INTO scripts (language, kind, title, body, position, stage, objection)
SELECT
  'fr',
  'objection',
  $title$« Je n'ai pas le temps »$title$,
  $body$« Je comprends, je serai très bref : deux questions, et si ce n'est pas pertinent je ne vous rappelle plus. Vous êtes bien ouvert en ce moment ? »$body$,
  2,
  NULL,
  'pas_de_temps'
WHERE NOT EXISTS (
  SELECT 1 FROM scripts
   WHERE language = 'fr'
     AND kind = 'objection'
     AND title = $title$« Je n'ai pas le temps »$title$
);

INSERT INTO scripts (language, kind, title, body, position, stage, objection)
SELECT
  'fr',
  'objection',
  $title$« On est déjà équipé »$title$,
  $body$« Très bien. La plupart de nos clients avaient aussi un prestataire : nous venons justement comparer sur un point précis, sans engagement. Je peux vous montrer en 10 minutes ce qui se fait aujourd'hui ? »$body$,
  3,
  NULL,
  'deja_equippe'
WHERE NOT EXISTS (
  SELECT 1 FROM scripts
   WHERE language = 'fr'
     AND kind = 'objection'
     AND title = $title$« On est déjà équipé »$title$
);

INSERT INTO scripts (language, kind, title, body, position, stage, objection)
SELECT
  'fr',
  'objection',
  $title$« Il faut en parler à mon associé »$title$,
  $body$« Bien sûr, c'est une décision à deux. Le plus simple : je vous propose un créneau court avec vous deux, ou je vous envoie un résumé clair que vous pouvez lui transmettre. Qu'est-ce qui vous arrange ? »$body$,
  4,
  NULL,
  'faut_en_parler'
WHERE NOT EXISTS (
  SELECT 1 FROM scripts
   WHERE language = 'fr'
     AND kind = 'objection'
     AND title = $title$« Il faut en parler à mon associé »$title$
);
