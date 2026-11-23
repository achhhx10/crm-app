import type { Response, NextFunction } from 'express';
import { eq } from 'drizzle-orm';
import { db } from '../db/index.js';
import { onboardingRuns } from '../db/schema.js';
import type { AuthRequest } from './auth.js';

/**
 * BARRIÈRE DE PRISE EN MAIN — le poste d'appel réel.
 *
 * La spec de prise en main promet : « pas de poste d'appel réel tant que les
 * gestes essentiels ne sont pas acquis » et « le serveur refuse un claim réel
 * tant que le run n'est pas completed ». Cette promesse n'était tenue que par
 * un composant d'interface : un agent certifié qui n'avait jamais ouvert la
 * visite prenait des fiches normalement.
 *
 * La barrière s'applique au CLAIM et à l'ENREGISTREMENT d'appel, jamais à la
 * lecture, au résumé ni à la visite elle-même — sinon l'agent ne pourrait pas
 * terminer ce qu'on lui demande.
 *
 * Sortie de secours assumée : `ONBOARDING_GATE_OFF=1` désarme la barrière sans
 * redéploiement, pour le cas où un lancement commercial doit passer avant que
 * l'équipe ait fait sa visite. Ce n'est pas un contournement silencieux : le
 * démarrage du serveur le journalise.
 */

const GATE_OFF = ['1', 'true', 'yes', 'on'].includes(String(process.env.ONBOARDING_GATE_OFF ?? '').toLowerCase());

export function onboardingGateDisabled(): boolean {
  return GATE_OFF;
}

export async function onboardingCompleted(userId: number): Promise<boolean> {
  const [run] = await db
    .select({ status: onboardingRuns.status })
    .from(onboardingRuns)
    .where(eq(onboardingRuns.userId, userId));
  return run?.status === 'completed';
}

export function onboardingGateMiddleware() {
  return (req: AuthRequest, res: Response, next: NextFunction): void => {
    void (async () => {
      try {
        if (GATE_OFF) {
          next();
          return;
        }
        const user = req.user;
        // L'admin et le manager ne sont pas des agents en prise en main : ils
        // n'ont pas de visite à terminer pour ouvrir un poste d'appel. La
        // barrière ne concerne que les commerciaux (agent / demarcheur).
        if (!user || user.role === 'admin' || user.role === 'manager') {
          next();
          return;
        }
        if (await onboardingCompleted(user.userId)) {
          next();
          return;
        }
        res.status(403).json({
          error: 'Terminez la prise en main avant d’ouvrir le poste d’appel réel.',
          code: 'onboarding_incomplete',
          link: '/today',
        });
      } catch (err) {
        // Une panne de la table ne doit pas fermer le phoning : on laisse
        // passer et on trace, plutôt que de bloquer une équipe entière.
        console.error('onboarding gate:', (err as Error)?.message ?? err);
        next();
      }
    })();
  };
}
