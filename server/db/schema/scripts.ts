import { boolean, integer, pgTable, serial, text, timestamp } from 'drizzle-orm/pg-core';

/** Argumentaires et scripts d'appel par langue (P5, Scripts 2.0). */
export const scripts = pgTable('scripts', {
  id: serial('id').primaryKey(),
  language: text('language').default('fr'),
  kind: text('kind').default('appel'),
  title: text('title').notNull(),
  body: text('body').notNull(),
  position: integer('position').default(0),
  // La colonne PostgreSQL est un BOOLEAN depuis la baseline ; le type Drizzle
  // historique en integer faisait mentir le contrat (RETURNING renvoyait déjà
  // true/false). Le corriger ici ne change aucune donnée.
  active: boolean('active').default(true),
  /**
   * Stade du prospect auquel ce script s'adresse (`identifie`, `contacte`…).
   * NULL = script valable à tous les stades. Le filtrage vit dans
   * `src/pages/phoning/scriptSelection.ts`, pas en SQL : le poste d'appel
   * choisit parmi les scripts déjà chargés.
   */
  stage: text('stage'),
  /**
   * Objection canonique traitée par ce script (`pas_de_temps`,
   * `deja_equippe`, `faut_en_parler`…), alignée sur `OBJECTIONS` côté client.
   * NULL = script d'ouverture / relance / RDV.
   */
  objection: text('objection'),
  updatedBy: integer('updated_by'),
  updatedAt: timestamp('updated_at').defaultNow(),
  createdAt: timestamp('created_at').defaultNow(),
});
