-- 0048_team_members_backfill.sql
--
-- R1 — UNE SEULE SOURCE POUR LES MEMBRES D'ÉQUIPE.
--
-- `users.team_id` (équipe principale, dénormalisée pour la couche de
-- politiques) et `team_members` (appartenance complète, lue par l'onglet
-- Équipes et son compteur « N membre(s) ») ont divergé : les affectations
-- faites depuis la fiche d'un compte ne créaient pas la ligne `team_members`.
-- Résultat : un agent affecté à une équipe apparaissait dans la colonne
-- « Équipe » mais l'écran affichait « 0 membre(s) ».
--
-- Backfill ADDITIF et IDEMPOTENT : chaque compte qui a déjà une équipe
-- principale reçoit la ligne d'appartenance correspondante. Aucune ligne
-- existante n'est supprimée ni modifiée : `ON CONFLICT DO NOTHING` préserve
-- notamment un `role_in_team` déjà renseigné. Rejouer la migration sur une
-- base déjà réconciliée n'ajoute rien.

INSERT INTO team_members (team_id, user_id, role_in_team, created_at)
SELECT u.team_id, u.id, 'agent', NOW()
FROM users u
WHERE u.team_id IS NOT NULL
ON CONFLICT (team_id, user_id) DO NOTHING;
