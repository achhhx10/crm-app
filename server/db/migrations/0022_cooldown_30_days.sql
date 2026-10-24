-- 0022_cooldown_30_days
--
-- P12 — durée du cooldown après refus d'un candidat : 30 jours.
--
-- Les cooldowns créés avant cette migration avaient `until = NULL` (durée
-- PENDING). On leur pose une échéance à partir de leur date de début, sans
-- toucher aux lignes déjà libérées. Les nouveaux refus écrivent directement
-- `NOW() + INTERVAL '30 days'`.
--
-- La libération anticipée par l'admin reste possible ; le worker de file
-- libère les cooldowns échus toutes les 60 s.

UPDATE contact_cooldowns
   SET until = started_at + INTERVAL '30 days'
 WHERE until IS NULL
   AND released_at IS NULL;

-- Les nouvelles lignes sans `until` explicite suivent la même règle.
ALTER TABLE contact_cooldowns
  ALTER COLUMN until SET DEFAULT (NOW() + INTERVAL '30 days');
