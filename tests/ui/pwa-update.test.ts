import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  UPDATE_ACTIVATION_TIMEOUT_MS,
  UpdatePrompt,
  reloadToUpdate,
  type ReloadToUpdateOptions,
  type UpdatePromptProps,
} from '../../src/components/layout/UpdatePrompt';
import { Button } from '../../src/components/ui/button';

/**
 * R3 — bandeau de mise à jour PWA.
 *
 * Le vrai service worker n'est jamais chargé ici : la vue est rendue en SSR
 * (`renderToStaticMarkup`), les callbacks sont inspectés sur l'arbre React, et
 * la logique de rechargement reçoit un faux `ServiceWorkerContainer`.
 */

const noop = () => {};

function render(props: UpdatePromptProps): string {
  return renderToStaticMarkup(React.createElement(UpdatePrompt, props));
}

type AnyElement = React.ReactElement<Record<string, unknown>>;

function findElement(
  node: React.ReactNode,
  predicate: (element: AnyElement) => boolean,
): AnyElement | null {
  if (!React.isValidElement(node)) return null;
  const element = node as AnyElement;
  if (predicate(element)) return element;
  const children = element.props.children as React.ReactNode;
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    const found = findElement(child, predicate);
    if (found) return found;
  }
  return null;
}

type FakeServiceWorkerContainer = Pick<
  ServiceWorkerContainer,
  'addEventListener' | 'removeEventListener' | 'getRegistration'
> & {
  listenerCount: (type: string) => number;
  emit: (type: string) => void;
};

function fakeServiceWorker(waiting: boolean): FakeServiceWorkerContainer {
  const listeners = new Map<string, Set<EventListener>>();

  return {
    getRegistration: async () =>
      ({ waiting: waiting ? ({} as ServiceWorker) : null }) as ServiceWorkerRegistration,
    addEventListener: (type: string, listener: EventListener) => {
      const set = listeners.get(type) ?? new Set<EventListener>();
      set.add(listener);
      listeners.set(type, set);
    },
    removeEventListener: (type: string, listener: EventListener) => {
      listeners.get(type)?.delete(listener);
    },
    listenerCount: (type: string) => listeners.get(type)?.size ?? 0,
    emit: (type: string) => {
      for (const listener of [...(listeners.get(type) ?? [])]) {
        listener(new Event(type));
      }
    },
  } as unknown as FakeServiceWorkerContainer;
}

const baseReloadOptions = (container: FakeServiceWorkerContainer) => {
  const updateServiceWorker = vi.fn(async () => {});
  const reload = vi.fn();
  const options: ReloadToUpdateOptions = {
    updateServiceWorker,
    reload,
    serviceWorker: container,
    activationTimeoutMs: UPDATE_ACTIVATION_TIMEOUT_MS,
  };
  return { updateServiceWorker, reload, options };
};

describe('R3 — bandeau de mise à jour PWA', () => {
  it('ne rend rien tant qu’aucune mise à jour n’est disponible', () => {
    expect(render({ needRefresh: false, onReload: noop, onDismiss: noop })).toBe('');
  });

  it('rend un bandeau discret, accessible, au-dessus de la barre mobile', () => {
    const html = render({ needRefresh: true, onReload: noop, onDismiss: noop });

    expect(html).toContain('data-testid="pwa-update-prompt"');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('Une nouvelle version est disponible.');
    expect(html).toContain('Recharger');
    expect(html).toContain('aria-label="Fermer le bandeau de mise à jour"');

    // Au-dessus de la barre mobile (52 px + safe-area), puis bord bas desktop.
    expect(html).toContain('bottom-[calc(4.25rem+env(safe-area-inset-bottom))]');
    expect(html).toContain('md:bottom-4');
    expect(html).toContain('z-30');
    // Cibles tactiles d’au moins 44 px, y compris la croix.
    expect(html).toContain('min-h-11');
    expect(html).toContain('min-w-11');
  });

  it('verrouille et annonce le bouton pendant le rechargement', () => {
    const html = render({ needRefresh: true, reloading: true, onReload: noop, onDismiss: noop });

    expect(html).toContain('Rechargement…');
    expect(html).toContain('aria-busy="true"');
    expect(html).toContain('disabled=""');
    expect(html).toContain('animate-spin');
  });

  it('branche « Recharger » sur onReload et la croix sur onDismiss', () => {
    const onReload = vi.fn();
    const onDismiss = vi.fn();

    const tree = UpdatePrompt({ needRefresh: true, onReload, onDismiss });
    const reloadButton = findElement(tree, (element) => element.type === Button);
    expect(reloadButton, 'bouton Recharger introuvable').toBeTruthy();
    reloadButton!.props.onClick();
    expect(onReload).toHaveBeenCalledTimes(1);

    const closeButton = findElement(
      tree,
      (element) =>
        element.type === 'button' &&
        element.props['aria-label'] === 'Fermer le bandeau de mise à jour',
    );
    expect(closeButton, 'bouton fermer introuvable').toBeTruthy();
    closeButton!.props.onClick();
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('monte le bandeau à la racine et écoute aussi onNeedReload (autoUpdate)', () => {
    const main = readFileSync(resolve(process.cwd(), 'src/main.tsx'), 'utf8');
    const view = readFileSync(
      resolve(process.cwd(), 'src/components/layout/UpdatePrompt.tsx'),
      'utf8',
    );

    expect(main).toContain("from 'virtual:pwa-register/react'");
    expect(main).toContain('useRegisterSW(');
    // autoUpdate n’appelle jamais onNeedRefresh : sans onNeedReload, le
    // bandeau ne s’afficherait jamais sur les téléphones.
    expect(main).toContain('onNeedRefresh');
    expect(main).toContain('onNeedReload');
    expect(main).toContain('<PwaUpdatePrompt />');
    // Le bouton doit bien passer par updateServiceWorker(true), puis recharger.
    expect(view).toContain('updateServiceWorker(true)');
    expect(main).toContain('reloadToUpdate');
  });

  it('conserve la configuration Vite PWA et les types du module virtuel', () => {
    const viteConfig = readFileSync(resolve(process.cwd(), 'vite.config.ts'), 'utf8');
    const envTypes = readFileSync(resolve(process.cwd(), 'src/vite-env.d.ts'), 'utf8');

    expect(viteConfig).toContain("registerType: 'autoUpdate'");
    expect(viteConfig).toContain('skipWaiting: true');
    expect(viteConfig).toContain('clientsClaim: true');
    expect(envTypes).toContain('vite-plugin-pwa/client');
  });
});

describe('R3 — rechargement vers la nouvelle version', () => {
  it('recharge immédiatement quand aucun worker n’attend', async () => {
    const container = fakeServiceWorker(false);
    const { updateServiceWorker, reload, options } = baseReloadOptions(container);

    await reloadToUpdate(options);

    expect(updateServiceWorker).toHaveBeenCalledTimes(1);
    expect(updateServiceWorker).toHaveBeenCalledWith(true);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('attend controllerchange quand un worker attend d’être activé', async () => {
    const container = fakeServiceWorker(true);
    const { updateServiceWorker, reload, options } = baseReloadOptions(container);

    const done = reloadToUpdate(options);
    await vi.waitFor(() => {
      expect(updateServiceWorker).toHaveBeenCalledWith(true);
      expect(container.listenerCount('controllerchange')).toBe(1);
    });
    expect(reload).not.toHaveBeenCalled();

    container.emit('controllerchange');
    await done;

    expect(reload).toHaveBeenCalledTimes(1);
    expect(container.listenerCount('controllerchange')).toBe(0);
  });

  it('recharge quand même si l’activation ne vient jamais (timeout)', async () => {
    const container = fakeServiceWorker(true);
    const { reload, options } = baseReloadOptions(container);

    await reloadToUpdate({ ...options, activationTimeoutMs: 10 });

    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('recharge même si updateServiceWorker échoue', async () => {
    const container = fakeServiceWorker(false);
    const reload = vi.fn();
    const updateServiceWorker = vi.fn(async () => {
      throw new Error('SKIP_WAITING refusé');
    });

    await reloadToUpdate({
      updateServiceWorker,
      reload,
      serviceWorker: container,
      activationTimeoutMs: 10,
    });

    expect(reload).toHaveBeenCalledTimes(1);
  });
});
