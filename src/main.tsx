import React, { useCallback, useRef, useState } from 'react';
import ReactDOM from 'react-dom/client';
import { useRegisterSW } from 'virtual:pwa-register/react';
import App from './App';
import { UpdatePrompt, reloadToUpdate } from './components/layout/UpdatePrompt';
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/inter/600.css';
import '@fontsource/inter/700.css';
import '@fontsource/inter-tight/400.css';
import '@fontsource/inter-tight/500.css';
import '@fontsource/inter-tight/600.css';
import '@fontsource/inter-tight/700.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import './index.css';

/**
 * Bandeau « nouvelle version disponible ».
 *
 * Monté à la racine (et non dans `Layout`) pour couvrir aussi les écrans
 * publics : un téléphone qui ouvre l'ancienne PWA sur `/login` doit pouvoir
 * basculer sur le déploiement courant avant même de se connecter.
 *
 * Pourquoi écouter `onNeedReload` en plus de `onNeedRefresh` ?
 * `vite.config.ts` utilise `registerType: 'autoUpdate'` + `skipWaiting` +
 * `clientsClaim`. Dans ce mode, vite-plugin-pwa n'appelle jamais
 * `onNeedRefresh` : le nouveau worker s'active seul et le script d'enregistrement
 * déclenche `onNeedReload` à la place du rechargement silencieux. On affiche
 * donc le bandeau dans les deux cas — et il continuera de fonctionner si la
 * configuration repasse un jour en `registerType: 'prompt'`.
 */
function PwaUpdatePrompt() {
  const [dismissed, setDismissed] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [autoUpdateActivated, setAutoUpdateActivated] = useState(false);
  const reloadRequested = useRef(false);

  const {
    needRefresh: [needRefresh],
    updateServiceWorker,
  } = useRegisterSW({
    onNeedRefresh() {
      // Une nouvelle version arrive : un bandeau fermé précédemment doit
      // réapparaître, sinon l'utilisateur resterait sur l'ancien bundle.
      setDismissed(false);
    },
    onNeedReload() {
      // Appelé après activation en mode autoUpdate. Après un clic sur
      // « Recharger », c'est `reloadToUpdate` qui pilote la navigation : ne
      // pas rouvrir le bandeau entre-temps.
      if (reloadRequested.current) return;
      setDismissed(false);
      setAutoUpdateActivated(true);
    },
  });

  const handleReload = useCallback(async () => {
    if (reloadRequested.current) return;
    reloadRequested.current = true;
    setReloading(true);
    await reloadToUpdate({
      updateServiceWorker,
      reload: () => window.location.reload(),
      serviceWorker: typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined,
    });
  }, [updateServiceWorker]);

  const handleDismiss = useCallback(() => setDismissed(true), []);

  return (
    <UpdatePrompt
      needRefresh={(needRefresh || autoUpdateActivated) && !dismissed}
      reloading={reloading}
      onReload={handleReload}
      onDismiss={handleDismiss}
    />
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <PwaUpdatePrompt />
    <App />
  </React.StrictMode>
);
