import { asc, inArray } from 'drizzle-orm';
import { db } from '../db/index.js';
import { moduleConfigurations } from '../db/schema.js';

/**
 * ÉTAT DES MODULES D20/D21 — lecture seule.
 *
 * Le serveur ne calcule RIEN pour après-vente/production ni pour les
 * commissions : les décisions P02/P03/P04/P06/P07 sont PENDING. Il expose
 * seulement :
 *   - l'état stocké (`unconfigured` par défaut) ;
 *   - les décisions manquantes ;
 *   - la règle D21 déjà confirmée (CA encaissé vérifié).
 *
 * Aucun taux, montant, devise ou workflow n'est fabriqué ici.
 */

export type ModuleStatus = 'unconfigured' | 'draft' | 'active' | 'disabled';

export interface PendingDecision {
  id: string;
  label: string;
  impact: string;
}

export interface ModuleReadiness {
  key: 'after_sales' | 'commissions';
  label: string;
  status: ModuleStatus;
  configured: boolean;
  confirmedRule: string;
  pending: PendingDecision[];
}

export interface ModuleReadinessPayload {
  generatedAt: string;
  note: string;
  /** P02 confirmé : reporting en EUR hors taxes. */
  reporting: { currency: 'EUR'; taxBasis: 'HT' };
  modules: {
    afterSales: ModuleReadiness;
    commissions: ModuleReadiness;
  };
}

const AFTER_SALES_PENDING: PendingDecision[] = [];

// Commissions : module volontairement désactivé. P04 n'est pas requis tant que
// le module reste disabled ; aucun taux ne doit être publié.
const COMMISSIONS_PENDING: PendingDecision[] = [];

/**
 * Lit les deux lignes seedées. Une ligne absente est traitée comme
 * `unconfigured` : l'absence de configuration n'est jamais un feu vert.
 */
export async function getModuleReadiness(): Promise<ModuleReadinessPayload> {
  const rows = await db
    .select({
      module: moduleConfigurations.module,
      status: moduleConfigurations.status,
    })
    .from(moduleConfigurations)
    .where(inArray(moduleConfigurations.module, ['after_sales', 'commissions']))
    .orderBy(asc(moduleConfigurations.module));

  const byModule = new Map(rows.map((row) => [row.module, row.status as ModuleStatus]));
  const afterSalesStatus = byModule.get('after_sales') ?? 'unconfigured';
  const commissionsStatus = byModule.get('commissions') ?? 'unconfigured';

  const afterSales: ModuleReadiness = {
    key: 'after_sales',
    label: 'Après-vente / production',
    status: afterSalesStatus,
    configured: afterSalesStatus === 'active' && AFTER_SALES_PENDING.length === 0,
    confirmedRule:
      'Périmètre ferme (D20) : l’après-vente et la production ne sont pas conditionnelles.',
    pending: AFTER_SALES_PENDING,
  };

  const commissions: ModuleReadiness = {
    key: 'commissions',
    label: 'Commissions',
    status: commissionsStatus,
    configured: commissionsStatus === 'active' && COMMISSIONS_PENDING.length === 0,
    confirmedRule:
      'CA encaissé et vérifié uniquement ; un montant signé mais non encaissé ne produit jamais de commission. Module laissé désactivé à la demande : aucun taux ni montant n’est publié.',
    pending: COMMISSIONS_PENDING,
  };

  return {
    generatedAt: new Date().toISOString(),
    reporting: { currency: 'EUR', taxBasis: 'HT' },
    note:
      'Production active (workflow validé, catalogue simple). Commissions désactivées à la demande : aucun taux ni montant n’est publié.',
    modules: { afterSales, commissions },
  };
}
