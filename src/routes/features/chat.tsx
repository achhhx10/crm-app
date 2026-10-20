import { lazyRetry } from '../lazy';
import type { AppRoute } from '../types';

/**
 * Chat interne (P2.1) — route découverte par `import.meta.glob('./features/*.tsx')`.
 *
 * Pas de `admin: true` : le canal général est ouvert à tout utilisateur
 * authentifié. Le serveur applique le périmètre de chaque canal, l'interface ne
 * fait que proposer ceux qu'il renvoie.
 */
const ChatPage = lazyRetry(() => import('../../pages/ChatPage').then((m) => ({ default: m.ChatPage })));

export const routes: AppRoute[] = [{ path: '/chat', element: <ChatPage /> }];
