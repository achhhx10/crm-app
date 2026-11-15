import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { EvaluateResult } from '../../server/utils/alerts.js';

/**
 * Worker d'alertes — planification et robustesse.
 *
 * Le moteur lui-même est testé ailleurs (routes admin). Ici on prouve ce qui
 * manquait en production :
 *   - `runAlertMaintenance` évalue les règles et expose le dernier résultat ;
 *   - deux ticks lents ne s'empilent pas (protection `ticking`) ;
 *   - une erreur d'évaluation est capturée, journalisée, et ne tue pas le
 *     timer (le tick suivant doit encore partir) ;
 *   - start/stop est idempotent et le statut suit.
 */
const state = vi.hoisted(() => ({
  calls: 0,
  impl: (async () => ({ created: 0, byRule: {} })) as () => Promise<EvaluateResult>,
}));

vi.mock('../../server/utils/alerts.js', () => ({
  evaluateAlerts: () => {
    state.calls += 1;
    return state.impl();
  },
}));

type AlertsWorkerModule = typeof import('../../server/workers/alerts.js');

async function loadWorker(): Promise<AlertsWorkerModule> {
  return import('../../server/workers/alerts.js');
}

beforeEach(() => {
  vi.resetModules();
  state.calls = 0;
  state.impl = async () => ({ created: 0, byRule: {} });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('runAlertMaintenance', () => {
  it('évalue les règles, journalise les créations et expose le statut', async () => {
    state.impl = async () => ({ created: 3, byRule: { prospect_sans_appel_7j: 3 } });
    const worker = await loadWorker();
    const logs: string[] = [];

    const result = await worker.runAlertMaintenance((message) => logs.push(message));

    expect(result).toEqual({ created: 3, byRule: { prospect_sans_appel_7j: 3 } });
    expect(state.calls).toBe(1);
    const status = worker.alertWorkerStatus();
    expect(status.lastRunAt).not.toBeNull();
    expect(status.lastResult?.created).toBe(3);
    expect(status.lastError).toBeNull();
    expect(logs.some((line) => line.includes('3 alerte(s)'))).toBe(true);
  });

  it('ne lance pas un second tick tant que le premier n’est pas terminé', async () => {
    let release!: (value: EvaluateResult) => void;
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => { started = resolve; });
    state.impl = () => new Promise<EvaluateResult>((resolve) => {
      release = resolve;
      started();
    });

    const worker = await loadWorker();
    const first = worker.runAlertMaintenance(() => {});
    await startedPromise;

    const second = await worker.runAlertMaintenance(() => {});
    expect(second).toBeNull();
    expect(state.calls).toBe(1);

    release({ created: 1, byRule: { deal_signe: 1 } });
    const firstResult = await first;
    expect(firstResult?.created).toBe(1);
  });

  it('capture une erreur, la journalise et laisse le worker vivant', async () => {
    state.impl = async () => { throw new Error('règle cassée'); };
    const worker = await loadWorker();
    const logs: string[] = [];

    const result = await worker.runAlertMaintenance((message) => logs.push(message));

    expect(result).toBeNull();
    expect(worker.alertWorkerStatus().lastError).toBe('règle cassée');
    expect(logs.some((line) => line.includes('[alerts]'))).toBe(true);

    // Le tick suivant doit encore fonctionner : l'échec n'a pas figé `ticking`.
    state.impl = async () => ({ created: 0, byRule: {} });
    const after = await worker.runAlertMaintenance(() => {});
    expect(after).not.toBeNull();
    expect(state.calls).toBe(2);
    expect(worker.alertWorkerStatus().lastError).toBeNull();
  });
});

describe('startAlertWorker / stopAlertWorker', () => {
  it('démarre et arrête le timer de façon idempotente', async () => {
    const worker = await loadWorker();

    worker.startAlertWorker({ runImmediately: false, intervalMs: 5 * 60_000 });
    worker.startAlertWorker({ runImmediately: false, intervalMs: 5 * 60_000 });
    const running = worker.alertWorkerStatus();
    expect(running.running).toBe(true);
    expect(running.intervalMs).toBe(5 * 60_000);

    worker.stopAlertWorker();
    worker.stopAlertWorker();
    expect(worker.alertWorkerStatus().running).toBe(false);
  });

  it('exécute un premier tick immédiat quand runImmediately n’est pas false', async () => {
    const worker = await loadWorker();
    worker.startAlertWorker({ intervalMs: 60_000 });
    // Le tick est lancé en tâche de fond : on laisse la microtask se résoudre.
    await Promise.resolve();
    await Promise.resolve();

    expect(state.calls).toBe(1);
    worker.stopAlertWorker();
  });
});
