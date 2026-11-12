import type { Config } from 'tailwindcss'

const config: Config = {
  darkMode: ['class'],
  content: [
    './index.html',
    './src/**/*.{ts,tsx}',
  ],
  theme: {
    extend: {
      fontFamily: {
        sans: ['Inter Tight', 'Inter', '-apple-system', 'BlinkMacSystemFont', 'Segoe UI', 'Roboto', 'Helvetica Neue', 'Arial', 'sans-serif'],
        body: ['Inter', '-apple-system', 'BlinkMacSystemFont', 'Segoe UI', 'Roboto', 'Helvetica Neue', 'Arial', 'sans-serif'],
        display: ['Inter Tight', 'Inter', '-apple-system', 'BlinkMacSystemFont', 'Segoe UI', 'Roboto', 'sans-serif'],
        mono: ['JetBrains Mono', 'ui-monospace', 'SFMono-Regular', 'SF Mono', 'Menlo', 'Consolas', 'Liberation Mono', 'monospace'],
      },
      fontSize: {
        // Corps 14 px, méta 12 px, chiffres clés 24 px.
        meta: ['var(--text-meta)', { lineHeight: '1rem', letterSpacing: '0.01em' }],
        body: ['var(--text-body)', { lineHeight: '1.25rem' }],
        kpi: ['var(--text-kpi)', { lineHeight: '1.75rem', letterSpacing: '-0.02em' }],
      },
      colors: {
        border: 'hsl(var(--border))',
        input: 'hsl(var(--input))',
        ring: 'hsl(var(--ring))',
        background: 'hsl(var(--background))',
        foreground: 'hsl(var(--foreground))',
        primary: {
          DEFAULT: 'hsl(var(--primary))',
          hover: 'hsl(var(--primary-hover))',
          foreground: 'hsl(var(--primary-foreground))',
          text: 'hsl(var(--primary-text))',
        },
        surface: {
          DEFAULT: 'hsl(var(--surface))',
          raised: 'hsl(var(--surface-raised))',
          hover: 'hsl(var(--surface-hover))',
          foreground: 'hsl(var(--card-foreground))',
        },
        sidebar: 'hsl(var(--sidebar))',
        nav: {
          active: 'hsl(var(--nav-active))',
          foreground: 'hsl(var(--nav-active-foreground))',
          rail: 'hsl(var(--nav-rail))',
        },
        brand: 'hsl(var(--brand-blue))',
        chart: {
          '1': 'hsl(var(--chart-1))',
          '2': 'hsl(var(--chart-2))',
          '3': 'hsl(var(--chart-3))',
          '4': 'hsl(var(--chart-4))',
          '5': 'hsl(var(--chart-5))',
          '6': 'hsl(var(--chart-6))',
        },
        secondary: {
          DEFAULT: 'hsl(var(--secondary))',
          foreground: 'hsl(var(--secondary-foreground))',
        },
        destructive: {
          DEFAULT: 'hsl(var(--destructive))',
          foreground: 'hsl(var(--destructive-foreground))',
        },
        muted: {
          DEFAULT: 'hsl(var(--muted))',
          foreground: 'hsl(var(--muted-foreground))',
        },
        accent: {
          DEFAULT: 'hsl(var(--accent))',
          foreground: 'hsl(var(--accent-foreground))',
        },
        card: {
          DEFAULT: 'hsl(var(--card))',
          foreground: 'hsl(var(--card-foreground))',
        },
        info: {
          DEFAULT: 'hsl(var(--info))',
          foreground: 'hsl(var(--info-foreground))',
        },
        success: {
          DEFAULT: 'hsl(var(--success))',
          foreground: 'hsl(var(--success-foreground))',
        },
        warning: {
          DEFAULT: 'hsl(var(--warning))',
          foreground: 'hsl(var(--warning-foreground))',
        },
        stage: {
          '1': { DEFAULT: 'hsl(var(--stage-1))', foreground: 'hsl(var(--stage-1-fg))' },
          '2': { DEFAULT: 'hsl(var(--stage-2))', foreground: 'hsl(var(--stage-2-fg))' },
          '3': { DEFAULT: 'hsl(var(--stage-3))', foreground: 'hsl(var(--stage-3-fg))' },
          '4': { DEFAULT: 'hsl(var(--stage-4))', foreground: 'hsl(var(--stage-4-fg))' },
          '5': { DEFAULT: 'hsl(var(--stage-5))', foreground: 'hsl(var(--stage-5-fg))' },
          '6': { DEFAULT: 'hsl(var(--stage-6))', foreground: 'hsl(var(--stage-6-fg))' },
          '7': { DEFAULT: 'hsl(var(--stage-7))', foreground: 'hsl(var(--stage-7-fg))' },
        },
      },
      spacing: {
        // Densité consommable par DS-3 : h-row, h-control, p-cell, p-card, px-gutter.
        row: 'var(--row-height)',
        cell: 'var(--cell-py)',
        control: 'var(--control-height)',
        card: 'var(--card-padding)',
        gutter: 'var(--page-gutter)',
      },
      borderRadius: {
        // Contrôles 10 px ; cartes 18 px ; badges pill.
        sm: 'calc(var(--radius) - 2px)',
        md: 'var(--radius)',
        lg: 'calc(var(--radius) + 2px)',
        card: 'var(--radius-card)',
      },
      boxShadow: {
        card: 'var(--shadow-card)',
        'card-hover': 'var(--shadow-card-hover)',
        // Compatibilité avec les anciens `dark:shadow-card-dark`.
        'card-dark': 'var(--shadow-card)',
        'card-dark-hover': 'var(--shadow-card-hover)',
      },
      animation: {
        'fade-in': 'fadeIn 0.18s ease-out',
        'slide-up': 'slideUp 0.18s ease-out',
        'slide-down': 'slideDown 0.18s ease-out',
        'scale-in': 'scaleIn 0.14s ease-out',
      },
      keyframes: {
        fadeIn: {
          '0%': { opacity: '0' },
          '100%': { opacity: '1' },
        },
        slideUp: {
          '0%': { opacity: '0', transform: 'translateY(8px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        slideDown: {
          '0%': { opacity: '0', transform: 'translateY(-8px)' },
          '100%': { opacity: '1', transform: 'translateY(0)' },
        },
        scaleIn: {
          '0%': { opacity: '0', transform: 'scale(0.95)' },
          '100%': { opacity: '1', transform: 'scale(1)' },
        },
      },
    },
  },
  plugins: [],
}

export default config
