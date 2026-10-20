import { BrowserRouter } from 'react-router-dom';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ToastProvider } from './components/ui/toast';
import { AuthProvider } from './lib/auth';
import { AppRoutes } from './routes';

/**
 * Racine de l'application.
 *
 * Volontairement minimale : les routes et leurs gardes vivent dans
 * `src/routes/**` (voir `src/routes/README.md`). Une nouvelle fonctionnalité
 * ajoute un fichier de routes sans revenir ici.
 */
export default function App() {
  return (
    <BrowserRouter>
      <ToastProvider>
        <ErrorBoundary>
          <AuthProvider>
            <AppRoutes />
          </AuthProvider>
        </ErrorBoundary>
      </ToastProvider>
    </BrowserRouter>
  );
}
