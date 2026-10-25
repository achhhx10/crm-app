# Routage modulaire (F0.4)

`App.tsx` ne contient plus aucune route. Il monte `BrowserRouter`, les
providers et `<AppRoutes />`. Tout le reste vit ici.

```
src/routes/
  index.tsx    assemblage : /login, garde privée, routes déclarées, 404
  guards.tsx   PrivateRoute (session + Layout + Suspense), AdminRoute
  agent.tsx    routes accessibles à tout utilisateur authentifié
  admin.tsx    routes `admin: true`
  lazy.tsx     lazyRetry() + fallback de chargement
  types.ts     AppRoute { path, element, admin? }
  features/    modules ajoutés par les fonctionnalités suivantes (auto-montés)
```

## Ajouter une page

1. Créer la page dans `src/pages/MaPage.tsx` en exportant un composant nommé.
2. Créer `src/routes/features/ma-feature.tsx` :

```tsx
import { lazyRetry } from '../lazy';
import type { AppRoute } from '../types';

const MaPage = lazyRetry(() =>
  import('../../pages/MaPage').then((m) => ({ default: m.MaPage })),
);

export const routes: AppRoute[] = [
  { path: '/ma-page', element: <MaPage /> },
  // { path: '/admin/ma-page', element: <MaPage />, admin: true },
];
```

C'est tout : `index.tsx` découvre le fichier via `import.meta.glob` et le monte
sous `PrivateRoute`. **Aucune modification de `App.tsx` ni de `index.tsx`.**

Pour une page qui appartient à un domaine déjà existant, on peut aussi ajouter
l'entrée directement dans `agent.tsx` ou `admin.tsx`.

## Règles

- Une route sans `admin` est privée mais accessible aux deux rôles : un admin
  n'est pas exclu de l'espace de travail.
- Une route `admin: true` est en plus enveloppée dans `AdminRoute` : un agent
  est renvoyé sur `/`, un anonyme sur `/login`.
- `PrivateRoute` porte le `Layout` et le `Suspense` : une page lazy n'a rien à
  déclarer, et une nouvelle page ne peut pas « oublier » la navigation.
- Le 404 (`*`) renvoie sur `/`, qui est lui-même protégé.
