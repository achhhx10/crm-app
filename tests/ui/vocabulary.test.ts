import { describe, expect, it } from 'vitest';
import {
  A_ATTRIBUER,
  DOUBLE_AUTHENTIFICATION,
  EXERCICE,
  FICHE_EN_COURS,
  FORMATION_INITIALE,
  LEÇON,
  MES_PROSPECTS,
  MES_VENTES,
  MISE_EN_SITUATION,
  NE_PAS_APPELER,
  POSTE_APPEL,
  PROSPECT,
  RESUME_DU_JOUR,
  SALE_STATUSES,
  VENTE,
  ÉTAPE,
  callResultLabel,
  dncReasonLabel,
  meetingModeLabel,
  meetingStatusLabel,
  reasonLabel,
  requestStatusLabel,
  saleStatusLabel,
  siteStatusLabel,
  stageColor,
  stageLabel,
} from '../../src/lib/vocabulary';
import { STAGES } from '../../src/lib/utils';

/**
 * F1 — GLOSSAIRE UX.
 *
 * Le vocabulaire validé par le propriétaire est Prospect / Vente / Étape.
 * Les codes de l'API restent techniques ; les helpers sont la seule porte
 * entre ces codes et ce que lit l'agent. Ces tests verrouillent les deux :
 * les libellés attendus, et l'absence de jargon interne dans les libellés
 * primaires.
 */

describe('F1 — termes métier', () => {
  it('expose les termes validés par le propriétaire', () => {
    expect(PROSPECT).toBe('Prospect');
    expect(VENTE).toBe('Vente');
    expect(ÉTAPE).toBe('Étape');
    expect(NE_PAS_APPELER).toBe('Ne pas appeler');
    expect(FICHE_EN_COURS).toBe('Fiche en cours');
    expect(A_ATTRIBUER).toBe('À attribuer');
    expect(MES_PROSPECTS).toBe('Mes prospects');
    expect(MES_VENTES).toBe('Mes ventes');
    expect(POSTE_APPEL).toBe('Poste d’appel');
    expect(FORMATION_INITIALE).toBe('Formation initiale');
    expect(LEÇON).toBe('Leçon');
    expect(EXERCICE).toBe('Exercice');
    expect(MISE_EN_SITUATION).toBe('Mise en situation');
    expect(DOUBLE_AUTHENTIFICATION).toBe('Double authentification');
    expect(RESUME_DU_JOUR).toBe('Résumé du jour');
  });

  it('ne laisse aucun jargon interne dans les libellés primaires', () => {
    const labels = [
      PROSPECT,
      VENTE,
      ÉTAPE,
      NE_PAS_APPELER,
      FICHE_EN_COURS,
      A_ATTRIBUER,
      MES_PROSPECTS,
      MES_VENTES,
      POSTE_APPEL,
      FORMATION_INITIALE,
      LEÇON,
      EXERCICE,
      MISE_EN_SITUATION,
      DOUBLE_AUTHENTIFICATION,
      RESUME_DU_JOUR,
      stageLabel('rdv_programme'),
      saleStatusLabel('signe'),
      siteStatusLabel('site_vetuste'),
      callResultLabel('rdv_obtenu'),
      reasonLabel('lead_fraude'),
      requestStatusLabel('answered'),
      meetingModeLabel('visio'),
      meetingStatusLabel('honore'),
    ].join(' | ');

    for (const jargon of [
      'DNC',
      'claim',
      'pipeline',
      'stage',
      'KPI',
      'SLA',
      'N1',
      'MFA',
      'cockpit',
      'digest',
      'pool',
    ]) {
      expect(labels).not.toMatch(new RegExp(`\\b${jargon}\\b`, 'i'));
    }
  });
});

describe('F1 — libellés des codes API', () => {
  it('traduit les étapes et garde le repli « Identifié »', () => {
    expect(stageLabel('identifie')).toBe('Identifié');
    expect(stageLabel('contacte')).toBe('Contacté');
    expect(stageLabel('rdv_programme')).toBe('RDV Programmé');
    expect(stageLabel('signe')).toBe('Signé');
    expect(stageLabel(null)).toBe('Identifié');
    expect(stageLabel('code_inconnu')).toBe('Code inconnu');
  });

  it('réutilise la couleur de l’étape sans dupliquer la table', () => {
    expect(stageColor('interesse')).toBe(STAGES.interesse.color);
    expect(stageColor(null)).toBe(STAGES.identifie.color);
  });

  it('traduit les statuts de vente', () => {
    expect(SALE_STATUSES.en_cours).toBe('En cours');
    expect(saleStatusLabel('en_cours')).toBe('En cours');
    expect(saleStatusLabel('signe')).toBe('Signé');
    expect(saleStatusLabel('perdu')).toBe('Perdu');
    expect(saleStatusLabel('archive')).toBe('Vente — Archive');
  });

  it('traduit l’état du site, le résultat d’appel et le motif de refus', () => {
    expect(siteStatusLabel('pas_de_site')).toBe('Pas de site');
    expect(siteStatusLabel('site_fonctionnel')).toBe('Site fonctionnel');
    expect(siteStatusLabel(null)).toBe('Non renseigné');

    expect(callResultLabel('pas_decroche')).toBe('Pas décroché');
    expect(callResultLabel('rdv_obtenu')).toBe('RDV obtenu');
    expect(callResultLabel(null)).toBe('—');

    expect(dncReasonLabel('refus_appel')).toBe('Refus d’être rappelé');
    expect(dncReasonLabel(null)).toBe('Ne pas appeler');
  });

  it('traduit les codes bruts affichés par « Ma journée »', () => {
    expect(reasonLabel('lead_fraude')).toBe('Prospect douteux / fraude');
    expect(reasonLabel('recherche_technique')).toBe('Recherche technique');
    expect(reasonLabel('refus_appel')).toBe('Refus d’être appelé');
    expect(reasonLabel('autre')).toBe('Autre');

    expect(requestStatusLabel('open')).toBe('En attente');
    expect(requestStatusLabel('answered')).toBe('Répondue');
    expect(requestStatusLabel('closed')).toBe('Clôturée');

    expect(meetingModeLabel('visite')).toBe('Visite');
    expect(meetingModeLabel('telephone')).toBe('Téléphone');
    expect(meetingStatusLabel('planifie')).toBe('Planifié');
    expect(meetingStatusLabel('manque')).toBe('Raté');
  });
});
