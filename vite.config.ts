import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { VitePWA } from 'vite-plugin-pwa'
import path from 'path'

export default defineConfig({
  plugins: [
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: [
        'brand/icon-192.png',
        'brand/icon-512.png',
        'brand/favicon.svg',
        'brand/apple-touch-icon.png',
      ],
      manifest: false,
      workbox: {
        // Les agents doivent basculer sur le build fraîchement déployé au
        // prochain chargement, sans rester bloqués sur l'ancien precache.
        skipWaiting: true,
        clientsClaim: true,
        cleanupOutdatedCaches: true,
        globPatterns: ['**/*.{js,css,html,ico,png,svg,woff2}'],
        runtimeCaching: [
          {
            urlPattern: /^https?:\/\/.*\/api\/.*/i,
            handler: 'NetworkOnly',
          },
          {
            urlPattern: ({ request }: { request: Request }) => request.mode === 'navigate',
            handler: 'NetworkFirst',
            options: {
              cacheName: 'pages',
              networkTimeoutSeconds: 10,
              expiration: { maxEntries: 10 },
            },
          },
        ],
        navigateFallback: '/index.html',
        navigateFallbackDenylist: [/^\/api/],
      },
    }),
  ],
  build: {
    rollupOptions: {
      output: {
        /**
         * Découpage des dépendances STABLES hors du chunk d'entrée.
         *
         * Sans cela, react-dom (~200 kB min) et motion changeaient de hash à
         * chaque déploiement : un onglet déjà ouvert — et la PWA — devaient
         * retélécharger tout le socle pour une seule ligne de code métier.
         * Ici, chaque famille garde son chunk : un déploiement qui ne touche
         * pas aux dépendances ne réinvalide que le code applicatif.
         *
         * On ne regroupe QUE ces familles-là : un fourre-tout « vendor »
         * unique aspirerait recharts/xlsx/@dnd-kit, utilisés seulement par des
         * pages chargées à la demande, et les ramènerait dans le chargement
         * initial — exactement ce qu'on cherche à éviter.
         * `gsap` est importé dynamiquement (voir `useCardEntrance.tsx`) : son
         * chunk reste chargé à la demande malgré ce nom explicite.
         */
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (/node_modules\/(react|react-dom|scheduler)\//.test(id)) return 'vendor-react';
          if (/node_modules\/react-router(-dom)?\//.test(id)) return 'vendor-router';
          if (/node_modules\/(motion|framer-motion|motion-dom|motion-utils)\//.test(id)) return 'vendor-motion';
          if (/node_modules\/gsap\//.test(id)) return 'vendor-gsap';
          return undefined;
        },
      },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:3001',
        changeOrigin: true,
      },
    },
  },
})
