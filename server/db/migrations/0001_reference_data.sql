-- 0001_reference_data.sql
--
-- Données de référence et normalisations historiques, séparées du DDL pour
-- qu'une base existante puisse baseliner la structure (0000) puis recevoir ces
-- données sans rejouer la création des tables.
--
-- Tout est idempotent : ON CONFLICT DO NOTHING, UPDATE avec prédicat devenant
-- vide après la première exécution, ou backfill limité aux valeurs NULL.

-- ---------------------------------------------------------------------------
-- Vocabulaire des parrainages
-- ---------------------------------------------------------------------------
-- Le web écrivait 'convertie'/'perdue', le mobile 'signe'/'perdu'. On converge
-- vers la paire canonique pour que les compteurs soient identiques.
UPDATE referrals SET status = 'signe' WHERE status = 'convertie';
UPDATE referrals SET status = 'perdu' WHERE status = 'perdue';

-- ---------------------------------------------------------------------------
-- Orthographe des villes
-- ---------------------------------------------------------------------------
-- Une graphie fautive crée une entrée fantôme dans le sélecteur d'affectation
-- et un périmètre séparé pour la même commune. Brugg/Brügg et Épendes sont
-- volontairement absents : communes distinctes ou accent déjà correct.
UPDATE contacts SET city = 'Neuchâtel'    WHERE city = 'Neuchatel';
UPDATE contacts SET city = 'Vésenaz'      WHERE city = 'Vesenaz';
UPDATE contacts SET city = 'Quartino'     WHERE city = 'quartino';
UPDATE contacts SET city = 'Viganello'    WHERE city = 'VIGANELLO';
UPDATE contacts SET city = 'Échandens'    WHERE city = 'Echandens';
UPDATE contacts SET city = 'Les Acacias'  WHERE city = 'les acacias';
UPDATE contacts SET city = 'Bourguillon'  WHERE city = 'BOURGUILLON';
UPDATE contacts SET city = 'Chez-le-Bart' WHERE city = 'Chez-Le-Bart';
UPDATE contacts SET city = 'Épendes'      WHERE city = 'Ependes';

-- ---------------------------------------------------------------------------
-- Règles d'alerte par défaut
-- ---------------------------------------------------------------------------
INSERT INTO alert_rules (code, label, severity, params) VALUES
  ('deal_signe',                 'Contrat signé',                      'info', '{}'::jsonb),
  ('rdv_obtenu',                 'RDV obtenu',                         'info', '{}'::jsonb),
  ('rdv_passe_sans_relance',     'RDV passé sans relance',             'warn', '{"days":7}'::jsonb),
  ('prospect_sans_appel_7j',     'Prospect sans appel depuis 7 jours', 'warn', '{"days":7}'::jsonb),
  ('relance_echue',              'Relance échue',                      'warn', '{}'::jsonb),
  ('devis_sans_reponse_5j',      'Devis sans réponse (5 jours)',       'warn', '{"days":5}'::jsonb),
  ('dnc_massif',                 'Opt-out en masse (24 h)',             'warn', '{"min":3}'::jsonb),
  ('import_termine',             'Import terminé',                     'info', '{}'::jsonb),
  ('reponse_negative_frequente', 'Objection récurrente',               'warn', '{"min":3}'::jsonb),
  ('repos_sans_activite',        'Commercial inactif (48 h)',          'warn', '{"hours":48}'::jsonb)
ON CONFLICT (code) DO NOTHING;

-- ---------------------------------------------------------------------------
-- Probabilités de conversion par stage
-- ---------------------------------------------------------------------------
INSERT INTO stage_probabilities (stage, probability) VALUES
  ('identifie', 0.03), ('contacte', 0.08), ('interesse', 0.20),
  ('rdv_programme', 0.35), ('proposition_envoyee', 0.55), ('signe', 1.00)
ON CONFLICT (stage) DO NOTHING;

-- ---------------------------------------------------------------------------
-- Scripts d'appel par défaut (FR / DE / IT)
-- ---------------------------------------------------------------------------
-- Dollar-quoting : une apostrophe dans un texte (« C'est trop cher ») ne peut
-- pas casser le statement.
INSERT INTO scripts (language, kind, title, body, position) VALUES
  ('fr', 'appel', $script$Ouverture (prospect sans site)$script$, $script$
« Bonjour, je suis {votre nom} de {agence}. On fait des sites web pour les commerces du coin — je vous ai appelé parce que votre site est très peu visible sur Google. Je vous prends 30 secondes ? »
$script$, 1),
  ('de', 'appel', $script$Eröffnung (ohne Website)$script$, $script$
« Guten Tag, mein Name ist {votre nom} von {agence}. Wir machen Websites für lokale Betriebe — ich habe Sie angerufen, weil Ihre Website bei Google kaum sichtbar ist. Ich brauche 30 Sekunden? »
$script$, 1),
  ('it', 'appel', $script$Apertura (senza sito)$script$, $script$
« Buongiorno, sono {votre nom} di {agence}. Facciamo siti web per attività locali — l'ho chiamata perché il suo sito è poco visibile su Google. Le servo trenta secondi? »
$script$, 1),
  ('fr', 'objection', $script$« C'est trop cher »$script$, $script$
« Je comprends. Nos clients récupèrent en moyenne 3 à 5 fois le prix en nouveaux clients. On commence petit : diagnostic gratuit et devis clair, sans engagement. »
$script$, 1),
  ('fr', 'rdv', $script$Prise de RDV$script$, $script$
« Je passe jeudi à 14 h ? Je vous montre 3 exemples du même secteur que le vôtre, ça prend 20 minutes. »
$script$, 1)
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------
-- Backfill d'attribution figée
-- ---------------------------------------------------------------------------
-- Les colonnes *_name ont été ajoutées après coup : on remplit l'historique
-- existant une seule fois, avant que la FK ne soit un jour mise à NULL.
UPDATE contact_notes n SET author_name = u.name
  FROM users u
 WHERE n.author_id = u.id AND n.author_name IS NULL;

UPDATE audit_log a SET actor_name = u.name
  FROM users u
 WHERE a.actor_user_id = u.id AND a.actor_name IS NULL;

UPDATE calls c SET user_name = u.name
  FROM users u
 WHERE c.user_id = u.id AND c.user_name IS NULL;

UPDATE meetings m SET user_name = u.name
  FROM users u
 WHERE m.user_id = u.id AND m.user_name IS NULL;

UPDATE contact_stage_history h SET changed_by_name = u.name
  FROM users u
 WHERE h.changed_by = u.id AND h.changed_by_name IS NULL;
