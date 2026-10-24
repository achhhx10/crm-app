/**
 * CONTENU PÉDAGOGIQUE — Académie de formation N1 (V2, FR).
 *
 * SOURCE
 * ------
 * Le script `Coaching_Phoning.pdf` (6 pages, page 6 vide) est la SOURCE de
 * vérité pour ce que le script couvre réellement : l'accroche, les cas
 * d'ouverture, les sept objections, la proposition de rendez-vous et les
 * arguments de valeur. C'est un script de VENTE, pas un curriculum : il ne
 * couvre ni la préparation, ni la découverte/qualification, ni la conformité,
 * ni le suivi, ni les exercices, ni l'évaluation. Ces parties sont ÉCRITES ici
 * et signalées comme telles dans le corps des leçons.
 *
 * ADAPTATIONS APPLIQUÉES (à conserver lors des révisions)
 * -------------------------------------------------------
 * 1. Le script d'origine est écrit au féminin (« je suis tombée »). Tout le
 *    contenu est rédigé de façon NEUTRE : on ne conserve les extraits
 *    verbatim qu'après avoir neutralisé la formulation genrée.
 * 2. La promesse « 48 H » est un ARGUMENT À VALIDER AVEC LES OPÉRATIONS, pas
 *    une garantie. Le module M4 l'enseigne comme telle : on ne l'énonce que si
 *    les opérations l'ont confirmée pour le périmètre concerné.
 * 3. La réponse à l'objection « c'est une arnaque ? » est COMPLIANTE ET
 *    FACTUELLE : on ne nie pas le risque, on donne des éléments vérifiables et
 *    on ne demande aucun paiement pendant l'appel de découverte.
 * 4. V2 = FRANÇAIS UNIQUEMENT. L'allemand viendra plus tard (autre
 *    `content_version`), pas dans ce fichier.
 *
 * APPLICATION
 * -----------
 * Depuis les migrations 0028/0029, les clés métier sont uniques PAR PROGRAMME :
 * `(program_id, key)` pour les modules, leçons et questions, et
 * `(program_id, module_id)` pour le quiz d'un module. Ce service rattache donc
 * tout le catalogue legacy au programme `crm-n1` (locale `fr`, version
 * `fr-v1`) créé par 0029. Il n'écrit jamais un `ON CONFLICT (key)` global, qui
 * échouerait désormais faute de contrainte correspondante.
 *
 * `applyTrainingContent(db)` applique le catalogue par UPSERT sur les clés
 * métier par programme. C'est idempotent : rejouer l'application ne duplique
 * AUCUNE ligne et ne réinitialise AUCUNE progression (les tables de parcours
 * ne sont jamais écrites ici).
 *
 * Le service ne crée JAMAIS de certification : les certifications legacy sont
 * un backfill de la migration 0013, les certifications `assessment` sont
 * produites par le parcours lui-même.
 *
 * CONTRAT POUR LES TRAVAILLEURS SUIVANTS (API, gate, console admin)
 * -----------------------------------------------------------------
 * Exports disponibles :
 *   - `TRAINING_MODULES`           : le catalogue statique (7 modules, leçons,
 *                                    quiz, questions) — source de vérité
 *                                    éditoriale, utile pour l'affichage.
 *   - `TRAINING_MODULES_BY_KEY`    : index des modules par clé métier.
 *   - `REQUIRED_TRAINING_MODULE_KEYS` : les 7 modules exigés pour la N1.
 *   - `TRAINING_CONTENT_VERSION`   : version du contenu ('fr-v1'). À reporter
 *                                    dans `training_certifications.content_version`.
 *   - `TRAINING_CERTIFICATION_LEVEL` : 'N1'.
 *   - `applyTrainingContent(db)`   : applique le catalogue. PRÊT À L'EMPLOI
 *                                    (déjà appelé au démarrage du serveur par
 *                                    `server/db/index.ts`) ; un appel
 *                                    supplémentaire est sans effet.
 *
 * Le `db` est INJECTÉ (jamais importé) : le service est donc importable par
 * n'importe quel worker et testable sans `DATABASE_URL`. Le type attendu est
 * structurel (`execute`), ce qui accepte aussi bien le `db` Drizzle de
 * production que celui d'un test PGlite.
 */
import { sql, type SQLWrapper } from 'drizzle-orm';

/** Version du contenu pédagogique. Portée par les modules ET les certifications. */
export const TRAINING_CONTENT_VERSION = 'fr-v1';

/** Langue du contenu livré en V2. */
export const TRAINING_CONTENT_LANGUAGE = 'fr';

/**
 * Programme legacy qui porte TOUT le catalogue historique depuis 0029.
 * La locale `fr` (et non `fr-FR`) est celle du backfill : la changer ici
 * créerait un second programme et laisserait les lignes historiques orphelines.
 */
export const TRAINING_PROGRAM_KEY = 'crm-n1';
export const TRAINING_PROGRAM_LOCALE = 'fr';
export const TRAINING_PROGRAM_TITLE = 'CRM N1 — programme historique';

/** Niveau de certification visé par le parcours (tous les modules sont requis). */
export const TRAINING_CERTIFICATION_LEVEL = 'N1';

/** Seuil de réussite d'un quiz (pourcentage). */
export const TRAINING_QUIZ_PASSING_SCORE = 80;

/** Nombre maximal de tentatives par quiz (0 = illimité). */
export const TRAINING_QUIZ_MAX_ATTEMPTS = 3;

export type TrainingContentLessonKind = 'lesson' | 'exercise' | 'checklist';

export interface TrainingContentLesson {
  /** Clé stable et préfixée par le module (`m2-lecon-03-cas-ameliorer`). */
  key: string;
  title: string;
  kind: TrainingContentLessonKind;
  durationMinutes: number;
  body: string;
}

export interface TrainingContentQuestion {
  /** Clé stable (`m2-q2`). */
  key: string;
  prompt: string;
  /** Propositions, dans l'ordre d'affichage. */
  options: string[];
  /** Index de la bonne proposition dans `options`. */
  correctIndex: number;
  /** Débriefing : pourquoi cette réponse est la bonne. */
  explanation: string;
}

export interface TrainingContentQuiz {
  key: string;
  title: string;
  passingScore: number;
  maxAttempts: number;
  questions: TrainingContentQuestion[];
}

export interface TrainingContentModule {
  /** Clé stable du module — cible de l'upsert. */
  key: string;
  title: string;
  objective: string;
  description: string;
  durationMinutes: number;
  isRequired: boolean;
  lessons: TrainingContentLesson[];
  quiz: TrainingContentQuiz;
}

// ---------------------------------------------------------------------------
// CATALOGUE
// ---------------------------------------------------------------------------

export const TRAINING_MODULES: TrainingContentModule[] = [
  // =========================================================================
  // M1 — PRÉPARER SA SESSION ET SA CIBLE
  // =========================================================================
  {
    key: 'm1-preparation',
    title: 'M1 — Préparer sa session et sa cible',
    objective:
      "Préparer une session de prospection exploitable : un objectif chiffré, une liste de cibles qualifiées, un argumentaire prêt et un cadre de'appel respecté.",
    description:
      "Ce que le script ne couvre pas. Avant de décrocher, on prépare : l'objectif de la session, la sélection des cibles, la mémorisation des snippets du script et les contrôles de conformité qui précèdent l'appel.",
    durationMinutes: 45,
    isRequired: true,
    lessons: [
      {
        key: 'm1-lecon-01-objectif',
        title: "Fixer l'objectif de la session",
        kind: 'lesson',
        durationMinutes: 8,
        body: `Un appel sans objectif est un appel perdu. Avant de composer le premier numéro, on écrit l'objectif de la session — sinon on décide au feeling, et le feeling ne se pilote pas.

L'objectif minimal tient en trois lignes :
1. COMBIEN d'appels (repère : 15 appels représentent environ 45 minutes d'effort réel).
2. COMBIEN de rendez-vous visés (repère : 1 rendez-vous pour 15 à 20 appels).
3. QUOI : quel secteur, quelle zone, quel type d'établissement.

Écrivez-le en une phrase testable :
« Je contacte 15 établissements de [secteur] à [zone] et j'obtiens 1 rendez-vous de 15 minutes. »

Test de validité : à la fin de la session, votre phrase doit pouvoir être vraie ou fausse. Si vous ne pouvez pas y répondre par un chiffre, vous n'avez pas écrit un objectif, vous avez écrit un souhait.

Deux erreurs classiques :
- L'objectif flou : « appeler autant que possible » — on ne sait pas si on a réussi.
- L'objectif « ambitieux » : on vise 5 rendez-vous sur 15 appels, on obtient 0, et on conclut que la méthode ne marche pas. On corrige le volume, pas la méthode.`,
      },
      {
        key: 'm1-lecon-02-cible',
        title: 'Construire une liste de cibles qualifiées',
        kind: 'lesson',
        durationMinutes: 10,
        body: `Une liste de 50 prospects tirés au hasard ne produit aucun rendez-vous : elle produit 50 conversations inutiles. On filtre, dans cet ordre.

1. ACTIVITÉ — l'établissement existe-t-il réellement ? Vend-il ou preste-t-il ? A-t-il une adresse, une zone de chalandise identifiable ?
2. PRÉSENCE EN LIGNE — a-t-il un site ? L'absence de site, un site vide et un site obsolète n'appellent pas la même ouverture (module M2). C'est LE filtre qui determine votre accroche : préparez votre argumentaire avant de composer.
3. TAILLE — un indépendant seul et une structure de 30 personnes n'ont ni le même besoin, ni le même budget, ni le même interlocuteur.
4. MOMENT — le secteur a-t-il une saisonnalité qui rend l'appel pertinent maintenant ? Un artisan du chauffage en septembre et le même artisan en mars ne s'appellent pas de la même façon.

Règle d'exclusion absolue : ne jamais appeler un prospect inscrit sur la liste de blocage (DNC) du CRM. Cette exclusion se vérifie AVANT de composer, pas pendant l'appel. Un prospect en liste de blocage n'est pas « un appel à faire plus tard » : c'est un appel à ne jamais faire.

NOTE DE QUALITÉ : les informations de votre liste (présence en ligne, taille, secteur) doivent être VÉRIFIÉES et datées. Une information inventée se découvre en 20 secondes et détruit la confiance pour le reste de l'appel.`,
      },
      {
        key: 'm1-lecon-03-argumentaire',
        title: "Préparer son argumentaire : ce qu'on retient, ce qu'on récite pas",
        kind: 'lesson',
        durationMinutes: 8,
        body: `On retient le script, on ne le récite pas. Un script récité s'entend et fait décrocher ; un script mémorisé libère l'attention pour écouter.

Ce qu'il faut connaître PAR CŒUR avant d'appeler (deux phrases) :
- L'ACCROCHE (extrait du script, formulation neutre) :
« Bonjour, est-ce que je parle bien à [prénom] ? Je me présente : [prénom], [entreprise], on ne se connaît pas personnellement. J'accompagne des professionnels dans la création de leur site internet et, en parcourant les entreprises de votre secteur, j'ai relevé votre établissement qui a retenu mon attention. »
- LA PREMIÈRE QUESTION (celle qui fait parler le client) :
« Aujourd'hui, vos nouveaux clients vous trouvent principalement par quel biais ? »

Ce qu'il faut adapter à chaque secteur : le nom du secteur, l'exemple de présence en ligne réellement observé (Google, Instagram, Facebook, annuaire professionnel), et le métier cite.

La règle qui fait la différence entre un récité et un échange : poser une question. Un agent qui pose une question obtient une information. Un agent qui récite obtient un « oui » poli — et un « oui » poli ne se transforme jamais en rendez-vous.`,
      },
      {
        key: 'm1-lecon-04-cadre',
        title: 'Vérifier le cadre avant de décrocher',
        kind: 'lesson',
        durationMinutes: 8,
        body: `Cinq contrôles, à faire AVANT de composer — jamais pendant l'appel.

1. LISTE DE BLOCAGE (DNC) : le prospect n'y figure pas. Vérification faite, pas supposée.
2. HORAIRES : je appelle dans les horaires autorisés (voir module M7 pour le détail et les exceptions).
3. ISSUE DE L'APPEL : je sais ce que je propose — un rendez-vous de 15 minutes, gratuit et non engageant. Je ne vends pas au premier appel, je ne demande aucun paiement, je ne demande pas de décision.
4. IDENTITÉ : je peux dire mon nom, mon entreprise, et pourquoi j'ai ce numéro (présence en ligne observée, référence sectorielle, entreprise du secteur).
5. TRAÇABILITÉ : je sais où je note le résultat (la session CRM), avec une suite (next step) et une date.

Ce qui est INTERDIT pendant la phase d'ouverture :
- Annoncer un prix au hasard. Un prix inventé engagement est un litige.
- Promettre un délai de livraison non confirmé par les opérations (voir module M4 : l'argument « 48 H » est une Claim à valider, pas une garantie).
- Argumenter une qualité, une disponibilité ou une caractéristique que vous n'avez pas vérifiées.

Un appel bien préparé est un appel où l'agent ne cherche pas ses mots : il cherche à comprendre.`,
      },
      {
        key: 'm1-exercice-01',
        title: 'Exercice — préparer une session de 15 appels',
        kind: 'exercise',
        durationMinutes: 20,
        body: `OBJECTIF : 20 minutes, une feuille, un résultat vérifiable par un tiers.

1. (3 min) Écrivez votre objectif de session en UNE phrase testable : secteur, zone, nombre d'appels, nombre de rendez-vous visés.
2. (10 min) Sélectionnez 15 prospects et remplissez pour chacun cinq colonnes : activité / présence en ligne (pas de site, site, site à améliorer) / taille / déclencheur de l'appel / autorisation vérifiée (hors DNC).
3. (4 min) Surlignez les 3 prospects que vous appellez EN PREMIER et justifiez chaque choix en une phrase.
4. (3 min) Rédigez votre accroche et votre première question, adaptées à ce secteur. Recopiez-les mot pour mot : au téléphone, on improvise mal.

VÉRIFICATION : un encadrant doit pouvoir relire votre feuille et répondre « c'est prêt » ou « il manque X ». S'il doit vous rappeler ce qu'il faut faire, l'exercice n'est pas terminé.

Échec frequent : 15 prospects « au hasard », sans colonne déclencheur. Reprenez l'étape 2.`,
      },
      {
        key: 'm1-checklist-01',
        title: 'Checklist — prêt à décrocher ?',
        kind: 'checklist',
        durationMinutes: 5,
        body: `À cocher avant CHAQUE session :

□ Ma phrase d'objectif est écrite, chiffrée et vérifiable.
□ Mes 15 cibles sont qualifiées : activité, présence en ligne, taille, déclencheur.
□ Aucun des prospects n'est en liste de blocage (DNC) — vérification faite.
□ Mon accroche et ma première question sont prêtes et adaptées au secteur.
□ Je sais quel rendez-vous je propose : 15 minutes, gratuit, non engageant.
□ Je sais où je note le résultat, la suite (next step) et la date de relance.
□ Je connais les horaires autorisés et ce que je ne dois PAS promettre (délai, prix).
□ Je connais mes trois premières objections et mes réponses (module M5).
□ Mon objectif d'appels et mon objectif de rendez-vous sont distincts.

Si une seule case n'est pas cochée, la session commence quand même — mais elle sera moins rentable. La checklist n'est pas de la bureaucratie : elle est ce qui sépare une session maîtrisée d'une session subie.`,
      },
    ],
    quiz: {
      key: 'm1-quiz',
      title: 'Quiz — Préparer sa session et sa cible',
      passingScore: TRAINING_QUIZ_PASSING_SCORE,
      maxAttempts: TRAINING_QUIZ_MAX_ATTEMPTS,
      questions: [
        {
          key: 'm1-q1',
          prompt: "Qu'est-ce qui rend un objectif de session réellement « testable » ?",
          options: [
            "Il décrit ce que l'agent va ressentir pendant l'appel",
            "Il peut être évalué par un chiffre à la fin de la session",
            "Il mentionne le secteur et la zone visés",
            "Il est écrit avant de composer le premier numéro",
          ],
          correctIndex: 1,
          explanation:
            "Un objectif testable se juge par un chiffre : « 15 appels, 1 rendez-vous ». S'il ne peut pas être vrai ou faux à la fin de la session, c'est un souhait, pas un objectif. Les autres propositions sont des bonnes pratiques, mais aucune ne rend l'objectif mesurable.",
        },
        {
          key: 'm1-q2',
          prompt: "Quel filtre applique-t-on EN PREMIER pour sélectionner un prospect ?",
          options: [
            "Sa taille, pour savoir quel budget viser",
            "Sa présence en ligne, pour préparer la bonne accroche",
            "L'activité réelle de l'établissement",
            "Le secteur, pour rester cohérent avec l'objectif de session",
          ],
          correctIndex: 2,
          explanation:
            "L'activité d'abord : si l'établissement n'exerce pas l'activité visée, tout le reste est inutile. La présence en ligne (2e filtre) est ce qui détermine l'accroche ; la taille (3e) sert à qualifier le besoin ; le secteur (4e) est un filtre de session, pas de cible.",
        },
        {
          key: 'm1-q3',
          prompt: "Un prospect figure sur la liste de blocage (DNC) du CRM. Que faites-vous ?",
          options: [
            "Vous l'appelez une fois pour vérifier que la demande est bien de lui",
            "Vous ne l'appelez pas, sans exception, et vous le notez",
            "Vous l'appelez, mais vous quittez immédiatement s'il répond",
            "Vous l'appelez le soir, ce qui est autorisé",
          ],
          correctIndex: 1,
          explanation:
            "La liste de blocage est une exclusion définitive : on ne l'appelle pas, point. Vérifier l'origine de la demande ou changer d'horaire ne rend pas l'appel acceptable — le demandeur d'exclusion est la personne elle-même.",
        },
        {
          key: 'm1-q4',
          prompt: "Pourquoi adapter l'accroche au secteur plutôt que la lire mot pour mot ?",
          options: [
            "Parce qu'une accroche lue mot pour mot fait entendre une récitation et fait décrocher",
            "Parce que le script d'origine est trop long",
            "Parce que les opérations exigent une formulation standardisée",
            "Parce qu'il faut savoir que le prospect sans site est un cas particulier",
          ],
          correctIndex: 0,
          explanation:
            "Un texte récité s'entend et ferme l'échange. Une accroche adaptée au secteur prouve que vous avez regardé l'établissement, et les questions obtiennent des réponses — là où la récitation n'obtient qu'un « oui » poli.",
        },
        {
          key: 'm1-q5',
          prompt: "Quand doit-on vérifier qu'un prospect n'est pas en liste de blocage (DNC) ?",
          options: [
            "Pendant l'appel, s'il semble mécontent",
            "Avant de composer le numéro",
            "À la clôture de la session CRM",
            "Seulement pour les prospectscus qui requests un rappel",
          ],
          correctIndex: 1,
          explanation:
            "La vérification se fait avant de composer : une exclusion ne se rattrape pas en cours d'appel. La note « liste DNC » fait partie de la préparation (module M1, leçon 2).",
        },
        {
          key: 'm1-q6',
          prompt: "Quelle pratique est explicitement INTERDITE pendant la phase d'ouverture ?",
          options: [
            "Proposer un rendez-vous de 15 minutes, gratuit et non engageant",
            "Annoncer un prix au hasard",
            "Demander comment le prospect trouve ses clients aujourd'hui",
            "Préciser son nom et son entreprise",
          ],
          correctIndex: 1,
          explanation:
            "Un prix annoncé au hasard devient un engagement. Le rendez-vous de 15 minutes gratuit et non engageant est au contraire LA proposition prévue par le script à ce stade. Les autres options sont les bons réflexes de l'ouverture.",
        },
      ],
    },
  },

  // =========================================================================
  // M2 — OUVRIR ET OBTENIR L'AUTORISATION
  // =========================================================================
  {
    key: 'm2-ouverture',
    title: 'M2 — Ouvrir et obtenir l’autorisation',
    objective:
      "Ouvrir l'appel en 30 secondes, identifier le cas du script qui correspond à la situation du prospect et obtenir l'autorisation de poursuivre l'échange.",
    description:
      "Le cœur du script : une accroche, puis six situations d'ouverture. On apprend à reconnaître le cas en quelques secondes, à poser la bonne question et à ne jamais forcer un prospect qui n'en a pas besoin.",
    durationMinutes: 60,
    isRequired: true,
    lessons: [
      {
        key: 'm2-lecon-01-accroche',
        title: "L'accroche : 30 secondes, et une seule question",
        kind: 'lesson',
        durationMinutes: 10,
        body: `EXTRAIT DU SCRIPT (formulation neutre — le script d'origine dit « je suis tombée ») :

« Bonjour, est-ce que je parle bien à [prénom] ? Je me présente : [prénom], [entreprise], on ne se connaît pas personnellement. J'accompagne des professionnels dans la création de leur site internet et, en parcourant les entreprises de votre secteur, j'ai relevé votre établissement qui a retenu mon attention. J'ai regardé un petit peu votre présence en ligne et j'ai vu que vous étiez référencé sur Google, Instagram, etc. Mais sauf erreur de ma part, vous n'avez pas encore de site internet. C'est volontaire ou c'est quelque chose que vous avez déjà envisagé ? »

CE QUE FAIT L'ACCROCHE, DANS L'ORDRE :
1. IDENTITÉ — qui parle, et au nom de qui.
2. AUTORISATION — « est-ce que je peux vous garder 30 secondes ? » : on ne continue pas sans la réponse.
3. PREUVE — ce que vous avez réellement observé (une recherche en ligne, une présence sectorielle).
4. QUESTION — une seule, fermée, facile à répondre.

CE QU'ELLE NE FAIT PAS : elle ne demande pas encore de rendez-vous, elle ne parle pas de prix, elle ne récite pas de recette. L'objectif unique de l'accroche est d'obtenir le droit de poser la question suivante.

MÉTHODE : mémorisez la STRUCTURE (identité → autorisation → preuve → question), pas les mots. Les mots changent avec le secteur ; la structure, non.`,
      },
      {
        key: 'm2-lecon-02-cas-satisfait',
        title: 'Cas — le prospect a un site et en est satisfait',
        kind: 'lesson',
        durationMinutes: 8,
        body: `SITUATION : le prospect a un site et en est satisfait.

QUESTION DE DÉPART (extrait du script) :
« J'ai donc regardé un petit peu votre présence en ligne et notamment votre site internet. Est-ce qu'aujourd'hui vous êtes pleinement satisfait de votre site et de ce qu'il apporte à votre activité ? »

SI LA RÉPONSE EST « OUI, J'EN SUIS SATISFAIT » — le script ajoute une question de preuve :
« Très bien, et aujourd'hui vous avez le sentiment qu'il vous apporte réellement des demandes ou de nouveaux clients ? »

PUIS LA SORTIE HONNÊTE (extrait du script) :
« Parfait, dans ce cas je ne vais pas vous proposer quelque chose dont vous n'avez pas besoin. Néanmoins, puisque vous connaissez l'importance d'avoir un site qui fonctionne bien, auriez-vous autour de vous un professionnel ou une entreprise qui, contrairement à vous, n'a pas encore de site internet ou qui aurait justement besoin d'améliorer le sien ? »

CE QU'IL FAUT RETENIR :
- On ne conteste PAS un client satisfait. On le remercie, on ne force rien.
- La question de preuve est la seule qui compte ici : « vous apporte-t-il réellement des demandes ? » Elle déplace la conversation du site vers le résultat sans critiquer.
- La sortie par le referral est légitime : demander un contact, pas vendre. Si la réponse est non, on remercie et on raccroche proprement.`,
      },
      {
        key: 'm2-lecon-03-cas-ameliorer',
        title: 'Cas — le prospect a un site qui pourrait être amélioré',
        kind: 'lesson',
        durationMinutes: 8,
        body: `SITUATION : le prospect a un site, mais « ça pourrait être amélioré ».

QUESTION (extrait du script) :
« D'accord, si vous pouviez changer UNE seule chose sur votre site aujourd'hui, ce serait quoi ? »

PUIS LA RÉFORMULATION (extrait du script) :
« Très bien, notre objectif n'est pas forcément de repartir de zéro ou de vous faire refaire entièrement un site qui existe déjà. On regarde d'abord ce qui fonctionne, ce qui peut être conservé, et surtout ce qui pourrait être amélioré pour que votre site serve davantage votre activité. »

CE QU'IL FAUT RETENIR :
- LA QUESTION FERMÉE (« une seule chose ») est la clé : elle force une réponse courte et concrète au lieu d'une énumération de problèmes. Un prospect qui se plaint de trois choses ne sait pas ce qu'il veut ; un prospect qui en cite une sait ce qu'il doit obtenir.
- On ne dit JAMAIS « on va refaire votre site ». On dit : ce qui marche reste, on améliore le reste. C'est un argument de risque, pas un argument commercial.
- La suite logique : on demande à voir le site, on propose un regard à 15 minutes (module M6).`,
      },
      {
        key: 'm2-lecon-04-cas-insatisfait',
        title: 'Cas — le prospect n\'est pas satisfait de son site',
        kind: 'lesson',
        durationMinutes: 8,
        body: `SITUATION : le prospect a un site et n'en est pas satisfait.

QUESTION (extrait du script) :
« D'accord, qu'est-ce qui vous déçoit principalement aujourd'hui ? »

PUIS LA PRIORISATION (extrait du script) :
« Et si vous pouviez changer UNE seule chose sur votre site, quelle serait votre priorité ? »

PUIS LA REFORMULATION (extrait du script) :
« Très bien, donc si je comprends bien, votre problème aujourd'hui est surtout [le site ne reflète plus votre entreprise / il ne génère pas suffisamment de demandes / il est trop vieux / il est difficile à modifier]. C'est justement là que notre accompagnement peut être intéressant pour vous. »

PUIS LE CADRE (extrait du script) :
« Avant de parler de quoi que ce soit, on peut regarder votre site actuel, identifier ce qui mérite réellement d'être amélioré et voir s'il existe une solution pertinente pour vous. L'objectif n'est pas de vous vendre un nouveau site à tout prix, mais de déterminer comment faire en sorte que celui-ci serve réellement votre activité. »

CE QU'IL FAUT RETENIR :
- La reformulation nomme le problème AVEC SES MOTS. C'est ce qui prouve l'écoute, et c'est ce qui permet de vérifier qu'on a compris.
- On ne se prononce pas encore sur le prix ni sur le délai : le rendez-vous de diagnostic vient d'abord.
- On ne dit jamais « votre site est mauvais ». On dit « il ne sert plus votre activité ».
- Attention : ne proposez JAMAIS de corriger vous-même le site d'un prospect pendant l'appel. C'est un engagement commercial.`,
      },
      {
        key: 'm2-lecon-05-deja-pense',
        title: "Cas — le prospect y a déjà pensé (site prévu ou en cours)",
        kind: 'lesson',
        durationMinutes: 8,
        body: `SITUATION : le prospect a un site, ou l'a envisagé, mais ne l'a pas encore fait.

QUESTION (extrait du script) :
« Qu'est-ce qui a fait que vous ne l'avez pas encore fait jusqu'à maintenant ? »

PUIS LA RECONNAISSANCE (extrait du script) :
« D'accord, je comprends mieux. Je vous pose la question parce que c'est justement mon métier : j'accompagne des professionnels dans la création de leur site et de leur présence en ligne. Ce qui serait intéressant pour vous, ce serait surtout de voir comment il pourrait réellement vous servir, vous rendre plus facilement visible, présenter votre activité correctement, et surtout faciliter le passage entre quelqu'un qui vous découvre et quelqu'un qui vous contacte. »

PUIS LA QUESTION DE CANAL (extrait du script) :
« Aujourd'hui, vos nouveaux clients vous trouvent principalement par quel biais ? Et quand quelqu'un entend parler de vous et veut découvrir votre travail avant de vous contacter, il va essentiellement sur Instagram, Google, Facebook… c'est bien ça ? »

CE QU'IL FAUT RETENIR :
- La question « qu'est-ce qui vous a retenu jusqu'à maintenant ? » est la plus utile de tout le script : elle fait apparaître l'obstacle réel (le budget, le temps, la peur du résultat, un associé qui bloque).
- On ne conteste pas la décision déjà prise : on cherche ce qui a bloqué. Si un prestataire est déjà choisi, c'est l'objet de la leçon 5 du module M5.
- La question sur les canaux d'acquisition ouvre la découverte (module M3) : c'est là que se joue la suite.`,
      },
      {
        key: 'm2-lecon-06-jamais-besoin',
        title: "Cas — le prospect n'a jamais eu besoin de site",
        kind: 'lesson',
        durationMinutes: 8,
        body: `SITUATION : le prospect ne s'est jamais posé la question : son activité fonctionne déjà, notamment par bouche-à-oreille.

RÉACTION (extrait du script) :
« Je comprends, et si votre activité fonctionne déjà comme ça, c'est une excellente chose. Par curiosité, aujourd'hui, vos clients arrivent principalement par le bouche-à-oreille ? »

PUIS LA QUESTION CLÉ (extrait du script) :
« Par contre, quand quelqu'un entend parler de votre entreprise et veut se renseigner sur vous avant de vous contacter, vous savez où il va généralement chercher ses informations ? »

PUIS LE CADRE (extrait du script) :
« L'objectif d'un site ne serait pas de remplacer ce qui vous apporte déjà des clients, mais de compléter ce parcours. Parce qu'entre quelqu'un qui vous contacte réellement, il y a souvent une étape où la personne va vous chercher sur internet, comparer, regarder votre travail, vos prestations, vos tarifs, ou simplement essayer de se rassurer sur votre entreprise. Et aujourd'hui, vous n'avez pas forcément la maîtrise de ce qu'elle trouve à ce moment-là. »

PUIS LA FORMULE DE CLÔTURE (extrait du script) :
« La question serait plutôt : est-ce qu'un site pourrait vous permettre de transformer davantage de ces personnes qui s'intéressent déjà à vous en client ? C'est justement ce qu'on peut déterminer ensemble en une quinzaine de minutes. »

CE QU'IL FAUT RETENIR :
- On ne contredit pas un réflexe qui fonctionne : « si votre activité fonctionne déjà comme ça, c'est une excellente chose » — c'est la phrase qui désamorce la résistance.
- On déplace la discussion vers la FRACTION de marché qui ne vous connaît pas encore, pas vers votre offre.
- Si le prospect reste fermé, on remercie et on raccroche. Un « non » net vaut mieux qu'un rendez-vous non tenu.`,
      },
      {
        key: 'm2-exercice-01',
        title: 'Exercice — ouvrir 6 appels et identifier le cas',
        kind: 'exercise',
        durationMinutes: 25,
        body: `OBJECTIF : 25 minutes, six ouvertures écrites, six cas identifiés.

Pour chacune des six situations ci-dessous, écrivez : (a) la PREMIÈRE question que vous posez, (b) le cas du script correspondant, (c) votre phrase de sortie.

1. Le prospect n'a aucun site et n'y a jamais pensé.
2. Le prospect n'a aucun site mais dit « j'y ai déjà pensé, mais je n'ai pas eu le temps ».
3. Le prospect a un site et répond « oui, j'en suis très satisfait ».
4. Le prospect a un site et répond « oui, mais il pourrait être amélioré ».
5. Le prospect a un site et répond « non, je n'en suis pas satisfait ».
6. Le prospect a un site réalisé par quelqu'un d'autre et en est content.

VÉRIFICATION :
- Vos six premières questions doivent être DIFFÉRENTES les unes des autres (une question par cas, pas une question universelle).
- Pour le cas 3, votre sortie ne doit contenir aucune vente : uniquement une demande de referral ou une fin polie.
- Pour le cas 6, votre question doit chercher ce qui a été décidé et ce qui reste ouvert.

Échec fréquent : réutiliser l'accroche « vous n'avez pas encore de site » face à un prospect qui en a un. C'est un signal d'inattention qui détruit la suite de l'appel.`,
      },
      {
        key: 'm2-checklist-01',
        title: "Checklist — l'ouverture et l'autorisation",
        kind: 'checklist',
        durationMinutes: 5,
        body: `À vérifier pendant les 30 premières secondes de l'appel :

□ Je me suis identifié (nom, entreprise) en une phrase.
□ J'ai demandé l'autorisation de continuer (30 secondes).
□ J'ai cité une preuve RÉELLE et vérifiée (présence en ligne observée, secteur).
□ J'ai posé UNE question, fermée, à laquelle on peut répondre par une phrase.
□ J'ai identifié le cas du script (sans site / satisfait / à améliorer / insatisfait / déjà pensé / jamais eu besoin).
□ Je n'ai pas parlé de prix ni de délai.
□ Je n'ai pas présenté mon offre avant d'avoir compris la situation.
□ Si le prospect a un site, je ne lui ai pas dit « vous n'avez pas de site ».
□ J'ai noté dans le CRM le cas retenu et la phrase de l'ouverture utilisée.

Rappel : l'ouverture n'a qu'un objectif — être autorisé à poser la question suivante. Tout ce qui la dépasse (valeur, objections, closing) appartient aux modules M3 à M6.`,
      },
    ],
    quiz: {
      key: 'm2-quiz',
      title: 'Quiz — Ouvrir et obtenir l’autorisation',
      passingScore: TRAINING_QUIZ_PASSING_SCORE,
      maxAttempts: TRAINING_QUIZ_MAX_ATTEMPTS,
      questions: [
        {
          key: 'm2-q1',
          prompt: "Quel est l'objectif unique de l'accroche d'ouverture ?",
          options: [
            "Présenter l'entreprise et ses tarifs",
            "Obtenir l'autorisation de poser la question suivante",
            "Mettre en valeur l'expérience de l'agent",
            "Vérifier que le prospect a bien un site",
          ],
          correctIndex: 1,
          explanation:
            "L'accroche sert à une seule chose : obtenir le droit de continuer l'échange. Les tarifs, l'expérience et le diagnostic du site viennent après, quand le prospect a donné son accord.",
        },
        {
          key: 'm2-q2',
          prompt: "Un prospect a un site et en est très satisfait. Que faites-vous ?",
          options: [
            "Vous lui proposez de refaire son site pour gagner en visibilité",
            "Vous lui demandez s'il a dans son entourage un professionnel qui n'a pas de site, puis vous le remerciez",
            "Vous lui demandez combien il a payé son site",
            "Vous insistez sur les défauts que vous avez repérés",
          ],
          correctIndex: 1,
          explanation:
            "Le script ne conteste jamais un client satisfait : on ne propose rien dont il n'a pas besoin, et on sort par la demande de referral. Insister sur les défauts d'un site qu'on aime est la manière la plus rapide de perdre la confiance.",
        },
        {
          key: 'm2-q3',
          prompt: "Pourquoi la question « si vous pouviez changer UNE seule chose, ce serait quoi ? » est-elle puissante ?",
          options: [
            "Elle oblige le prospect à énumérer tous ses problèmes",
            "Elle fait gagner du temps sur un appel court",
            "Elle force une réponse courte et concrète, donc une priorité identifiable",
            "Elle permet de proposer immédiatement un devis",
          ],
          correctIndex: 2,
          explanation:
            "Une seule chose = une priorité. Un prospect qui en cite trois ne sait pas ce qu'il veut et ne peut pas juger une proposition ; un prospect qui en cite une sait ce qu'il doit obtenir et peut dire si on l'a atteint.",
        },
        {
          key: 'm2-q4',
          prompt: "Quelle est la meilleure façon de traiter la réaction « je n'ai jamais eu besoin de site » ?",
          options: [
            "Expliquer qu'un site est indispensable de nos jours",
            "Lui demander quel est son budget",
            "Reconnaître que son activité fonctionne déjà, puis faire porter la discussion sur ce que trouvent les personnes qui vous découvrent",
            "Raccrocher poliment sans autre question",
          ],
          correctIndex: 2,
          explanation:
            "Le script commence par « je comprends, et si votre activité fonctionne déjà comme ça, c'est une excellente chose ». On ne contredit pas un mécanisme qui fonctionne : on déplace la conversation vers l'étape que le prospect ne maîtrise pas — ce que la personne trouve sur internet avant de le contacter.",
        },
        {
          key: 'm2-q5',
          prompt: "Dans l'accroche, quelle est la fonction de la phrase sur la présence en ligne (Google, Instagram…) ?",
          options: [
            "Montrer que vous avez fait un travail de recherche pour ce prospect",
            "Faire peur au prospect en lui décrivant son site",
            "Introduire le prix",
            "Obtenir une information sur son budget",
          ],
          correctIndex: 0,
          explanation:
            "C'est la PREUVE : elle montre que l'appel n'est pas aléatoire. On cite ce que l'on a réellement observé, rien de plus — inventer une observation se vérifie immédiatement.",
        },
        {
          key: 'm2-q6',
          prompt: "Que faites-vous si, à la fin de l'ouverture, le prospect n'est pas disponible et demande un rappel ?",
          options: [
            "Vous insistez pour avoir l'information maintenant",
            "Vous convenez d'un créneau précis de rappel et vous le notez dans le CRM avec une suite",
            "Vous raccrochez sans noter, il vous rappellera",
            "Vous enchaînez sur la présentation de vos réalisations",
          ],
          correctIndex: 1,
          explanation:
            "Un rappel demandé est un rendez-vous obtenu : on fixe l'heure, on la note dans le CRM avec une date de relance, et on raccroche. Un rappel non daté est un prospect perdu.",
        },
      ],
    },
  },

  // =========================================================================
  // M3 — DÉCOUVRIR, QUALIFIER, REFORMULER
  // =========================================================================
  {
    key: 'm3-decouverte',
    title: 'M3 — Découvrir, qualifier, reformuler',
    objective:
      'Conduire une découverte courte qui fait apparaître le besoin réel, vérifier par la reformulation que l\'on a compris, et qualifier un prospect pour décider de la suite.',
    description:
      "Ce que le script ne développe pas. On apprend à écouter, à ne pas parler de soi pendant les deux premières minutes, à reformuler avec les mots du client, et à qualifier avec un minimum d'informations utiles.",
    durationMinutes: 45,
    isRequired: true,
    lessons: [
      {
        key: 'm3-lecon-01-ecoute',
        title: 'La découverte : trois questions, pas un interrogatoire',
        kind: 'lesson',
        durationMinutes: 8,
        body: `Un interrogatoire produit des réponses défensives. Une découverte produit une information.

LA RÈGLE DES DEUX MINUTES : pendant les deux premières minutes après l'ouverture, vous ne parlez pas de votre offre. Vous posez des questions et vous notez.

Les TROIS questions qui font le travail (dans cet ordre) :
1. « Aujourd'hui, vos nouveaux clients vous trouvent principalement par quel biais ? » (source actuelle)
2. « Quand quelqu'un entend parler de vous et veut découvrir votre travail avant de vous contacter, où va-t-il chercher ? » (parcours de décision)
3. « Qu'est-ce qui vous a fait ne pas le faire jusqu'à maintenant ? » (obstacle — module M2, cas « déjà pensé »)

À VÉRIFIER : après chaque réponse, on a au moins UNE information vérifiable (un canal, un concurrent, un motif). Si la réponse est un « ça dépend » ou un « rien de spécial », on ne passe pas à la question suivante : on creuse (« qui vous amène le plus de clients en ce moment ? »).

CE QU'IL NE FAUT PAS FAIRE : enchaîner trois questions d'affilée sans reprendre la réponse. Une découverte sans reformulation n'est pas une découverte, c'est un interrogatoire.`,
      },
      {
        key: 'm3-lecon-02-reformulation',
        title: 'La reformulation : vérifier avant de proposer',
        kind: 'lesson',
        durationMinutes: 8,
        body: `La reformulation est le test de vérité de l'écoute. Elle a deux formes, et les deux sont dans le script.

FORME 1 — REFORMULER LE PROBLÈME (extrait du script, cas « site insatisfait ») :
« Très bien, donc si je comprends bien, votre problème aujourd'hui est surtout [le site ne reflète plus votre entreprise / il ne génère pas suffisamment de demandes / il est trop vieux / il est difficile à modifier]. »

FORME 2 — VALIDER L'INFORMATION (extrait du script, cas « pas de site ») :
« Je regarde un petit peu votre présence en ligne… sauf erreur de ma part, vous n'avez pas encore de site internet. C'est volontaire ou c'est quelque chose que vous avez déjà envisagé ? »

MÉTHODE EN TROIS TEMPS :
1. REPRENDRE les mots du client, pas les vôtres.
2. NOMMER le problème en une phrase simple.
3. LAISSER LE CLIENT VALIDER : « c'est bien ça ? »

ERREUR FRÉQUENTE : reformuler avec le vocabulaire du produit (« vous avez besoin d'un site vitrine avec formulaire de contact ») alors que le client a parlé de « gens qui me trouvent mais qui comprennent pas ce que je fais ». Le premier est un discours de vente, le second est une preuve d'écoute.

Test : si le client dit « oui, exactement » ou corrige votre reformulation, vous avez compris. S'il répond « euh… » ou change de sujet, vous n'avez pas compris — et il vaut mieux redemander que proposer.`,
      },
      {
        key: 'm3-lecon-03-qualification',
        title: 'Qualifier : les quatre informations qui décident de la suite',
        kind: 'lesson',
        durationMinutes: 10,
        body: `Qualifier, c'est décider quoi faire de cet appel. Quatre informations suffisent — pas davantage, l'appel de découverte dure quelques minutes.

1. LE BESOIN EXPLICITE : ce que le prospect veut, formulé par lui. (« J'aimerais que les gens comprennent ce que je fais », « je veux des demandes », « je veux un site simple ».)
2. LE CANAL ACTUEL : d'où viennent les clients aujourd'hui, et ce qui fonctionne déjà. (« Tout vient du bouche-à-oreille », « les gens me trouvent sur Instagram ».)
3. LE FREIN : ce qui empêche aujourd'hui. (« le temps », « le budget », « je ne sais pas par où commencer », « mon associé décide ».)
4. L'INTERLOCUTEUR : la personne a-t-elle le pouvoir de décider ? (voir leçon suivante)

DEUX QUALIFICATIONS QUE L'AGENT NE DOIT PAS FAIRE :
- Qualifier par PRÉSENCE : déduire l'absence de besoin parce que le prospect ne semble pas inspiré. Le silence n'est pas un refus.
- Qualifier par BUDGET : demander « vous avez prévu combien ? » pendant la découverte. Le budget se cadre au moment de la proposition, pas avant (module M4).

CE QUE LA QUALIFICATION PRODUIT : une décision de suite, écrite dans le CRM — rendez-vous obtenu, rappel à fixer, ou prospect à laisser reposer avec une date de reprise.`,
      },
      {
        key: 'm3-lecon-04-interlocuteur',
        title: "Trouver le bon interlocuteur",
        kind: 'lesson',
        durationMinutes: 9,
        body: `Le script contient une indication directe sur ce point (extrait) :
« Quelqu'un doit justement me faire le site ? Très bien, vous avez déjà défini avec cette personne ce que vous souhaitez ? Avez-vous déjà reçu le devis ? Si non : très bien, donc vous avez quelqu'un mais le projet n'est pas encore complètement défini. »

Trois cas, trois attitudes :
1. JE SUIS LE DÉCIDEUR — on continue la découverte normalement, on parle de son besoin et de son activité.
2. JE N'AI PAS LE POUVOIR — on ne force rien et on ne donne pas de prix. On demande QUI décide et QUAND cette personne est joignable, puis on obtient le passage de relais : « est-ce que je peux l'appeler, ou préférez-vous lui en parler ? »
3. C'EST DÉJÀ DÉCIDÉ AILLEURS — on ne se bat pas contre un prestataire en place (module M5, leçon 5).

LA RÈGLE : ne jamais donner un prix, un délai ou un engagement à quelqu'un qui ne décide pas. Il le transmettra de travers — c'est mécanique, pas de la malveillance.

BONUS : le script propose une alternative très utile quand la décision est déjà prise : « je peux regarder votre activité et vous présenter en 15 minutes ce que nous ferons de notre côté et à quel tarif. Vous aurez ensuite deux propositions concrètes à comparer et vous choisirez simplement celle qui vous paraît la plus pertinente. » Deux options, zéro risque.`,
      },
      {
        key: 'm3-lecon-05-note-crm',
        title: 'Noter la synthèse dans le CRM',
        kind: 'lesson',
        durationMinutes: 10,
        body: `Une découverte qui n'est pas écrite est une découverte qui sera refaite. La saisie fait partie de l'appel, pas de la pause-déjeuner.

LES 5 CHAMPS À REMPLIR (dans la session CRM) :
1. CAS D'OUVERTURE retenu (sans site / satisfait / à améliorer / insatisfait / jamais eu besoin) — il conditionne la suite.
2. RÉPONSE DU PROSPECT en une phrase, avec SES mots : « veut un site simple parce que les clients comprennent pas son métier ».
3. FREIN identifié (temps / budget / décision / rien identifié).
4. NEXT STEP : ce qui se passe maintenant (rendez-vous le X, rappel le X à telle heure, envoi de la proposition le X).
5. DATE DE RELANCE : obligatoire dès qu'un rendez-vous n'est pas obtenu immédiatement.

RÈGLE DE QUALITÉ : une note doit être LISIBLE PAR UN TIERS. Écrire « pas intéressé » ne sert à rien six jours plus tard. Écrire « pas de budget ce mois-ci, à recontacter en septembre » sert à tout.

ERREUR FRÉQUENTE : remplir la next step avec « rappeler » et ne jamais y revenir. La next step est l'engagement du commercial, pas celui du prospect.`,
      },
      {
        key: 'm3-exercice-01',
        title: 'Exercice — reformuler et qualifier',
        kind: 'exercise',
        durationMinutes: 20,
        body: `OBJECTIF : 20 minutes, six reformulations écrites.

Pour chacune des six réponses de prospect ci-dessous, écrivez :
(a) une REFORMULATION en une phrase, avec les mots du client ;
(b) la question de VALIDATION que vous ajoutez ;
(c) l'information de qualification que vous en tirez (besoin / canal / frein).

1. « On a du bouche-à-oreille, c'est mon mari qui s'en occupe des clients. »
2. « Les gens me trouvent sur Instagram mais ils trouvent pas mes tarifs. »
3. « J'aimerais bien un truc plus moderne, le mien date de 2015. »
4. « On m'a déjà dit que ça coûtait 5 000 €, j'ai pas le budget. »
5. « Faut que j'en parle à mon associé. »
6. « Non merci, on n'en a pas besoin, on a notre imprimerie. »

VÉRIFICATION :
- Aucune reformulation ne doit contenir de vocabulaire de produit (site vitrine, formulaire, referencing, SEO).
- La réponse 5 ne doit JAMAIS recevoir un prix ni un délai : elle demande qui décide.
- La réponse 6 doit se terminer par une sortie polie, pas par une relance.

Échec fréquent : reformuler trop long. Une reformulation, c'est UNE phrase, pas trois.`,
      },
      {
        key: 'm3-checklist-01',
        title: 'Checklist — découverte et qualification',
        kind: 'checklist',
        durationMinutes: 5,
        body: `Pendant et juste après l'appel :

□ J'ai posé au moins UNE question de découverte (source de clients, parcours, frein).
□ J'ai obtenu au moins une information vérifiable, pas seulement un accord de principe.
□ J'ai reformulé le besoin avec les mots du client.
□ Le client a validé ma reformulation (ou l'a corrigée — c'est pareil).
□ J'ai identifié le frein (ou noté explicitement « aucun frein identifié »).
□ J'ai vérifié si mon interlocuteur décide.
□ Je n'ai donné ni prix, ni délai, ni engagement à un non-décideur.
□ Ma note CRM contient : cas d'ouverture, réponse en une phrase, frein, next step, date de relance.
□ La next step a une DATE.

Si trois cases de la première moitié ne sont pas cochées, l'appel n'a pas été une découverte : c'était une conversation.`,
      },
    ],
    quiz: {
      key: 'm3-quiz',
      title: 'Quiz — Découvrir, qualifier, reformuler',
      passingScore: TRAINING_QUIZ_PASSING_SCORE,
      maxAttempts: TRAINING_QUIZ_MAX_ATTEMPTS,
      questions: [
        {
          key: 'm3-q1',
          prompt: "Combien de temps l'agent doit-il parler de son offre au début de l'appel ?",
          options: [
            "Les deux premières minutes, pour installer la crédibilité",
            "Aucune : pendant les deux premières minutes, on pose des questions et on note",
            "Environ le tiers de l'appel",
            "Uniquement lorsque le prospect pose une question sur les tarifs",
          ],
          correctIndex: 1,
          explanation:
            "La règle des deux minutes : d'abord on comprend, ensuite on parle. Un agent qui présente son offre immédiatement obtient un monologue et aucune information exploitable.",
        },
        {
          key: 'm3-q2',
          prompt: "Comment doit être formulée une reformulation efficace ?",
          options: [
            "Avec le vocabulaire du produit, pour faire professionally",
            "Le plus court possible, en mots techniques",
            "Avec les mots du client, en une phrase, suivie d'une demande de validation",
            "Sous forme de trois questions ouvertes",
          ],
          correctIndex: 2,
          explanation:
            "Reformuler, c'est rendre compte de ce qu'on a compris, dans les mots de l'autre. La validation (« c'est bien ça ? ») est ce qui distingue une reformulation d'un résumé intelligent.",
        },
        {
          key: 'm3-q3',
          prompt: "Le prospect répond « euh… » à votre reformulation. Que faites-vous ?",
          options: [
            "Vous poursuivez avec l'argumentation pour ne pas perdre de temps",
            "Vous redemandez avec un exemple simple, ou vous reformulez autrement",
            "Vous considerz que le besoin est confirmé",
            "Vous raccrochez et notez le prospect comme non qualifié",
          ],
          correctIndex: 1,
          explanation:
            "Un « euh… » signale une reformulation ratée. Il vaut mieux une question de plus qu'une proposition faite sur un mauvais problème : proposer sur une mauvaise compréhension est contre-productif, et cela se sent immédiatement.",
        },
        {
          key: 'm3-q4',
          prompt: "Quelle information NE fait PAS partie de la qualification ?",
          options: [
            "Le besoin explicite du prospect",
            "Le canal par lequel il trouve ses clients aujourd'hui",
            "Le budget prévu par le prospect",
            "Le frein qui l'empêche d'agir aujourd'hui",
          ],
          correctIndex: 2,
          explanation:
            "Le budget se cadre au moment de la proposition. Le demander pendant la découverte fait passer l'appel pour une demande d'argent et fait fuir la réponse utile — qui est le frein réel.",
        },
        {
          key: 'm3-q5',
          prompt: "Vous êtes au téléphone avec quelqu'un qui ne décide pas. Quelle est la bonne conduite ?",
          options: [
            "Lui donner quand même le tarif, il sera transmis",
            "Lui demander qui décide et quand cette personne est joignable, puis organiser le passage de relais",
            "Insister pour obtenir un rendez-vous avec lui-même",
            "Rappeler plus tard pour vérifier s'il a devenu décideur",
          ],
          correctIndex: 1,
          explanation:
            "Un prix ou un délai communiqué à un non-décideur sera transmis de travers : c'est mécanique. On identifie le décideur, on demande le relais, et on obtient le passage — c'est ce que fait le script (« quelqu'un doit justement me faire le site ? »).",
        },
        {
          key: 'm3-q6',
          prompt: "Quelle note CRM permet de reprendre un prospect dans six mois ?",
          options: [
            "« Pas intéressé »",
            "« Budget 2026 : 3 000 € max, à recontacter en septembre »",
            "« Rendez-vous le 12 »",
            "« A un site, à améliorer »",
          ],
          correctIndex: 1,
          explanation:
            "Une note utile est datée, chiffrée et orientée vers l'action : le frein, l'échéance, la prochaine date. Les trois autres notations sont vraies mais ne permettent aucune reprise.",
        },
      ],
    },
  },

  // =========================================================================
  // M4 — ARGUMENTER LA VALEUR
  // =========================================================================
  {
    key: 'm4-argumentation',
    title: 'M4 — Argumenter la valeur',
    objective:
      "Argumenter par le bénéfice avant la fonctionnalité, s'appuyer sur une preuve locale, présenter le prix de manière lisible et manier la promesse de délai avec honnêteté.",
    description:
      "Le script fournit quatre arguments de valeur : le parcours de décision, la preuve locale, l'accessibilité du prix et le délai de production. Ce module les ordonne et fixe les limites : le « 48 H » est une claim à valider avec les opérations, jamais une garantie.",
    durationMinutes: 45,
    isRequired: true,
    lessons: [
      {
        key: 'm4-lecon-01-benefice',
        title: 'Bénéfice avant fonctionnalité',
        kind: 'lesson',
        durationMinutes: 8,
        body: `La règle qui change tout : on ne commence JAMAIS par ce qu'on fait, on commence par ce que ça change pour le client.

LA STRUCTURE EN TROIS TEMPS :
1. SITUATION — « je comprends que vous voulez [bénéfice formulé par le client] ».
2. CONSÉQUENCE — « aujourd'hui, ce qui vous manque, c'est [ce qui bloque, en une phrase] ».
3. MOYEN — « ce qu'on fait, c'est [une phrase] » — et seulement là, on parle de ce qu'on propose.

EXEMPLE (projet « site vitrine » du script) :
SITUATION : « vous voulez que les gens qui vous découvrent comprennent ce que vous faites ».
CONSÉQUENCE : « aujourd'hui, ils vous trouvent sur Instagram, ils comparent, ils ne trouvent ni vos prestations ni vos tarifs, et vous ne maîtrisez pas ce qu'ils trouvent ».
MOYEN : « on construit un site qui présente votre activité et facilite le passage vers le contact ».

LA RÈGLE DE TEST : si vous pouvez supprimer la phrase du MOYEN et que l'échange reste pertinent, c'est que votre phrase du MOYEN était inutile. Tant qu'elle reste nécessaire, c'est qu'elle est trop technique.

DANGER : le premier réflexe d'un commercial est de cascader ses qualités. Résistez : la caractéristique n'intéresse que parce qu'elle produit un bénéfice.`,
      },
      {
        key: 'm4-lecon-02-parcours',
        title: 'Le parcours de décision : voir, comparer, contacter',
        kind: 'lesson',
        durationMinutes: 8,
        body: `L'argument le plus solide du script est structurel : il ne parle pas de site, il parle d'un PARCOURS HUMAIN.

EXTRAIT DU SCRIPT :
« Parce qu'entre quelqu'un qui vous contacte réellement, il y a souvent une étape où la personne va vous chercher sur internet, comparer, regarder votre travail, vos prestations, vos tarifs, ou simplement essayer de se rassurer sur votre entreprise. Et aujourd'hui, vous n'avez pas forcément la maîtrise de ce qu'elle trouve à ce moment-là. »

LA CHAÎNE À RÉPÉTER AU PROSPECT :
VOIR (il tombe sur vous) → COMPARER (il hésite entre vous et d'autres) → CONTACTER (il se décide) → CONFIER (il commande).

L'ARGUMENT QUI EN découle :
« Entre les deux, il y a souvent une étape où la personne va vous chercher sur internet, comparer, regarder votre travail, vos prestations, vos tarifs, ou simplement essayer de se rassurer sur votre entreprise. »

POURQUOI CELA FONCTIONNE : c'est le seul argument du script qui ne dépende ni de notre offre, ni du secteur, ni du prix. Il décrit une étape que le prospect a DÉJÀ VÉCUE. On peut donc le poser sans avoir à justifier quoi que ce soit.

VÉRIFICATION AU TELÉPHONE : demandez au prospect « quand quelqu'un vous cherche avant de vous contacter, qu'est-ce qu'il regarde en premier ? ». S'il répond « les photos », « les tarifs » ou « les avis », vous venez de trouver son besoin réel.`,
      },
      {
        key: 'm4-lecon-03-preuve',
        title: 'La preuve locale : des références, pas des promesses',
        kind: 'lesson',
        durationMinutes: 8,
        body: `Le script s'appuie sur la proximité : « j'accompagne des professionnels », « en regardant les entreprises de votre secteur », « vous pouvez consulter des réalisations ». La version opérationnelle de cet argument est la preuve LOCALE et VÉRIFIABLE.

TROIS NIVEAUX DE PREUVE, du plus faible au plus fort :
1. GÉNÉRIQUE — « on accompagne des professionnels du secteur ». Peufficient, mais sans effet.
2. SECTORIELLE — « on a travaillé avec des [type d'établissement] de votre zone ». Convaincante si elle est vraie et vérifiable.
3. LOCALE ET NOMMÉE — « voilà le site qu'on a réalisé pour [établissement voisin], dans le même métier ». C'est la preuve qui transforme une affirmation en démonstration.

RÈGLES ABSOLUES :
- On ne cite QUE des réalisations réelles et vérifiables. Une référence inventée se retourne contre vous au premier regard.
- On cite le PROBLÈME résolu, pas la pile technique : « on leur a fait un site qui présente leurs prestations et reçoit des demandes », pas « on a fait du React avec un CMS headless ».
- On ne cite pas de nom sans l'accord du client de référence.

MÉTHODE : avant chaque session, préparez DEUX références de votre secteur. Deux, pas dix : c'est ce qu'un prospect retient. Si vous n'avez pas de référence à jour pour ce secteur, c'est une information à remonter à l'encadrement — pas une raison de bluffer.`,
      },
      {
        key: 'm4-lecon-04-delai',
        title: 'Le délai de production : une claim à valider, pas une garantie',
        kind: 'lesson',
        durationMinutes: 9,
        body: `Le script annonce un site « de A à Z en 48H ». Cet argument est puissant — il répond à l'objection « je n'ai pas le temps » avant qu'elle ne soit posée.

MAIS C'EST UNE CLAIM, PAS UNE GARANTIE. Annoncer un délai que les opérations ne peuvent pas tenir est une promesse commerciale que l'entreprise ne peut pas honorer : la conséquence arrive au moment de la livraison, pas au moment de l'appel.

LA RÈGLE À RETENIR :
- On n'énonce le délai que si les OPÉRATIONS l'ont CONFIRMÉ pour le périmètre concerné (type de site, volume de contenus, disponibilité des éléments du client).
- On l'énonce toujours comme un délai de PRODUCTION conditionné à la fourniture des éléments par le client, pas comme une date de livraison inconditionnelle.
- En cas de doute, on ne le dit pas. On ne remplace pas une promesse par une autre promesse.

FORMULATIONS VALIDÉES (à n'utiliser que si le délai est confirmé) :
« On prend en charge toute cette partie : on définit ensemble ce dont vous avez besoin et l'image que vous voulez donner, je récupère les éléments nécessaires et je m'occupe de construire un site fonctionnel de A à Z en 48 H. Vous gardez la validation finale, mais vous n'avez pas à passer vos soirées à essayer de comprendre comment créer un site. »

FORMULATION DE REPLI (délai non confirmé) :
« On s'occupe de toute la partie technique ; vous n'avez qu'à me transmettre vos éléments, on cale ensemble un calendrier réaliste, et vous gardez la validation finale. »

CE QUI NE CHANGE JAMAIS : la charge transférée au client (« vous n'avez pas à passer vos soirées ») est l'argument fort. C'est lui, pas le chiffre, qui traite l'objection temps.`,
      },
      {
        key: 'm4-lecon-05-prix',
        title: 'Le prix accessible : la méthode, pas le montant',
        kind: 'lesson',
        durationMinutes: 12,
        body: `EXTRAITS DU SCRIPT (réponses aux objections budget et coût) :
« On travaille à partir de structures que l'on adapte entièrement à l'activité et à l'identité de chaque entreprise, et on utilise également des outils d'intelligence artificielle pour accélérer certaines étapes de conception. Ça nous permet de réduire considérablement le temps de production et donc de proposer des tarifs beaucoup plus accessibles sans avoir à faire l'impasse sur la qualité du résultat. »
« Un professionnel qui a simplement besoin de présenter son activité et d'être contacté n'aura pas les mêmes besoins que quelqu'un qui veut de la réservation en ligne, plusieurs fonctionnalités ou un site plus développé. »
« L'objectif, c'est de ne vous faire payer que ce dont votre entreprise a besoin. »

LA MÉTHODE EN QUATRE TEMPS :
1. LE RÉFÉRENTIEL — « un site vitrine développé de manière traditionnelle peut représenter plusieurs milliers d'euros ». On situe l'ordre de grandeur, on ne cite pas de prix précis au hasard.
2. LA MÉTHODE — structures de départ adaptées + outils d'IA pour accélérer certaines étapes de conception.
3. LA CONSÉQUENCE — « ça nous permet de réduire considérablement le temps de production et donc de proposer des tarifs beaucoup plus accessibles, sans faire l'impasse sur la qualité ».
4. LE CADRE — « on ne vous fait payer que ce dont votre entreprise a besoin ».

LA RÈGLE DU PRIX JUSTE : on ne dit JAMAIS de montant tant que le périmètre n'est pas connu. Le script le dit très clairement : « ça va dépendre de ce dont vous avez réellement besoin, donc je préfère éviter de vous annoncer un tarif au hasard. »

CE QUI EST INTERDIT : annoncer un prix qui n'a pas été validé, ou annoncer un prix « plancher » pour réserver l'appel. Un prix non tenu est la seule manière de perdre définitivement un client.`,
      },
      {
        key: 'm4-exercice-01',
        title: 'Exercice — construire un argument de valeur',
        kind: 'exercise',
        durationMinutes: 20,
        body: `OBJECTIF : 20 minutes, un argument écrit pour un secteur que vous connaissez.

1. (5 min) Choisissez un segment : un métier, une zone, une taille d'établissement.
2. (5 min) Écrivez la SITUATION en une phrase, avec un besoin formulé par un client de ce segment : « un [métier] à [zone] veut que [besoin] ».
3. (5 min) Écrivez la CONSÉQUENCE : ce qui, aujourd'hui, empêche ce bénéfice d'arriver. Une phrase.
4. (5 min) Écrivez le MOYEN en une phrase, sans jargon technique. Puis relisez : si on peut supprimer cette phrase sans rien perdre, elle était inutile.

VÉRIFICATION :
- Votre argument doit pouvoir être dit en 20 secondes.
- Il ne doit contenir ni prix, ni délai, ni nom de technologie.
- Un collègue qui ne connaît pas ce secteur doit pouvoir le comprendre.

BONUS (5 min en option) : écrivez la version avec le délai de production, en indiquant explicitement à quelle condition les opérations l'ont confirmé. Si vous ne pouvez pas remplir cette condition, vous n'écrivez pas la phrase avec le délai.`,
      },
      {
        key: 'm4-checklist-01',
        title: 'Checklist — argumenter la valeur',
        kind: 'checklist',
        durationMinutes: 5,
        body: `Avant de présenter une valeur ou de répondre à une objection sur le prix :

□ J'ai reformulé le besoin avec les mots du client AVANT d'argumenter.
□ Mon argument commence par un bénéfice, pas par une fonctionnalité.
□ J'ai une preuve locale vérifiable (au moins une référence du secteur).
□ Je n'ai annoncé aucun prix qui n'ait été validé.
□ Si je mentionne un délai, il est confirmé par les opérations pour ce périmètre, et j'ai conditionné la fourniture des éléments par le client.
□ Je n'ai pas utilisé de vocabulaire technique dans une phrase censée convaincre.
□ J'ai au moins une question qui fait parler le prospect pendant l'argumentation.

Si vous ne pouvez pas cocher la case « preuve locale », remontez l'information à l'encadrement plutôt que de bluffer.`,
      },
    ],
    quiz: {
      key: 'm4-quiz',
      title: 'Quiz — Argumenter la valeur',
      passingScore: TRAINING_QUIZ_PASSING_SCORE,
      maxAttempts: TRAINING_QUIZ_MAX_ATTEMPTS,
      questions: [
        {
          key: 'm4-q1',
          prompt: "Quel est l'ordre correct pour argumenter ?",
          options: [
            "Fonctionnalité, puis prix, puis preuve",
            "Bénéfice, puis conséquence concrète, puis le moyen que vous apportez",
            "Preuve, puis fonctionnalité, puis objection",
            "Prix, puis délai, puis qualité",
          ],
          correctIndex: 1,
          explanation:
            "Bénéfice → conséquence → moyen. Le moyen technique n'est utile que parce qu'il produit la conséquence. Commencer par la fonctionnalité oblige ensuite à justifier la fonctionnalité.",
        },
        {
          key: 'm4-q2',
          prompt: "Quel argument du script ne dépend ni de l'offre, ni du secteur, ni du prix ?",
          options: [
            "Le délai de production de 48 H",
            "Le parcours de décision : voir, comparer, contacter, se rassurer",
            "L'utilisation de l'intelligence artificielle",
            "Les structures de départ professionnelles",
          ],
          correctIndex: 1,
          explanation:
            "Le parcours de décision décrit une étape que le prospect a déjà vécue. On peut donc le poser sans avoir à justifier quoi que ce soit — c'est l'argument le plus robuste du script.",
        },
        {
          key: 'm4-q3',
          prompt: "Vous ne disposez d'aucune référence vérifiable dans le secteur du prospect. Que faites-vous ?",
          options: [
            "Vous citez une réalisation d'un autre secteur en précisant que c'est un autre secteur",
            "Vous remontez l'information à l'encadrement et vous argumentez sans référence",
            "Vous inventez une référence générique sans nom",
            "Vous ne vendez plus rien à ce prospect",
          ],
          correctIndex: 1,
          explanation:
            "Une référence inventée se retourne contre vous. Sans référence, on argue sur le parcours de décision et sur la méthode, et on remonte le besoin de preuve : c'est un signal d'organisation, pas une faiblesse de l'agent.",
        },
        {
          key: 'm4-q4',
          prompt: "Dans quelle condition peut-on annoncer le délai de production de 48 H ?",
          options: [
            "Toujours, c'est un argument fort qui rassure",
            "Seulement si les opérations l'ont confirmé pour le périmètre concerné",
            "Seulement si le prospect pose la question",
            "Uniquement pour les sites vitrines simples",
          ],
          correctIndex: 1,
          explanation:
            "C'est une claim, pas une garantie. Elle ne s'énonce que si les opérations l'ont confirmée pour le périmètre concerné (type de site, contenus, disponibilité du client) — et toujours conditionnée à la fourniture des éléments par le client.",
        },
        {
          key: 'm4-q5',
          prompt: "Pourquoi dit-on « je préfère éviter de vous annoncer un tarif au hasard » ?",
          options: [
            "Parce que le prix est confidentiel",
            "Parce que le prix dépend du périmètre réel, qui n'est pas encore connu",
            "Parce que le prix sera plus élevé plus tard",
            "Parce qu'il faut obtenir une décision avant de parler d'argent",
          ],
          correctIndex: 1,
          explanation:
            "Le prix dépend du périmètre : présenter son activité et être contacté n'a pas le même coût qu'un site avec réservation en ligne. Un tarif inventé engagement l'entreprise.",
        },
        {
          key: 'm4-q6',
          prompt: "Quelle est la meilleure preuve locale à donner au téléphone ?",
          options: [
            "Une liste de dix réalisations dans des secteurs variés",
            "Une réalisation nommée du même métier et de la même zone, dont on décrit le problème résolu",
            "Le nombre de sites livrés depuis la création de l'entreprise",
            "Une description technique du CMS utilisé",
          ],
          correctIndex: 1,
          explanation:
            "Une preuve proche et nommée, décrite par le problème résolu, transforme une affirmation en démonstration. Une liste de dix réalisations dilue le message ; la pile technique ne prouve aucun bénéfice.",
        },
      ],
    },
  },

  // =========================================================================
  // M5 — TRAITER LES OBJECTIONS
  // =========================================================================
  {
    key: 'm5-objections',
    title: 'M5 — Traiter les objections',
    objective:
      "Identifier la nature d'une objection, y répondre de manière factuelle et non défensive, puis REFERMER l'échange en reprenant l'échange de valeur.",
    description:
      "Le script fournit sept objections et leurs réponses verbatim. Ce module les regroupe en cinq leçons, ajoute la mécanique du rebond et fixe les limites de la réponse « c'est une arnaque ? ».",
    durationMinutes: 55,
    isRequired: true,
    lessons: [
      {
        key: 'm5-lecon-01-mecanique',
        title: 'La mécanique du rebond, et les objections « pas intéressé » / « pas une priorité »',
        kind: 'lesson',
        durationMinutes: 12,
        body: `MÉCANIQUE DU REBOND (à appliquer à toutes les objections) :
1. ACCUEILLIR — on remercie de l'objection. Une objection est une information, pas une attaque. « Merci de votre honnêteté. »
2. ISOLER — on demande ce qui la motive précisément. On ne devine jamais la cause.
3. REFORMULER — on reformule la cause avec les mots du prospect, et on la fait valider.
4. RÉPONDRE — une seule idée, adaptée à la cause isolée.
5. REFERMER — on reprend l'échange de valeur et on propose l'étape suivante.

« ÇA NE M'INTÉRESSE PAS » (extrait du script) :
« Merci de votre honnêteté. Qu'est-ce qui ne vous intéresse pas exactement ? C'est l'utilité du site internet en lui-même, ou simplement le fait que ce n'est pas une priorité actuellement ? »
→ La question clé est celle qui distingue le DÉSIR (je n'en vois pas l'intérêt) de la PRIORITÉ (je n'en ai pas besoin maintenant). Les deux appellent des réponses opposées.

« CE N'EST PAS UNE PRIORITÉ » (extrait du script) :
« Je comprends parfaitement. Quand vous dites que ce n'est pas une priorité, c'est plutôt parce que vous n'en voyez pas l'intérêt aujourd'hui, ou parce que vous avez déjà suffisamment de choses à gérer et que vous n'avez pas forcément le temps de vous en occuper ? »
→ Même mécanique : on ne devine pas, on isole. Si c'est le temps, on bascule sur la leçon 2. Si c'est l'intérêt, on bascule sur la leçon 1 (parcours de décision).

ERREUR À ÉVITER : répondre à une objection par une autre phrase du script, sans avoir isolé la cause. On sent le client décrocher.`,
      },
      {
        key: 'm5-lecon-02-temps-email',
        title: '« Je manque de temps » et « Envoyez-moi un email »',
        kind: 'lesson',
        durationMinutes: 10,
        body: `« JE MANQUE DE TEMPS » (extrait du script) :
« C'est justement pour cette raison que je vous pose la question. L'idée, ce n'est pas de vous rajouter une tâche supplémentaire à gérer, mais de vous en alléger. Je peux justement prendre en charge toute cette partie pour vous. On définit ensemble ce dont vous avez besoin et l'image que vous voulez donner, je récupère les éléments nécessaires, et ensuite je m'occupe de vous construire un site fonctionnel de A à Z en 48 H. Vous gardez évidemment la validation finale, mais vous n'avez pas à passer vos soirées à essayer de comprendre comment créer un site. »
→ L'argument central : on TRANSFÈRE la charge. (Le délai annoncé ici n'est utilisable que s'il est confirmé par les opérations — module M4.)

« ENVOYEZ-MOI UN EMAIL » (extrait du script) :
« Bien sûr, je peux tout à fait vous envoyer un email. Le seul souci, c'est qu'en étant transparent avec vous dans un email, je vais pouvoir vous transmettre peut-être 10 % des informations, quelques exemples, une présentation et une idée de ce qu'on fait. Mais je ne connaîtrai toujours pas suffisamment votre activité pour vous dire ce qui serait réellement pertinent pour vous, et de votre côté, vous n'aurez probablement pas assez d'éléments pour savoir si notre solution mérite votre attention ou non. J'imagine que lorsque vous prenez une décision pour votre entreprise, vous préférez avoir l'ensemble des informations plutôt qu'une petite partie, n'est-ce pas ? »
→ Puis la demande : « accordez-moi 15 minutes, je prendrais le temps de vous montrer concrètement et visuellement ce qu'on pourrait faire pour vous et je répondrais à l'ensemble de vos interrogations. Au bout de 15 minutes, vous aurez suffisamment d'informations pour décider si ça mérite d'aller plus loin ; et si ce n'est pas pertinent pour vous, aucun problème, on en reste là. »

LE VRAI ENJEU : « envoyez-moi un email » n'est presque jamais une demande d'email. C'est une demande de DÉCALAGE : le client veut ne plus avoir la conversation maintenant. La réponse du script ne cherche pas à gagner, elle propose une alternative acceptable (15 minutes) — et c'est pour cela qu'elle fonctionne.`,
      },
      {
        key: 'm5-lecon-03-budget-prix',
        title: '« Je n\'ai pas le budget » et « Combien ça va me coûter »',
        kind: 'lesson',
        durationMinutes: 10,
        body: `« JE N'AI PAS LE BUDGET » (extrait du script) :
« Je comprends, et c'est une remarque qu'on entend régulièrement, parce qu'un site vitrine peut rapidement représenter plusieurs milliers d'euros lorsqu'il est développé de manière traditionnelle. Notre fonctionnement est un peu différent : on travaille à partir de structures que l'on adapte entièrement à l'activité et à l'identité de chaque entreprise, et on utilise également des outils d'intelligence artificielle pour accélérer certaines étapes de conception. Ça nous permet de réduire considérablement le temps de production et donc de proposer des tarifs beaucoup plus accessibles, sans avoir à faire l'impasse sur la qualité du résultat. Donc, avant d'écarter complètement l'idée pour une question de budget, je peux peut-être simplement vous donner une idée de ce qu'on pourrait faire pour vous et à quel tarif. »

« COMBIEN ÇA VA ME COÛTER » (extrait du script) :
« Ça va dépendre de ce dont vous avez réellement besoin, donc je préfère éviter de vous annoncer un tarif au hasard. Un professionnel qui a simplement besoin de présenter son activité et d'être contacté n'aura pas les mêmes besoins que quelqu'un qui veut de la réservation en ligne, plusieurs fonctionnalités ou un site plus développé. En revanche, notre façon de travailler nous permet justement de proposer des tarifs beaucoup plus accessibles qu'une création traditionnelle. […] L'objectif, c'est de ne vous faire payer que ce dont votre entreprise a besoin. Si vous me donnez 15 minutes pour comprendre votre activité, je peux déterminer avec vous ce qui serait pertinent et vous donner un tarif clair. »

LA STRUCTURE COMMUNE (à mémoriser) :
1. ACCUSER RECEVOIR — « je comprends ».
2. SITUER LE RÉFÉRENTIEL — un site traditionnel, plusieurs milliers d'euros.
3. POSER LA MÉTHODE — structures adaptées + IA sur certaines étapes de conception.
4. LA CONSÉQUENCE DE LA MÉTHODE — moins de temps de production, donc des tarifs plus accessibles, sans impasse sur la qualité.
5. LE CADRE — on ne fait payer que ce dont l'entreprise a besoin.
6. LA SUITE — 15 minutes pour un tarif clair, décision ensuite.

INTERDIT : donner un chiffre non validé « pour donner une idée ». Un prix inventé engagement l'entreprise.`,
      },
      {
        key: 'm5-lecon-04-arnaque',
        title: '« C\'est une arnaque ? » — répondre sans faire de défense',
        kind: 'lesson',
        durationMinutes: 10,
        body: `C'est l'objection la plus importante du script, et la seule qui ne se traite pas avec un argument : elle se traite avec des FAITS vérifiables.

EXTRAIT DU SCRIPT :
« C'est une question totalement légitime, surtout quand quelqu'un que vous ne connaissez pas vous appelle directement. Nous avons une entreprise déclarée, une identité vérifiable et des réalisations que vous pouvez consulter. Je peux vous transmettre toutes ces informations pour que vous puissiez vérifier par vous-même avec qui vous échangez. Et surtout, l'objectif de cet appel n'est pas de vous demander un paiement ou de vous faire prendre une décision maintenant. Je vous propose simplement un échange de 15 minutes pour comprendre votre activité et vous montrer concrètement ce qu'on pourrait faire pour vous. Ensuite, vous aurez tous les éléments pour vérifier notre sérieux et décider tranquillement si vous souhaitez aller plus loin ou non. »

LES QUATRE PILIERS D'UNE RÉPONSE COMPLIANTE ET FACTUELLE :
1. VALIDER — « c'est une question totalement légitime ». On ne traite jamais le client de naïf.
2. DONNER DES FAITS — entreprise déclarée, identité vérifiable, réalisations consultables.
3. OFFRIR LA VÉRIFICATION — transmettre les informations pour que le client vérifie LUI-MÊME.
4. PRÉCISER L'INTENTION — aucun paiement demandé, aucune décision demandée pendant l'appel.

CE QU'IL NE FAUT PAS FAIRE :
- Se JUSTIFIER de manière défensive ou trop longue (un long discours de défense renforce le doute).
- Nier le risque (« il n'y a aucun risque »). La mistrust est légitime.
- Demander de payer, de s'engager, ou de signer quoi que ce soit pendant l'appel.
- Inventer un avis, un client, un chiffre ou une garantie pour réduire l'incertitude. Si vous n'avez pas la pièce, vous dites que vous l'envoierez.

FORMULATION DE SORTIE : « je vous envoie les informations, vous vérifiez, et si un jour vous souhaitez en parler, je suis là. » Un prospect qui part avec une vérification, ce n'est pas un prospect perdu : c'est un prospect qui reviendra.`,
      },
      {
        key: 'm5-lecon-05-deja-equipe',
        title: '« J\'ai déjà quelqu\'un qui s\'en occupe »',
        kind: 'lesson',
        durationMinutes: 10,
        body: `EXTRAIT DU SCRIPT :
« Très bien, et vous êtes pleinement satisfait de votre prestataire ? »
→ Si OUI : « Parfait, dans ce cas je ne vais pas essayer de vous convaincre de changer quelque chose qui fonctionne. »
→ Si NON (ou si le projet n'est pas défini) :
« Quelqu'un doit justement me faire le site ? Très bien, vous avez déjà défini avec cette personne ce que vous souhaitez ? Avez-vous déjà reçu le devis ? »
→ Si le devis n'est pas reçu : « donc vous avez quelqu'un, mais le projet n'est pas encore complètement défini. Dans ce cas, ça peut justement être intéressant pour vous d'avoir un deuxième point de vue avant de prendre votre décision définitive. Je peux regarder votre activité et vous présenter en 15 minutes ce que nous ferons de notre côté et à quel tarif. Vous aurez ensuite deux propositions concrètes à comparer et vous choisirez simplement celle qui vous paraît la plus pertinente. »

TROIS SITUATIONS, TROIS RÉPONSES :
1. PRESTATAIRE SATISFAIT — on ne combat pas. On remercie, on demande éventuellement un referral, on raccroche.
2. PRESTATAIRE INSATISFAIT — on ne critique pas le prestataire. On demande ce qui ne va pas et on se positionne sur « un seul point de vue de plus ».
3. PROJET EN COURS SANS DEVIS — c'est le meilleur cas : il n'y a pas d'engagement. On propose un second avis, sans s'opposer à personne.

LE LEVIER : le referral. La sortie « auriez-vous autour de vous un professionnel qui n'a pas de site ? » transforme un client satisfait en source. C'est gratuit et c'est le seul « argument » qui ne demande rien au client.`,
      },
      {
        key: 'm5-exercice-01',
        title: 'Exercice — traiter les 7 objections',
        kind: 'exercise',
        durationMinutes: 25,
        body: `OBJECTIF : 25 minutes, sept réponses écrites, en appliquant la mécanique du rebond.

Pour chacune des objections ci-dessous, écrivez : (a) la question d'ISOLATION que vous posez, (b) votre RÉPONSE en trois phrases maximum, (c) l'étape suivante que vous proposez.

1. « Ça ne m'intéresse pas. »
2. « Ce n'est pas une priorité. »
3. « Je manque de temps. »
4. « Je n'ai pas le budget. »
5. « Envoyez-moi un email. »
5b. « Combien ça va me coûter ? »
6. « C'est une arnaque ? »
7. « J'ai déjà quelqu'un qui s'en occupe. »

VÉRIFICATION :
- Chaque réponse commence par une question d'isolation, pas par un argument.
- Aucune réponse ne contient de montant non validé.
- La réponse à « c'est une arnaque ? » contient : une validation, un fait vérifiable, une offre de vérification, et la précision qu'aucun paiement n'est demandé.
- La réponse à « j'ai déjà quelqu'un » ne critique pas le prestataire.

Échec fréquent : écrire des réponses de 10 lignes. Une objection se traite en trois phrases. Si vous ne pouvez pas le dire en trois phrases, vous ne l'avez pas encore compris.`,
      },
      {
        key: 'm5-checklist-01',
        title: 'Checklist — traitement des objections',
        kind: 'checklist',
        durationMinutes: 5,
        body: `Sur chaque objection, avant de répondre :

□ J'ai ACCUEILLI l'objection (remerci, pas de défense).
□ J'ai ISOLÉ la cause avec une question précise.
□ J'ai reformulé la cause et je l'ai fait valider.
□ Ma réponse tient en trois phrases et porte sur la cause isolée, pas sur une autre objection.
□ Je n'ai annoncé ni prix, ni délai, ni garantie non validés.
□ J'ai REFERMÉ : je reprends l'échange de valeur ou je propose l'étape suivante.
□ J'ai noté l'objection et ma réponse dans la session CRM.

Cas particuliers à ne pas oublier :
□ « C'est une arnaque ? » → validation + faits + vérification offerte + aucun paiement demandé.
□ « Envoyez-moi un email » → j'accepte l'email ET je propose 15 minutes.
□ « J'ai déjà quelqu'un » → je ne critique jamais le prestataire ; je demande qui décide et si le devis est reçu.`,
      },
    ],
    quiz: {
      key: 'm5-quiz',
      title: 'Quiz — Traiter les objections',
      passingScore: TRAINING_QUIZ_PASSING_SCORE,
      maxAttempts: TRAINING_QUIZ_MAX_ATTEMPTS,
      questions: [
        {
          key: 'm5-q1',
          prompt: "Quelle est la première étape de la mécanique du rebond ?",
          options: [
            "Répondre immédiatement pour ne pas laisser le silence s'installer",
            "Accueillir l'objection et remercier le client de son honnêteté",
            "Expliquer pourquoi l'objection n'est pas fondée",
            "Proposer directement un rendez-vous",
          ],
          correctIndex: 1,
          explanation:
            "Une objection est une information. On l'accueille (« merci de votre honnêteté »), puis on isole la cause. Répondre avant d'avoir isolé la cause revient à tirer à l'aveugle.",
        },
        {
          key: 'm5-q2',
          prompt: "À quoi sert la question « c'est l'utilité du site en elle-même, ou ce n'est pas une priorité actuellement ? »",
          options: [
            "À gagner du temps en changeant de sujet",
            "À distinguer deux causes très différentes qui appellent des réponses opposées",
            "À vérifier que le prospect a compris le script",
            "À éviter de parler de prix",
          ],
          correctIndex: 1,
          explanation:
            "C'est la question d'ISOLATION. « Je n'en vois pas l'intérêt » et « je n'ai pas le temps » demandent deux réponses totalement différentes ; les confondre fait échouer le rebond.",
        },
        {
          key: 'm5-q3',
          prompt: "Pourquoi « envoyez-moi un email » n'est-il presque jamais une demande d'email ?",
          options: [
            "Parce que le prospect n'a pas d'adresse e-mail",
            "Parce que c'est une demande de décalage : le client veut ne plus avoir la conversation maintenant",
            "Parce que l'email est moins efficace que l'appel",
            "Parce que le script interdit d'envoyer des emails",
          ],
          correctIndex: 1,
          explanation:
            "Le vrai besoin est de sortir de l'échange. La réponse du script ne cherche pas à gagner : elle accepte l'email ET propose une alternative acceptable (15 minutes), ce qui est la seule façon de ne pas perdre le prospect.",
        },
        {
          key: 'm5-q4',
          prompt: "Quelle réponse est conforme à l'objection « c'est une arnaque ? » ?",
          options: [
            "« Non, ce n'est pas une arnaque, nous avons beaucoup de clients satisfaits. »",
            "« Vous avez raison de vous méfier, voici de quoi vérifier par vous-même : entreprise déclarée, identité vérifiable, réalisations consultables. Et pendant cet échange, aucun paiement n'est demandé. »",
            "« Si vous avez peur, vous pouvez d'abord demander un devis écrit. »",
            "« Je vous envoie nos références, comme ça vous y verrez plus clair. »",
          ],
          correctIndex: 1,
          explanation:
            "La réponse conforme valide la méfiance, donne des faits vérifiables, offre la vérification et précise qu'aucun paiement n'est demandé. Nier le risque, sous-entendre que le client est naïf, ou inventer une pièce inexistante sont les trois pièges.",
        },
        {
          key: 'm5-q5',
          prompt: "Un prospect est satisfait de son prestataire. Que faites-vous ?",
          options: [
            "Vous ne lui proposez rien et vous lui demandez s'il connaît un professionnel sans site",
            "Vous soulignez le manque de visibilité de son site pour créer un besoin",
            "Vous lui proposez un audit gratuit de son site",
            "Vous attendez qu'il soit insatisfait pour le rappeler",
          ],
          correctIndex: 0,
          explanation:
            "Le script ne combat jamais un client satisfait. La seule action utile est la demande de referral : c'est une source, pas une vente, et elle ne coûte rien au client.",
        },
        {
          key: 'm5-q6',
          prompt: "Quelle est la meilleure façon de répondre à « je n'ai pas le budget » ?",
          options: [
            "Annoncer un prix plancher pour ne pas perdre le prospect",
            "Expliquer que le budget n'est pas un obstacle, que c'est une question de priorité",
            "Situer le référentiel (plusieurs milliers d'euros en traditionnel), expliquer la méthode (structures adaptées et IA sur certaines étapes de conception), et en déduire des tarifs plus accessibles sans impasse sur la qualité, puis proposer 15 minutes pour un tarif clair",
            "Proposer un paiement échelonné",
          ],
          correctIndex: 2,
          explanation:
            "La réponse du script tient en cinq temps : accuser recevoir, situer le référentiel, poser la méthode, en déduire la conséquence, proposer l'étape suivante. Annoncer un prix plancher non validé engagement l'entreprise.",
        },
      ],
    },
  },

  // =========================================================================
  // M6 — CLÔTURER LE RENDEZ-VOUS ET LE SUIVI
  // =========================================================================
  {
    key: 'm6-closing',
    title: 'M6 — Clôturer le rendez-vous et le suivi',
    objective:
      'Proposer un rendez-vous court et sans engagement avec deux créneaux concrets, le confirmer, limiter le risque de non-présentation et saisir la suite dans le CRM.',
    description:
      "Le script propose un rendez-vous de 15 minutes, gratuit et non engageant. Ce module ajoute ce qui manque pour qu'il se tienne : deux créneaux précis, la confirmation, l'anticipation de l'absence, et la saisie de la suite.",
    durationMinutes: 40,
    isRequired: true,
    lessons: [
      {
        key: 'm6-lecon-01-proposition',
        title: 'La proposition : 15 minutes, gratuit, non engageant',
        kind: 'lesson',
        durationMinutes: 8,
        body: `EXTRAIT DU SCRIPT :
« Je vous propose de prendre 15 minutes cette semaine ensemble pour regarder votre activité et vous montrer ce que j'imaginerais pour vous, libre à vous de décider si cela mérite d'aller plus loin. Le rendez-vous est gratuit et non engageant. »

LES TROIS QUALIFIERS QUI FONT LA DIFFÉRENCE :
1. DURÉE COURTE — 15 minutes. Un rendez-vous long est un rendez-vous qu'on refuse.
2. GRATUIT — l'absence de risque financier lève l'objection budget avant qu'elle ne se pose.
3. NON ENGAGEANT — « libre à vous de décider si cela mérite d'aller plus loin ». Le client peut venir sans s'engager : c'est ce qui lui permet d'accepter.

LE POINT À NE PAS OUBLIER : la proposition n'a de valeur que si elle est CONCRÈTE. « On se cale un créneau cette semaine » sans jour ni heure est une phrase de politesse. On ne propose pas un rendez-vous, on propose une date.

À QUOI ÇA SERT : ces 15 minutes ne sont pas une vente. C'est un DIAGNOSTIC : on regarde son activité, on montre ce qu'on pourrait faire, et le client décide. C'est exactement la promesse qu'on tient ensuite — voir la leçon 4.`,
      },
      {
        key: 'm6-lecon-02-deux-creneaux',
        title: 'Deux créneaux, jamais une question ouverte',
        kind: 'lesson',
        durationMinutes: 8,
        body: `QUESTION À ÉVITER : « Quand êtes-vous disponible ? » — question ouverte, réponse vague (« je ne sais pas », « je vous dirai »), et le rendez-vous meurt.

MÉTHODE DES DEUX CRÉNEAUX : proposer deux options précises et proches.
« Comment êtes-vous disponible, plutôt début ou fin de semaine ? » (formulation du script)
« Je peux vous proposer mardi à 10 h ou jeudi à 14 h : cela vous conviendrait ? »

LES RÈGLES :
- Les deux créneaux sont RÉELS : ils doivent être libres dans votre agenda. Ne proposez jamais un créneau que vous ne pouvez pas tenir.
- Ils sont PROCHES : deux options à une heure d'écart ne sont pas deux options, c'est une option.
- Ils sont dans le bon FUSEAU : la fin de matinée et le début d'après-midi concentrent les rendez-vous ; le matin tôt et la fin de journée les diluent.
- La question est fermée : « plutôt début ou fin de semaine ? » donne un cadre, « quand êtes-vous libre ? » n'en donne pas.

SI LE CLIENT RÉPOND « JE NE SAIS PAS » : proposez quand même deux créneaux (« je vous bloque jeudi 14 h, vous me dites si ça ne va pas, je libère »). Un créneau proposé par défaut obtient plus de rendez-vous tenus qu'une question ouverte.

NOTE QUALITÉ : on ne « réserve » jamais un créneau dans la tête. Le rendez-vous n'existe qu'une fois écrit dans l'agenda et confirmé (leçon 3).`,
      },
      {
        key: 'm6-lecon-03-confirmation',
        title: 'Confirmation et prévention de l\'absence',
        kind: 'lesson',
        durationMinutes: 8,
        body: `Un rendez-vous non confirmé est un rendez-vous raté. La confirmation n'est pas une formalité : c'est le principal levier de présence.

LES QUATRE MOMENTS DE LA CONFIRMATION :
1. AU MOMENT DE LA PROPOSITION — on répète jour, heure, durée, canal : « je vous bloque jeudi 14 h pendant 15 minutes ».
2. IMMÉDIATEMENT APRÈS L'APPEL — on envoie une confirmation écrite (message ou email) reprenant : le jour, l'heure, la durée, ce qui sera montré, et le lien ou le numéro de rappel.
3. LA VEILLE — un rappel court qui rappelle l'objet du rendez-vous, pas l'heure seule. « Rappel : demain 14 h, on regarde ce que votre site pourrait raconter à vos clients. 15 minutes. »
4. LE JOUR MÊME, SI LE RENDEZ-VOUS EST À LA MATINÉE — un message bref dans la matinée.

CE QUE LA CONFIRMATION DOIT CONTENIR (minimum) :
- Le jour et l'heure exacts, avec le fuseau si le client est à l'étranger.
- La durée (15 minutes).
- Ce qui va se passer (« on regarde votre activité et je vous montre ce que j'imaginerais pour vous »).
- Ce que le client n'a PAS à préparer (« rien à préparer, venez avec vos idées »).

L'EFFET ANTI-ABSENCE : une attente informée vient. Un rendez-vous vague ne vient pas. Si le client manque le rendez-vous, on le recontacte le jour même en proposant un nouveau créneau — sans reproche, et on le note.`,
      },
      {
        key: 'm6-lecon-04-contenu-15min',
        title: 'Ce qu\'on montre en 15 minutes',
        kind: 'lesson',
        durationMinutes: 8,
        body: `Le rendez-vous tient sa promesse : 15 minutes, ce qui est présenté doit être PRÊT.

LE DÉROULÉ RECOMMANDÉ (le script : « regarder ensemble votre activité et vous montrer ce que j'imaginerais pour vous ») :
1. (2 min) RAPPEL DU CONTEXTE — ce qu'il a dit au téléphone, reformulé. « Vous m'avez dit que vos clients arrivaient par bouche-à-oreille mais que les nouveaux vous trouvaient sur Instagram sans comprendre vos prestations. »
2. (5 min) LE PARCOURS — on montre ce que voit une personne qui découvre le client aujourd'hui, puis ce qu'elle verrait avec le site proposé.
3. (5 min) LA PROPOSITION — la structure envisagée pour SON activité, avec des exemples du même secteur.
4. (2 min) LE TARIF CLAIR — « si vous me donnez 15 minutes pour comprendre votre activité, je peux déterminer avec vous ce qui serait pertinent et vous donner un tarif clair ».
5. (1 min) LA SUITE — ce qui se passe après : envoi d'un récapitulatif écrit, délai de validité de l'offre.

LES RÈGLES :
- On ne montre JAMAIS un site générique non personnalisé. Deux secondes suffisent à repérer un site qui n'est pas le sien.
- On ne prépare pas une maquette complète : une structure et des exemples du secteur suffisent. La maquette complète est un engagement de production.
- On ne prolonge pas le rendez-vous : 15 minutes qui deviennent 40 minutes ne sont plus un rendez-vous de diagnostic, et l'engagement pris sur le temps n'est plus le même.
- À la fin, la dernière phrase doit résumer la SUITE : qui fait quoi, et quand.`,
      },
      {
        key: 'm6-lecon-05-suivi-crm',
        title: 'La suite CRM : next step, relance, et ce qu\'on note',
        kind: 'lesson',
        durationMinutes: 8,
        body: `La SUITE est le seul moment où l'appel se transforme en chiffre. Sans suite écrite, le rendez-vous est une conversation agréable et rien de plus.

CE QU'ON ÉCRIT DANS LA SESSION CRM, DÈS LA FIN DE L'APPEL :
1. DISPOSITION — rendez-vous obtenu, à rappeler, ou pas intéressé.
2. LE RENDEZ-VOUS — jour, heure, durée, canal (visio, téléphone, sur place).
3. LA NEXT STEP — ce que VOUS faites, avec une date : « envoi du récapitulatif écrit et du devis avant le 14 ».
4. LA DATE DE RELANCE — obligatoire, même quand tout va bien.

LA RÈGLE DE LA RELANCE :
- Si le rendez-vous a eu lieu : relance écrite sous 24 h (récapitulatif + ce qui a été vu + tarif si il a été donné).
- Si le rendez-vous a été manqué : on rappelle le jour même, on propose un nouveau créneau, on ne reproche pas, on note l'absence.
- Si le client ne répond plus : on respecte le rythme de relance du CRM (jamais plus de trois relances non formelles), puis on classe le prospect avec une date de reprise.

CE QUE LA RELANCE NE DOIT JAMAIS ÊTRE : une relance sans nouvel élément. « Je reviens vers vous » n'est pas une relance, c'est du bruit. Une relance apporte quelque chose : une référence, une disponibilité, une information sectorielle.

LE LIEN AVEC LE COACHING : le module M7 le rappelle — ce que vous notez dans la session d'appel est ce qui sera relu en coaching. Une note de 15 mots est illisible trois mois plus tard.`,
      },
      {
        key: 'm6-exercice-01',
        title: 'Exercice — clore l\'appel et écrire la suite',
        kind: 'exercise',
        durationMinutes: 20,
        body: `OBJECTIF : 20 minutes, un échange complet écrit et une fiche CRM.

1. (5 min) Écrivez la fin d'appel complète : la proposition de rendez-vous (avec les trois qualificatifs : 15 minutes, gratuit, non engageant), puis la demande de créneau avec DEUX options précises.
2. (5 min) Écrivez le message de confirmation que vous enverrez juste après : jour, heure, durée, ce qui sera montré, ce qu'il n'a pas à préparer.
3. (5 min) Écrivez le rappel de la veille, en trois phrases maximum.
4. (5 min) Remplissez une fiche CRM de session : disposition, rendez-vous, next step avec une date, date de relance.

VÉRIFICATION :
- Vos deux créneaux sont précis (jour + heure) et réellement libres dans votre agenda.
- Votre confirmation contient les cinq informations minimales.
- Votre fiche CRM permet à un collègue de reprendre le dossier sans vous poser une question.

Échec fréquent : un créneau unique (« je vous rappelle pour le moment »). Un créneau unique a un taux de présence très inférieur à deux créneaux.`,
      },
      {
        key: 'm6-checklist-01',
        title: 'Checklist — clôture et suivi',
        kind: 'checklist',
        durationMinutes: 5,
        body: `Avant de raccrocher :

□ J'ai proposé 15 minutes, gratuits et non engageants.
□ J'ai proposé DEUX créneaux précis et réellement disponibles.
□ Le client a choisi un créneau (ou a explicitement refusé — je note dans ce cas).
□ J'ai répété jour, heure et durée.
□ Je sais qui appelle qui, et par quel canal.

Après l'appel, dans l'heure :

□ Confirmation envoyée (jour, heure, durée, objet, rien à préparer).
□ Rendez-vous inscrit dans l'agenda.
□ Session CRM saisie : disposition, rendez-vous, next step, date de relance.

Avant le rendez-vous :

□ Rappel de la veille envoyé (en trois phrases).
□ Préparation faite : ce que je vais montrer est prêt et adapté à son activité.

Après le rendez-vous :

□ Relance écrite envoyée sous 24 h avec un élément nouveau.
□ Le rendez-vous est noté avec son issue (réalisé / manqué / reporté) et la suite.`,
      },
    ],
    quiz: {
      key: 'm6-quiz',
      title: 'Quiz — Clôturer le rendez-vous et le suivi',
      passingScore: TRAINING_QUIZ_PASSING_SCORE,
      maxAttempts: TRAINING_QUIZ_MAX_ATTEMPTS,
      questions: [
        {
          key: 'm6-q1',
          prompt: "Quels sont les trois qualificatifs qui rendent la proposition de rendez-vous acceptable ?",
          options: [
            "Long, gratuit et engageant",
            "Court, gratuit et non engageant",
            "Court, payant et non engageant",
            "Court, gratuit et obligatoire",
          ],
          correctIndex: 1,
          explanation:
            "15 minutes (court), gratuit (absence de risque financier) et non engageant (« libre à vous de décider ») : c'est exactement la formulation du script, et c'est elle qui fait accepter le rendez-vous.",
        },
        {
          key: 'm6-q2',
          prompt: "Pourquoi proposer deux créneaux plutôt que de demander « quand êtes-vous disponible ? » ?",
          options: [
            "Pour donner l'impression d'être mieux organisé",
            "Parce qu'une question ouverte produit une réponse vague et un rendez-vous qui n'existe pas",
            "Parce que la loi impose deux propositions",
            "Pour pouvoir prendre deux rendez-vous de suite",
          ],
          correctIndex: 1,
          explanation:
            "« Quand êtes-vous disponible ? » reçoit « je ne sais pas » ou « je vous dirai ». Deux options réelles et proches transforment la conversation en décision, et un rendez-vous proposé par défaut est plus souvent tenu.",
        },
        {
          key: 'm6-q3',
          prompt: "Quel est le rôle principal de la confirmation écrite ?",
          options: [
            "Montrer au client que l'agent est professionnel",
            "Rappeler les conditions commerciales",
            "Faire venir le client : c'est le principal levier de présence",
            "Remplacer le rappel de la veille",
          ],
          correctIndex: 2,
          explanation:
            "La confirmation réduit l'absence : une attente informée vient, un rendez-vous vague ne vient pas. C'est aussi la trace écrite du rendez-vous, utile en cas de litige.",
        },
        {
          key: 'm6-q4',
          prompt: "Que montre-t-on pendant les 15 minutes du rendez-vous de diagnostic ?",
          options: [
            "Une maquette complète du site final",
            "Le contexte reformulé, le parcours de découverte du client, une proposition structurée pour son activité, un tarif clair et la suite",
            "Un catalogue de modèles de sites",
            "Le contrat et les conditions générales",
          ],
          correctIndex: 1,
          explanation:
            "Le rendez-vous tient la promesse : on regarde son activité et on montre ce qu'on pourrait faire. Une maquette complète serait un engagement de production ; le contrat n'a rien à faire dans un rendez-vous de diagnostic.",
        },
        {
          key: 'm6-q5',
          prompt: "Quelle est la différence entre une next step et une date de relance ?",
          options: [
            "Ce sont deux formulations de la même chose",
            "La next step est l'action que VOUS engagez à faire ; la date de relance est le moment où vous la déclenchez",
            "La date de relance est fixée par le client",
            "La next step ne concerne que les prospects refusés",
          ],
          correctIndex: 1,
          explanation:
            "La next step est l'engagement du commercial (« j'envoie le récapitulatif avant le 14 »), la date de relance est le rappel qui la déclenche. Les deux doivent être écrites, sinon l'appel ne produit rien.",
        },
        {
          key: 'm6-q6',
          prompt: "Qu'est-ce qui distingue une bonne relance d'un bruit ?",
          options: [
            "Elle est envoyée le jour même de l'appel",
            "Elle est courte",
            "Elle apporte un élément nouveau (référence, disponibilité, information sectorielle)",
            "Elle est adressée au bon destinataire",
          ],
          correctIndex: 2,
          explanation:
            "« Je reviens vers vous » n'est pas une relance. Une relance apporte quelque chose de nouveau, sinon elle consomme l'attention du prospect pour rien et elle exige trois rappels.",
        },
      ],
    },
  },

  // =========================================================================
  // M7 — CONFORMITÉ, RGPD ET QUALITÉ DES DONNÉES
  // =========================================================================
  {
    key: 'm7-conformite',
    title: 'M7 — Conformité, RGPD et qualité des données',
    objective:
      "Respecter les règles de la prospection téléphonique, appliquer le RGPD aux données de prospects, et n'enregistrer dans le CRM que des informations vérifiées et utiles.",
    description:
      "Ce que le script ne couvre pas. La formation est obligatoire : une violation de la conformité ou une donnée inventée ne coûte pas un client, elle coûte l'entreprise.",
    durationMinutes: 35,
    isRequired: true,
    lessons: [
      {
        key: 'm7-lecon-01-prospection',
        title: 'Prospection téléphonique : le cadre',
        kind: 'lesson',
        durationMinutes: 9,
        body: `LA RÈGLE D'OR : une exception se vérifie AVANT de composer, jamais pendant l'appel.

LES CINQ CONTRÔLES OBLIGATOIRES :
1. LISTE DE BLOCAGE (DNC) — le prospect ne doit pas figurer sur la liste d'exclusion. Cette exclusion l'emporte sur tout le reste : c'est la demande de la personne elle-même. On la vérifie dans le CRM avant de composer.
2. HORAIRES AUTORISÉS — l'appel se fait dans les plages autorisées par la réglementation applicable et par la politique de l'entreprise, en tenant compte du fuseau du prospect quand il est connu. En cas de doute, on ne déborde pas sur les plages autorisées.
3. IDENTIFICATION — on s'identifie (nom, entreprise) dès le début et on ne se présente jamais comme un salarié d'une autre entreprise ni comme un chargé de recherche du prospect.
4. OBJECTIF LÉGITIME — on n'appelle pas pour un usage interdit (sollicitation par fax, prospection sans lien avec l'activité de l'entreprise, etc.). Seules les situations autorisées par la réglementation applicable sont envisageables, et l'encadrement valide les cas particuliers.
5. TRAÇABILITÉ — chaque appel est enregistré dans une session CRM avec le résultat et la suite.

CE QU'IL NE FAUT JAMAIS FAIRE :
- Appeler un prospect en liste de blocage, même « juste pour vérifier ».
- Se présenter comme le service client d'un autre fournisseur pour obtenir des informations.
- Appeler à l'extérieur des horaires autorisés, « juste pour finir la session ».
- Refuser de raccrocher après la demande de retrait : c'est une exclusion définitive.

EN CAS DE DOUTE : on ne rappelle pas, on demande l'avis de l'encadrement. Le coût d'un appel non fait est nul ; le coût d'un appel interdit se mesure en sanction.`,
      },
      {
        key: 'm7-lecon-02-rgpd',
        title: 'RGPD : collecte, minimisation, conservation, opposition',
        kind: 'lesson',
        durationMinutes: 9,
        body: `LES QUATRE PRINCIPES, appliqués au travail d'un agent :

1. MINIMISATION — on ne collecte que ce qui est nécessaire à la finalité. Un numéro de téléphone pour un rendez-vous : oui. Une date de naissance, un salaire, une opinion politique : non, jamais.
2. FINALITÉ — la donnée collectée sert à ce qu'on a dit qu'elle servirait (prendre rendez-vous). Elle ne devient pas une base de prospection concurrente.
3. CONSERVATION — la donnée ne vit pas éternellement. Une information qui ne sert plus est anonymisée ou purgée selon la politique de l'entreprise (voir l'anonymisation de prospect déjà implémentée dans le CRM).
4. DROIT D'OPPOSITION — toute personne peut s'opposer, être opposée, et voir ses données corrigées ou effacées. C'est pour cela que la liste de blocage est la source de vérité : une opposition reçue oralement doit être enregistrée le jour même.

CE QUE ÇA CHANGE CONCRÈTEMENT DANS VOTRE POSTE :
- Vous notez dans la CRM ce qui sert à la suite : besoin, canal, frein, next step, date. Pas des impressions personnelles, pas des commentaires injurieux, pas de jugements de valeur sur la personne.
- Vous ne recueillez pas d'informations à l'insu du prospect (pas de « je vais chercher des infos sur vous » sur un compte personnel).
- Une opposition orale (« ne me rappelez plus ») est enregistrée IMMÉDIATEMENT, et vous ne rappelez plus. C'est la règle la plus simple et la plus violée.

CE QUE VOUS NE FAITES PAS : vous n'êtes pas seul responsable du traitement. Si une demande d'accès ou de rectification arrive à un commercial, il la transmet à l'encadrement le jour même, sans y répondre lui-même.`,
      },
      {
        key: 'm7-lecon-03-qualite-donnees',
        title: 'Qualité des données : ne rien inventer',
        kind: 'lesson',
        durationMinutes: 8,
        body: `UNE DONNÉE INVENTÉE EST PIRE QUE PAS DE DONNÉE. Une information fausse se découvre en trente secondes et détruit la confiance pour tout le reste de la relation.

LES TROIS INTERDITS ABSOLUS :
1. INVENTER UN FAIT — « j'ai vu que vous aviez un site avec un formulaire qui ne fonctionne pas » alors que vous n'avez pas vérifié. Si vous ne l'avez pas vérifié, vous ne l'affirmez pas.
2. INVENTER UNE PREUVE — une référence client, un chiffre, un avis, un délai. Le script le dit pour le délai : c'est une claim à valider avec les opérations. C'est vrai pour tout le reste.
3. INVENTER UNE PROMESSE — un prix non validé, une date, une disponibilité.

LES TROIS RÈGLES DE REMPLISSAGE :
1. CE QUE VOUS AVEZ VÉRIFIÉ, vous l'écrivez ; ce que vous avez supposé, vous le notez comme tel (« à confirmer : présence d'un site, vu sur Google le [date] »).
2. DATES ET SOURCES — une information qui change (tarifs, site, équipe) porte sa date. Sans date, l'information périmera et l'agent suivant croira à une donnée ancienne.
3. LA PHRASE DU PROSPECT — une note qui contient la formulation du client vaut trois notes qui contiennent votre interprétation.

LE LIEN AVEC LE COACHING : les revues d'appels s'appuient sur les notes de session. Une note vague produit une revue vague, et l'agent ne progresse pas. Une note qui contient la phrase du client permet à l'encadrant de dire « écoute, tu as dit ça, qu'est-ce que tu voulais dire ? ».`,
      },
      {
        key: 'm7-lecon-04-coaching',
        title: 'Du script au coaching : ce qui est relu',
        kind: 'lesson',
        durationMinutes: 7,
        body: `La formation ne s'arrête pas au quiz : le script que vous suivez sera RELU en coaching. Savoir ce qui est relu change la façon de travailler.

CE QUI EST RELU :
- La SESSION D'APPEL : l'ouverture utilisée, la découverte, l'objection traitée, la proposition de rendez-vous, et ce qui a été noté dans le CRM.
- Le JEU DE RÔLE : les enregistrements ou transcriptions de pratique, avec le feedback de l'encadrant.
- LA COHÉRENCE : le même script, les mêmes formulations, la même longueur de rendez-vous.

CE QUE ÇA IMPLIQUE CONCRÈTEMENT :
1. On ne « bidouille » pas : si on change une formulation, on le fait parce qu'on a une raison et on le remonte.
2. On suit le script : les formulations retenues au module M2 (ouverture), M5 (objections) et M6 (closing) sont celles qui sont auditées.
3. On documente : le CRM est la trace. Une trace complète protège l'agent et permet à l'encadrant de travailler sur des faits.
4. On progresse : le parcours est obligatoire, la certification N1 est la porte d'entrée, et les revues d'appels servent ensuite à avancer.

LA RÈGLE DE LA CERTIFICATION N1 : les sept modules sont requis. Un module non validé, c'est un module à refaire. La formation n'est pas une formalité de recrutement, c'est la condition pour phoner.`,
      },
      {
        key: 'm7-exercice-01',
        title: 'Exercice — trois cas de conformité',
        kind: 'exercise',
        durationMinutes: 18,
        body: `OBJECTIF : 18 minutes, trois décisions argumentées.

Pour chacun des trois cas ci-dessous, écrivez : (a) ce que vous faites, (b) ce que vous notez dans le CRM, (c) la règle ou le principe que vous appliquez.

1. Au milieu d'un appel, le prospect dit : « Écoutez, arrêtez de m'appeler, je ne veux plus de nouvelles de votre part. » Que faites-vous dans les 10 secondes qui suivent ?
2. Vous préparez votre session du matin. Un prospect figure dans votre liste, et votre collègue vous dit : « il n'a jamais dit qu'il ne voulait plus être appelé ». Que faites-vous ?
3. Vous notez dans la CRM : « Prospect clés, gros budget, à relancer vite. » Que faut-il corriger, et pourquoi ?

VÉRIFICATION :
- Cas 1 : vous raccrochez, et l'exclusion est enregistrée le jour même.
- Cas 2 : la liste d'exclusion fait foi, sans exception et sans discussion. Le point 3 est avant tout un problème de DONNÉE et de QUALITÉ, pas de validation.

Échec fréquent : en cas 3, on ajoute des détails (« budget important confirmé ») alors qu'aucune information n'a été vérifiée. Le réflexe à acquérir : écrire « budget non vérifié » est toujours meilleur que d'écrire une estimation présentée comme un fait.`,
      },
      {
        key: 'm7-checklist-01',
        title: 'Checklist — conformité, RGPD, qualité',
        kind: 'checklist',
        durationMinutes: 4,
        body: `Avant de composer :

□ Le prospect n'est pas en liste d'exclusion (vérifié dans le CRM, pas de mémoire).
□ L'appel est dans les horaires autorisés, fuseau du prospect pris en compte.
□ Je sais quel est l'objet de l'appel (rendez-vous de diagnostic, 15 minutes).

Pendant l'appel :

□ Je m'identifie dès le début et je ne me présente pas comme un tiers.
□ Je ne demande aucune information qui n'a pas de lien avec l'appel.
□ Je ne promets ni prix, ni délai, ni garantie non validés.
□ Si le prospect s'oppose, j'arrête immédiatement de parler et je le note.

Après l'appel :

□ L'opposition éventuelle est enregistrée le jour même.
□ Je n'ai noté que des informations vérifiées ou explicitement marquées « à confirmer ».
□ Mes notes contiennent les mots du prospect et une date.
□ La next step et la date de relance sont écrites.

Et en permanence : en cas de doute sur un appel, on demande à l'encadrement AVANT de composer. Jamais pendant.`,
      },
    ],
    quiz: {
      key: 'm7-quiz',
      title: 'Quiz — Conformité, RGPD et qualité des données',
      passingScore: TRAINING_QUIZ_PASSING_SCORE,
      maxAttempts: TRAINING_QUIZ_MAX_ATTEMPTS,
      questions: [
        {
          key: 'm7-q1',
          prompt: "Quand doit-on vérifier qu'un prospect ne figure pas sur la liste d'exclusion (DNC) ?",
          options: [
            "Pendant l'appel, s'il se montre mécontent",
            "Avant de composer le numéro",
            "Au moment du closing",
            "Uniquement pour les prospects ayant demandé un rappel",
          ],
          correctIndex: 1,
          explanation:
            "La vérification se fait avant de composer. Une opposition est définitive : elle ne se rattrape pas en cours d'appel, et « le collègue dit qu'il n'a rien dit » ne vaut pas opposition.",
        },
      {
        key: 'm7-q2',
        prompt: "Un prospect vous dit au téléphone « ne me rappelez plus ». Quelle est la conduite correcte ?",
        options: [
          "Vous notez l'opposition et vous ne le rappelez plus",
          "Vous le rappelez dans un mois pour vérifier",
          "Vous le rappelez par un autre canal (SMS, email)",
          "Vous attendez qu'il change d'avis avant de noter l'opposition",
        ],
        correctIndex: 0,
        explanation:
          "L'opposition orale est une opposition : on l'enregistre immédiatement et on ne rappelle plus, par aucun canal. Le changement de canal n'est pas un contournement, c'est une violation.",
      },
      {
        key: 'm7-q3',
        prompt: "Parmi ces informations, laquelle ne doit PAS figurer dans une note de session CRM ?",
        options: [
          "Le frein identifié (« pas de budget ce mois-ci »)",
          "La phrase du prospect reformulée",
          "Un jugement de valeur personnel sur le prospect",
          "La next step avec sa date",
        ],
        correctIndex: 2,
        explanation:
          "On note ce qui sert à la suite commerciale : besoin, canal, frein, next step, date. Un jugement de valeur personnel n'est ni utile, ni conforme à la minimisation, et il rend la relecture de coaching inconfortable.",
      },
      {
        key: 'm7-q4',
        prompt: "Pourquoi la note « Prospect clés, gros budget, à relancer vite » est-elle de mauvaise qualité ?",
        options: [
          "Parce qu'elle est trop courte",
          "Parce qu'elle ne contient pas les mots du prospect",
          "Parce qu'elle présente des informations non vérifiées comme des faits et ne porte aucune date",
          "Parce qu'elle ne mentionne pas le canal d'acquisition",
        ],
        correctIndex: 2,
        explanation:
          "Deux problèmes : un budget supposé mais jamais vérifié, présenté comme un fait ; et aucune date, donc aucune re-fraîcheur. La correction : « budget non vérifié, à confirmer au prochain échange — vu le 12/03 ».",
      },
      {
        key: 'm7-q5',
        prompt: "Que faut-il faire face à une demande d'accès ou de rectification aux données d'un prospect ?",
        options: [
          "Répondre directement à l'agent qui a collecté les informations",
          "Ne pas répondre et classement du prospect en liste d'exclusion",
          "Transmettre la demande à l'encadrement le jour même, sans y répondre",
          "Supprimer immédiatement toutes les informations du prospect",
        ],
        correctIndex: 2,
        explanation:
          "Le traitement d'une demande RGPD relève de l'encadrement et de la personne désignée. Le commercial ne répond pas, ne modifie rien et ne purge rien : il transmet le jour même. Il met en revanche immédiatement à jour la liste d'exclusion si la demande contient une opposition.",
      },
      {
        key: 'm7-q6',
        prompt: "Pourquoi la formation est-elle obligatoire avant de phoner ?",
        options: [
          "Parce que la direction l'exige pour des raisons contractuelles",
          "Parce que le parcours est la condition de la certification N1, qui conditionne elle-même l'accès au phoning",
          "Parce qu'un agent formé appelle trois fois moins",
          "Parce que la revue de coaching n'a de sens qu'après la formation",
        ],
        correctIndex: 1,
        explanation:
          "Les sept modules sont requis pour la certification N1, et la certification N1 est la porte d'entrée du phoning. C'est une règle de gestion du risque et de qualité commerciale, pas une formalité administrative.",
      },
    ],
  },
  },
];

/** Clés des modules requis pour la certification N1, dans l'ordre du parcours. */
export const REQUIRED_TRAINING_MODULE_KEYS: string[] = TRAINING_MODULES.filter(
  (module) => module.isRequired,
).map((module) => module.key);

/** Index des modules par clé métier. */
export const TRAINING_MODULES_BY_KEY: Record<string, TrainingContentModule> = Object.fromEntries(
  TRAINING_MODULES.map((module) => [module.key, module]),
);

/** Nombre total de questions de quiz du parcours (indicateur de couverture). */
export const TRAINING_TOTAL_QUESTIONS = TRAINING_MODULES.reduce(
  (total, module) => total + module.quiz.questions.length,
  0,
);

// ---------------------------------------------------------------------------
// APPLICATION
// ---------------------------------------------------------------------------

/**
 * Exécuteur minimal nécessaire à l'application du contenu.
 *
 * Il est volontairement structurel et non lié à un driver : la même fonction
 * fonctionne avec le `db` Drizzle de l'application (`server/db/index.js`),
 * avec une instance Drizzle/PGlite dans les tests, ou avec tout adaptateur
 * exposant `execute()`.
 */
export interface TrainingContentExecutor {
  execute(query: SQLWrapper | string): PromiseLike<unknown>;
}

/** Exécuteur capable de transaction (Drizzle). Le transactionnel est utilisé si disponible. */
export interface TrainingContentTransactionalExecutor extends TrainingContentExecutor {
  transaction<T>(fn: (tx: TrainingContentExecutor) => Promise<T>): Promise<T>;
}

export interface TrainingContentApplyResult {
  contentVersion: string;
  /** Nombre de modules appliqués. */
  modules: number;
  /** Nombre de blocs (leçons + exercices + checklists) appliqués. */
  lessons: number;
  /** Nombre de quiz appliqués. */
  quizzes: number;
  /** Nombre de questions appliquées. */
  questions: number;
  /** Clés des modules, dans l'ordre du parcours. */
  moduleKeys: string[];
}

function rowsOf(result: unknown): Array<Record<string, unknown>> {
  const rows = (result as { rows?: unknown } | null)?.rows;
  return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
}

async function execute(db: TrainingContentExecutor, query: SQLWrapper): Promise<Array<Record<string, unknown>>> {
  return rowsOf(await db.execute(query));
}

/**
 * Applique (ou ré-applique) le catalogue de formation.
 *
 * IDEMPOTENCE : chaque écriture est un UPSERT sur la clé métier PAR PROGRAMME
 * — `(program_id, key)` pour modules, leçons et questions, `(program_id, key)`
 * pour les quiz. Relancer la fonction ne duplique aucune ligne et
 * ne remet aucun avancement à zéro : les tables de progression
 * (`training_lesson_progress`, `training_module_progress`,
 * `training_attempts`, `training_roleplays`) ne sont jamais écrites ici.
 *
 * TRANSACTION : si l'exécuteur expose `transaction()`, toute l'application est
 * atomique — un module ne peut pas être visible avec ses leçons manquantes.
 *
 * AUCUNE CERTIFICATION N'EST CRÉÉE ICI : les certifications legacy viennent du
 * backfill de la migration 0013, les certifications d'évaluation du parcours.
 */
export async function applyTrainingContent(
  db: TrainingContentExecutor,
): Promise<TrainingContentApplyResult> {
  const transactional = db as TrainingContentTransactionalExecutor;
  if (typeof transactional.transaction === 'function') {
    return transactional.transaction((tx) => applyTrainingContentInTx(tx));
  }
  return applyTrainingContentInTx(db);
}

/**
 * Résout (ou crée si 0029 n'a pas encore tourné) le programme legacy.
 *
 * 0029 crée ce programme sur toute base migrée. L'INSERT de secours rend le
 * service autonome sur une base PGlite migrée partiellement ou un schéma
 * restauré sans données : `DO NOTHING` ne réécrit jamais un programme existant
 * (ni son statut `published`, ni son manifeste).
 */
async function resolveLegacyProgramId(db: TrainingContentExecutor): Promise<number> {
  await execute(
    db,
    sql`
      INSERT INTO training_programs (key, title, version, locale, market, status, source_manifest)
      VALUES (
        ${TRAINING_PROGRAM_KEY}, ${TRAINING_PROGRAM_TITLE}, ${TRAINING_CONTENT_VERSION},
        ${TRAINING_PROGRAM_LOCALE}, NULL, 'published', '{}'::jsonb
      )
      ON CONFLICT (key, locale) DO NOTHING
    `,
  );

  const rows = await execute(
    db,
    sql`
      SELECT id FROM training_programs
       WHERE key = ${TRAINING_PROGRAM_KEY} AND locale = ${TRAINING_PROGRAM_LOCALE}
    `,
  );
  const programId = rows[0]?.id;
  if (typeof programId !== 'number') {
    throw new Error(
      `Training content: programme « ${TRAINING_PROGRAM_KEY}/${TRAINING_PROGRAM_LOCALE} » introuvable.`,
    );
  }
  return programId;
}

async function applyTrainingContentInTx(
  db: TrainingContentExecutor,
): Promise<TrainingContentApplyResult> {
  let lessonCount = 0;
  let questionCount = 0;
  const programId = await resolveLegacyProgramId(db);

  for (const [moduleIndex, module] of TRAINING_MODULES.entries()) {
    const moduleRows = await execute(
      db,
      sql`
        INSERT INTO training_modules (
          program_id, key, title, objective, description, order_index, duration_minutes,
          language, locale, content_version, is_required, is_published
        )
        VALUES (
          ${programId}, ${module.key}, ${module.title}, ${module.objective}, ${module.description},
          ${moduleIndex + 1}, ${module.durationMinutes},
          ${TRAINING_CONTENT_LANGUAGE}, ${TRAINING_PROGRAM_LOCALE}, ${TRAINING_CONTENT_VERSION},
          ${module.isRequired}, TRUE
        )
        ON CONFLICT (program_id, key) DO UPDATE SET
          title = EXCLUDED.title,
          objective = EXCLUDED.objective,
          description = EXCLUDED.description,
          order_index = EXCLUDED.order_index,
          duration_minutes = EXCLUDED.duration_minutes,
          language = EXCLUDED.language,
          locale = EXCLUDED.locale,
          content_version = EXCLUDED.content_version,
          is_required = EXCLUDED.is_required,
          is_published = EXCLUDED.is_published,
          updated_at = NOW()
        RETURNING id
      `,
    );
    const moduleId = moduleRows[0]?.id;
    if (typeof moduleId !== 'number') {
      throw new Error(`Training content: module « ${module.key} » non upserté (RETURNING id vide).`);
    }

    for (const [lessonIndex, lesson] of module.lessons.entries()) {
      await execute(
        db,
        sql`
          INSERT INTO training_lessons (
            module_id, program_id, key, title, body, kind, order_index, duration_minutes, is_published
          )
          VALUES (
            ${moduleId}, ${programId}, ${lesson.key}, ${lesson.title}, ${lesson.body},
            ${lesson.kind}, ${lessonIndex + 1}, ${lesson.durationMinutes}, TRUE
          )
          ON CONFLICT (program_id, key) DO UPDATE SET
            module_id = EXCLUDED.module_id,
            title = EXCLUDED.title,
            body = EXCLUDED.body,
            kind = EXCLUDED.kind,
            order_index = EXCLUDED.order_index,
            duration_minutes = EXCLUDED.duration_minutes,
            is_published = EXCLUDED.is_published
        `,
      );
      lessonCount += 1;
    }

    const quizRows = await execute(
      db,
      sql`
        INSERT INTO training_quizzes (
          module_id, program_id, key, title, kind, draw_count, duration_minutes,
          passing_score, max_attempts, is_published
        )
        VALUES (
          ${moduleId}, ${programId}, ${module.quiz.key}, ${module.quiz.title},
          'module', ${module.quiz.questions.length}, 0,
          ${module.quiz.passingScore}, ${module.quiz.maxAttempts}, TRUE
        )
        ON CONFLICT (program_id, key) DO UPDATE SET
          module_id = EXCLUDED.module_id,
          title = EXCLUDED.title,
          kind = 'module',
          variant = NULL,
          draw_count = EXCLUDED.draw_count,
          duration_minutes = EXCLUDED.duration_minutes,
          passing_score = EXCLUDED.passing_score,
          max_attempts = EXCLUDED.max_attempts,
          is_published = EXCLUDED.is_published
        RETURNING id
      `,
    );
    const quizId = quizRows[0]?.id;
    if (typeof quizId !== 'number') {
      throw new Error(`Training content: quiz « ${module.quiz.key} » non upserté (RETURNING id vide).`);
    }

    for (const [questionIndex, question] of module.quiz.questions.entries()) {
      await execute(
        db,
        sql`
          INSERT INTO training_questions (
            quiz_id, program_id, key, prompt, options, correct_index, explanation, order_index
          )
          VALUES (
            ${quizId}, ${programId}, ${question.key}, ${question.prompt},
            ${JSON.stringify(question.options)}::jsonb,
            ${question.correctIndex}, ${question.explanation}, ${questionIndex + 1}
          )
          ON CONFLICT (program_id, key) DO UPDATE SET
            quiz_id = EXCLUDED.quiz_id,
            prompt = EXCLUDED.prompt,
            options = EXCLUDED.options,
            correct_index = EXCLUDED.correct_index,
            explanation = EXCLUDED.explanation,
            order_index = EXCLUDED.order_index
        `,
      );
      questionCount += 1;
    }
  }

  return {
    contentVersion: TRAINING_CONTENT_VERSION,
    modules: TRAINING_MODULES.length,
    lessons: lessonCount,
    quizzes: TRAINING_MODULES.length,
    questions: questionCount,
    moduleKeys: TRAINING_MODULES.map((module) => module.key),
  };
}
