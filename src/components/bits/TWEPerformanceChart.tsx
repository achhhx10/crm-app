import React, { useEffect, useRef } from 'react';
import type { PerformanceData } from '../../types';

/**
 * Canvas colours resolved from the live CSS tokens.
 *
 * The chart used to branch on the `.dark` class and let TW Elements apply its
 * own dark palette. That duplicated the theme logic and broke as soon as the
 * palette moved to semantic tokens: `--accent` in the dark theme is a surface,
 * not a series colour. Reading the computed variables keeps this component
 * theme-agnostic (class, `data-theme` or system preference all work).
 */
interface ChartPalette {
  series: string;
  highlight: string;
  tick: string;
  grid: string;
  tooltipBackground: string;
  tooltipBorder: string;
  tooltipText: string;
}

interface ChartDataset {
  label: string;
  data: number[];
  backgroundColor: string;
  borderRadius: number;
  barPercentage: number;
  categoryPercentage: number;
}

interface LiveChart {
  data?: {
    labels?: string[];
    datasets?: ChartDataset[];
  };
  update: () => void;
  destroy: () => void;
}

interface ChartInstance {
  dispose: () => void;
  update: (data?: unknown, config?: Record<string, unknown>) => void;
  /**
   * TW Elements keeps the Chart.js instance private. Its public `update(data)`
   * cannot replace datasets — it assigns the whole config (with `type`/`data`
   * nesting) to `chart.data` — so datasets are swapped on the live instance.
   */
  _chart?: LiveChart | null;
  _observer?: { disconnect: () => void } | null;
}

const THEME_KEY = 'crm_theme';

/**
 * Tokens are stored as raw HSL triplets (`218 92% 41%`) so Tailwind can wrap
 * them in `hsl(var(--token))`. Canvas needs a complete colour, so rebuild one
 * from the live value with the comma syntax every browser understands.
 */
function readTokenColor(name: string, alpha = 1): string {
  if (typeof document === 'undefined') return 'transparent';
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const triplet = /^([\d.]+)\s+([\d.]+)%\s+([\d.]+)%$/.exec(raw);
  if (!triplet) return raw || 'transparent';
  const [, h, s, l] = triplet;
  return alpha < 1 ? `hsla(${h}, ${s}%, ${l}%, ${alpha})` : `hsl(${h}, ${s}%, ${l}%)`;
}

function readChartPalette(): ChartPalette {
  return {
    series: readTokenColor('--primary'),
    highlight: readTokenColor('--success'),
    tick: readTokenColor('--muted-foreground'),
    grid: readTokenColor('--muted-foreground', 0.18),
    tooltipBackground: readTokenColor('--card'),
    tooltipBorder: readTokenColor('--border'),
    tooltipText: readTokenColor('--card-foreground'),
  };
}

function buildDatasets(data: PerformanceData[], palette: ChartPalette): ChartDataset[] {
  return [
    {
      label: 'Appels',
      data: data.map((d) => d.totalCalls),
      backgroundColor: palette.series,
      borderRadius: 4,
      barPercentage: 0.55,
      categoryPercentage: 0.8,
    },
    {
      label: 'RDV obtenus',
      data: data.map((d) => d.rdvObtained),
      backgroundColor: palette.highlight,
      borderRadius: 4,
      barPercentage: 0.55,
      categoryPercentage: 0.8,
    },
  ];
}

/** Colour-only slice used to refresh a live chart without rebuilding it. */
function buildThemeOptions(palette: ChartPalette) {
  return {
    plugins: {
      tooltip: {
        backgroundColor: palette.tooltipBackground,
        borderColor: palette.tooltipBorder,
        titleColor: palette.tooltipText,
        bodyColor: palette.tooltipText,
      },
    },
    scales: {
      x: {
        grid: { color: palette.grid },
        ticks: { color: palette.tick },
      },
      y: {
        ticks: { color: palette.tick },
      },
    },
  };
}

function buildChartOptions(palette: ChartPalette, reduceMotion: boolean) {
  const colors = buildThemeOptions(palette);
  return {
    indexAxis: 'y',
    maintainAspectRatio: false,
    responsive: true,
    animation: { duration: reduceMotion ? 0 : 900 },
    plugins: {
      legend: { display: false },
      tooltip: {
        ...colors.plugins.tooltip,
        borderWidth: 1,
        padding: 10,
        cornerRadius: 6,
        displayColors: false,
        callbacks: {
          label: (context: { dataset?: { label?: string }; formattedValue: string }) =>
            `${context.dataset?.label}: ${context.formattedValue}`,
        },
      },
    },
    scales: {
      x: {
        stacked: true,
        grid: { display: true, color: palette.grid, borderDash: [2, 4] },
        border: { display: false },
        ticks: { color: palette.tick, font: { family: "'Inter', sans-serif", size: 11 } },
      },
      y: {
        stacked: true,
        grid: { display: false },
        border: { display: false },
        ticks: { color: palette.tick, font: { family: "'Inter', sans-serif", size: 11 } },
      },
    },
  };
}

/**
 * Repaint a live chart with a palette (and optionally fresh rows). Colours are
 * not React state: a theme toggle must not remount the canvas.
 */
function paintChart(
  chart: ChartInstance,
  data: PerformanceData[],
  palette: ChartPalette
): void {
  const live = chart._chart;
  if (!live?.data) return; // TW Elements is still resolving its imports.

  live.data.labels = data.map((d) => d.name);
  live.data.datasets = buildDatasets(data, palette);
  chart.update(undefined, { options: buildThemeOptions(palette) });
}

/**
 * `darkmodeOff: null` leaves TW Elements' private observer null, so its
 * `dispose()` throws before destroying the Chart.js instance. Tear both down
 * explicitly so the canvas is never left attached to a dead chart.
 */
function disposeChart(chart: ChartInstance | null): void {
  if (!chart) return;
  try {
    chart._observer?.disconnect();
    chart._chart?.destroy?.();
  } catch {
    // The constructor may still be awaiting its dynamic imports.
  }
}

/**
 * A compact fingerprint of the active theme. `class` is the historical switch,
 * `data-theme` is accepted for future palette selectors, and the computed
 * `color-scheme` covers theme-init falling back to the system preference.
 */
function themeSignature(): string {
  const root = document.documentElement;
  return [
    root.classList.contains('dark') ? 'dark' : 'light',
    root.getAttribute('data-theme') ?? '',
    root.style.colorScheme ?? '',
  ].join('|');
}

/** Theme-init only follows the OS when the stored preference is "system". */
function followsSystemTheme(): boolean {
  try {
    const preference = window.localStorage.getItem(THEME_KEY);
    return preference !== 'light' && preference !== 'dark';
  } catch {
    return true;
  }
}

export function TWEPerformanceChart({ data }: { data: PerformanceData[] }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const chartRef = useRef<ChartInstance | null>(null);
  const latestDataRef = useRef(data);

  // The theme observer lives for the whole mount and must not re-subscribe on
  // every data refresh; keep the newest rows in a ref instead.
  useEffect(() => {
    latestDataRef.current = data;
  }, [data]);

  // Create the chart once. The zero-delay task lets React StrictMode run its
  // mount → cleanup → mount cycle before TW Elements starts its async imports,
  // so a single instance owns the shared canvas.
  useEffect(() => {
    let cancelled = false;
    const canvas = canvasRef.current;
    if (!canvas) return;

    const timer = window.setTimeout(() => {
      void (async () => {
        const { default: TWEChart } = await import(
          'tw-elements/dist/src/js/data/chart/charts.js'
        );
        if (cancelled || !canvasRef.current || !canvasRef.current.isConnected) return;

        const palette = readChartPalette();
        const currentData = latestDataRef.current;
        const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

        // `darkmodeOff: null` disables TW Elements' own observer on `.dark`;
        // the resolved palette is the single source of truth.
        chartRef.current = new TWEChart(
          canvasRef.current,
          {
            type: 'bar',
            data: {
              labels: currentData.map((d) => d.name),
              datasets: buildDatasets(currentData, palette),
            },
          },
          buildChartOptions(palette, reduceMotion),
          { darkmodeOff: null }
        ) as unknown as ChartInstance;
      })();
    }, 0);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      const chart = chartRef.current;
      chartRef.current = null;
      disposeChart(chart);
    };
  }, []);

  // Data refreshes reuse the live chart; only labels/datasets are replaced.
  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    paintChart(chart, data, readChartPalette());
  }, [data]);

  // Theme changes repaint in place — no React state, no component remount.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    let lastSignature = themeSignature();

    const refreshColors = () => {
      const chart = chartRef.current;
      if (!chart) return; // created later with the fresh palette
      paintChart(chart, latestDataRef.current, readChartPalette());
    };

    const onMutation = () => {
      const next = themeSignature();
      if (next === lastSignature) return;
      lastSignature = next;
      refreshColors();
    };

    const observer = new MutationObserver(onMutation);
    observer.observe(root, { attributes: true, attributeFilter: ['class', 'data-theme'] });

    // theme-init already flips the class when the OS preference changes, but
    // listening here keeps the chart correct if a host applies the media query
    // directly or the init script is replaced.
    const query = window.matchMedia('(prefers-color-scheme: dark)');
    const onSystemChange = () => {
      if (!followsSystemTheme()) return;
      const next = themeSignature();
      if (next === lastSignature) return;
      lastSignature = next;
      refreshColors();
    };
    if (typeof query.addEventListener === 'function') {
      query.addEventListener('change', onSystemChange);
    } else if (typeof query.addListener === 'function') {
      query.addListener(onSystemChange);
    }

    return () => {
      observer.disconnect();
      if (typeof query.removeEventListener === 'function') {
        query.removeEventListener('change', onSystemChange);
      } else if (typeof query.removeListener === 'function') {
        query.removeListener(onSystemChange);
      }
    };
  }, []);

  return (
    <div className="relative h-64">
      <canvas ref={canvasRef} />
    </div>
  );
}
