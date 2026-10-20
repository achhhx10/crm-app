# Routes de fonctionnalité (auto-montées)

Chaque fichier `*.tsx` de ce dossier qui exporte

```tsx
export const routes: AppRoute[] = [...]
```

est découvert par `import.meta.glob` dans `../index.tsx` et monté sous la garde
privée. `admin: true` sur une entrée ajoute la garde AdminRoute.

Voir `../README.md` pour le modèle complet. Supprimer ce fichier ne casse
rien ; il documente seulement le point d'extension.
